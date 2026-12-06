import * as net from 'node:net'
import type { FieldDescription } from '@pg-neo/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { Cursor } from '../src/cursor.js'
import { Client, DatabaseError, Pool, Result } from '../src/index.js'
import { QueryStream } from '../src/stream.js'
import type { CompatWireConnection } from '../src/submittable.js'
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      return
    }
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('@pg-neo/compat Cursor and QueryStream', () => {
  const servers: FakePgServer[] = []
  const clients: Client[] = []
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
      const p = pools.pop()
      if (p && !p.ended) await p.end()
    }
    while (clients.length > 0) {
      const c = clients.pop()
      if (c) {
        try {
          await c.end()
        } catch {
          // ignore
        }
      }
    }
    while (servers.length > 0) {
      await servers.pop()?.close()
    }
  })

  it('reads Promise and callback batches from compat Cursor on Client and releases cleanly', async () => {
    const fields = [makeField('id', 23), makeField('label', 25)]
    const { port } = await startServer({
      onDescribe: (sql) =>
        sql.includes('SELECT 1') ? { fields: [makeField('ok', 23)] } : { fields },
      onQuery: () => ({
        fields,
        rows: [
          ['1', 'one'],
          ['2', 'two'],
          ['3', 'three'],
        ],
        command: 'SELECT 3',
      }),
    })

    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const cursor = client.query(
      new Cursor<{ id: number; label: string }>('SELECT id, label FROM tbl')
    )
    const batch1 = await cursor.read(2)
    expect(batch1).toEqual([
      { id: 1, label: 'one' },
      { id: 2, label: 'two' },
    ])

    const [cbRows, cbResult] = await new Promise<[Array<{ id: number; label: string }>, Result]>(
      (resolve, reject) => {
        cursor.read(2, (err, rows, res) => (err ? reject(err) : resolve([rows, res])))
      }
    )
    expect(cbRows).toEqual([{ id: 3, label: 'three' }])
    expect(cbResult).toBeInstanceOf(Result)
    expect(cbResult.fields.map((f) => f.name)).toEqual(['id', 'label'])

    await new Promise<void>((resolve, reject) => {
      cursor.close((err) => (err ? reject(err) : resolve()))
    })
    await expect(client.query('SELECT 1')).resolves.toBeInstanceOf(Result)
  })

  it('supports Pool.query(Cursor), deferred attach, for-await early break, and Pool.query(QueryStream)', async () => {
    const fields = [makeField('id', 23)]
    const { port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows: [['1'], ['2'], ['3'], ['4'], ['5']],
        command: 'SELECT 5',
      }),
    })

    const pool = new Pool({ host: '127.0.0.1', port, max: 1 })
    pools.push(pool)

    const c = pool.query(new Cursor<{ id: number }>('SELECT id FROM t', [], { batchSize: 2 }))
    const got: number[] = []
    for await (const row of c) {
      got.push(row.id)
      if (got.length === 3) break
    }
    expect(got).toEqual([1, 2, 3])
    await c.end()

    // Pool.query(QueryStream) releases PoolClient automatically on close/end.
    const stream = pool.query(
      new QueryStream<{ id: number }>('SELECT id FROM t', [], { highWaterMark: 2 })
    )
    const streamed: number[] = []
    for await (const row of stream) {
      streamed.push(row.id)
    }
    expect(streamed).toEqual([1, 2, 3, 4, 5])
    await waitFor(() => pool.idleCount === 1)
    expect(pool.idleCount).toBe(1)

    // Early destroy releases pool client and leaves pool usable.
    await using early = pool.query(
      new QueryStream<{ id: number }>('SELECT id FROM t', [], { batchSize: 2 })
    )
    for await (const row of early) {
      expect(row.id).toBe(1)
      early.destroy()
      break
    }
    await waitFor(() => pool.idleCount === 1)
    expect(pool.idleCount).toBe(1)

    await pool.end()
    const failedCursor = pool.query(new Cursor('SELECT 1'))
    await expect(failedCursor.read(1)).rejects.toThrow()

    const failedStream = pool.query(new QueryStream('SELECT 1'))
    await expect(
      new Promise((resolve, reject) => {
        failedStream.on('error', reject)
        failedStream.on('close', resolve)
        failedStream.resume()
      })
    ).rejects.toThrow()
  })

  it('supports Cursor direct submit(CompatWireConnection) fallback and error recovery', async () => {
    const fields = [makeField('id', 23)]
    const { port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: ({ sql }) => {
        if (sql.includes('FAIL')) {
          return { error: { code: '42601', message: 'syntax error' } }
        }
        return {
          fields,
          rows: [['10'], ['20'], ['30']],
          command: 'SELECT 3',
        }
      },
    })

    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const fallbackCursor = new Cursor<{ id: number }>('SELECT id FROM nums')
    client.query({
      submit(wire: CompatWireConnection) {
        fallbackCursor.submit(wire)
      },
    })
    const cbRows = await new Promise<Array<{ id: number }>>((resolve, reject) => {
      fallbackCursor.read(2, (err, rows) => (err ? reject(err) : resolve(rows)))
    })
    expect(cbRows).toEqual([{ id: 10 }, { id: 20 }])
    expect(await fallbackCursor.read(2)).toEqual([{ id: 30 }])
    await new Promise<void>((resolve, reject) => {
      fallbackCursor.close((err) => (err ? reject(err) : resolve()))
    })

    const arrCursor = new Cursor<[number]>('SELECT $1::int AS id', [10], { rowMode: 'array' })
    client.query({
      submit(wire: CompatWireConnection) {
        arrCursor.submit(wire)
      },
    })
    expect(await arrCursor.read(2)).toEqual([[10], [20]])
    await arrCursor.close()

    const wireStream = new QueryStream<{ id: number }>('SELECT id FROM nums', [], {
      batchSize: 2,
      highWaterMark: 4,
    })
    client.query({
      submit(wire: CompatWireConnection) {
        wireStream.submit(wire)
      },
    })
    const wireRows: number[] = []
    for await (const row of wireStream) {
      wireRows.push(row.id)
    }
    expect(wireRows).toEqual([10, 20, 30])

    {
      await using disposed = client.query(
        new QueryStream<{ id: number }>('SELECT id FROM nums', [], { batchSize: 1 })
      )
      expect(disposed.destroyed).toBe(false)
    }

    const badWireCursor = new Cursor('SELECT FAIL')
    client.query({
      submit(wire: CompatWireConnection) {
        badWireCursor.submit(wire)
      },
    })
    await expect(badWireCursor.read(1)).rejects.toBeInstanceOf(DatabaseError)

    const badCursor = client.query(new Cursor('SELECT FAIL'))
    await expect(badCursor.read(1)).rejects.toBeInstanceOf(DatabaseError)

    const badStream = client.query(new QueryStream('SELECT FAIL'))
    await expect(
      (async () => {
        for await (const _row of badStream) {
          // consume
        }
      })()
    ).rejects.toBeInstanceOf(DatabaseError)

    await expect(client.query('SELECT 1')).resolves.toBeInstanceOf(Result)
  })

  it('sends OID 0 parameter hints for compat Cursor in text mode and inferred OIDs when binary: true', async () => {
    const fields = [makeField('ok', 25)]
    const { server, port } = await startServer({
      onDescribe: () => ({ fields, paramTypes: [23, 1009] }),
      onQuery: () => ({
        fields,
        rows: [['ok']],
        command: 'SELECT 1',
      }),
    })

    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const textCursor = new Cursor<{ ok: string }>('SELECT $1, $2', [5, ['a', 'b']])
    client.query({
      submit(wire: CompatWireConnection) {
        textCursor.submit(wire)
      },
    })
    await expect(textCursor.read(1)).resolves.toEqual([{ ok: 'ok' }])
    await textCursor.close()

    const parsesAfterText = server.messages.filter((m) => m.tag === 'P')
    expect(parsesAfterText).toHaveLength(1)
    expect(parsesAfterText[0]?.types).toEqual([])

    const binCursor = new Cursor<{ ok: string }>('SELECT $1, $2', [5, ['a', 'b']], {
      binary: true,
    })
    client.query({
      submit(wire: CompatWireConnection) {
        binCursor.submit(wire)
      },
    })
    await expect(binCursor.read(1)).resolves.toEqual([{ ok: 'ok' }])
    await binCursor.close()

    const parsesAfterBinary = server.messages.filter((m) => m.tag === 'P')
    expect(parsesAfterBinary).toHaveLength(2)
    expect(parsesAfterBinary[1]?.types).toEqual([])
  })

  it('propagates 57P01 and CONNECTION_CLOSED across reads in compat Cursor, wire Cursor, and QueryStream', async () => {
    const { port } = await startServer({
      onDescribe: () => ({ fields: [makeField('id', 23)] }),
      onQuery: () => ({
        fields: [makeField('id', 23)],
        rows: [['1'], ['2'], ['3'], ['4']],
        command: 'SELECT 4',
      }),
    })

    const sockets = new Set<net.Socket>()
    const proxy = net.createServer((downstream) => {
      const upstream = net.connect(port, '127.0.0.1')
      sockets.add(downstream)
      downstream.on('close', () => sockets.delete(downstream))
      downstream.pipe(upstream)
      upstream.pipe(downstream)
      downstream.on('error', () => upstream.destroy())
      upstream.on('error', () => downstream.destroy())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxy.address() as net.AddressInfo).port

    const buildFatal57P01 = () => {
      const body = Buffer.from(
        'SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0',
        'utf8'
      )
      const frame = Buffer.allocUnsafe(5 + body.byteLength)
      frame[0] = 0x45
      frame.writeInt32BE(4 + body.byteLength, 1)
      body.copy(frame, 5)
      return frame
    }

    try {
      // 1. compat Client + QueryStream killed between batches with FATAL 57P01 (socket closed)
      const client1 = new Client({ host: '127.0.0.1', port: proxyPort })
      clients.push(client1)
      client1.on('error', () => undefined)
      await client1.connect()
      const qs1 = client1.query(
        new QueryStream<{ id: number }>('SELECT id', [], { batchSize: 1, highWaterMark: 1 })
      )
      const qs1Err = new Promise<unknown>((resolve) => {
        qs1.once('error', resolve)
      })
      await new Promise<void>((resolve, reject) => {
        qs1.once('data', () => {
          qs1.pause()
          resolve()
        })
        qs1.once('error', reject)
      })
      const [s1] = Array.from(sockets)
      await new Promise<void>((resolve) => s1!.end(buildFatal57P01(), resolve))
      await new Promise((r) => setTimeout(r, 20))
      qs1.resume()
      const caughtQs1 = await qs1Err
      expect(caughtQs1).toBeInstanceOf(DatabaseError)
      expect((caughtQs1 as DatabaseError).code).toBe('57P01')

      // 2. compat Pool + QueryStream killed between batches with FATAL 57P01 while socket stays open briefly
      const pool = new Pool({ host: '127.0.0.1', port: proxyPort, max: 1 })
      pools.push(pool)
      const qs2 = pool.query(
        new QueryStream<{ id: number }>('SELECT id', [], { batchSize: 1, highWaterMark: 1 })
      )
      const qs2Err = new Promise<unknown>((resolve) => {
        qs2.once('error', resolve)
      })
      await new Promise<void>((resolve, reject) => {
        qs2.once('data', () => {
          qs2.pause()
          resolve()
        })
        qs2.once('error', reject)
      })
      const [s2] = Array.from(sockets)
      await new Promise<void>((resolve) => s2!.write(buildFatal57P01(), () => resolve()))
      await new Promise((r) => setTimeout(r, 15))
      qs2.resume()
      const caughtQs2 = await qs2Err
      expect(caughtQs2).toBeInstanceOf(DatabaseError)
      expect((caughtQs2 as DatabaseError).code).toBe('57P01')
      for (const s of sockets) s.destroy()

      // 3. Direct wireConn Cursor abrupt TCP drop between reads -> CONNECTION_CLOSED
      const client3 = new Client({ host: '127.0.0.1', port: proxyPort })
      clients.push(client3)
      client3.on('error', () => undefined)
      await client3.connect()
      const wireCur = new Cursor<{ id: number }>('SELECT id', [], { batchSize: 1 })
      client3.query({
        submit(wire: CompatWireConnection) {
          wireCur.submit(wire)
        },
      })
      expect(await wireCur.read(1)).toEqual([{ id: 1 }])
      const [s3] = Array.from(sockets)
      s3!.resetAndDestroy()
      await new Promise((r) => setTimeout(r, 20))
      await expect(wireCur.read(1)).rejects.toMatchObject({ code: 'CONNECTION_FAILED' })
      await wireCur.close()
    } finally {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })
})
