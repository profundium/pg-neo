import type { FieldDescription } from '@pg-neo/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuthenticationError,
  BudgetExceededError,
  Connection,
  ConnectionError,
  DatabaseError,
  QueryAbortedError,
} from '../src/index.js'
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

  it('enforces maxRows, maxResultBytes, and maxQueueDepth budgets while keeping connection healthy', async () => {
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
        if (ctx.sql.includes('SLOW')) {
          return {
            delayMs: 80,
            fields: [makeField('v', 23)],
            rows: [['1']],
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
      maxQueueDepth: 2,
    })

    await expect(conn.query('SELECT MANY_ROWS')).rejects.toSatisfy(
      (err: unknown) => err instanceof BudgetExceededError && err.code === 'MAX_ROWS_EXCEEDED'
    )
    await expect(conn.query('SELECT BIG_BYTES')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BudgetExceededError && err.code === 'MAX_RESULT_BYTES_EXCEEDED'
    )

    const p1 = conn.query('SELECT SLOW 1')
    const p2 = conn.query('SELECT SLOW 2')
    const p3 = conn.query('SELECT SLOW 3')
    const p4 = conn.query('SELECT FAST 4')
    await expect(p4).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BudgetExceededError && err.code === 'MAX_QUEUE_DEPTH_EXCEEDED'
    )
    await Promise.all([p1, p2, p3])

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
