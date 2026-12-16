import * as net from 'node:net'
import type { FieldDescription } from '@pg-neo/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Cursor } from '../src/cursor.js'
import {
  Connection,
  type ConnectionConfig,
  ConnectionError,
  DatabaseError,
  escapeIdentifier,
  escapeLiteral,
  Pool,
  QueryAbortedError,
} from '../src/index.js'
import { QueryStream } from '../src/stream.js'
import { FakePgServer } from './helpers/fake-pg-server.js'

function makeField(
  name: string,
  dataTypeID = 25,
  format: 0 | 1 = 0,
  columnID = 1
): FieldDescription {
  return {
    name,
    tableID: 0,
    columnID,
    dataTypeID,
    dataTypeSize: dataTypeID === 23 ? 4 : -1,
    dataTypeModifier: -1,
    format,
  }
}

function int4Bytes(value: number): Uint8Array {
  const buf = new Uint8Array(4)
  new DataView(buf.buffer).setInt32(0, value, false)
  return buf
}

describe('escape helpers & native Cursor / QueryStream / Connection extras', () => {
  const servers: FakePgServer[] = []
  const connections: Connection[] = []
  const pools: Pool[] = []

  async function startServer(
    options?: ConstructorParameters<typeof FakePgServer>[0]
  ): Promise<{ server: FakePgServer; port: number }> {
    const server = new FakePgServer(options)
    servers.push(server)
    const port = await server.start()
    return { server, port }
  }

  async function openConnection(port: number, extra: ConnectionConfig = {}): Promise<Connection> {
    const conn = await Connection.connect({ host: '127.0.0.1', port, ...extra })
    connections.push(conn)
    return conn
  }

  afterEach(async () => {
    while (pools.length > 0) {
      await pools.pop()?.end()
    }
    while (connections.length > 0) {
      await connections.pop()?.close()
    }
    while (servers.length > 0) {
      await servers.pop()?.close()
    }
  })

  it('escapes PostgreSQL identifiers and literals accurately', () => {
    expect(escapeIdentifier('users')).toBe('"users"')
    expect(escapeIdentifier('my "table"')).toBe('"my ""table"""')
    expect(escapeLiteral("hello 'world'")).toBe("'hello ''world'''")
    expect(escapeLiteral("C:\\temp\\a'b")).toBe(" E'C:\\\\temp\\\\a''b'")
  })

  it('reads rows in batches via Connection.cursor without premature Sync', async () => {
    const fields = [makeField('id', 23), makeField('name', 25)]
    const allRows = [
      ['1', 'a'],
      ['2', 'b'],
      ['3', 'c'],
      ['4', 'd'],
      ['5', 'e'],
    ]

    const { server, port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows: allRows,
        command: 'SELECT 5',
      }),
    })

    const conn = await openConnection(port)
    const cursor = conn.cursor<{ id: number; name: string }>(
      'SELECT id, name FROM items WHERE active = $1',
      [true]
    )

    expect(cursor.closed).toBe(false)
    expect(cursor.exhausted).toBe(false)

    const b1 = await cursor.read(2)
    expect(b1).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ])
    expect(cursor.fields?.map((f) => f.name)).toEqual(['id', 'name'])
    expect(cursor.exhausted).toBe(false)

    // Ensure no Sync occurred between first Execute+Flush and second Execute+Flush.
    const tagsBeforeSecond = server.messages.map((m) => m.tag)
    expect(tagsBeforeSecond).not.toContain('S')

    const b2 = await cursor.read(2)
    expect(b2).toEqual([
      { id: 3, name: 'c' },
      { id: 4, name: 'd' },
    ])

    const b3 = await cursor.read(2)
    expect(b3).toEqual([{ id: 5, name: 'e' }])
    expect(cursor.exhausted).toBe(true)

    // Reading after exhaustion returns [] without wire traffic.
    expect(await cursor.read(2)).toEqual([])

    await cursor.close()
    expect(cursor.closed).toBe(true)

    const execTags = server.messages.filter((m) => m.tag === 'E')
    expect(execTags.map((m) => m.maxRows)).toEqual([2, 2, 2])
    expect(server.messages.at(-1)?.tag).toBe('S')
  })

  it('supports AsyncIterable and Symbol.asyncDispose with early close', async () => {
    const fields = [makeField('n', 23)]
    const { server, port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows: [['10'], ['20'], ['30'], ['40']],
        command: 'SELECT 4',
      }),
    })

    const conn = await openConnection(port)
    const collected: number[] = []
    {
      await using cursor = conn.cursor<{ n: number }>('SELECT n FROM nums', [], {
        batchSize: 2,
      })
      for await (const row of cursor) {
        collected.push(row.n)
        if (collected.length === 2) {
          break
        }
      }
      expect(collected).toEqual([10, 20])
    }

    // Should still allow normal queries afterwards (Close('P') + Sync cleaned up).
    const closeMsgs = server.messages.filter((m) => m.tag === 'C')
    expect(closeMsgs.length).toBeGreaterThanOrEqual(1)
    const after = await conn.query('SELECT 99 AS ok')
    expect(after.rows.length).toBe(4)
  })

  it('handles cursor rowMode array, binary mode, prepared cache reuse, and Close(S) eviction', async () => {
    const fields = [makeField('id', 23, 1)]
    const { server, port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows: [[int4Bytes(7)], [null], [int4Bytes(8)]],
        command: 'SELECT 3',
      }),
    })

    const conn = await openConnection(port, { prepare: { max: 1 } })
    const c1 = conn.cursor<[number | null]>('SELECT 1', [], {
      rowMode: 'array',
      binaryMode: true,
      prepare: true,
    })
    expect(await c1.read(5)).toEqual([[7], [null], [8]])
    await c1.close()

    const c2 = conn.cursor<[number | null]>('SELECT 1', [], {
      rowMode: 'array',
      binaryMode: true,
      prepare: true,
    })
    expect(await c2.read(5)).toEqual([[7], [null], [8]])
    await c2.close()

    // Second statement triggers LRU eviction of the first prepared statement.
    const c3 = conn.cursor<[number | null]>('SELECT 2', [], {
      rowMode: 'array',
      binaryMode: true,
      prepare: true,
    })
    expect(await c3.read(5)).toEqual([[7], [null], [8]])
    await c3.close()

    const parseMsgs = server.messages.filter((m) => m.tag === 'P')
    expect(parseMsgs.length).toBe(2)
    expect(server.messages.some((m) => m.tag === 'C' && m.name?.startsWith('_pgn_'))).toBe(true)

    const objNull = conn.cursor<{ id: number | null }>('SELECT 3', [], { binaryMode: true })
    expect(await objNull.read(5)).toEqual([{ id: 7 }, { id: null }, { id: 8 }])
    await objNull.close()

    // Explicit binary: false + rowMode array + empty close()
    const { port: textPort } = await startServer({
      onDescribe: () => ({ fields: [makeField('id', 23, 0)] }),
      onQuery: () => ({
        fields: [makeField('id', 23, 0)],
        rows: [[null], ['9']],
        command: 'SELECT 2',
      }),
    })
    const textConn = await openConnection(textPort)
    const textObj = textConn.cursor<{ id: number | null }>('SELECT id', [], { binaryMode: false })
    expect(await textObj.read(5)).toEqual([{ id: null }, { id: 9 }])
    await textObj.close()
  })

  it('recovers cleanly on DatabaseError, concurrent read guard, and AbortSignal', async () => {
    const fields = [makeField('id', 23)]
    const { port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: ({ sql }) => {
        if (sql.includes('BAD')) {
          return { error: { code: '42P01', message: 'missing table' } }
        }
        return {
          fields,
          rows: [['1'], ['2']],
          command: 'SELECT 2',
        }
      },
    })

    const conn = await openConnection(port)
    const badCursor = conn.cursor('SELECT * FROM BAD')
    await expect(badCursor.read(1)).rejects.toBeInstanceOf(DatabaseError)
    expect(badCursor.closed).toBe(true)

    const goodCursor = conn.cursor<{ id: number | null }>('SELECT id FROM good')
    expect(await goodCursor.read(0)).toEqual([])
    await expect(goodCursor.read(-1)).rejects.toBeInstanceOf(RangeError)

    const p1 = goodCursor.read(1)
    p1.catch(() => undefined)
    await expect(goodCursor.read(1)).rejects.toThrow(/another operation is in progress/i)
    expect(await p1).toEqual([{ id: 1 }])
    expect(goodCursor.fields?.[0]?.name).toBe('id')
    await Promise.all([goodCursor.close(), goodCursor.close()])

    // Abort while suspended triggers Close('P') + Sync cleanly.
    const liveCtrl = new AbortController()
    const suspendedCursor = conn.cursor<{ id: number }>('SELECT id FROM good', [], {
      signal: liveCtrl.signal,
    })
    expect(await suspendedCursor.read(1)).toEqual([{ id: 1 }])
    liveCtrl.abort(new Error('cancel suspended'))
    await expect(suspendedCursor.read(1)).rejects.toBeInstanceOf(QueryAbortedError)

    const controller = new AbortController()
    controller.abort(new Error('stop'))
    const abortedCursor = conn.cursor('SELECT id FROM good', [], { signal: controller.signal })
    await expect(abortedCursor.read(1)).rejects.toBeInstanceOf(QueryAbortedError)
    expect(abortedCursor.closed).toBe(true)

    const { port: emptyPort } = await startServer({
      onDescribe: () => ({ fields: [] }),
      onQuery: () => ({ fields: [], rows: [], command: 'INSERT 0 0' }),
    })
    const emptyConn = await openConnection(emptyPort)
    const noDataCursor = emptyConn.cursor('INSERT INTO t DEFAULT VALUES')
    expect(await noDataCursor.read(1)).toEqual([])
    expect(noDataCursor.exhausted).toBe(true)
    await noDataCursor.close()
  })

  it('streams rows via QueryStream with backpressure and early destroy cleanup', async () => {
    const fields = [makeField('id', 23)]
    const rows = Array.from({ length: 12 }, (_, idx) => [String(idx + 1)])
    const { server, port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows,
        command: 'SELECT 12',
      }),
    })

    const pool = new Pool({ host: '127.0.0.1', port, max: 1 })
    pools.push(pool)

    const pc = await pool.connect()
    try {
      const stream = pc.stream<{ id: number }>('SELECT id FROM series', [], {
        highWaterMark: 3,
        batchSize: 3,
      })
      expect(stream).toBeInstanceOf(QueryStream)

      const got: number[] = []
      for await (const row of stream) {
        got.push(row.id)
      }
      expect(got).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
      expect(stream.fields?.map((f) => f.name)).toEqual(['id'])
    } finally {
      pc.release()
    }

    // Early destroy closes portal and leaves pool connection reusable.
    const pc2 = await pool.connect()
    try {
      await using earlyStream = pc2.stream<{ id: number }>('SELECT id FROM series', [], {
        highWaterMark: 2,
      })
      for await (const row of earlyStream) {
        expect(row.id).toBe(1)
        earlyStream.destroy()
        break
      }
      await expect(pc2.query('SELECT 1')).resolves.toBeDefined()
    } finally {
      pc2.release()
    }

    expect(server.messages.filter((m) => m.tag === 'E').length).toBeGreaterThanOrEqual(4)
  })

  it('propagates QueryStream query errors and supports multi-statement simple queries + cancel/ref/unref', async () => {
    const { server, port } = await startServer({
      onDescribe: () => ({ fields: [makeField('ok', 23)] }),
      onQuery: ({ sql }) => {
        if (sql.includes(';')) {
          return [
            { fields: [makeField('a', 23)], rows: [['1']], command: 'INSERT 42 1' },
            { fields: [makeField('b', 25)], rows: [['hi']], command: 'SELECT 1' },
          ]
        }
        if (sql.includes('FAIL')) {
          return { error: { code: 'XX000', message: 'stream failed' } }
        }
        return {
          fields: [makeField('ok', 23)],
          rows: [['1']],
          command: 'SELECT 1',
          delayMs: sql.includes('SLOW') ? 200 : 0,
        }
      },
    })

    const conn = await openConnection(port)
    conn.unref()
    conn.ref()

    const results: Array<{ command: string; oid?: number | null | undefined; rows: unknown[] }> = []
    const last = await conn.query({
      text: 'INSERT INTO t VALUES (1); SELECT b FROM t',
      onSimpleResult: (res) => {
        results.push({ command: res.command, oid: res.oid, rows: res.rows })
      },
    })
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ command: 'INSERT', oid: 42, rows: [{ a: 1 }] })
    expect(results[1]).toMatchObject({ command: 'SELECT', rows: [{ b: 'hi' }] })
    expect(last.command).toBe('SELECT')

    const pool = new Pool({ host: '127.0.0.1', port, max: 1 })
    pools.push(pool)
    const poolCursor = await pool.connect()
    try {
      const directCursor = new Cursor(poolCursor.connection, 'SELECT 1')
      expect(await directCursor.read(1)).toEqual([{ ok: 1 }])
      await directCursor.close()
    } finally {
      poolCursor.release()
    }

    const badStream = conn.stream('SELECT * FROM FAIL')
    await expect(
      (async () => {
        for await (const _row of badStream) {
          // consume
        }
      })()
    ).rejects.toBeInstanceOf(DatabaseError)

    {
      await using disposedStream = conn.stream<{ ok: number }>('SELECT ok', [], {
        batchSize: 1,
        highWaterMark: 2,
      })
      expect(disposedStream.destroyed).toBe(false)
    }

    const slowQuery = conn.query('SELECT SLOW')
    await new Promise((r) => setTimeout(r, 15))
    const [, slowResult] = await Promise.allSettled([conn.cancel(), slowQuery])
    expect(slowResult.status).toBe('rejected')
    if (slowResult.status === 'rejected') {
      expect(slowResult.reason).toBeInstanceOf(DatabaseError)
    }
    expect(server.cancelRequests.length).toBeGreaterThanOrEqual(1)

    // Mid-read transport drop triggers Cursor.handleTransportError cleanly.
    const { server: dropServer, port: dropPort } = await startServer({
      onDescribe: () => ({ fields: [makeField('ok', 23)] }),
      onQuery: () => ({
        fields: [makeField('ok', 23)],
        rows: [['1']],
        command: 'SELECT 1',
        delayMs: 120,
      }),
    })
    const dropConn = await openConnection(dropPort)
    const dropCursor = dropConn.cursor('SELECT 1')
    const dropRead = dropCursor.read(1)
    await new Promise((r) => setTimeout(r, 15))
    await dropServer.close()
    await expect(dropRead).rejects.toThrow()
    await dropCursor.close()
  })

  it('keeps Connection healthy after cursor AbortSignal (active & queued) and avoids __proto__ pollution', async () => {
    const { port } = await startServer({
      onDescribe: (sql) => {
        if (sql.includes('PROTO_COL')) {
          return { fields: [makeField('__proto__', 25)] }
        }
        return { fields: [makeField('ok', 23)] }
      },
      onQuery: ({ sql }) => {
        if (sql.includes('SLOW_CURSOR')) {
          return {
            fields: [makeField('ok', 23)],
            rows: [['1']],
            command: 'SELECT 1',
            delayMs: 150,
          }
        }
        if (sql.includes('SLOW_FIRST')) {
          return {
            fields: [makeField('ok', 23)],
            rows: [['1']],
            command: 'SELECT 1',
            delayMs: 120,
          }
        }
        if (sql.includes('PROTO_COL')) {
          return {
            fields: [makeField('__proto__', 25)],
            rows: [['safe']],
            command: 'SELECT 1',
          }
        }
        return { fields: [makeField('ok', 23)], rows: [['42']], command: 'SELECT 1' }
      },
    })

    const conn = await openConnection(port, { sslmode: 'disable' })

    // 1. Active cursor aborted mid-read via AbortSignal
    const acActive = new AbortController()
    const activeCursor = conn.cursor('SELECT SLOW_CURSOR', [], { signal: acActive.signal })
    const activeRead = activeCursor.read(1)
    const activeTimer = setTimeout(() => acActive.abort(), 30)
    try {
      await expect(activeRead).rejects.toBeInstanceOf(QueryAbortedError)
    } finally {
      clearTimeout(activeTimer)
    }
    await vi.waitFor(() => expect(conn.state).toBe('ready'))
    expect((await conn.query('SELECT 42 AS ok')).rows).toEqual([{ ok: 42 }])

    // 2. Queued cursor aborted while another query is in flight
    const firstQuery = conn.query('SELECT SLOW_FIRST')
    const acQueued = new AbortController()
    const queuedCursor = conn.cursor('SELECT QUEUED', [], { signal: acQueued.signal })
    const queuedRead = queuedCursor.read(1)
    const queuedTimer = setTimeout(() => acQueued.abort(), 20)
    try {
      await expect(queuedRead).rejects.toBeInstanceOf(QueryAbortedError)
    } finally {
      clearTimeout(queuedTimer)
    }
    await expect(firstQuery).resolves.toMatchObject({ rows: [{ ok: 1 }] })
    expect(conn.state).toBe('ready')
    expect((await conn.query('SELECT 2 AS ok')).rows).toEqual([{ ok: 42 }])

    // 3. Cursor with __proto__ column assigns an own data property without prototype mutation
    const protoCursor = conn.cursor('SELECT PROTO_COL')
    const protoRows = await protoCursor.read(1)
    await protoCursor.close()
    const row = protoRows[0] as Record<string, unknown>
    expect(Object.hasOwn(row, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(row, '__proto__')?.value).toBe('safe')
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
  })

  it('sends OID 0 parameter hints for cursors in text mode and inferred OIDs in binaryMode', async () => {
    const { server, port } = await startServer({
      onDescribe: () => ({ fields: [makeField('ok', 25)], paramTypes: [23, 1009] }),
      onQuery: () => ({
        fields: [makeField('ok', 25)],
        rows: [['ok']],
        command: 'SELECT 1',
      }),
    })

    const textConn = await openConnection(port)
    const textCursor = textConn.cursor('SELECT $1, $2', [5, ['a', 'b']])
    await expect(textCursor.read(1)).resolves.toEqual([{ ok: 'ok' }])
    await textCursor.close()

    const textParses = server.messages.filter((m) => m.tag === 'P')
    expect(textParses).toHaveLength(1)
    expect(textParses[0]?.types).toEqual([])

    const binConn = await openConnection(port, { binaryMode: true })
    const binCursor = binConn.cursor('SELECT $1, $2', [5, ['a', 'b']])
    await expect(binCursor.read(1)).resolves.toEqual([{ ok: 'ok' }])
    await binCursor.close()

    const binParses = server.messages.filter((m) => m.tag === 'P')
    expect(binParses).toHaveLength(2)
    expect(binParses[1]?.types).toEqual([])
  })

  it('preserves 57P01 and CONNECTION_CLOSED errors between cursor/stream reads instead of returning [] or phase closing', async () => {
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
      frame[0] = 0x45 // 'E'
      frame.writeInt32BE(4 + body.byteLength, 1)
      body.copy(frame, 5)
      return frame
    }

    try {
      // 1. FATAL 57P01 + socket FIN between reads -> next read() rejects with 57P01 (not [])
      const c1 = await openConnection(proxyPort, { sslmode: 'disable' })
      const cur1 = c1.cursor<{ id: number }>('SELECT id', [], { batchSize: 1 })
      expect(await cur1.read(1)).toEqual([{ id: 1 }])
      const [sock1] = Array.from(sockets)
      await new Promise<void>((resolve) => sock1!.end(buildFatal57P01(), resolve))
      await expect(cur1.read(1)).rejects.toSatisfy(
        (err: unknown) => err instanceof DatabaseError && err.code === '57P01'
      )
      await cur1.close()

      // 2. FATAL 57P01 while socket still open -> immediate read() & for-await reject with 57P01 (not 'closing')
      const c2 = await openConnection(proxyPort, { sslmode: 'disable' })
      const cur2 = c2.cursor<{ id: number }>('SELECT id', [], { batchSize: 1 })
      const seen2: number[] = []
      await expect(
        (async () => {
          for await (const row of cur2) {
            seen2.push(row.id)
            const [sock2] = Array.from(sockets)
            await new Promise<void>((resolve) => sock2!.write(buildFatal57P01(), () => resolve()))
            await new Promise((r) => setTimeout(r, 15))
          }
        })()
      ).rejects.toSatisfy((err: unknown) => err instanceof DatabaseError && err.code === '57P01')
      expect(seen2).toEqual([1])
      await c2.close()

      // 3. Abrupt TCP reset between reads (no ErrorResponse) -> stream & cursor reject with CONNECTION_CLOSED
      const c3 = await openConnection(proxyPort, { sslmode: 'disable' })
      const stream3 = c3.stream<{ id: number }>('SELECT id', [], { batchSize: 1, highWaterMark: 1 })
      const errPromise = new Promise<unknown>((resolve) => {
        stream3.once('error', resolve)
      })
      const firstBatch = await new Promise<{ id: number }[]>((resolve, reject) => {
        const out: { id: number }[] = []
        stream3.once('data', (chunk: { id: number }) => {
          stream3.pause()
          out.push(chunk)
          resolve(out)
        })
        stream3.once('error', reject)
      })
      expect(firstBatch).toEqual([{ id: 1 }])
      const [sock3] = Array.from(sockets)
      sock3!.resetAndDestroy()
      await new Promise((r) => setTimeout(r, 20))
      stream3.resume()
      const streamErr = await errPromise
      expect(streamErr).toBeInstanceOf(ConnectionError)
      expect((streamErr as ConnectionError).code).toBe('CONNECTION_FAILED')
    } finally {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })

  it('respects Cursor binaryMode independently when sharing preparedCache with Connection.query', async () => {
    const observedResultFormats: number[][] = []
    const fields = [makeField('n', 23, 0, 1)]
    const { port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: ({ resultFormats }) => {
        observedResultFormats.push([...resultFormats])
        const isBinary = resultFormats[0] === 1
        return {
          fields,
          rows: [[isBinary ? Buffer.from([0, 0, 0, 77]) : '77']],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection(port, { binaryMode: false })
    // Populate cache via Connection.query in text mode
    await expect(conn.query<{ n: number }>('SELECT SHARED_CURSOR_CACHE')).resolves.toMatchObject({
      rows: [{ n: 77 }],
    })
    // Cursor with binaryMode: true reuses prepared statement but requests binary format
    const curBin = conn.cursor<{ n: number }>('SELECT SHARED_CURSOR_CACHE', [], {
      binaryMode: true,
    })
    await expect(curBin.read(1)).resolves.toEqual([{ n: 77 }])
    await curBin.close()

    expect(observedResultFormats).toEqual([[0], [1]])
  })

  it('recovers cleanly without wedging connection when cursor binary param encoding throws on cold or warm cache', async () => {
    const fields = [makeField('v', 20, 0, 1)]
    const { port } = await startServer({
      onDescribe: (sql) => ({
        fields,
        paramTypes: sql.includes('$1') ? [20] : [],
      }),
      onQuery: ({ resultFormats }) => ({
        fields,
        rows: [[resultFormats[0] === 1 ? Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]) : '1']],
        command: 'SELECT 1',
      }),
    })

    const conn = await openConnection(port, { binaryMode: true })

    // 1. Cold cache: Describe(S) returns int8 param OID, then encodeInt8Binary('0x10') throws SyntaxError
    const coldCur = conn.cursor('SELECT $1::int8 AS v', ['0x10'])
    await expect(coldCur.read(1)).rejects.toThrow(SyntaxError)
    await expect(coldCur.close()).resolves.toBeUndefined()
    await expect(conn.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })

    // 2. Warm cache: cached int8 param OID, encodeInt8Binary('0x10') throws synchronously in handleStart
    await expect(conn.query('SELECT $1::int8 AS v', ['1'])).resolves.toMatchObject({
      command: 'SELECT',
    })
    const warmCur = conn.cursor('SELECT $1::int8 AS v', ['0x10'])
    await expect(warmCur.read(1)).rejects.toThrow(SyntaxError)
    await expect(warmCur.close()).resolves.toBeUndefined()
    await expect(conn.query('SELECT 1')).resolves.toMatchObject({ command: 'SELECT' })
  })
})
