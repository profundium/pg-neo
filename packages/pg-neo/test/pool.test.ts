import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseError, PoolError, QueryAbortedError } from '../src/errors.js'
import { Pool } from '../src/pool-impl.js'
import { FakePgServer } from './helpers/fake-pg-server.js'

describe('Pool', () => {
  const servers: FakePgServer[] = []
  const pools: Pool[] = []

  afterEach(async () => {
    while (pools.length > 0) {
      const p = pools.pop()
      if (p) await p.end()
    }
    while (servers.length > 0) {
      const s = servers.pop()
      if (s) await s.close()
    }
  })

  it('validates min/max configuration', () => {
    expect(() => new Pool({ max: 0 })).toThrow(RangeError)
    expect(() => new Pool({ max: 2, min: -1 })).toThrow(RangeError)
    expect(() => new Pool({ max: 2, min: 3 })).toThrow(RangeError)
  })

  it('maintains real min warm pool and replenishes after dropped connections', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', min: 2, max: 4 })
    pools.push(pool)

    // Wait for initial min warmup
    await vi.waitFor(() => {
      expect(pool.totalCount).toBe(2)
      expect(pool.idleCount).toBe(2)
    })

    server.dropConnections()
    await vi.waitFor(() => {
      expect(pool.totalCount).toBe(2)
      expect(server.totalConnections).toBeGreaterThanOrEqual(4)
    })
  })

  it('supports LIFO and FIFO idle strategies', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const lifoPool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', idleStrategy: 'lifo' })
    pools.push(lifoPool)
    const c1 = await lifoPool.connect()
    const c2 = await lifoPool.connect()
    const conn1 = c1.connection
    const conn2 = c2.connection
    c1.release()
    c2.release()

    const lifoNext = await lifoPool.connect()
    expect(lifoNext.connection).toBe(conn2)
    lifoNext.release()

    const fifoPool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', idleStrategy: 'fifo' })
    pools.push(fifoPool)
    const f1 = await fifoPool.connect()
    const f2 = await fifoPool.connect()
    const fConn1 = f1.connection
    f1.release()
    f2.release()

    const fifoNext = await fifoPool.connect()
    expect(fifoNext.connection).toBe(fConn1)
    expect(fifoNext.connection).not.toBe(conn1)
    fifoNext.release()
  })

  it('performs direct handoff under contention and handles wait timeouts, aborts, and queue limits', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      acquireTimeoutMs: 60,
      maxWaitingClients: 2,
    })
    pools.push(pool)

    const held = await pool.connect()
    const heldConn = held.connection

    // Waiter 1 will receive direct handoff
    const w1 = pool.connect()
    // Waiter 2 will be aborted via AbortSignal
    const ac = new AbortController()
    const w2 = pool.connect(ac.signal)
    // Waiter 3 exceeds maxWaitingClients (2)
    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'POOL_EXHAUSTED'
    )

    ac.abort()
    await expect(w2).rejects.toBeInstanceOf(QueryAbortedError)

    expect(pool.waitingCount).toBe(1)
    held.release()
    const handedOff = await w1
    expect(handedOff.connection).toBe(heldConn)
    expect(server.totalConnections).toBe(1)

    // Still held -> next waiter hits ACQUIRE_TIMEOUT
    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'ACQUIRE_TIMEOUT'
    )

    handedOff.release()
  })

  it('guards dirty transactions on release via rollback or destroy policy', async () => {
    let rollbacks = 0
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql === 'ROLLBACK') rollbacks++
        if (sql === 'BOOM') return { error: { code: '22012', message: 'division by zero' } }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(server)
    const port = await server.start()

    const dirtyEvents: string[] = []
    const rollbackPool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      dirtyTransactionPolicy: 'rollback',
      hooks: {
        onDirtyTransaction: (_conn, status) => dirtyEvents.push(status),
      },
    })
    pools.push(rollbackPool)

    const c1 = await rollbackPool.connect()
    await c1.query('BEGIN')
    await expect(c1.query('BOOM')).rejects.toBeInstanceOf(DatabaseError)
    expect(c1.connection.txStatus).toBe('E')
    c1.release()

    const c2 = await rollbackPool.connect()
    expect(c2.connection).toBe(c1.connection)
    expect(c2.connection.txStatus).toBe('I')
    expect(dirtyEvents).toEqual(['E'])
    expect(rollbacks).toBe(1)
    c2.release()

    // Destroy policy replaces dirty connection cleanly
    const destroyPool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      max: 1,
      dirtyTransactionPolicy: 'destroy',
    })
    pools.push(destroyPool)
    const d1 = await destroyPool.connect()
    const d1Conn = d1.connection
    await d1.query('BEGIN')
    d1.release()

    await new Promise((r) => setTimeout(r, 20))
    const d2 = await destroyPool.connect()
    expect(d2.connection).not.toBe(d1Conn)
    expect(d2.connection.txStatus).toBe('I')
    d2.release()
  })

  it('retires expired maxLifetimeMs connections and checks health periodically & on borrow', async () => {
    let failHealth = false
    const healthFailures: string[] = []
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (failHealth && sql === 'SELECT 1') {
          return { error: { code: '57P01', message: 'shutting down' } }
        }
        return { fields: [], rows: [], command: 'SELECT 1' }
      },
    })
    servers.push(server)
    const port = await server.start()

    const lifetimePool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      maxLifetimeMs: 40,
      maxLifetimeJitter: 0,
      testOnBorrow: true,
    })
    pools.push(lifetimePool)

    const c1 = await lifetimePool.connect()
    const firstConn = c1.connection
    c1.release()

    await new Promise((r) => setTimeout(r, 60))
    const c2 = await lifetimePool.connect()
    expect(c2.connection).not.toBe(firstConn)
    c2.release()

    // Periodic healthCheck evicts failing idle connection
    const hcPool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      healthCheckIntervalMs: 30,
      hooks: {
        onHealthCheckFail: (err) => healthFailures.push(err.message),
      },
    })
    pools.push(hcPool)
    const h1 = await hcPool.connect()
    h1.release()
    failHealth = true
    await new Promise((r) => setTimeout(r, 90))
    expect(healthFailures.length).toBeGreaterThanOrEqual(1)
    expect(hcPool.totalCount).toBe(0)
  })

  it('evicts idle connections after idleTimeoutMs while preserving min', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      min: 1,
      max: 3,
      idleTimeoutMs: 40,
    })
    pools.push(pool)

    const c1 = await pool.connect()
    const c2 = await pool.connect()
    c1.release()
    c2.release()
    expect(pool.totalCount).toBe(2)

    await new Promise((r) => setTimeout(r, 90))
    expect(pool.totalCount).toBe(1)
  })

  it('supports pool.query, pool.pipeline, pool.tx with retries, asyncDispose, and clean shutdown', async () => {
    let attempts = 0
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql.includes('RETRY_ME')) {
          attempts++
          if (attempts === 1) {
            return { error: { code: '40001', message: 'serialization_failure' } }
          }
        }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(server)
    const port = await server.start()

    await using pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable' })

    const q = await pool.query('SELECT 1')
    expect(q.command).toBe('SELECT')
    expect(q.rowCount).toBe(1)

    const pipe = await pool.pipeline(['SELECT 1', 'SELECT 2'])
    expect(pipe).toHaveLength(2)

    const txRes = await pool.tx(
      async (tx) => {
        await tx.query('RETRY_ME')
        return 'ok'
      },
      { retry: { maxRetries: 2, baseDelayMs: 1, jitter: false } }
    )
    expect(txRes).toBe('ok')
    expect(attempts).toBe(2)

    {
      await using scopedClient = await pool.connect()
      expect(pool.stats().active).toBe(1)
      expect(pool.waitingCount).toBe(0)
      await scopedClient.tx(async (tx) => tx.query('SELECT 1'))
    }

    const c = await pool.connect()
    expect(c.released).toBe(false)
    c.release()
    c.release()
    expect(c.released).toBe(true)
    await expect(c.query('SELECT 1')).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'CLIENT_RELEASED'
    )

    const pipeFail = await pool.pipeline(['SELECT 1', 'SELECT 2'], { continueOnError: true })
    expect(pipeFail).toHaveLength(2)

    const stats = pool.stats()
    expect(stats.acquiredTotal).toBeGreaterThanOrEqual(5)
    expect(stats.releasedTotal).toBeGreaterThanOrEqual(5)
    expect(stats.closed).toBe(false)

    const secondPool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable' })
    await secondPool.query('SELECT 1')
    await secondPool.close()
    expect(secondPool.stats().closed).toBe(true)

    await pool.end()
    await expect(pool.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof PoolError && err.code === 'POOL_CLOSED'
    )
  })

  it('wakes queued waiters immediately when a connection attempt fails at max capacity', async () => {
    const server = new FakePgServer()
    servers.push(server)
    const targetPort = await server.start()

    let accepted = 0
    const proxySockets = new Set<net.Socket>()
    const proxy = net.createServer((clientSock) => {
      accepted++
      proxySockets.add(clientSock)
      clientSock.once('close', () => proxySockets.delete(clientSock))
      if (accepted === 1) {
        setTimeout(() => clientSock.destroy(), 15)
        return
      }
      const upstream = net.connect(targetPort, '127.0.0.1')
      proxySockets.add(upstream)
      upstream.once('close', () => proxySockets.delete(upstream))
      clientSock.pipe(upstream)
      upstream.pipe(clientSock)
      clientSock.on('error', () => upstream.destroy())
      upstream.on('error', () => clientSock.destroy())
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, '127.0.0.1', () => resolve())
    })
    const proxyPort = (proxy.address() as net.AddressInfo).port

    const pool = new Pool({
      host: '127.0.0.1',
      port: proxyPort,
      sslmode: 'disable',
      max: 1,
      acquireTimeoutMs: 3000,
    })
    pools.push(pool)

    try {
      const started = Date.now()
      const p1 = pool.connect()
      const p2 = pool.connect()

      const [r1, r2] = await Promise.allSettled([p1, p2])
      const elapsed = Date.now() - started

      expect(r1.status).toBe('rejected')
      expect(r2.status).toBe('fulfilled')
      expect(elapsed).toBeLessThan(1000)

      if (r2.status === 'fulfilled') {
        await expect(r2.value.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })
        r2.value.release()
      }
    } finally {
      await pool.end()
      for (const s of proxySockets) s.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  it('reuses healthy connections after query timeout/abort instead of destroying them during cancel drain', async () => {
    const server = new FakePgServer({
      onQuery: ({ sql }) => {
        if (sql.includes('SLOW')) {
          return { fields: [], rows: [], command: 'SELECT 1', delayMs: 400 }
        }
        return { fields: [], rows: [], command: sql }
      },
    })
    servers.push(server)
    const port = await server.start()

    const pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', max: 1 })
    pools.push(pool)

    // Warm up single connection
    await pool.query('SELECT 1')
    expect(pool.stats().createdTotal).toBe(1)

    // Trigger query timeout -> client releases while cancel drains
    await expect(pool.query({ text: 'SELECT SLOW', timeoutMs: 25 })).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.code === 'QUERY_TIMEOUT'
    )

    // Subsequent query should reuse the exact same connection once cancel drains
    const afterTimeout = await pool.query('SELECT 2')
    expect(afterTimeout.command).toBe('SELECT')
    expect(pool.stats().createdTotal).toBe(1)
    expect(pool.stats().destroyedTotal).toBe(0)
    expect(server.totalConnections).toBe(1 + server.cancelRequests.length)

    // Trigger AbortSignal cancellation
    const ac = new AbortController()
    const abortTimer = setTimeout(() => ac.abort(), 25)
    try {
      await expect(pool.query({ text: 'SELECT SLOW', signal: ac.signal })).rejects.toSatisfy(
        (err: unknown) => err instanceof QueryAbortedError && err.code === 'QUERY_ABORTED'
      )
    } finally {
      clearTimeout(abortTimer)
    }

    const afterAbort = await pool.query('SELECT 3')
    expect(afterAbort.command).toBe('SELECT')
    expect(pool.stats().createdTotal).toBe(1)
    expect(pool.stats().destroyedTotal).toBe(0)
    expect(server.cancelRequests.length).toBeGreaterThanOrEqual(2)
    expect(server.totalConnections).toBe(1 + server.cancelRequests.length)

    // Timed-out query inside explicit BEGIN leaves txStatus 'E' -> rolls back & still reuses connection
    const txClient = await pool.connect()
    try {
      await txClient.query('BEGIN')
      await expect(txClient.query({ text: 'SELECT SLOW', timeoutMs: 25 })).rejects.toBeInstanceOf(
        QueryAbortedError
      )
    } finally {
      txClient.release()
    }

    await pool.query('SELECT 4')
    expect(pool.stats().createdTotal).toBe(1)
    expect(pool.stats().destroyedTotal).toBe(0)
    expect(pool.stats().dirtyTransactionsTotal).toBe(1)
    expect(server.totalConnections).toBe(1 + server.cancelRequests.length)

    // pool.end() resolves immediately even if a connection is mid-drain
    const slowClient = await pool.connect()
    await expect(slowClient.query({ text: 'SELECT SLOW', timeoutMs: 20 })).rejects.toBeInstanceOf(
      QueryAbortedError
    )
    slowClient.release()
    const endStart = Date.now()
    await pool.end()
    expect(Date.now() - endStart).toBeLessThan(500)
  })
})
