import { EventEmitter } from 'node:events'
import net from 'node:net'
import type { FieldDescription } from '@pg-neo/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Client,
  type CompatWireConnection,
  DatabaseError,
  Pool,
  Query,
  Result,
} from '../src/index.js'
import { FakePgServer } from './helpers/fake-pg-server.js'

function makeField(name: string, dataTypeID = 23): FieldDescription {
  return {
    name,
    tableID: 0,
    columnID: 1,
    dataTypeID,
    dataTypeSize: dataTypeID === 23 ? 4 : -1,
    dataTypeModifier: -1,
    format: 0,
  }
}

describe('@pg-neo/compat Pool', () => {
  const servers: FakePgServer[] = []
  const pools: Pool[] = []

  async function startServer(
    options?: ConstructorParameters<typeof FakePgServer>[0]
  ): Promise<{ server: FakePgServer; port: number }> {
    const server = new FakePgServer(options)
    servers.push(server)
    const port = await server.start()
    return { server, port }
  }

  afterEach(async () => {
    while (pools.length > 0) {
      const pool = pools.pop()
      if (pool && !pool.ended && !pool.ending) {
        await pool.end()
      }
    }
    while (servers.length > 0) {
      await servers.pop()?.close()
    }
  })

  it('connects PoolClient instanceof Client, tracks counters, and enforces release rules', async () => {
    const { port } = await startServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: () => ({
        fields: [makeField('n', 23)],
        rows: [['1']],
        command: 'SELECT 1',
      }),
    })

    const pool = new Pool({ host: '127.0.0.1', port, max: 2, idleTimeoutMillis: 5000 })
    pools.push(pool)

    const events: string[] = []
    pool.on('connect', () => events.push('connect'))
    pool.on('acquire', () => events.push('acquire'))
    pool.on('release', () => events.push('release'))
    pool.on('remove', () => events.push('remove'))

    const pc = await pool.connect()
    try {
      expect(pc).toBeInstanceOf(Client)
      expect(pool.totalCount).toBe(1)
      expect(pool.idleCount).toBe(0)
      expect(pool.waitingCount).toBe(0)

      const r = await pc.query<{ n: number }>('SELECT 1 AS n')
      expect(r).toBeInstanceOf(Result)
      expect(r.rows).toEqual([{ n: 1 }])
    } finally {
      pc.release()
    }
    expect(() => pc.release()).toThrow(/already been released/i)
    expect(pool.idleCount).toBe(1)

    // Callback checkout + error release destroys client
    await new Promise<void>((resolve, reject) => {
      pool.connect((err, c, done) => {
        if (err || !c || !done) {
          reject(err ?? new Error('missing client'))
          return
        }
        done(new Error('discard connection'))
        resolve()
      })
    })

    expect(events).toEqual(['connect', 'acquire', 'release', 'acquire', 'release', 'remove'])

    await pool.end()
    await expect(pool.end()).rejects.toThrow(/more than once/i)
  })

  it('honors maxUses and exposes expiredCount', async () => {
    const { server, port } = await startServer({
      onDescribe: () => ({ fields: [makeField('ok', 23)] }),
      onQuery: () => ({
        fields: [makeField('ok', 23)],
        rows: [['1']],
        command: 'SELECT 1',
      }),
    })

    const pool = new Pool({ host: '127.0.0.1', port, max: 1, maxUses: 2 })
    pools.push(pool)

    const c1 = await pool.connect()
    c1.release()
    const c2 = await pool.connect()
    c2.release()

    expect(pool.expiredCount).toBe(1)

    const c3 = await pool.connect()
    await c3.query('SELECT 1')
    c3.release()
    expect(server.totalConnections).toBeGreaterThanOrEqual(2)
  })

  it('supports Pool.query Promise/callback, ORM-style transaction + prepared query, and callback end', async () => {
    const { server, port } = await startServer({
      onDescribe: (sql) =>
        sql === 'BEGIN' || sql === 'COMMIT' ? { fields: [] } : { fields: [makeField('id', 23)] },
      onQuery: ({ sql }) => {
        if (sql.includes('ERR')) {
          return { error: { code: '23505', message: 'duplicate key' } }
        }
        if (sql === 'BEGIN' || sql === 'COMMIT') {
          return { fields: [], rows: [], command: sql }
        }
        return {
          fields: [makeField('id', 23)],
          rows: [['42']],
          command: 'SELECT 1',
        }
      },
    })

    const pool = new Pool({ host: '127.0.0.1', port, max: 2 })
    pools.push(pool)

    const res = await pool.query<{ id: number }>('SELECT id FROM users')
    expect(res.rows).toEqual([{ id: 42 }])

    const cbRes = await new Promise<Result<{ id: number }>>((resolve, reject) => {
      pool.query<{ id: number }>('SELECT id FROM users WHERE id = $1', [42], (err, r) =>
        err ? reject(err) : resolve(r)
      )
    })
    expect(cbRes.rows).toEqual([{ id: 42 }])

    // ORM-style transaction + named prepared query
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      const named = await tx.query({
        name: 'find_user',
        text: 'SELECT id FROM users WHERE id = $1',
        values: [42],
      })
      expect(named.rows).toEqual([{ id: 42 }])
      await tx.query('COMMIT')
    } finally {
      tx.release()
    }

    await expect(pool.query('SELECT ERR')).rejects.toBeInstanceOf(DatabaseError)
    await new Promise<void>((resolve) => {
      pool.query('SELECT ERR', (err) => {
        expect(err).toBeInstanceOf(DatabaseError)
        resolve()
      })
    })

    // PoolClient forwards notice & notification hooks
    const pc = await pool.connect()
    try {
      let noticeText = ''
      let notifPayload = ''
      pc.on('notice', (n: { message?: string }) => {
        noticeText = n.message ?? ''
      })
      pc.on('notification', (n: { payload?: string }) => {
        notifPayload = n.payload ?? ''
      })
      server.emitNotice('pool notice', '00000')
      server.emitNotification('ch', 'payload', 7)
      await new Promise((r) => setTimeout(r, 20))
      expect(noticeText).toBe('pool notice')
      expect(notifPayload).toBe('payload')
    } finally {
      pc.release()
    }

    // Submittable Query + custom submittable through Pool.query
    const subQuery = new Query<{ id: number }>('SELECT id FROM users WHERE id = $1', [42])
    const subRes = await (pool.query(subQuery) as unknown as Promise<Result<{ id: number }>>)
    expect(subRes.rows).toEqual([{ id: 42 }])

    await expect(
      pool.query(new Query('SELECT ERR')) as unknown as Promise<unknown>
    ).rejects.toBeInstanceOf(DatabaseError)

    class CustomSub extends EventEmitter {
      submit(wire: CompatWireConnection): void {
        wire.on('readyForQuery', () => this.emit('end', 'custom-done'))
        wire.query('SELECT 1')
      }
    }
    const customSubRes = await (pool.query(new CustomSub()) as unknown as Promise<string>)
    expect(customSubRes).toBe('custom-done')

    await new Promise<void>((resolve, reject) => {
      pool.end((err) => (err ? reject(err) : resolve()))
    })
    expect(pool.ended).toBe(true)

    const endedQuery = new Query('SELECT 1')
    endedQuery.on('error', () => undefined)
    await expect(pool.query(endedQuery) as unknown as Promise<unknown>).rejects.toThrow()
  })

  it('surfaces PostgreSQL DatabaseError with SQLSTATE 28P01 on Pool auth failure', async () => {
    const { port } = await startServer({
      authMode: 'scram-sha-256',
      password: 'correct-password',
    })

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      user: 'alice',
      password: 'wrong-password',
      max: 2,
    })
    pools.push(pool)

    const emitted: Error[] = []
    pool.on('error', (err) => emitted.push(err))

    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '28P01'
    )
    await expect(pool.query('SELECT 1')).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '28P01'
    )
    expect(emitted.length).toBeGreaterThanOrEqual(2)
    expect(emitted.every((e) => e instanceof DatabaseError && e.code === '28P01')).toBe(true)
  })

  it('routes checked-out client errors & end only to the checked-out client, and idle errors to pool', async () => {
    let forceKillOnQuery = false
    const activeSockets = new Set<net.Socket>()
    const { server, port } = await startServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: ({ sql }) => {
        if (forceKillOnQuery || sql.includes('FATAL_DROP')) {
          return {
            error: {
              code: '57P01',
              severity: 'FATAL',
              message: 'terminating connection due to administrator command',
            },
          }
        }
        return { fields: [makeField('n', 23)], rows: [['1']], command: 'SELECT 1' }
      },
    })

    // Wrap connection errors via raw ErrorResponse + socket close on a proxy so client is idle during crash (like LISTEN)
    const proxy = net.createServer((downstream) => {
      const upstream = net.connect(port, '127.0.0.1')
      activeSockets.add(downstream)
      activeSockets.add(upstream)
      downstream.on('close', () => activeSockets.delete(downstream))
      upstream.on('close', () => activeSockets.delete(upstream))
      downstream.pipe(upstream)
      upstream.pipe(downstream)
      downstream.on('error', () => upstream.destroy())
      upstream.on('error', () => downstream.destroy())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxy.address() as net.AddressInfo).port

    try {
      // 1. Checked-out client receives 'error' and 'end' even with NO pool.on('error') listener
      const pool = new Pool({ host: '127.0.0.1', port: proxyPort, max: 2 })
      pools.push(pool)

      const checkedOut = await pool.connect()
      const clientErrors: Error[] = []
      let clientEnded = false
      checkedOut.on('error', (err) => clientErrors.push(err))
      checkedOut.on('end', () => {
        clientEnded = true
      })

      await checkedOut.query('SELECT 1')
      // Simulate unexpected out-of-band FATAL ErrorResponse from PG (e.g. pg_terminate_backend on LISTEN client)
      const fatalMsg = Buffer.from(
        'SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0',
        'utf8'
      )
      const fatalFrame = Buffer.allocUnsafe(5 + fatalMsg.byteLength)
      fatalFrame[0] = 0x45 // 'E'
      fatalFrame.writeInt32BE(4 + fatalMsg.byteLength, 1)
      fatalMsg.copy(fatalFrame, 5)
      for (const s of activeSockets) {
        s.end(fatalFrame)
      }
      await new Promise((r) => setTimeout(r, 40))

      expect(clientErrors.length).toBeGreaterThanOrEqual(1)
      expect(clientErrors[0]).toBeInstanceOf(DatabaseError)
      expect((clientErrors[0] as DatabaseError).code).toBe('57P01')
      expect(clientEnded).toBe(true)
      checkedOut.release(true)

      // 2. pool.query() with NO pool.on('error') rejects cleanly on mid-query drop
      const nextClient = await pool.connect()
      await nextClient.query('SELECT 1')
      nextClient.release()

      forceKillOnQuery = true
      await expect(pool.query('SELECT 1')).rejects.toThrow()
      forceKillOnQuery = false

      // 3. Released (idle) client error goes to pool.on('error')
      const poolErrors: Array<{ err: Error; hasClient: boolean }> = []
      pool.on('error', (err, client) => {
        poolErrors.push({ err, hasClient: client !== undefined })
      })
      const idleMaker = await pool.connect()
      await idleMaker.query('SELECT 1')
      idleMaker.release()

      // Simulate unexpected transport error (RST) on idle pooled connection -> pool.on('error') fires
      for (const s of activeSockets) {
        s.resetAndDestroy()
      }
      await new Promise((r) => setTimeout(r, 40))
      expect(poolErrors.length).toBeGreaterThanOrEqual(1)
      expect(poolErrors.every((e) => e.hasClient)).toBe(true)
      void server
    } finally {
      for (const s of activeSockets) s.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  it('honors non-enumerable password, connectionTimeoutMillis wait timeout, connect listener identity, and handle*-style Submittables', async () => {
    const { port } = await startServer({
      authMode: 'scram-sha-256',
      password: 'pool-knex-password',
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: () => ({ fields: [makeField('n', 23)], rows: [['7']], command: 'SELECT 1' }),
    })

    const cfg: Record<string, unknown> = {
      host: '127.0.0.1',
      port,
      user: 'alice',
      max: 1,
      connectionTimeoutMillis: 80,
    }
    Object.defineProperty(cfg, 'password', {
      value: 'pool-knex-password',
      enumerable: false,
      configurable: true,
    })
    const pool = new Pool(cfg as unknown as ConstructorParameters<typeof Pool>[0])
    pools.push(pool)

    const connectedClients = new Set<unknown>()
    pool.on('connect', (c) => connectedClients.add(c))

    const c1 = await pool.connect()
    expect(connectedClients.has(c1)).toBe(true)

    // Second checkout exceeds connectionTimeoutMillis=80 swiftly (not 30s default)
    const start = Date.now()
    await expect(pool.connect()).rejects.toThrow(/timed out/i)
    expect(Date.now() - start).toBeLessThan(1000)

    c1.release()

    // External handle*-based Submittable is returned synchronously and releases only on readyForQuery
    let finishedResolve!: () => void
    const finished = new Promise<void>((r) => {
      finishedResolve = r
    })
    const sub = {
      submit(wire: CompatWireConnection) {
        wire.query('SELECT 7')
      },
      handleReadyForQuery() {
        finishedResolve()
      },
    }
    const ret = pool.query(sub)
    expect(ret).toBe(sub)
    await finished
    await new Promise((r) => setTimeout(r, 15))
    expect(pool.idleCount).toBe(1)
  })
})
