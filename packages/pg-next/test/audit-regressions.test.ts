import net from 'node:net'
import { BackendTag, type FieldDescription, FrontendTag, SSL_REQUEST_CODE } from '@pg-neo/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AuthenticationError,
  Connection,
  ConnectionError,
  DatabaseError,
  Pool,
  ProtocolError,
  QueryAbortedError,
} from '../src/index.js'
import {
  encodeDataRow,
  encodeErrorResponse,
  encodeRowDescription,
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

function makeAuthPacket(authCode: number, extra: Buffer = Buffer.alloc(0)): Buffer {
  const payload = Buffer.allocUnsafe(4 + extra.byteLength)
  payload.writeInt32BE(authCode, 0)
  extra.copy(payload, 4)
  return makePacket(BackendTag.Authentication, payload)
}

function makeStartupOk(): Buffer {
  return Buffer.concat([
    makeAuthPacket(0),
    makePacket(BackendTag.ParameterStatus, Buffer.from('server_version\x0016.4\x00', 'utf8')),
    makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
  ])
}

describe('Connection, auth, and protocol regressions', () => {
  const fakeServers: FakePgServer[] = []
  const rawServers: net.Server[] = []
  const rawSockets = new Set<net.Socket>()
  const connections: Connection[] = []

  async function startFakeServer(
    options?: ConstructorParameters<typeof FakePgServer>[0]
  ): Promise<{ server: FakePgServer; port: number }> {
    const server = new FakePgServer(options)
    fakeServers.push(server)
    const port = await server.start()
    return { server, port }
  }

  async function startRawServer(
    onConnection: (socket: net.Socket) => void
  ): Promise<{ server: net.Server; port: number }> {
    const server = net.createServer((socket) => {
      rawSockets.add(socket)
      socket.once('close', () => rawSockets.delete(socket))
      onConnection(socket)
    })
    rawServers.push(server)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address() as net.AddressInfo
    return { server, port: addr.port }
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
      if (conn) await conn.close()
    }
    while (fakeServers.length > 0) {
      const server = fakeServers.pop()
      if (server) await server.close()
    }
    for (const sock of rawSockets) {
      sock.destroy()
    }
    rawSockets.clear()
    while (rawServers.length > 0) {
      const server = rawServers.pop()
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  })

  it('handles concurrent identical queries, pipelines, and encode-error cache rollback cleanly', async () => {
    const { port } = await startFakeServer({
      onDescribe: (sql) => {
        if (sql.includes('AS n')) {
          return { fields: [makeField('n', 23)] }
        }
        return { fields: [] }
      },
      onQuery: ({ sql, params }) => {
        if (sql.includes('AS n')) {
          const val = params[0] ? Buffer.from(params[0]).toString('utf8') : '0'
          return { fields: [makeField('n', 23)], rows: [[val]], command: 'SELECT 1' }
        }
        return { fields: [], rows: [], command: 'SELECT 0' }
      },
    })

    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })

    const [r1, r2] = await Promise.all([
      conn.query('SELECT $1::int AS n', [1]),
      conn.query('SELECT $1::int AS n', [2]),
    ])
    expect(r1.rows).toEqual([{ n: 1 }])
    expect(r2.rows).toEqual([{ n: 2 }])

    const [p1, p2] = await conn.pipeline([
      { text: 'SELECT $1::int AS n, 1 AS p', values: [10] },
      { text: 'SELECT $1::int AS n, 1 AS p', values: [20] },
    ])
    expect(p1?.rows).toEqual([{ n: 10 }])
    expect(p2?.rows).toEqual([{ n: 20 }])

    const circular: Record<string, unknown> = {}
    circular.self = circular
    await expect(
      conn.pipeline([
        { text: 'SELECT $1::int AS n, 2 AS bad', values: [30] },
        { text: 'SELECT $1::int AS n, $2 AS obj', values: [40, circular] },
      ])
    ).rejects.toThrow(TypeError)

    // Neither statement should remain stuck as a half-baked pending cache entry.
    const recover1 = await conn.query('SELECT $1::int AS n, 2 AS bad', [31])
    expect(recover1.rows).toEqual([{ n: 31 }])
    const recover2 = await conn.query('SELECT $1::int AS n, $2 AS obj', [41, { ok: true }])
    expect(recover2.rows).toEqual([{ n: 41 }])
  })

  it.each([
    {
      label: 'cleartext password',
      packet: makeAuthPacket(3),
      assertNoPasswordSent: true,
    },
    {
      label: 'MD5 password',
      packet: makeAuthPacket(5, Buffer.from([1, 2, 3, 4])),
      assertNoPasswordSent: true,
    },
    {
      label: 'direct AuthenticationOk',
      packet: makeStartupOk(),
      assertNoPasswordSent: false,
    },
    {
      label: 'non-PLUS SASL',
      packet: makeAuthPacket(10, Buffer.from('SCRAM-SHA-256\0\0', 'utf8')),
      assertNoPasswordSent: false,
    },
  ])('rejects $label when channel_binding=require', async ({ packet, assertNoPasswordSent }) => {
    const tagsReceived: number[] = []
    const { port } = await startRawServer((socket) => {
      let phase: 'startup' | 'auth' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            const code = buf.readInt32BE(4)
            buf = buf.subarray(len)
            if (code === SSL_REQUEST_CODE) {
              socket.write(Buffer.from('N'))
              continue
            }
            phase = 'auth'
            socket.write(packet)
          } else {
            if (buf.byteLength < 5) return
            const tag = buf[0]!
            const len = buf.readInt32BE(1)
            if (buf.byteLength < 1 + len) return
            tagsReceived.push(tag)
            buf = buf.subarray(1 + len)
          }
        }
      })
    })

    await expect(
      Connection.connect({
        host: '127.0.0.1',
        port,
        sslmode: 'disable',
        channel_binding: 'require',
        password: 'secret',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof AuthenticationError && err.code === 'CHANNEL_BINDING_FAILED'
    )

    if (assertNoPasswordSent) {
      expect(tagsReceived).not.toContain(FrontendTag.Password)
    }
  })

  it('rejects AuthenticationOk when server skips AuthenticationSASLFinal under prefer', async () => {
    const skippedFinal = await startRawServer((socket) => {
      let phase: 'startup' | 'sasl' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            buf = buf.subarray(len)
            phase = 'sasl'
            socket.write(makeAuthPacket(10, Buffer.from('SCRAM-SHA-256\0\0', 'utf8')))
          } else {
            if (buf.byteLength < 5) return
            const len = buf.readInt32BE(1)
            if (buf.byteLength < 1 + len) return
            buf = buf.subarray(1 + len)
            socket.write(makeStartupOk())
          }
        }
      })
    })
    await expect(
      Connection.connect({
        host: '127.0.0.1',
        port: skippedFinal.port,
        sslmode: 'disable',
        channel_binding: 'prefer',
        password: 'secret',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof AuthenticationError && err.code === 'SCRAM_ERROR'
    )
  })

  it('enforces connectTimeoutMs and AbortSignal when TCP connects but startup stays silent', async () => {
    const { port } = await startRawServer((socket) => {
      socket.on('data', () => {
        // Intentionally ignore startup packet
      })
    })

    const started = Date.now()
    await expect(
      Connection.connect({
        host: '127.0.0.1',
        port,
        sslmode: 'disable',
        connectTimeoutMs: 80,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_TIMEOUT'
    )
    expect(Date.now() - started).toBeLessThan(1000)

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 40)
    try {
      await expect(
        Connection.connect(
          {
            host: '127.0.0.1',
            port,
            sslmode: 'disable',
            connectTimeoutMs: 0,
          },
          {},
          ac.signal
        )
      ).rejects.toBeInstanceOf(QueryAbortedError)
    } finally {
      clearTimeout(timer)
    }
  })

  it('treats connectTimeoutMs: 0 as disabled rather than an immediate 0ms timeout', async () => {
    const { port } = await startRawServer((socket) => {
      let buf: Buffer = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.byteLength < 8) return
        const len = buf.readInt32BE(0)
        if (buf.byteLength < len) return
        buf = buf.subarray(len)
        setTimeout(() => {
          if (!socket.destroyed) socket.write(makeStartupOk())
        }, 30)
      })
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      connectTimeoutMs: 0,
    })
    expect(conn.state).toBe('ready')
  })

  it('sends OID 0 in text mode unless explicit types are provided, while binary mode infers OIDs', async () => {
    const { server, port } = await startFakeServer({
      onQuery: () => ({ fields: [], rows: [], command: 'SELECT 1' }),
    })
    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })

    await conn.query('SELECT $1, $2', [5, ['a', 'b']])
    await conn.query({ text: 'SELECT $1::int AS explicit_t', values: [5], types: [23] })
    await conn.query({ text: 'SELECT $1 AS bin_t', values: [5], binary: true })

    const parses = server.messages.filter((m) => m.tag === 'P')
    expect(parses.map((m) => m.types)).toEqual([[], [23], []])
  })

  it('answers CopyInResponse with CopyFail (and Sync in extended mode) and keeps connection usable afterward', async () => {
    const receivedTags: number[] = []
    let queryNum = 0
    let copyMode: 'simple' | 'extended' | null = null
    const { port } = await startRawServer((socket) => {
      let phase: 'startup' | 'ready' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      let inError = false
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            buf = buf.subarray(len)
            phase = 'ready'
            socket.write(
              Buffer.concat([
                makeAuthPacket(0),
                makePacket(
                  BackendTag.ParameterStatus,
                  Buffer.from('server_version\x0016.4\x00', 'utf8')
                ),
                makePacket(BackendTag.BackendKeyData, Buffer.from([0, 0, 0x04, 0xd2, 1, 2, 3, 4])),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
            continue
          }
          if (buf.byteLength < 5) return
          const tag = buf[0]!
          const len = buf.readInt32BE(1)
          if (buf.byteLength < 1 + len) return
          receivedTags.push(tag)
          buf = buf.subarray(1 + len)

          if (copyMode !== null) {
            if (tag === FrontendTag.CopyFail) {
              const mode = copyMode
              copyMode = null
              inError = true
              socket.write(
                encodeErrorResponse({ code: '57014', message: 'COPY FROM STDIN is not supported' })
              )
              if (mode === 'simple') {
                // Simple query completes without extra Sync
                inError = false
                socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
              }
            }
            // Initial Sync sent inside CopyIn is consumed/ignored until CopyFail + fresh Sync
            continue
          }

          if (tag === FrontendTag.Sync) {
            inError = false
            socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
            continue
          }
          if (inError) continue

          if (tag === FrontendTag.Query) {
            queryNum++
            if (queryNum === 1) {
              copyMode = 'simple'
              socket.write(makePacket(BackendTag.CopyInResponse, Buffer.from([0, 0, 0])))
            } else {
              socket.write(
                Buffer.concat([
                  encodeRowDescription([makeField('ok', 23)]),
                  encodeDataRow(['1']),
                  makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0', 'utf8')),
                  makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
                ])
              )
            }
          } else if (tag === FrontendTag.Parse) {
            socket.write(makeEmptyPacket(BackendTag.ParseComplete))
          } else if (tag === FrontendTag.Describe) {
            socket.write(
              Buffer.concat([
                makePacket(BackendTag.ParameterDescription, Buffer.from([0, 0])),
                makeEmptyPacket(BackendTag.NoData),
              ])
            )
          } else if (tag === FrontendTag.Bind) {
            socket.write(makeEmptyPacket(BackendTag.BindComplete))
          } else if (tag === FrontendTag.Execute) {
            copyMode = 'extended'
            socket.write(makePacket(BackendTag.CopyInResponse, Buffer.from([0, 0, 0])))
          }
        }
      })
    })

    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })
    await expect(conn.query({ text: 'COPY t FROM STDIN', prepare: false })).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '57014'
    )
    expect(receivedTags).toContain(FrontendTag.CopyFail)

    // Default extended/auto-prepare path: CopyFail must be followed by Sync
    const extTagsStart = receivedTags.length
    await expect(conn.query('COPY t FROM STDIN')).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '57014'
    )
    const extTags = receivedTags.slice(extTagsStart)
    const copyFailIdx = extTags.indexOf(FrontendTag.CopyFail)
    expect(copyFailIdx).toBeGreaterThan(-1)
    expect(extTags[copyFailIdx + 1]).toBe(FrontendTag.Sync)

    const next = await conn.query({ text: 'SELECT 1 AS ok', prepare: false })
    expect(next.rows).toEqual([{ ok: 1 }])
  })

  it('preserves valid prepared entry after Execute error and removes invalid entry after Parse error', async () => {
    let call = 0
    const fake = await startFakeServer({
      onDescribe: () => ({ paramTypes: [23], fields: [makeField('id', 23)] }),
      onQuery: () => {
        call++
        if (call === 1) {
          return { error: { code: '23505', message: 'duplicate key value' } }
        }
        return { fields: [makeField('id', 23)], rows: [['1']], command: 'INSERT 0 1' }
      },
    })
    const conn1 = await openConnection({ host: '127.0.0.1', port: fake.port, sslmode: 'disable' })
    await expect(conn1.query('INSERT INTO u VALUES ($1) RETURNING id', [1])).rejects.toBeInstanceOf(
      DatabaseError
    )
    const okRes = await conn1.query('INSERT INTO u VALUES ($1) RETURNING id', [2])
    expect(okRes.rows).toEqual([{ id: 1 }])
    expect(fake.server.messages.filter((m) => m.tag === 'P')).toHaveLength(1)

    // Raw server returning ErrorResponse directly on first Parse
    let parseCount = 0
    const raw = await startRawServer((socket) => {
      let phase: 'startup' | 'ready' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      let failCurrentPipeline = false
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            buf = buf.subarray(len)
            phase = 'ready'
            socket.write(
              Buffer.concat([
                makeAuthPacket(0),
                makePacket(
                  BackendTag.ParameterStatus,
                  Buffer.from('server_version\x0016.4\x00', 'utf8')
                ),
                makePacket(BackendTag.BackendKeyData, Buffer.from([0, 0, 0x04, 0xd2, 1, 2, 3, 4])),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
            continue
          }
          if (buf.byteLength < 5) return
          const tag = buf[0]!
          const len = buf.readInt32BE(1)
          if (buf.byteLength < 1 + len) return
          buf = buf.subarray(1 + len)

          if (tag === FrontendTag.Sync) {
            failCurrentPipeline = false
            socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
            continue
          }
          if (failCurrentPipeline) continue

          if (tag === FrontendTag.Parse) {
            parseCount++
            if (parseCount === 1) {
              failCurrentPipeline = true
              socket.write(encodeErrorResponse({ code: '42601', message: 'syntax error' }))
            } else {
              socket.write(makeEmptyPacket(BackendTag.ParseComplete))
            }
          } else if (tag === FrontendTag.Describe) {
            socket.write(
              Buffer.concat([
                makePacket(BackendTag.ParameterDescription, Buffer.from([0, 0])),
                encodeRowDescription([makeField('id', 23)]),
              ])
            )
          } else if (tag === FrontendTag.Bind) {
            socket.write(makeEmptyPacket(BackendTag.BindComplete))
          } else if (tag === FrontendTag.Execute) {
            socket.write(
              Buffer.concat([
                encodeDataRow(['9']),
                makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0', 'utf8')),
              ])
            )
          }
        }
      })
    })
    const conn2 = await openConnection({ host: '127.0.0.1', port: raw.port, sslmode: 'disable' })
    await expect(conn2.query('BAD SQL')).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '42601'
    )
    const recovered = await conn2.query('BAD SQL')
    expect(recovered.rows).toEqual([{ id: 9 }])
    expect(parseCount).toBe(2)
  })

  it('cancels pipeline when AbortSignal fires after step 0 already completed', async () => {
    const { server, port } = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: ({ sql }) => {
        if (sql.includes('FAST')) {
          return { fields: [makeField('n', 23)], rows: [['1']], command: 'SELECT 1' }
        }
        return { fields: [makeField('n', 23)], rows: [['2']], command: 'SELECT 1', delayMs: 250 }
      },
    })
    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 35)
    try {
      await expect(
        conn.pipeline(['SELECT 1 AS FAST', 'SELECT 2 AS SLOW'], { signal: ac.signal })
      ).rejects.toBeInstanceOf(QueryAbortedError)
    } finally {
      clearTimeout(timer)
    }
    await vi.waitFor(() => {
      expect(server.cancelRequests.length).toBeGreaterThanOrEqual(1)
    })
    const healthy = await conn.query('SELECT 1 AS FAST')
    expect(healthy.rows).toEqual([{ n: 1 }])
  })

  it('preserves custom errors thrown from onRow instead of wrapping in ProtocolError', async () => {
    class CustomRowError extends Error {}

    const { port } = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: () => ({
        fields: [makeField('n', 23)],
        rows: [['1']],
        command: 'SELECT 1',
      }),
    })
    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })

    await expect(
      conn.query({
        text: 'SELECT 1',
        onRow: () => {
          throw new CustomRowError('row boom')
        },
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof CustomRowError && err.message === 'row boom'
    )
  })

  it('assigns __proto__ column as an own data property without mutating prototype', async () => {
    const { port } = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('__proto__', 25)] }),
      onQuery: () => ({
        fields: [makeField('__proto__', 25)],
        rows: [['safe']],
        command: 'SELECT 1',
      }),
    })
    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })

    const res = await conn.query('SELECT 1 AS "__proto__"')
    const row = res.rows[0] as Record<string, unknown>
    expect(Object.hasOwn(row, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(row, '__proto__')?.value).toBe('safe')
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
  })

  it('clears skipped pipeline steps from pending cache so subsequent calls cache cleanly', async () => {
    const { server, port } = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: ({ sql }) => {
        if (sql === 'SELECT FAIL_PIPE') {
          return { error: { code: '22012', message: 'boom' } }
        }
        return {
          fields: [makeField('n', 23)],
          rows: [['1']],
          command: 'SELECT 1',
        }
      },
    })
    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })

    const skippedSql = 'SELECT AFTER_FAIL_PIPE'
    await expect(conn.pipeline(['SELECT FAIL_PIPE', skippedSql])).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '22012'
    )

    await expect(conn.query(skippedSql)).resolves.toMatchObject({ rows: [{ n: 1 }] })
    await expect(conn.query(skippedSql)).resolves.toMatchObject({ rows: [{ n: 1 }] })

    const parsesForSkipped = server.messages.filter((m) => m.tag === 'P' && m.sql === skippedSql)
    expect(parsesForSkipped).toHaveLength(1)
    expect(parsesForSkipped[0]?.name).toMatch(/^_pgn_/)
  })

  it('handles binaryMode:true Describe(S) format:0, one-shot text fallback, concurrent Promise.all, and Cursor cache reuse', async () => {
    const observedResultFormats: Array<{ sql: string; resultFormats: number[] }> = []
    const fields = [makeField('n', 23, 0, 1), makeField('t', 1083, 0, 2)]

    const { server, port } = await startFakeServer({
      onDescribe: () => ({ fields }),
      onQuery: ({ sql, resultFormats }) => {
        observedResultFormats.push({ sql, resultFormats: [...resultFormats] })
        const firstIsBinary = resultFormats[0] === 1
        const secondIsBinary = (resultFormats[1] ?? resultFormats[0]) === 1
        return {
          fields,
          rows: [
            [
              firstIsBinary ? Buffer.from([0, 0, 0, 42]) : '42',
              secondIsBinary ? Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]) : '12:34:56',
            ],
          ],
          command: 'SELECT 1',
        }
      },
    })
    const conn = await openConnection({
      host: '127.0.0.1',
      port,
      sslmode: 'disable',
      binaryMode: true,
    })

    // 1. Prepared query (miss -> Describe(S) returns format:0 -> cached Bind sends [1, 0]) and cache hit
    await expect(conn.query('SELECT BIN_AND_TIME')).resolves.toMatchObject({
      rows: [{ n: 42, t: '12:34:56' }],
    })
    await expect(conn.query('SELECT BIN_AND_TIME')).resolves.toMatchObject({
      rows: [{ n: 42, t: '12:34:56' }],
    })

    // 2. Unprepared one-shot query forces text [0] safely instead of blind [1]
    await expect(conn.query({ text: 'SELECT ONESHOT_BIN', prepare: false })).resolves.toMatchObject(
      {
        rows: [{ n: 42, t: '12:34:56' }],
      }
    )
    expect(
      observedResultFormats.find((o) => o.sql === 'SELECT ONESHOT_BIN')?.resultFormats
    ).toEqual([0])

    // 3. Concurrent identical queries in binaryMode (2nd hits pending entry -> safe text one-shot)
    const [r1, r2] = await Promise.all([
      conn.query('SELECT CONC_BIN'),
      conn.query('SELECT CONC_BIN'),
    ])
    expect(r1.rows).toEqual([{ n: 42, t: '12:34:56' }])
    expect(r2.rows).toEqual([{ n: 42, t: '12:34:56' }])
    expect(
      observedResultFormats
        .filter((o) => o.sql === 'SELECT CONC_BIN')
        .map((o) => o.resultFormats)
        .sort((a, b) => a.length - b.length)
    ).toEqual([[0], [1, 0]])

    // 4. Statement prepared by Cursor reuses accurate column formats on subsequent Connection.query
    const parsesBeforeCursor = server.messages.filter((m) => m.tag === 'P').length
    const cursor = conn.cursor<{ n: number; t: string }>('SELECT CURSOR_CACHE')
    await expect(cursor.read(1)).resolves.toEqual([{ n: 42, t: '12:34:56' }])
    await cursor.close()

    await expect(conn.query('SELECT CURSOR_CACHE')).resolves.toMatchObject({
      rows: [{ n: 42, t: '12:34:56' }],
    })
    expect(server.messages.filter((m) => m.tag === 'P')).toHaveLength(parsesBeforeCursor + 1)
  })

  it('never hangs in binaryMode when the connection closes right after Describe(S)', async () => {
    const startDropAfterDescribeServer = () =>
      startRawServer((socket) => {
        let phase: 'startup' | 'ready' = 'startup'
        let buf: Buffer = Buffer.alloc(0)
        let replied = false
        socket.on('data', (chunk: Buffer) => {
          if (replied) return
          buf = Buffer.concat([buf, chunk])
          while (buf.byteLength > 0) {
            if (phase === 'startup') {
              if (buf.byteLength < 8) return
              const len = buf.readInt32BE(0)
              if (buf.byteLength < len) return
              buf = buf.subarray(len)
              phase = 'ready'
              socket.write(makeStartupOk())
              continue
            }
            if (buf.byteLength < 5) return
            const tag = buf[0]!
            const len = buf.readInt32BE(1)
            if (buf.byteLength < 1 + len) return
            buf = buf.subarray(1 + len)

            if (tag === FrontendTag.Sync) {
              replied = true
              // Reply to Describe('S') and immediately close TCP before the follow-up Bind/Execute
              socket.end(
                Buffer.concat([
                  makeEmptyPacket(BackendTag.ParseComplete),
                  makePacket(BackendTag.ParameterDescription, Buffer.from([0, 0])),
                  encodeRowDescription([makeField('n', 23)]),
                  makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
                ])
              )
              return
            }
          }
        })
      })

    const raw1 = await startDropAfterDescribeServer()
    const conn1 = await openConnection({
      host: '127.0.0.1',
      port: raw1.port,
      sslmode: 'disable',
      binaryMode: true,
    })
    await expect(conn1.query('SELECT 1 AS n')).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_CLOSED'
    )
    expect(conn1.state).toBe('closed')

    const raw2 = await startDropAfterDescribeServer()
    const conn2 = await openConnection({
      host: '127.0.0.1',
      port: raw2.port,
      sslmode: 'disable',
      binaryMode: true,
    })
    await expect(conn2.pipeline(['SELECT 1 AS n'])).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_CLOSED'
    )
    expect(conn2.state).toBe('closed')

    // Also test direct post-Describe closure when connection closes before microtask resumes
    const fake = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: () => ({
        fields: [makeField('n', 23)],
        rows: [[Buffer.from([0, 0, 0, 1])]],
        command: 'SELECT 1',
      }),
    })
    const conn3 = await openConnection({
      host: '127.0.0.1',
      port: fake.port,
      sslmode: 'disable',
      binaryMode: true,
    })
    // Warm up binary cache entry, then drop socket while dispatching concurrent binary queries
    await expect(conn3.query('SELECT 1 AS n')).resolves.toMatchObject({ rows: [{ n: 1 }] })
    const p1 = conn3.query('SELECT 1 AS n')
    const p2 = conn3.query('SELECT 2 AS n')
    fake.server.dropConnections()
    const [r1, r2] = await Promise.allSettled([p1, p2])
    expect([r1.status, r2.status]).toContain('rejected')
    expect(['closed', 'broken']).toContain(conn3.state)
  })

  it('reports negotiatedMinorVersion accurately for accepted 3.2 and NegotiateProtocolVersion downgrade', async () => {
    const server32 = await startFakeServer({ authMode: 'trust', negotiateTo30: false })
    const conn32 = await openConnection({
      host: '127.0.0.1',
      port: server32.port,
      sslmode: 'disable',
      protocolVersion: '3.2',
    })
    expect(conn32.negotiatedMinorVersion).toBe(2)

    const server30 = await startFakeServer({ authMode: 'trust', negotiateTo30: true })
    const conn30 = await openConnection({
      host: '127.0.0.1',
      port: server30.port,
      sslmode: 'disable',
      protocolVersion: '3.2',
    })
    expect(conn30.negotiatedMinorVersion).toBe(0)
  })

  it('waits for CancelRequest socket close and Sync barrier before sending the next query after a racing timeout', async () => {
    let cancelSocketClosed = false
    let syncBarrierSeenAfterClose = false
    let secondQuerySawLateCancel = false
    let strayCancelPending = false

    const raw = await startRawServer((socket) => {
      let phase: 'startup' | 'ready' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      let syncCount = 0
      let queryCount = 0

      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            const code = buf.readInt32BE(4)
            buf = buf.subarray(len)

            if (code === 80877102) {
              // CancelRequest socket: wait until query 1 already finished (~25ms), then set stray flag & close
              setTimeout(() => {
                strayCancelPending = true
                cancelSocketClosed = true
                socket.end()
              }, 50)
              return
            }

            phase = 'ready'
            socket.write(
              Buffer.concat([
                makeAuthPacket(0),
                makePacket(
                  BackendTag.ParameterStatus,
                  Buffer.from('server_version\x0016.4\x00', 'utf8')
                ),
                makePacket(BackendTag.BackendKeyData, Buffer.from([0, 0, 0x04, 0xd2, 1, 2, 3, 4])),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
            continue
          }

          if (buf.byteLength < 5) return
          const tag = buf[0]!
          const len = buf.readInt32BE(1)
          if (buf.byteLength < 1 + len) return
          buf = buf.subarray(1 + len)

          if (tag === FrontendTag.Parse) {
            queryCount++
            socket.write(makeEmptyPacket(BackendTag.ParseComplete))
          } else if (tag === FrontendTag.Bind) {
            socket.write(makeEmptyPacket(BackendTag.BindComplete))
          } else if (tag === FrontendTag.Describe) {
            socket.write(
              Buffer.concat([
                makePacket(BackendTag.ParameterDescription, Buffer.from([0, 0])),
                encodeRowDescription([makeField('ok', 23)]),
              ])
            )
          } else if (tag === FrontendTag.Execute) {
            if (queryCount === 1) {
              // Query 1 finishes normally right after client timeout (before cancel socket closes!)
              setTimeout(() => {
                socket.write(
                  Buffer.concat([
                    encodeDataRow(['1']),
                    makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0', 'utf8')),
                    makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
                  ])
                )
              }, 25)
            } else {
              // Query 2: if stray cancel hadn't been absorbed by the Sync barrier, fail with 57014
              if (strayCancelPending || !cancelSocketClosed) {
                secondQuerySawLateCancel = true
                strayCancelPending = false
                socket.write(
                  encodeErrorResponse({
                    code: '57014',
                    message: 'canceling statement due to user request',
                  })
                )
              } else {
                socket.write(
                  Buffer.concat([
                    encodeDataRow(['2']),
                    makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0', 'utf8')),
                  ])
                )
              }
            }
          } else if (tag === FrontendTag.Sync) {
            syncCount++
            if (syncCount === 1) {
              // Query 1 Sync is paired with Execute above (after 25ms)
            } else if (syncCount === 2 && queryCount === 1) {
              // Sync barrier injected between Q1 and Q2!
              expect(cancelSocketClosed).toBe(true)
              syncBarrierSeenAfterClose = true
              if (strayCancelPending) {
                strayCancelPending = false
                socket.write(
                  encodeErrorResponse({
                    code: '57014',
                    message: 'canceling statement due to user request',
                  })
                )
              }
              socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
            } else if (queryCount === 2) {
              socket.write(makePacket(BackendTag.ReadyForQuery, Buffer.from('I')))
            }
          }
        }
      })
    })

    const conn = await openConnection({
      host: '127.0.0.1',
      port: raw.port,
      sslmode: 'disable',
    })

    await expect(conn.query({ text: 'SELECT 1 AS ok', timeoutMs: 10 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QueryAbortedError &&
        err.code === 'QUERY_TIMEOUT' &&
        err.outcome === 'unknown' &&
        err.safeToRetry === false
    )

    const next = await conn.query<{ ok: number }>('SELECT 2 AS ok')
    expect(next.rows).toEqual([{ ok: 2 }])
    expect(cancelSocketClosed).toBe(true)
    expect(syncBarrierSeenAfterClose).toBe(true)
    expect(secondQuerySawLateCancel).toBe(false)
  })

  it('keeps connection ready after row decode error, rejects non-UTF8 client_encoding, supports named query without text, unrefs idle pool sockets, and captures caller stacks', async () => {
    let failDecode = true
    const { server, port } = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('n', 23)] }),
      onQuery: ({ sql }) => {
        if (sql.includes('PG_ERR')) {
          return { error: { code: '42601', message: 'syntax error' } }
        }
        return { fields: [makeField('n', 23)], rows: [['42']], command: 'SELECT 1' }
      },
    })

    // 1. Non-UTF8 client_encoding rejected at config time
    expect(
      () =>
        new Connection({ host: '127.0.0.1', port, sslmode: 'disable', client_encoding: 'WIN1251' })
    ).toThrow(RangeError)

    // 2. Decode error keeps Connection 'ready' for subsequent queries
    const conn = await openConnection({ host: '127.0.0.1', port, sslmode: 'disable' })
    const badRegistry = conn.config.typeRegistry.withCodecs([
      {
        oid: 23,
        decodeText: () => {
          if (failDecode) throw new SyntaxError('boom decode')
          return 42
        },
      },
    ])
    await expect(conn.query({ text: 'SELECT 1', typeRegistry: badRegistry })).rejects.toThrow(
      /boom decode/
    )
    expect(conn.state).toBe('ready')
    failDecode = false
    await expect(conn.query('SELECT 1')).resolves.toMatchObject({ rows: [{ n: 42 }] })

    // 3. Named query without text reuses prepared statement and rejects duplicate name with different SQL
    await expect(conn.query({ name: 'q_named', text: 'SELECT 42 AS n' })).resolves.toMatchObject({
      rows: [{ n: 42 }],
    })
    await expect(conn.query({ name: 'q_named', values: [] })).resolves.toMatchObject({
      rows: [{ n: 42 }],
    })
    expect(server.messages.filter((m) => m.tag === 'P' && m.name === 'q_named')).toHaveLength(1)
    await expect(conn.query({ name: 'q_named', text: 'SELECT 99 AS n' })).rejects.toThrow(
      /Prepared statements must be unique/i
    )

    // 4. Async caller stack trace includes caller frame (not stuck at FrameReader.parseFrame)
    async function triggerAsyncDbError(): Promise<void> {
      await conn.query('SELECT PG_ERR')
    }
    try {
      await triggerAsyncDbError()
      expect.unreachable('expected DatabaseError')
    } catch (err) {
      expect(err).toBeInstanceOf(DatabaseError)
      expect((err as Error).stack).toContain('triggerAsyncDbError')
    }

    // 5. allowExitOnIdle calls unref/ref on idle pooled sockets
    const unrefSpy = vi.spyOn(Connection.prototype, 'unref')
    const refSpy = vi.spyOn(Connection.prototype, 'ref')
    const pool = new Pool({ host: '127.0.0.1', port, sslmode: 'disable', max: 1 })
    const pc = await pool.connect()
    pc.release()
    expect(unrefSpy).toHaveBeenCalled()
    const pc2 = await pool.connect()
    expect(refSpy).toHaveBeenCalled()
    pc2.release()
    await pool.end()
    unrefSpy.mockRestore()
    refSpy.mockRestore()

    // 6. Runtime ParameterStatus non-UTF8 client_encoding fails query, marks connection broken, and lets Pool evict it
    const { port: rawPort } = await startRawServer((socket) => {
      let phase: 'startup' | 'ready' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      let pendingNonUtf8: string | undefined
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            buf = buf.subarray(len)
            phase = 'ready'
            socket.write(makeStartupOk())
            continue
          }
          if (buf.byteLength < 5) return
          const tag = buf[0]
          const len = buf.readInt32BE(1)
          if (buf.byteLength < 1 + len) return
          const packet = buf.subarray(0, 1 + len)
          buf = buf.subarray(1 + len)
          if (tag === FrontendTag.Parse && packet.toString('utf8').includes('WIN1251')) {
            pendingNonUtf8 = 'WIN1251'
          } else if (tag === FrontendTag.Parse && packet.toString('utf8').includes('LATIN1')) {
            pendingNonUtf8 = 'LATIN1'
          }
          if (tag === FrontendTag.Sync) {
            if (pendingNonUtf8 !== undefined) {
              const enc = pendingNonUtf8
              pendingNonUtf8 = undefined
              socket.write(
                Buffer.concat([
                  makePacket(BackendTag.ParseComplete, Buffer.alloc(0)),
                  makePacket(BackendTag.BindComplete, Buffer.alloc(0)),
                  makePacket(BackendTag.CommandComplete, Buffer.from('SET\0')),
                  makePacket(BackendTag.ParameterStatus, Buffer.from(`client_encoding\0${enc}\0`)),
                  makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
                ])
              )
            } else {
              socket.write(
                Buffer.concat([
                  makePacket(BackendTag.ParseComplete, Buffer.alloc(0)),
                  makePacket(BackendTag.BindComplete, Buffer.alloc(0)),
                  makePacket(BackendTag.NoData, Buffer.alloc(0)),
                  makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
                  makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
                ])
              )
            }
          }
        }
      })
    })
    const rawConn = await openConnection({ host: '127.0.0.1', port: rawPort, sslmode: 'disable' })
    await expect(rawConn.query("SET client_encoding = 'WIN1251'")).rejects.toBeInstanceOf(
      ProtocolError
    )
    expect(rawConn.state).toBe('broken')
    await expect(rawConn.query('SELECT 1')).rejects.toBeInstanceOf(ProtocolError)

    const encPool = new Pool({ host: '127.0.0.1', port: rawPort, sslmode: 'disable', max: 1 })
    await expect(encPool.query("SET client_encoding = 'LATIN1'")).rejects.toBeInstanceOf(
      ProtocolError
    )
    for (let i = 0; i < 10; i++) {
      const res = await encPool.query('SELECT 1')
      expect(res.command).toBe('SELECT')
    }
    expect(encPool.stats().destroyedTotal).toBeGreaterThanOrEqual(1)
    await encPool.end()
  })

  it('blocks non-UTF8 client_encoding in pipeline pre-send and rejects indirect ParameterStatus before resolving', async () => {
    const { server: pipeFake, port: pipePort } = await startFakeServer({
      onDescribe: () => ({ fields: [makeField('txt', 25)] }),
      onQuery: ({ sql }) => ({
        fields: [makeField('txt', 25)],
        rows: [[sql.includes('LATIN1') ? 'literal-ok' : 'utf8-ok']],
        command: 'SELECT 1',
      }),
    })
    const pipeConn = await openConnection({ host: '127.0.0.1', port: pipePort, sslmode: 'disable' })

    const beforeParses = pipeFake.messages.filter((m) => m.tag === 'P').length
    await expect(
      pipeConn.pipeline([
        "SET client_encoding = 'LATIN1'",
        { text: 'INSERT INTO t VALUES ($1)', values: ['é€Привет'] },
      ])
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === 'UNSUPPORTED_ENCODING'
    )
    await expect(
      pipeConn.pipeline(
        ["SET client_encoding = 'LATIN1'", { text: 'INSERT INTO t VALUES ($1)', values: ['é€'] }],
        { continueOnError: true }
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === 'UNSUPPORTED_ENCODING'
    )
    await expect(pipeConn.pipeline(["SET NAMES 'LATIN1'", 'SELECT 1'])).rejects.toBeInstanceOf(
      ProtocolError
    )
    await expect(
      pipeConn.pipeline(["SELECT set_config('client_encoding', 'LATIN1', false)", 'SELECT 1'])
    ).rejects.toBeInstanceOf(ProtocolError)
    // Nothing was sent on the wire and connection remains clean ready.
    expect(pipeFake.messages.filter((m) => m.tag === 'P').length).toBe(beforeParses)
    expect(pipeConn.state).toBe('ready')

    const allowed = await pipeConn.pipeline([
      "SET client_encoding = 'UTF8'",
      "SELECT 'SET client_encoding = LATIN1' AS txt",
    ])
    expect(allowed).toHaveLength(2)

    // Indirect server-side ParameterStatus arriving after CommandComplete in a pipeline batch
    // must reject the pipeline instead of settling false success on CommandComplete.
    const { port: indirectPort } = await startRawServer((socket) => {
      let phase: 'startup' | 'ready' = 'startup'
      let buf: Buffer = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.byteLength > 0) {
          if (phase === 'startup') {
            if (buf.byteLength < 8) return
            const len = buf.readInt32BE(0)
            if (buf.byteLength < len) return
            buf = buf.subarray(len)
            phase = 'ready'
            socket.write(makeStartupOk())
            continue
          }
          if (buf.byteLength < 5) return
          const tag = buf[0]
          const len = buf.readInt32BE(1)
          if (buf.byteLength < 1 + len) return
          buf = buf.subarray(1 + len)
          if (tag === FrontendTag.Sync) {
            socket.write(
              Buffer.concat([
                makePacket(BackendTag.ParseComplete, Buffer.alloc(0)),
                makePacket(BackendTag.BindComplete, Buffer.alloc(0)),
                makePacket(BackendTag.NoData, Buffer.alloc(0)),
                makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
                makePacket(BackendTag.ParseComplete, Buffer.alloc(0)),
                makePacket(BackendTag.BindComplete, Buffer.alloc(0)),
                makePacket(BackendTag.NoData, Buffer.alloc(0)),
                makePacket(BackendTag.CommandComplete, Buffer.from('SELECT 1\0')),
                makePacket(BackendTag.ParameterStatus, Buffer.from('client_encoding\0LATIN1\0')),
                makePacket(BackendTag.ReadyForQuery, Buffer.from('I')),
              ])
            )
          }
        }
      })
    })
    const indirectConn = await openConnection({
      host: '127.0.0.1',
      port: indirectPort,
      sslmode: 'disable',
    })
    await expect(indirectConn.pipeline(['SELECT switch_enc()', 'SELECT 1'])).rejects.toSatisfy(
      (err: unknown) => err instanceof ProtocolError && err.code === 'UNSUPPORTED_ENCODING'
    )
    expect(indirectConn.state).toBe('broken')
  })
})
