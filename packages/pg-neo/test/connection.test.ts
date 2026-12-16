import net from 'node:net'
import { BackendTag, type FieldDescription, FrontendTag } from '@pg-neo/protocol'
import { createTypeRegistry, OID } from '@pg-neo/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AuthenticationError,
  BudgetExceededError,
  Connection,
  ConnectionError,
  DatabaseError,
  ProtocolError,
  QueryAbortedError,
} from '../src/index.js'
import {
  encodeErrorResponse,
  FakePgServer,
  makeEmptyPacket,
  makePacket,
} from './helpers/fake-pg-server.js'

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

describe('Connection (integration with FakePgServer)', () => {
  const servers: FakePgServer[] = []
  const connections: Connection[] = []

  async function startServer(
    options?: ConstructorParameters<typeof FakePgServer>[0]
  ): Promise<{ server: FakePgServer; port: number }> {
    const server = new FakePgServer(options)
    servers.push(server)
    const port = await server.start()
    return { server, port }
  }

  async function openConnection(
    ...args: Parameters<typeof Connection.connect>
  ): Promise<Connection> {
    const conn = await Connection.connect(...args)
    connections.push(conn)
    return conn
  }

  afterEach(async () => {
    while (connections.length > 0) {
      const conn = connections.pop()
      if (conn) {
        await conn.close()
      }
    }
    while (servers.length > 0) {
      const server = servers.pop()
      if (server) {
        await server.close()
      }
    }
  })

  it.each(['trust', 'cleartext', 'md5', 'scram-sha-256'] as const)(
    'authenticates using %s',
    async (authMode) => {
      const { server, port } = await startServer({
        authMode,
        password: 'secret-password',
        onDescribe: () => ({
          fields: [makeField('ok', 23)],
        }),
        onQuery: () => ({
          fields: [makeField('ok', 23)],
          rows: [['1']],
          command: 'SELECT 1',
        }),
      })

      const conn = await openConnection({
        host: '127.0.0.1',
        port,
        user: 'alice',
        database: 'mydb',
        password: 'secret-password',
        sslmode: 'disable',
      })

      const res = await conn.query<{ ok: number }>('SELECT 1 AS ok')
      expect(res.rows).toEqual([{ ok: 1 }])
      expect(conn.processId).toBe(server.processId)
      expect(conn.txStatus).toBe('I')
      expect(conn.state).toBe('ready')
    }
  )

  it('rejects wrong password with AuthenticationError', async () => {
    const { port } = await startServer({
      authMode: 'scram-sha-256',
      password: 'correct-password',
    })

    await expect(
      openConnection({
        host: '127.0.0.1',
        port,
        user: 'alice',
        database: 'mydb',
        password: 'wrong-password',
        sslmode: 'disable',
      })
    ).rejects.toBeInstanceOf(AuthenticationError)
  })

  it('handles Protocol 3.2 -> 3.0 NegotiateProtocolVersion and ParameterStatus', async () => {
    const observedParams: Record<string, string> = {}
    const { port } = await startServer({
      authMode: 'trust',
      negotiateTo30: true,
      parameters: {
        server_version: '17.2',
        TimeZone: 'UTC',
      },
    })

    const conn = await openConnection(
      {
        host: '127.0.0.1',
        port,
        user: 'alice',
        database: 'mydb',
        protocolVersion: '3.2',
        sslmode: 'disable',
      },
      {
        onParameterStatus: (name, value) => {
          observedParams[name] = value
        },
      }
    )

    expect(conn.negotiatedMinorVersion).toBe(0)
    expect(conn.parameters.get('server_version')).toBe('17.2')
    expect(observedParams.TimeZone).toBe('UTC')
  })

  it('fails over across multiple hosts and enforces target_session_attrs=read-write', async () => {
    const standby = await startServer({
      authMode: 'trust',
      parameters: { in_hot_standby: 'on' },
    })
    const primary = await startServer({
      authMode: 'trust',
      parameters: { in_hot_standby: 'off' },
      onDescribe: () => ({
        fields: [makeField('role', 25)],
      }),
      onQuery: () => ({
        fields: [makeField('role', 25)],
        rows: [['primary']],
      }),
    })

    const conn = await openConnection(
      `postgres://alice@127.0.0.1:${standby.port},127.0.0.1:${primary.port}/mydb?sslmode=disable&target_session_attrs=read-write`
    )

    expect(conn.activeEndpoint?.port).toBe(primary.port)
    const res = await conn.query<{ role: string }>('SELECT role')
    expect(res.rows).toEqual([{ role: 'primary' }])
  })

  it('throws ConnectionError(ALL_HOSTS_FAILED) when no host matches target_session_attrs', async () => {
    const standby1 = await startServer({
      authMode: 'trust',
      parameters: { in_hot_standby: 'on' },
    })
    const standby2 = await startServer({
      authMode: 'trust',
      parameters: { in_hot_standby: 'on' },
    })

    let captured: unknown
    try {
      await openConnection(
        `postgres://alice@127.0.0.1:${standby1.port},127.0.0.1:${standby2.port}/mydb?sslmode=disable&target_session_attrs=read-write`
      )
    } catch (err) {
      captured = err
    }

    expect(captured).toBeInstanceOf(ConnectionError)
    expect((captured as ConnectionError).code).toBe('ALL_HOSTS_FAILED')
    expect((captured as ConnectionError).errors).toHaveLength(2)
  })

  it('uses Simple Query for prepare:false or multi-statement SQL and Extended Query otherwise', async () => {
    const { server, port } = await startServer({
      authMode: 'trust',
      onQuery: (ctx) => ({
        fields: [makeField('echo', 25)],
        rows: [[ctx.sql]],
        command: 'SELECT 1',
      }),
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })

    const multi = await conn.query('SELECT 1; SELECT 2')
    expect(multi.rows).toEqual([{ echo: 'SELECT 1; SELECT 2' }])

    const explicitSimple = await conn.query({ text: 'SELECT 3', prepare: false })
    expect(explicitSimple.rows).toEqual([{ echo: 'SELECT 3' }])

    const qMessages = server.messages.filter((m) => m.tag === 'Q')
    expect(qMessages).toHaveLength(2)
  })

  it('auto-prepares queries with LRU reuse and evicts oldest statement via Close', async () => {
    const { server, port } = await startServer({
      authMode: 'trust',
      onQuery: (ctx) => ({
        fields: [makeField('val', 23)],
        rows: [[new TextDecoder().decode(ctx.params[0] ?? new Uint8Array())]],
        command: 'SELECT 1',
      }),
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
      prepare: { max: 2 },
    })

    await conn.query('SELECT $1::int4 AS a', [1])
    await conn.query('SELECT $1::int4 AS a', [2])
    expect(conn.preparedStatementCount).toBe(1)
    expect(server.messages.filter((m) => m.tag === 'P')).toHaveLength(1)

    await conn.query('SELECT $1::int4 AS b', [3])
    await conn.query('SELECT $1::int4 AS c', [4])
    expect(conn.preparedStatementCount).toBe(2)

    const closeMessages = server.messages.filter((m) => m.tag === 'C')
    expect(closeMessages.length).toBeGreaterThanOrEqual(1)
  })

  it('supports binary:true describe-first with mixed known/unknown OIDs, rowMode:array, onRow, and __proto__ column safety', async () => {
    const { port } = await startServer({
      authMode: 'trust',
      onDescribe: () => ({
        paramTypes: [23, 25],
        fields: [
          makeField('id', 23, 0, 1),
          makeField('custom', 99999, 0, 2),
          makeField('__proto__', 25, 0, 3),
        ],
      }),
      onQuery: (ctx) => {
        expect(ctx.paramFormats).toEqual([1, 1])
        expect(ctx.resultFormats).toEqual([1, 0, 1])
        return {
          fields: [
            makeField('id', 23, 1, 1),
            makeField('custom', 99999, 0, 2),
            makeField('__proto__', 25, 1, 3),
          ],
          rows: [
            [
              int4Bytes(42),
              new TextEncoder().encode('raw-custom'),
              new TextEncoder().encode('safe-val'),
            ],
          ],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })

    const streamed: Array<{ id: number; custom: string; __proto__: string }> = []
    const objRes = await conn.query<{ id: number; custom: string; __proto__: string }>({
      text: 'SELECT id, custom, "__proto__" FROM items WHERE id = $1 AND tag = $2',
      values: [42, 'x'],
      binary: true,
      onRow: (row) => streamed.push(row),
    })

    expect(objRes.rows).toEqual([])
    expect(streamed).toHaveLength(1)
    const row0 = streamed[0]
    expect(row0).toBeDefined()
    expect(row0?.id).toBe(42)
    expect(row0?.custom).toBe('raw-custom')
    expect(row0 ? Object.getOwnPropertyDescriptor(row0, '__proto__')?.value : undefined).toBe(
      'safe-val'
    )
    expect(row0 ? Object.hasOwn(row0, '__proto__') : false).toBe(true)

    const arrRes = await conn.query<[number, string, string]>({
      text: 'SELECT id, custom, "__proto__" FROM items WHERE id = $1 AND tag = $2',
      values: [42, 'x'],
      binary: true,
      rowMode: 'array',
    })
    expect(arrRes.rows).toEqual([[42, 'raw-custom', 'safe-val']])
  })

  it('transparently invalidates and retries on 0A000 cached plan error', async () => {
    let attempt = 0
    const { port } = await startServer({
      authMode: 'trust',
      onDescribe: () => ({
        fields: [makeField('n', 23)],
      }),
      onQuery: () => {
        attempt += 1
        if (attempt === 2) {
          return {
            error: {
              code: '0A000',
              message: 'cached plan must not change result type',
            },
          }
        }
        return {
          fields: [makeField('n', 23)],
          rows: [[String(attempt)]],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })

    await conn.query('SELECT $1::int4', [1])
    const retried = await conn.query<{ n: number }>('SELECT $1::int4', [2])
    expect(retried.rows).toEqual([{ n: 3 }])
    expect(conn.isAutoPrepareDisabled).toBe(false)
  })

  it('disables auto-prepare and retries unnamed on PgBouncer 26000 error', async () => {
    let calls = 0
    const { port } = await startServer({
      authMode: 'trust',
      onQuery: (ctx) => {
        calls += 1
        if (ctx.statementName && ctx.statementName.length > 0) {
          return {
            error: {
              code: '26000',
              message: 'prepared statement "pgn_1" does not exist',
            },
          }
        }
        return {
          fields: [makeField('ok', 23)],
          rows: [['7']],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })

    const res = await conn.query<{ ok: number }>('SELECT 7 AS ok')
    expect(res.rows).toEqual([{ ok: 7 }])
    expect(conn.isAutoPrepareDisabled).toBe(true)
    expect(calls).toBe(2)

    const followUp = await conn.query<{ ok: number }>('SELECT 7 AS ok')
    expect(followUp.rows).toEqual([{ ok: 7 }])
    expect(calls).toBe(3)
  })

  it('supports coalesced pipeline() with continueOnError true and false', async () => {
    const { port } = await startServer({
      authMode: 'trust',
      onDescribe: (sql) => (sql.includes('FAIL') ? {} : { fields: [makeField('sql', 25)] }),
      onQuery: (ctx) => {
        if (ctx.sql.includes('FAIL')) {
          return { error: { code: '42601', message: 'syntax error in pipeline' } }
        }
        return {
          fields: [makeField('sql', 25)],
          rows: [[ctx.sql]],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })

    await expect(conn.pipeline(['SELECT 1', 'SELECT FAIL', 'SELECT 2'])).rejects.toBeInstanceOf(
      DatabaseError
    )

    const partial = await conn.pipeline(['SELECT 1', 'SELECT FAIL', 'SELECT 3'], {
      continueOnError: true,
    })
    expect(partial).toHaveLength(3)
    expect(partial[0]?.rows).toEqual([{ sql: 'SELECT 1' }])
    expect(partial[1]?.error).toBeInstanceOf(DatabaseError)
    expect(partial[2]?.rows).toEqual([{ sql: 'SELECT 3' }])

    const after = await conn.query<{ sql: string }>('SELECT 4')
    expect(after.rows).toEqual([{ sql: 'SELECT 4' }])
  })

  it('enforces maxRows and maxResultBytes budgets while keeping connection healthy', async () => {
    const { port } = await startServer({
      authMode: 'trust',
      onDescribe: (sql) => ({
        fields: [makeField('v', sql.includes('MANY_ROWS') || sql.includes('BIG_BYTES') ? 25 : 23)],
      }),
      onQuery: (ctx) => {
        if (ctx.sql.includes('MANY_ROWS')) {
          return {
            fields: [makeField('v', 25)],
            rows: [['a'], ['b'], ['c']],
            command: 'SELECT 3',
          }
        }
        if (ctx.sql.includes('BIG_BYTES')) {
          return {
            fields: [makeField('v', 25)],
            rows: [['x'.repeat(100)]],
            command: 'SELECT 1',
          }
        }
        return {
          fields: [makeField('v', 23)],
          rows: [['9']],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
      maxRows: 2,
      maxResultBytes: 50,
    })

    await expect(conn.query('SELECT MANY_ROWS')).rejects.toSatisfy(
      (err: unknown) => err instanceof BudgetExceededError && err.code === 'MAX_ROWS_EXCEEDED'
    )
    await expect(conn.query('SELECT BIG_BYTES')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BudgetExceededError && err.code === 'MAX_RESULT_BYTES_EXCEEDED'
    )

    const healthy = await conn.query<{ v: number }>('SELECT OK')
    expect(healthy.rows).toEqual([{ v: 9 }])
  })

  it('handles pre-aborted, queued-aborted, and in-flight CancelRequest aborts', async () => {
    const { server, port } = await startServer({
      authMode: 'trust',
      onDescribe: () => ({
        fields: [makeField('v', 23)],
      }),
      onQuery: (ctx) => {
        if (ctx.sql.includes('SLOW')) {
          return {
            delayMs: 400,
            fields: [makeField('v', 23)],
            rows: [['1']],
            command: 'SELECT 1',
          }
        }
        return {
          fields: [makeField('v', 23)],
          rows: [['42']],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })

    const preAborted = new AbortController()
    preAborted.abort('stop')
    await expect(conn.query({ text: 'SELECT 1', signal: preAborted.signal })).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.outcome === 'not-sent'
    )

    const slowController = new AbortController()
    const queuedController = new AbortController()
    const inFlight = conn.query({ text: 'SELECT SLOW', signal: slowController.signal })
    const queued = conn.query({ text: 'SELECT QUEUED', signal: queuedController.signal })

    queuedController.abort('skip-queued')
    await expect(queued).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.outcome === 'not-sent'
    )

    setTimeout(() => slowController.abort('cancel-running'), 25)
    await expect(inFlight).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueryAbortedError && err.outcome === 'unknown' && err.safeToRetry === false
    )

    const recovered = await conn.query<{ v: number }>('SELECT AFTER_CANCEL')
    expect(recovered.rows).toEqual([{ v: 42 }])
    expect(server.cancelRequests.length).toBeGreaterThanOrEqual(1)
  })

  it('supports AsyncDisposable and sends Terminate on close()', async () => {
    const { server, port } = await startServer({ authMode: 'trust' })

    {
      await using conn = await Connection.connect({
        host: '127.0.0.1',
        port,
        user: 'alice',
        database: 'mydb',
        sslmode: 'disable',
      })
      expect(conn.state).toBe('ready')
    }

    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(server.messages.some((m) => m.tag === 'X')).toBe(true)
  })

  it('enforces query timeoutMs, async password provider, empty queries, and target_session_attrs variants', async () => {
    const { server, port } = await startServer({
      authMode: 'cleartext',
      password: 'dynamic-pw',
      parameters: { in_hot_standby: 'on' },
      onDescribe: (sql) => (sql.includes('EMPTY') ? {} : { fields: [makeField('v', 23)] }),
      onQuery: (ctx) => {
        if (ctx.sql.includes('SLEEP')) {
          return {
            delayMs: 300,
            fields: [makeField('v', 23)],
            rows: [['1']],
            command: 'SELECT 1',
          }
        }
        if (ctx.sql.includes('EMPTY')) {
          return { emptyQuery: true }
        }
        return {
          fields: [makeField('v', 23)],
          rows: [['123']],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      password: async () => 'dynamic-pw',
      sslmode: 'disable',
      target_session_attrs: 'read-only',
    })

    // Calling connect() twice must fail cleanly
    await expect(conn.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_FAILED'
    )

    const emptyRes = await conn.query('SELECT EMPTY')
    expect(emptyRes.rowCount).toBe(0)
    expect(emptyRes.rows).toEqual([])

    await expect(conn.query({ text: 'SELECT SLEEP', timeoutMs: 25 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueryAbortedError &&
        err.code === 'QUERY_TIMEOUT' &&
        err.outcome === 'unknown' &&
        err.safeToRetry === false
    )

    const afterTimeout = await conn.query<{ v: number }>('SELECT RECOVERY')
    expect(afterTimeout.rows).toEqual([{ v: 123 }])
    expect(server.cancelRequests.length).toBeGreaterThanOrEqual(1)
  })
})

function buildStartupResponse(): Buffer {
  const key = Buffer.allocUnsafe(8)
  key.writeInt32BE(1234, 0)
  key.writeInt32BE(5678, 4)
  return Buffer.concat([
    makePacket(BackendTag.Authentication, Buffer.alloc(4)),
    makePacket(BackendTag.ParameterStatus, Buffer.from('client_encoding\0UTF8\0')),
    makePacket(BackendTag.BackendKeyData, key),
    makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
  ])
}

function encodeTextDataRow(values: string[]): Buffer {
  const parts: Buffer[] = [Buffer.allocUnsafe(2)]
  parts[0]!.writeInt16BE(values.length, 0)
  for (const val of values) {
    const b = Buffer.from(val, 'utf8')
    const len = Buffer.allocUnsafe(4)
    len.writeInt32BE(b.byteLength, 0)
    parts.push(len, b)
  }
  return makePacket(BackendTag.DataRow, Buffer.concat(parts))
}

function encodeSimpleFieldRowDesc(name: string): Buffer {
  const nameBuf = Buffer.from(`${name}\0`)
  const meta = Buffer.allocUnsafe(18)
  meta.writeInt32BE(0, 0)
  meta.writeInt16BE(1, 4)
  meta.writeInt32BE(23, 6)
  meta.writeInt16BE(4, 10)
  meta.writeInt32BE(-1, 12)
  meta.writeInt16BE(0, 16)
  const count = Buffer.allocUnsafe(2)
  count.writeInt16BE(1, 0)
  return makePacket(BackendTag.RowDescription, Buffer.concat([count, nameBuf, meta]))
}

function parseFrontendFrames(
  buf: Buffer,
  startupDone: boolean
): {
  startupDone: boolean
  frames: Array<{ tag: number; payload: Buffer }>
  rest: Buffer
} {
  let off = 0
  let done = startupDone
  const frames: Array<{ tag: number; payload: Buffer }> = []

  if (!done) {
    if (buf.byteLength < 4) return { startupDone: false, frames, rest: buf }
    const len = buf.readInt32BE(0)
    if (buf.byteLength < len) return { startupDone: false, frames, rest: buf }
    done = true
    off = len
  }

  while (off + 5 <= buf.byteLength) {
    const tag = buf[off]!
    const len = buf.readInt32BE(off + 1)
    if (off + 1 + len > buf.byteLength) break
    frames.push({ tag, payload: buf.subarray(off + 5, off + 1 + len) })
    off += 1 + len
  }

  return { startupDone: done, frames, rest: buf.subarray(off) }
}

describe('Connection implicit pipelining and protocol safety regressions', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function startRawMockServer(
    onFrames: (
      sock: net.Socket,
      frames: Array<{ tag: number; payload: Buffer }>
    ) => void | Promise<void>
  ): Promise<{ port: number; sockets: Set<net.Socket> }> {
    const sockets = new Set<net.Socket>()
    const srv = net.createServer((sock) => {
      sockets.add(sock)
      sock.on('close', () => sockets.delete(sock))
      sock.on('error', () => {})
      let buf: Buffer = Buffer.alloc(0)
      let startupDone = false
      sock.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (!startupDone && buf.byteLength >= 16 && buf.readInt32BE(4) === 80877102) {
          sock.end()
          return
        }
        const wasStartup = startupDone
        const parsed = parseFrontendFrames(buf, startupDone)
        buf = Buffer.from(parsed.rest)
        startupDone = parsed.startupDone
        if (!wasStartup && startupDone) {
          sock.write(buildStartupResponse())
        }
        if (parsed.frames.length > 0) {
          void onFrames(sock, parsed.frames)
        }
      })
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const addr = srv.address() as net.AddressInfo
    cleanups.push(async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    })
    return { port: addr.port, sockets }
  }

  async function startHelperServer(
    options?: ConstructorParameters<typeof FakePgServer>[0]
  ): Promise<{
    server: FakePgServer
    port: number
    connect: (cfg?: Record<string, unknown>) => Promise<Connection>
  }> {
    const server = new FakePgServer(options)
    const port = await server.start()
    const conns: Connection[] = []
    cleanups.push(async () => {
      while (conns.length > 0) {
        await conns
          .pop()!
          .close()
          .catch(() => {})
      }
      await server.close()
    })
    return {
      server,
      port,
      connect: async (cfg = {}) => {
        const conn = await Connection.connect({
          host: '127.0.0.1',
          port,
          user: 'alice',
          database: 'mydb',
          sslmode: 'disable',
          ...cfg,
        })
        conns.push(conn)
        return conn
      },
    }
  }

  it('pipelines concurrent extended queries implicitly and isolates per-query errors', async () => {
    const { server, connect } = await startHelperServer({
      onDescribe: () => ({ fields: [makeField('v', 23)] }),
      onQuery: (ctx) => {
        if (ctx.sql.includes('FAIL')) {
          return { error: { code: '22012', message: 'division by zero' } }
        }
        const num = ctx.sql.match(/\d+/)?.[0] ?? '0'
        return { fields: [makeField('v', 23)], rows: [[num]], command: 'SELECT 1' }
      },
    })
    const conn = await connect()

    const results = await Promise.allSettled([
      conn.query<{ v: number }>('SELECT 1 AS FAIL'),
      conn.query<{ v: number }>('SELECT 2'),
      conn.query<{ v: number }>('SELECT 3'),
    ])

    expect(results[0]?.status).toBe('rejected')
    if (results[0]?.status === 'rejected') {
      expect(results[0].reason).toBeInstanceOf(DatabaseError)
      expect((results[0].reason as DatabaseError).code).toBe('22012')
    }
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { rows: [{ v: 2 }] } })
    expect(results[2]).toMatchObject({ status: 'fulfilled', value: { rows: [{ v: 3 }] } })
    expect(server.messages.filter((m) => m.tag === 'S').length).toBe(3)
  })

  it('keeps AbortSignal and timeoutMs queries as non-pipelined barriers', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseTimeoutHold!: () => void
    const timeoutHoldGate = new Promise<void>((resolve) => {
      releaseTimeoutHold = resolve
    })
    const executedSql: string[] = []
    const { connect } = await startHelperServer({
      onDescribe: () => ({ fields: [makeField('v', 23)] }),
      onQuery: async (ctx) => {
        executedSql.push(ctx.sql)
        if (ctx.sql.includes('FIRST_ABORT')) {
          await firstGate
        } else if (ctx.sql.includes('FIRST_TIMEOUT')) {
          await timeoutHoldGate
        }
        return { fields: [makeField('v', 23)], rows: [['1']], command: 'SELECT 1' }
      },
    })
    const conn = await connect()

    const p1 = conn.query('SELECT FIRST_ABORT')
    await vi.waitFor(() => {
      expect(executedSql).toContain('SELECT FIRST_ABORT')
    })

    const ac = new AbortController()
    const p2 = conn.query({ text: 'SELECT ABORTED_BARRIER', signal: ac.signal })
    const p3 = conn.query('SELECT AFTER_ABORT_BARRIER')
    ac.abort('stop')

    await expect(p2).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.outcome === 'not-sent'
    )
    releaseFirst()
    await expect(p1).resolves.toMatchObject({ rows: [{ v: 1 }] })
    await expect(p3).resolves.toMatchObject({ rows: [{ v: 1 }] })
    expect(executedSql).toEqual(['SELECT FIRST_ABORT', 'SELECT AFTER_ABORT_BARRIER'])

    const t1 = conn.query('SELECT FIRST_TIMEOUT')
    await vi.waitFor(() => {
      expect(executedSql).toContain('SELECT FIRST_TIMEOUT')
    })

    const t2 = conn.query({ text: 'SELECT TIMEOUT_BARRIER', timeoutMs: 25 })
    const t3 = conn.query('SELECT AFTER_TIMEOUT_BARRIER')
    await expect(t2).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueryAbortedError &&
        err.code === 'QUERY_TIMEOUT' &&
        err.outcome === 'not-sent'
    )
    releaseTimeoutHold()
    await expect(t1).resolves.toMatchObject({ rows: [{ v: 1 }] })
    await expect(t3).resolves.toMatchObject({ rows: [{ v: 1 }] })
    expect(executedSql).toEqual([
      'SELECT FIRST_ABORT',
      'SELECT AFTER_ABORT_BARRIER',
      'SELECT FIRST_TIMEOUT',
      'SELECT AFTER_TIMEOUT_BARRIER',
    ])
  })

  it('enforces maxQueueDepth across inflight and queued pipelined queries', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let seen = 0
    const { connect } = await startHelperServer({
      onDescribe: () => ({ fields: [makeField('v', 23)] }),
      onQuery: async () => {
        seen++
        await gate
        return { fields: [makeField('v', 23)], rows: [['1']], command: 'SELECT 1' }
      },
    })
    const conn = await connect({ maxQueueDepth: 2 })

    const p1 = conn.query('SELECT 1')
    const p2 = conn.query('SELECT 2')
    const p3 = conn.query('SELECT 3')

    await vi.waitFor(() => {
      expect(seen).toBeGreaterThanOrEqual(1)
    })

    await expect(conn.query('SELECT 4')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BudgetExceededError && err.code === 'MAX_QUEUE_DEPTH_EXCEEDED'
    )

    release()
    await Promise.all([p1, p2, p3])
  })

  it('rejects all active and inflight pipelined queries when socket closes unexpectedly', async () => {
    const syncCount = { value: 0 }
    const { port, sockets } = await startRawMockServer((sock, frames) => {
      for (const frame of frames) {
        if (frame.tag === FrontendTag.Sync) {
          syncCount.value++
        }
      }
      if (syncCount.value >= 3) {
        sock.destroy()
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const results = await Promise.allSettled([
      conn.query('SELECT 1'),
      conn.query('SELECT 2'),
      conn.query('SELECT 3'),
    ])

    for (const r of results) {
      expect(r.status).toBe('rejected')
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(ConnectionError)
        expect((r.reason as ConnectionError).code).toBe('CONNECTION_CLOSED')
        expect((r.reason as ConnectionError).outcome).toBe('unknown')
      }
    }
    expect(sockets.size).toBe(0)
  })

  it('BLOCK-1: does not retry failed INSERT when coalesced ROLLBACK resets txStatus to I in the same chunk', async () => {
    let parseCount = 0
    let syncsSeen = 0
    const { port } = await startRawMockServer((sock, frames) => {
      for (const f of frames) {
        if (f.tag === FrontendTag.Parse) parseCount++
        if (f.tag === FrontendTag.Sync) syncsSeen++
      }
      if (syncsSeen === 2) {
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makeEmptyPacket(BackendTag.NoData),
            encodeErrorResponse({ code: '26000', message: 'prepared statement does not exist' }),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('E')),
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makeEmptyPacket(BackendTag.NoData),
            makeEmptyPacket(BackendTag.BindComplete),
            makePacket(BackendTag.CommandComplete, Buffer.from('ROLLBACK\0')),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const [insertRes, rollbackRes] = await Promise.allSettled([
      conn.query('INSERT INTO items VALUES (1)'),
      conn.query('ROLLBACK'),
    ])

    expect(insertRes.status).toBe('rejected')
    if (insertRes.status === 'rejected') {
      expect(insertRes.reason).toBeInstanceOf(DatabaseError)
      expect((insertRes.reason as DatabaseError).code).toBe('26000')
    }
    expect(rollbackRes).toMatchObject({ status: 'fulfilled', value: { command: 'ROLLBACK' } })
    expect(parseCount).toBe(2)
    expect(conn.txStatus).toBe('I')
  })

  it('retries both auto-prepared pipelined queries after PgBouncer 26000 error in ReadyForQuery(I)', async () => {
    let extendedSyncs = 0
    let simpleQueries = 0
    const { port } = await startRawMockServer((sock, frames) => {
      for (const f of frames) {
        if (f.tag === FrontendTag.Sync) {
          extendedSyncs++
          if (extendedSyncs <= 2) {
            sock.write(
              Buffer.concat([
                makeEmptyPacket(BackendTag.ParseComplete),
                makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                makeEmptyPacket(BackendTag.NoData),
                encodeErrorResponse({
                  code: '26000',
                  message: 'prepared statement "s" does not exist',
                }),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
          }
        } else if (f.tag === FrontendTag.Query) {
          simpleQueries++
          sock.write(
            Buffer.concat([
              encodeSimpleFieldRowDesc('v'),
              encodeTextDataRow([String(simpleQueries * 10)]),
              makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
              makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
            ])
          )
        }
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const [r1, r2] = await Promise.all([
      conn.query<{ v: number }>('SELECT 1'),
      conn.query<{ v: number }>('SELECT 2'),
    ])

    expect(simpleQueries).toBe(2)
    expect(r1.rows).toEqual([{ v: 10 }])
    expect(r2.rows).toEqual([{ v: 20 }])
  })

  it('BLOCK-2: isolates COPY FROM STDIN in both simple and extended modes without pipelining subsequent queries', async () => {
    for (const prepare of [false, true] as const) {
      const seenTags: number[] = []
      let inCopy: 'simple' | 'extended' | null = null
      let inError = false
      const { port } = await startRawMockServer((sock, frames) => {
        for (const f of frames) {
          seenTags.push(f.tag)
          if (inCopy !== null) {
            if (f.tag === FrontendTag.CopyFail) {
              const mode = inCopy
              inCopy = null
              inError = true
              sock.write(
                encodeErrorResponse({ code: '57014', message: 'COPY FROM STDIN is not supported' })
              )
              if (mode === 'simple') {
                inError = false
                sock.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
              }
            }
            continue
          }
          if (f.tag === FrontendTag.Sync) {
            inError = false
            sock.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
            continue
          }
          if (inError) continue
          if (f.tag === FrontendTag.Query) {
            const sql = f.payload.toString('utf8', 0, f.payload.byteLength - 1)
            if (sql.toUpperCase().startsWith('COPY')) {
              inCopy = 'simple'
              sock.write(makePacket(BackendTag.CopyInResponse, Buffer.from([0, 0, 0])))
            } else {
              sock.write(
                Buffer.concat([
                  encodeSimpleFieldRowDesc('v'),
                  encodeTextDataRow(['99']),
                  makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
                  makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
                ])
              )
            }
          } else if (f.tag === FrontendTag.Execute) {
            const isCopy = seenTags.filter((t) => t === FrontendTag.Execute).length === 1
            if (isCopy) {
              inCopy = 'extended'
              sock.write(
                Buffer.concat([
                  makeEmptyPacket(BackendTag.ParseComplete),
                  makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                  makeEmptyPacket(BackendTag.NoData),
                  makeEmptyPacket(BackendTag.BindComplete),
                  makePacket(BackendTag.CopyInResponse, Buffer.from([0, 0, 0])),
                ])
              )
            } else {
              sock.write(
                Buffer.concat([
                  makeEmptyPacket(BackendTag.ParseComplete),
                  makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                  encodeSimpleFieldRowDesc('v'),
                  makeEmptyPacket(BackendTag.BindComplete),
                  encodeTextDataRow(['99']),
                  makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
                ])
              )
            }
          }
        }
      })

      const conn = await Connection.connect({
        host: '127.0.0.1',
        port,
        user: 'alice',
        database: 'mydb',
        sslmode: 'disable',
      })
      cleanups.push(() => conn.close().catch(() => {}))

      const [copyRes, s2, s3] = await Promise.allSettled([
        conn.query({ text: 'COPY items FROM STDIN', prepare }),
        conn.query<{ v: number }>({ text: 'SELECT 2', prepare }),
        conn.query<{ v: number }>({ text: 'SELECT 3', prepare }),
      ])

      expect(copyRes.status).toBe('rejected')
      if (copyRes.status === 'rejected') {
        expect(copyRes.reason).toBeInstanceOf(DatabaseError)
      }
      expect(s2).toMatchObject({ status: 'fulfilled', value: { rows: [{ v: 99 }] } })
      expect(s3).toMatchObject({ status: 'fulfilled', value: { rows: [{ v: 99 }] } })

      const copyFailIdx = seenTags.indexOf(FrontendTag.CopyFail)
      expect(copyFailIdx).toBeGreaterThan(-1)
      if (!prepare) {
        expect(seenTags.filter((t) => t === FrontendTag.Sync)).toHaveLength(0)
      } else {
        // Extended COPY sends Sync after CopyFail, and SELECT 2 only arrives after COPY settles
        expect(seenTags[copyFailIdx + 1]).toBe(FrontendTag.Sync)
      }
    }
  })

  it('HIGH-5: rejects conn.cancel() while pipelined queries are in flight', async () => {
    let syncsSeen = 0
    let activeSock: net.Socket | undefined
    const { port } = await startRawMockServer((sock, frames) => {
      activeSock = sock
      for (const f of frames) {
        if (f.tag === FrontendTag.Sync) syncsSeen++
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const p1 = conn.query('SELECT 1')
    const p2 = conn.query('SELECT 2')

    await vi.waitFor(() => {
      expect(syncsSeen).toBe(2)
    })

    await expect(conn.cancel()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ConnectionError &&
        err.code === 'CONNECTION_FAILED' &&
        err.outcome === 'not-sent'
    )

    const reply = Buffer.concat([
      makeEmptyPacket(BackendTag.ParseComplete),
      makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
      encodeSimpleFieldRowDesc('v'),
      makeEmptyPacket(BackendTag.BindComplete),
      encodeTextDataRow(['7']),
      makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
      makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
    ])
    activeSock!.write(Buffer.concat([reply, reply]))

    await expect(p1).resolves.toMatchObject({ rows: [{ v: 7 }] })
    await expect(p2).resolves.toMatchObject({ rows: [{ v: 7 }] })
  })

  it('MEDIUM-7: handles empty SQL string caching and pending cleanup cleanly', async () => {
    const { server, connect } = await startHelperServer({
      onDescribe: () => ({}),
      onQuery: () => ({ emptyQuery: true }),
    })
    const conn = await connect()

    const r1 = await conn.query('')
    const r2 = await conn.query('')
    expect(r1).toMatchObject({ command: '', rowCount: 0, rows: [] })
    expect(r2).toMatchObject({ command: '', rowCount: 0, rows: [] })
    // Second empty query reused the prepared statement cache without sending another Parse
    expect(server.messages.filter((m) => m.tag === 'P')).toHaveLength(1)
  })

  it('does not replay pipelined 26000 retries across a subsequent BEGIN transaction boundary', async () => {
    let parseCount = 0
    let syncsSeen = 0
    const { port } = await startRawMockServer((sock, frames) => {
      for (const f of frames) {
        if (f.tag === FrontendTag.Parse) parseCount++
        if (f.tag === FrontendTag.Sync) {
          syncsSeen++
          if (syncsSeen <= 2) {
            sock.write(
              Buffer.concat([
                makeEmptyPacket(BackendTag.ParseComplete),
                makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                makeEmptyPacket(BackendTag.NoData),
                encodeErrorResponse({
                  code: '26000',
                  message: 'prepared statement "s" does not exist',
                }),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
          } else if (syncsSeen === 3) {
            sock.write(
              Buffer.concat([
                makeEmptyPacket(BackendTag.ParseComplete),
                makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                makeEmptyPacket(BackendTag.NoData),
                makeEmptyPacket(BackendTag.BindComplete),
                makePacket(BackendTag.CommandComplete, Buffer.from('BEGIN\0')),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('T')),
              ])
            )
          }
        }
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const [ins1, ins2, beginRes] = await Promise.allSettled([
      conn.query('INSERT INTO items VALUES (1)'),
      conn.query('INSERT INTO items VALUES (2)'),
      conn.query('BEGIN'),
    ])

    expect(beginRes).toMatchObject({ status: 'fulfilled', value: { command: 'BEGIN' } })
    for (const r of [ins1, ins2]) {
      expect(r.status).toBe('rejected')
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(DatabaseError)
        expect((r.reason as DatabaseError).code).toBe('26000')
      }
    }
    expect(syncsSeen).toBe(3)
    expect(parseCount).toBe(3)
    expect(conn.txStatus).toBe('T')
  })

  it('treats SQL-commented COPY and named-only queries as non-pipelined barriers', async () => {
    for (const copySql of [
      '/* trace */ COPY items FROM STDIN',
      '-- leading note\n/* nested /* block */ */ COPY items FROM STDIN',
      '-- trace\rCOPY items FROM STDIN',
    ]) {
      const seenTags: number[] = []
      let inCopy = false
      let inError = false
      const { port } = await startRawMockServer((sock, frames) => {
        for (const f of frames) {
          seenTags.push(f.tag)
          if (inCopy) {
            if (f.tag === FrontendTag.CopyFail) {
              inCopy = false
              inError = true
              sock.write(
                encodeErrorResponse({ code: '57014', message: 'COPY FROM STDIN is not supported' })
              )
            }
            continue
          }
          if (f.tag === FrontendTag.Sync) {
            inError = false
            sock.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
            continue
          }
          if (inError) continue
          if (f.tag === FrontendTag.Execute) {
            if (seenTags.filter((t) => t === FrontendTag.Execute).length === 1) {
              inCopy = true
              sock.write(
                Buffer.concat([
                  makeEmptyPacket(BackendTag.ParseComplete),
                  makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                  makeEmptyPacket(BackendTag.NoData),
                  makeEmptyPacket(BackendTag.BindComplete),
                  makePacket(BackendTag.CopyInResponse, Buffer.from([0, 0, 0])),
                ])
              )
            } else {
              sock.write(
                Buffer.concat([
                  makeEmptyPacket(BackendTag.ParseComplete),
                  makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                  encodeSimpleFieldRowDesc('v'),
                  makeEmptyPacket(BackendTag.BindComplete),
                  encodeTextDataRow(['7']),
                  makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
                ])
              )
            }
          }
        }
      })

      const conn = await Connection.connect({
        host: '127.0.0.1',
        port,
        user: 'alice',
        database: 'mydb',
        sslmode: 'disable',
      })
      cleanups.push(() => conn.close().catch(() => {}))

      const [copyRes, selRes] = await Promise.allSettled([
        conn.query(copySql),
        conn.query<{ v: number }>('SELECT 7'),
      ])
      expect(copyRes.status).toBe('rejected')
      if (copyRes.status === 'rejected') {
        expect((copyRes.reason as DatabaseError).code).toBe('57014')
      }
      expect(selRes).toMatchObject({ status: 'fulfilled', value: { rows: [{ v: 7 }] } })
      const copyFailIdx = seenTags.indexOf(FrontendTag.CopyFail)
      expect(copyFailIdx).toBeGreaterThan(-1)
      expect(seenTags[copyFailIdx + 1]).toBe(FrontendTag.Sync)
    }

    // Named-only request (no text) stays non-pipelinable behind an active query
    const seenOps: string[] = []
    let activeSock: net.Socket | undefined
    const { port } = await startRawMockServer((sock, frames) => {
      activeSock = sock
      for (const f of frames) {
        if (f.tag === FrontendTag.Bind) {
          seenOps.push('bind')
        }
      }
    })
    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const q1 = conn.query({ text: 'SELECT 1', name: 'named_q1' })
    await vi.waitFor(() => expect(seenOps).toHaveLength(1))
    const q2 = conn.query({ name: 'named_q1' })
    await new Promise((r) => setTimeout(r, 15))
    expect(seenOps).toHaveLength(1)
    activeSock!.write(
      Buffer.concat([
        makeEmptyPacket(BackendTag.ParseComplete),
        makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
        encodeSimpleFieldRowDesc('v'),
        makeEmptyPacket(BackendTag.BindComplete),
        encodeTextDataRow(['1']),
        makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
    await q1
    await vi.waitFor(() => expect(seenOps).toHaveLength(2))
    activeSock!.write(
      Buffer.concat([
        makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
        encodeSimpleFieldRowDesc('v'),
        makeEmptyPacket(BackendTag.BindComplete),
        encodeTextDataRow(['2']),
        makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
    await expect(q2).resolves.toMatchObject({ rows: [{ v: 2 }] })
  })

  it('does not pipeline behind a cancelled active batch before ReadyForQuery arrives', async () => {
    let syncsSeen = 0
    let activeSock: net.Socket | undefined
    const { port, sockets } = await startRawMockServer((sock, frames) => {
      for (const f of frames) {
        if (f.tag === FrontendTag.Sync) {
          activeSock = sock
          syncsSeen++
        }
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const p1 = conn.query('SELECT SLOW')
    await vi.waitFor(() => expect(syncsSeen).toBe(1))
    const initialSockets = sockets.size

    await conn.cancel()
    expect(initialSockets).toBe(1)

    const p2 = conn.query('SELECT NEXT')
    await new Promise((r) => setTimeout(r, 15))
    expect(syncsSeen).toBe(1)

    // Complete p1 without 57014 so sync-barrier is emitted before NEXT
    activeSock!.write(
      Buffer.concat([
        makeEmptyPacket(BackendTag.ParseComplete),
        makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
        encodeSimpleFieldRowDesc('v'),
        makeEmptyPacket(BackendTag.BindComplete),
        encodeTextDataRow(['1']),
        makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
    await expect(p1).resolves.toMatchObject({ rows: [{ v: 1 }] })
    await vi.waitFor(() => expect(syncsSeen).toBe(2))
    activeSock!.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))

    await vi.waitFor(() => expect(syncsSeen).toBe(3))
    activeSock!.write(
      Buffer.concat([
        makeEmptyPacket(BackendTag.ParseComplete),
        makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
        encodeSimpleFieldRowDesc('v'),
        makeEmptyPacket(BackendTag.BindComplete),
        encodeTextDataRow(['2']),
        makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
    await expect(p2).resolves.toMatchObject({ rows: [{ v: 2 }] })
  })

  it('rejects an autocommit write when ErrorResponse follows CommandComplete before ReadyForQuery (deferred constraint)', async () => {
    const { port } = await startRawMockServer((sock, frames) => {
      if (frames.some((f) => f.tag === FrontendTag.Sync)) {
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makeEmptyPacket(BackendTag.NoData),
            makeEmptyPacket(BackendTag.BindComplete),
            makePacket(BackendTag.CommandComplete, Buffer.from('INSERT 0 1\0')),
            encodeErrorResponse({
              code: '23505',
              message: 'duplicate key value violates unique constraint',
            }),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    await expect(conn.query('INSERT INTO deferred_tbl VALUES (1)')).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '23505'
    )
    expect(conn.txStatus).toBe('I')
  })

  it('does not retry non-plan-change 0A000 feature_not_supported errors', async () => {
    let execCount = 0
    const { port } = await startRawMockServer((sock, frames) => {
      if (frames.some((f) => f.tag === FrontendTag.Sync)) {
        execCount++
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makeEmptyPacket(BackendTag.NoData),
            encodeErrorResponse({
              code: '0A000',
              message: 'CROSS-database references are not implemented',
            }),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    await expect(conn.query('INSERT INTO other_db.t VALUES (1)')).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '0A000'
    )
    expect(execCount).toBe(1)
  })

  it('treats client_encoding mutations as pipeline barriers so queued queries are never sent after ParameterStatus failure', async () => {
    let executed = 0
    const { port } = await startRawMockServer((sock, frames) => {
      if (frames.some((f) => f.tag === FrontendTag.Sync || f.tag === FrontendTag.Query)) {
        executed++
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makeEmptyPacket(BackendTag.NoData),
            makeEmptyPacket(BackendTag.BindComplete),
            makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
            makePacket(BackendTag.ParameterStatus, Buffer.from('client_encoding\0LATIN1\0')),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const p1 = conn.query("SELECT set_config('client_encoding', 'LATIN1', false)")
    const p2 = conn.query('SELECT $1::text AS v', ['é'])
    await expect(p1).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === 'UNSUPPORTED_ENCODING'
    )
    await expect(p2).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === 'UNSUPPORTED_ENCODING'
    )
    expect(executed).toBe(1)
    expect(conn.state).toBe('broken')
  })

  it('retries uncached binary query returning 26000 at most once (two total executions)', async () => {
    let execCount = 0
    const { port } = await startRawMockServer((sock, frames) => {
      const tags = frames.map((f) => f.tag)
      if (tags.includes(FrontendTag.Execute)) {
        execCount++
        sock.write(
          Buffer.concat([
            ...(tags.includes(FrontendTag.Parse)
              ? [
                  makeEmptyPacket(BackendTag.ParseComplete),
                  makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
                  makePacket(BackendTag.RowDescription, Buffer.from([0, 0])),
                ]
              : []),
            makeEmptyPacket(BackendTag.BindComplete),
            encodeErrorResponse({
              code: '26000',
              message: 'prepared statement "missing" does not exist',
            }),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      } else if (tags.includes(FrontendTag.Sync)) {
        // Preflight Describe('S') only
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makePacket(BackendTag.RowDescription, Buffer.from([0, 0])),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    await expect(conn.query({ text: 'SELECT bad()', binary: true })).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '26000'
    )
    expect(execCount).toBe(2)
  })

  it('raises MALFORMED_DATA_ROW and marks connection broken when trailing column bytes are invalid after a cell decoder error', async () => {
    const { port } = await startRawMockServer((sock, frames) => {
      if (frames.some((f) => f.tag === FrontendTag.Sync)) {
        // Two-column DataRow where col 1 triggers throwing decoder and col 2 has invalid length 999
        const rowBody = Buffer.from([0, 2, 0, 0, 0, 2, 0x6f, 0x6b, 0, 0, 3, 0xe7, 0x00])
        const rowDescBody = Buffer.concat([
          Buffer.from([0, 2]),
          Buffer.from('a\0'),
          Buffer.alloc(4),
          Buffer.alloc(2),
          Buffer.from([0, 0, 0, 23]),
          Buffer.from([0xff, 0xfc]),
          Buffer.alloc(4),
          Buffer.alloc(2),
          Buffer.from('b\0'),
          Buffer.alloc(4),
          Buffer.alloc(2),
          Buffer.from([0, 0, 0, 25]),
          Buffer.from([0xff, 0xff]),
          Buffer.alloc(4),
          Buffer.alloc(2),
        ])
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makePacket(BackendTag.RowDescription, rowDescBody),
            makeEmptyPacket(BackendTag.BindComplete),
            makePacket(BackendTag.DataRow, rowBody),
            makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const throwingRegistry = createTypeRegistry().withCodecs([
      {
        oid: OID.INT4,
        decodeText: () => {
          throw new Error('custom decoder boom')
        },
      },
    ])

    await expect(
      conn.query({ text: 'SELECT 1', typeRegistry: throwingRegistry })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === 'MALFORMED_DATA_ROW'
    )
    expect(conn.state).toBe('broken')
  })

  it('aborts and times out during binaryMode preflight ensurePrepared and recovers after ReadyForQuery', async () => {
    let mainSock: net.Socket | undefined
    let preflightCount = 0
    const { port } = await startRawMockServer((sock, frames) => {
      mainSock = sock
      const tags = frames.map((f) => f.tag)
      if (tags.includes(FrontendTag.Parse) && tags.includes(FrontendTag.Sync)) {
        preflightCount++
        if (preflightCount <= 2) {
          // Stall Parse+Describe('S')+Sync so abort/timeout fires mid-preflight
          return
        }
        // Subsequent query succeeds normally
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.ParseComplete),
            makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
            makeEmptyPacket(BackendTag.NoData),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      } else if (tags.includes(FrontendTag.Execute)) {
        sock.write(
          Buffer.concat([
            makeEmptyPacket(BackendTag.BindComplete),
            makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 0\0')),
            makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
          ])
        )
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
      binaryMode: true,
    })
    cleanups.push(() => conn.close().catch(() => {}))

    // 1. AbortSignal fires during stalled ensurePrepared
    const ac = new AbortController()
    const abortedQuery = conn.query({ text: 'SELECT PREFLIGHT_ABORT', signal: ac.signal })
    await new Promise((r) => setTimeout(r, 15))
    ac.abort()
    await expect(abortedQuery).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueryAbortedError &&
        err.code === 'QUERY_ABORTED' &&
        err.outcome === 'unknown'
    )

    // Server drains cancelled preflight
    mainSock!.write(
      Buffer.concat([
        makeEmptyPacket(BackendTag.ParseComplete),
        encodeErrorResponse({ code: '57014', message: 'canceling statement due to user request' }),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
    await new Promise((r) => setTimeout(r, 15))

    // 2. timeoutMs fires during stalled ensurePrepared
    const timedOutQuery = conn.query({ text: 'SELECT PREFLIGHT_TIMEOUT', timeoutMs: 20 })
    await expect(timedOutQuery).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueryAbortedError &&
        err.code === 'QUERY_TIMEOUT' &&
        err.outcome === 'unknown'
    )

    // Server drains timed-out preflight
    mainSock!.write(
      Buffer.concat([
        encodeErrorResponse({
          code: '57014',
          message: 'canceling statement due to statement timeout',
        }),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
    await new Promise((r) => setTimeout(r, 15))

    // 3. Connection recovers, pending cache entries were cleaned, and subsequent binary query succeeds
    await expect(conn.query('SELECT PREFLIGHT_ABORT')).resolves.toMatchObject({ command: 'SELECT' })
    expect(preflightCount).toBe(3)
  })

  it('aborts pipeline() during binaryMode ensurePrepared when options.signal aborts', async () => {
    let mainSock: net.Socket | undefined
    const { port } = await startRawMockServer((sock, frames) => {
      mainSock = sock
      if (frames.some((f) => f.tag === FrontendTag.Parse)) {
        // Stall preflight
      }
    })

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
      binaryMode: true,
    })
    cleanups.push(() => conn.close().catch(() => {}))

    const ac = new AbortController()
    const pipePromise = conn.pipeline(['SELECT PIPE_PREFLIGHT'], { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 15))
    ac.abort()
    await expect(pipePromise).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.code === 'QUERY_ABORTED'
    )

    mainSock!.write(
      Buffer.concat([
        encodeErrorResponse({ code: '57014', message: 'canceling statement due to user request' }),
        makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
      ])
    )
  })

  it('respects per-query binary flag after prepared cache population for 0-param, parameterized, and named queries', async () => {
    const observedFormats: Array<{ sql: string; resultFormats: number[]; paramFormats: number[] }> =
      []
    const fields = [makeField('n', OID.INT4, 0, 1)]
    const { server, connect } = await startHelperServer({
      onDescribe: (sql) => ({
        fields,
        paramTypes: sql.includes('$1') ? [OID.INT4] : [],
      }),
      onQuery: ({ sql, resultFormats, paramFormats, params }) => {
        observedFormats.push({
          sql,
          resultFormats: [...resultFormats],
          paramFormats: [...paramFormats],
        })
        const isBinaryOut = resultFormats[0] === 1
        const val =
          params.length > 0
            ? paramFormats[0] === 1
              ? (params[0] as Buffer).readInt32BE(0)
              : Number(params[0])
            : sql.includes('100')
              ? 100
              : sql.includes('43')
                ? 43
                : 42
        return {
          fields,
          rows: [[isBinaryOut ? Buffer.from(int4Bytes(val)) : String(val)]],
          command: 'SELECT 1',
        }
      },
    })

    const conn = await connect({ binaryMode: false })

    // 1. 0-param fast path: cached text -> per-query binary: true, and cached binary -> binary: false
    await expect(conn.query({ text: 'SELECT 42', binary: false })).resolves.toMatchObject({
      rows: [{ n: 42 }],
    })
    await expect(conn.query({ text: 'SELECT 42', binary: true })).resolves.toMatchObject({
      rows: [{ n: 42 }],
    })
    expect(observedFormats[0]?.resultFormats).toEqual([0])
    expect(observedFormats[1]?.resultFormats).toEqual([1])

    await expect(conn.query({ text: 'SELECT 43', binary: true })).resolves.toMatchObject({
      rows: [{ n: 43 }],
    })
    await expect(conn.query({ text: 'SELECT 43', binary: false })).resolves.toMatchObject({
      rows: [{ n: 43 }],
    })
    expect(observedFormats[2]?.resultFormats).toEqual([1])
    expect(observedFormats[3]?.resultFormats).toEqual([0])

    // 2. Parameterized: cached binary -> per-query binary: false
    await expect(
      conn.query({ text: 'SELECT $1::int4 AS n', values: [7], binary: true })
    ).resolves.toMatchObject({ rows: [{ n: 7 }] })
    await expect(
      conn.query({ text: 'SELECT $1::int4 AS n', values: [9], binary: false })
    ).resolves.toMatchObject({ rows: [{ n: 9 }] })
    expect(observedFormats[4]).toMatchObject({ resultFormats: [1], paramFormats: [1] })
    expect(observedFormats[5]).toMatchObject({ resultFormats: [0], paramFormats: [] })

    // 3. Explicit named query reused across binary: false -> binary: true (and named-only) without duplicate Parse
    const parsesBeforeNamed = server.messages.filter((m) => m.tag === 'P').length
    await expect(
      conn.query({ name: 'shared_named', text: 'SELECT 100 AS n', binary: false })
    ).resolves.toMatchObject({ rows: [{ n: 100 }] })
    await expect(
      conn.query({ name: 'shared_named', text: 'SELECT 100 AS n', binary: true })
    ).resolves.toMatchObject({ rows: [{ n: 100 }] })
    await expect(conn.query({ name: 'shared_named', binary: false })).resolves.toMatchObject({
      rows: [{ n: 100 }],
    })
    await expect(conn.query({ name: 'shared_named', binary: true })).resolves.toMatchObject({
      rows: [{ n: 100 }],
    })
    expect(server.messages.filter((m) => m.tag === 'P').length).toBe(parsesBeforeNamed + 1)
    expect(observedFormats[6]?.resultFormats).toEqual([0])
    expect(observedFormats[7]?.resultFormats).toEqual([1])
    expect(observedFormats[8]?.resultFormats).toEqual([0])
    expect(observedFormats[9]?.resultFormats).toEqual([1])
  })

  it('executes parameterless multi-statement SQL via Simple Query even when binaryMode or binary is true', async () => {
    const { server, connect } = await startHelperServer({
      onQuery: ({ sql }) => {
        if (sql.includes(';')) {
          return [
            { fields: [makeField('a', OID.INT4)], rows: [['1']], command: 'SELECT 1' },
            { fields: [makeField('b', OID.INT4)], rows: [['2']], command: 'SELECT 1' },
          ]
        }
        return { fields: [], rows: [], command: 'SELECT 0' }
      },
    })

    const conn = await connect({ binaryMode: true })
    const results1: number[] = []
    const last1 = await conn.query<{ a?: number; b?: number }>({
      text: 'SELECT 1 AS a; SELECT 2 AS b',
      onSimpleResult: (r) => {
        results1.push((r.rows[0]?.a ?? r.rows[0]?.b) as number)
      },
    })
    expect(results1).toEqual([1, 2])
    expect(last1.rows).toEqual([{ b: 2 }])

    const connText = await connect({ binaryMode: false })
    const results2: number[] = []
    await connText.query<{ a?: number; b?: number }>({
      text: 'SELECT 1 AS a; SELECT 2 AS b',
      binary: true,
      onSimpleResult: (r) => {
        results2.push((r.rows[0]?.a ?? r.rows[0]?.b) as number)
      },
    })
    expect(results2).toEqual([1, 2])
    expect(server.messages.filter((m) => m.tag === 'Q')).toHaveLength(2)
    expect(server.messages.filter((m) => m.tag === 'P')).toHaveLength(0)
  })

  it('preserves evicted statement Close(S) when queued binary preflight is aborted before sending', async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const activeStatements = new Set<string>()
    const { connect } = await startHelperServer({
      onDescribe: () => ({ fields: [makeField('v', OID.INT4)] }),
      onQuery: async ({ sql }) => {
        if (sql.includes('SLOW')) {
          await slowGate
        }
        return { fields: [makeField('v', OID.INT4)], rows: [['1']], command: 'SELECT 1' }
      },
    })

    // Also track Close/Parse ordering on the server via raw mock server
    const seenTags: Array<{ tag: string; name?: string }> = []
    const { port } = await startRawMockServer((sock, frames) => {
      for (const f of frames) {
        if (f.tag === FrontendTag.Query) {
          seenTags.push({ tag: 'Q' })
          void slowGate.then(() => {
            sock.write(
              Buffer.concat([
                makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 0\0')),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
          })
        } else if (f.tag === FrontendTag.Close) {
          const kind = String.fromCharCode(f.payload[0]!)
          const end = f.payload.indexOf(0, 1)
          const name = f.payload.subarray(1, end === -1 ? f.payload.length : end).toString('utf8')
          if (kind === 'S') activeStatements.delete(name)
          seenTags.push({ tag: 'C', name })
        } else if (f.tag === FrontendTag.Parse) {
          const end = f.payload.indexOf(0)
          const name = f.payload.subarray(0, end === -1 ? f.payload.length : end).toString('utf8')
          if (activeStatements.has(name)) {
            sock.write(
              encodeErrorResponse({
                code: '42P05',
                message: `prepared statement "${name}" already exists`,
              })
            )
            return
          }
          activeStatements.add(name)
          seenTags.push({ tag: 'P', name })
          sock.write(makeEmptyPacket(BackendTag.ParseComplete))
        } else if (f.tag === FrontendTag.Describe) {
          sock.write(
            Buffer.concat([
              makePacket(BackendTag.ParameterDescription, Buffer.alloc(2)),
              makeEmptyPacket(BackendTag.NoData),
            ])
          )
        } else if (f.tag === FrontendTag.Bind) {
          sock.write(makeEmptyPacket(BackendTag.BindComplete))
        } else if (f.tag === FrontendTag.Execute) {
          sock.write(makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 0\0')))
        } else if (f.tag === FrontendTag.Sync) {
          sock.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
        }
      }
    })
    void connect

    const conn = await Connection.connect({
      host: '127.0.0.1',
      port,
      user: 'alice',
      database: 'mydb',
      sslmode: 'disable',
      prepare: { max: 1 },
    })
    cleanups.push(() => conn.close().catch(() => {}))

    // 1. Prepare named statement A
    await conn.query({ name: 'stmt_a', text: 'SELECT 1' })
    expect(activeStatements.has('stmt_a')).toBe(true)

    // 2. Hold connection with a slow Simple Query
    const slow = conn.query({ text: 'SELECT SLOW', prepare: false })

    // 3. Queue binary statement B (evicts stmt_a) and immediately abort while queued
    const ac = new AbortController()
    const abortedB = conn.query({
      name: 'stmt_b',
      text: 'SELECT 2',
      binary: true,
      signal: ac.signal,
    })
    ac.abort()

    await expect(abortedB).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.outcome === 'not-sent'
    )

    releaseSlow()
    await slow

    // 4. Re-running stmt_a must close stmt_a before re-parsing (no 42P05)
    await expect(conn.query({ name: 'stmt_a', text: 'SELECT 1' })).resolves.toMatchObject({
      command: 'SELECT',
    })
    const closeIdx = seenTags.findIndex((t) => t.tag === 'C' && t.name === 'stmt_a')
    const secondParseIdx = seenTags.findLastIndex((t) => t.tag === 'P' && t.name === 'stmt_a')
    expect(closeIdx).toBeGreaterThan(-1)
    expect(secondParseIdx).toBeGreaterThan(closeIdx)
  })

  it('isolates cached field metadata from caller mutations to QueryResult.fields', async () => {
    const fields = [makeField('id', OID.INT4, 0, 1)]
    const { connect } = await startHelperServer({
      onDescribe: () => ({ fields }),
      onQuery: ({ resultFormats }) => ({
        fields,
        rows: [[resultFormats[0] === 1 ? Buffer.from(int4Bytes(17)) : '17']],
        command: 'SELECT 1',
      }),
    })

    const conn = await connect({ binaryMode: false })
    const res1 = await conn.query('SELECT 17 AS id')
    res1.fields[0]!.name = 'changed_by_caller'

    const res2 = await conn.query({ text: 'SELECT 17 AS id', binary: true })
    expect(res2.rows).toEqual([{ id: 17 }])
    expect(res2.fields[0]?.name).toBe('id')
    res2.fields[0]!.name = 'changed_on_hit'

    const res3 = await conn.query({ text: 'SELECT 17 AS id', binary: true })
    expect(res3.rows).toEqual([{ id: 17 }])
    expect(res3.fields[0]?.name).toBe('id')
  })
})
