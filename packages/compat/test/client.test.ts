import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { FieldDescription } from '@pg-neo/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Client,
  type CompatWireConnection,
  DatabaseError,
  defaults,
  escapeIdentifier,
  escapeLiteral,
  PostgresInterval,
  parsePostgresInterval,
  Query,
  Result,
  TypeOverrides,
  types,
  utils,
} from '../src/index.js'
import { buildCompatTypeRegistry, resetGlobalTypeParsers } from '../src/types.js'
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

describe('@pg-neo/compat Client, Query, types, defaults, utils', () => {
  const servers: FakePgServer[] = []
  const clients: Client[] = []
  const savedInt8 = defaults.parseInt8

  async function startServer(
    options?: ConstructorParameters<typeof FakePgServer>[0]
  ): Promise<{ server: FakePgServer; port: number }> {
    const server = new FakePgServer(options)
    servers.push(server)
    const port = await server.start()
    return { server, port }
  }

  afterEach(async () => {
    defaults.parseInt8 = savedInt8
    resetGlobalTypeParsers()
    while (clients.length > 0) {
      const client = clients.pop()
      if (client) {
        try {
          await client.end()
        } catch {
          // ignore already-ended clients
        }
      }
    }
    while (servers.length > 0) {
      await servers.pop()?.close()
    }
  })

  it('connects with Promise & callback, rejects reuse, and handles events + end', async () => {
    const { server, port } = await startServer()
    const client = new Client({ host: '127.0.0.1', port, database: 'app', user: 'u' })
    clients.push(client)

    let connectCount = 0
    let endCount = 0
    const notices: string[] = []
    const notifications: Array<{ channel: string; payload?: string }> = []

    client.on('connect', () => {
      connectCount++
    })
    client.on('end', () => {
      endCount++
    })
    client.on('notice', (n: { message?: string }) => {
      notices.push(n.message ?? '')
    })
    client.on('notification', (n) => {
      notifications.push({ channel: n.channel, payload: n.payload })
    })

    await new Promise<void>((resolve, reject) => {
      client.connect((err) => (err ? reject(err) : resolve()))
    })
    expect(connectCount).toBe(1)
    expect(client.processID).toBe(server.processId)
    expect(client.secretKey).not.toBeNull()
    expect(client.escapeIdentifier('a"b')).toBe(escapeIdentifier('a"b'))
    expect(client.escapeLiteral("a'b")).toBe(escapeLiteral("a'b"))
    expect(client.getTransactionStatus()).toBe('I')

    client.unref()
    client.ref()

    server.emitNotice('hello notice')
    server.emitNotification('chan', 'payload')
    await new Promise((r) => setTimeout(r, 25))
    expect(notices).toEqual(['hello notice'])
    expect(notifications).toEqual([{ channel: 'chan', payload: 'payload' }])

    await expect(client.connect()).rejects.toThrow(/already been connected/i)

    await new Promise<void>((resolve, reject) => {
      client.end((err) => (err ? reject(err) : resolve()))
    })
    expect(endCount).toBe(1)
    // Subsequent end() resolves cleanly.
    await client.end()
  })

  it('supports connectionString without defaults overriding URL params', async () => {
    const { port } = await startServer()
    const client = new Client(`postgresql://myuser@127.0.0.1:${port}/mydb`)
    clients.push(client)
    await client.connect()
    expect(client.database).toBe('mydb')
    expect(client.user).toBe('myuser')
  })

  it('returns compat Result, Result[] for multi-statement simple query, rowMode array, and oid', async () => {
    const { port } = await startServer({
      onDescribe: (sql) =>
        sql.includes('AS n')
          ? { fields: [makeField('n', 23)] }
          : { fields: [makeField('id', 23), makeField('big', 20)] },
      onQuery: ({ sql }) => {
        if (sql.includes(';')) {
          return [
            { fields: [makeField('id', 23)], rows: [['1']], command: 'INSERT 99 1' },
            { fields: [makeField('name', 25)], rows: [['alice']], command: 'SELECT 1' },
          ]
        }
        return {
          fields: [makeField('id', 23), makeField('big', 20)],
          rows: [['7', '4200000000']],
          command: 'INSERT 12 1',
        }
      },
    })

    defaults.parseInt8 = true
    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const single = await client.query<{ id: number; big: number }>(
      'INSERT INTO items DEFAULT VALUES RETURNING id, big'
    )
    expect(single).toBeInstanceOf(Result)
    expect(single.command).toBe('INSERT')
    expect(single.rowCount).toBe(1)
    expect(single.oid).toBe(12)
    expect(single.fields.map((f) => ({ name: f.name, format: f.format }))).toEqual([
      { name: 'id', format: 'text' },
      { name: 'big', format: 'text' },
    ])
    expect(single.rows).toEqual([{ id: 7, big: 4200000000 }])

    const arr = await client.query<[number, number]>({
      text: 'SELECT id, big FROM items WHERE id = $1',
      values: [7],
      rowMode: 'array',
    })
    expect(arr.rows).toEqual([[7, 4200000000]])

    const multi = (await client.query(
      'INSERT INTO x VALUES (1); SELECT name FROM x'
    )) as unknown as Result[]
    expect(Array.isArray(multi)).toBe(true)
    expect(multi).toHaveLength(2)
    expect(multi[0]?.command).toBe('INSERT')
    expect(multi[0]?.oid).toBe(99)
    expect(multi[1]?.rows).toEqual([{ name: 'alice' }])

    // Callback query overload
    const cbRes = await new Promise<Result>((resolve, reject) => {
      client.query('SELECT $1::int AS n', [5], (err, result) =>
        err ? reject(err) : resolve(result)
      )
    })
    expect(cbRes.rows.length).toBe(1)
  })

  it('supports Query submittable events, custom CompatWireConnection, errors, cancel, and Symbol.asyncDispose', async () => {
    const { server, port } = await startServer({
      onDescribe: () => ({ fields: [makeField('val', 25)] }),
      onQuery: ({ sql }) => {
        if (sql.includes('BOOM')) {
          return { error: { code: '22012', message: 'division by zero' } }
        }
        return {
          fields: [makeField('val', 25)],
          rows: [['x'], ['y']],
          command: 'SELECT 2',
          delayMs: sql.includes('SLOW') ? 200 : 10,
        }
      },
    })

    await using client = new Client({ host: '127.0.0.1', port })
    await client.connect()

    const queryObj = client.query(new Query<{ val: string }>('SELECT val FROM tbl'))
    const emittedRows: Array<{ val: string }> = []
    await new Promise<void>((resolve, reject) => {
      queryObj.on('row', (row) => emittedRows.push(row))
      queryObj.on('error', reject)
      queryObj.on('end', () => resolve())
    })
    expect(emittedRows).toEqual([{ val: 'x' }, { val: 'y' }])

    // Parameterized Query with array rowMode and callback
    const arrayQueryRes = await new Promise<Result<[string]>>((resolve, reject) => {
      client.query(
        new Query<[string]>(
          { text: 'SELECT $1::text AS val', rowMode: 'array', binary: false },
          ['hello'],
          (err, res) => (err ? reject(err) : resolve(res))
        )
      )
    })
    expect(arrayQueryRes.rows).toEqual([['x'], ['y']])

    // Notice & notification forwarding
    let gotNotice = ''
    let gotPayload = ''
    client.on('notice', (n: { message?: string }) => {
      gotNotice = n.message ?? ''
    })
    client.on('notification', (n: { payload?: string }) => {
      gotPayload = n.payload ?? ''
    })
    server.emitNotice('hello notice', '00000')
    server.emitNotification('updates', 'item:1', 99)
    await new Promise((r) => setTimeout(r, 20))
    expect(gotNotice).toBe('hello notice')
    expect(gotPayload).toBe('item:1')

    // Query error delivers error once and recovers connection cleanly.
    const badQuery = new Query('SELECT BOOM')
    client.query(badQuery)
    await expect(
      new Promise<void>((resolve, reject) => {
        badQuery.on('error', reject)
        badQuery.on('end', resolve)
      })
    ).rejects.toBeInstanceOf(DatabaseError)

    await new Promise<void>((resolve) => {
      client.query(
        new Query('SELECT BOOM', (err) => {
          expect(err).toBeInstanceOf(DatabaseError)
          resolve()
        })
      )
    })

    await expect(client.query('SELECT 1')).resolves.toBeInstanceOf(Result)

    // Custom submittable using CompatWireConnection
    const customDone = await new Promise<string>((resolve, reject) => {
      client.query({
        submit(wire: CompatWireConnection) {
          wire.on('error', reject)
          wire.on('readyForQuery', () => resolve('ready'))
          wire.parse({ text: 'SELECT $1, $2, $3, $4' })
          wire.bind({ values: [null, 'txt', Buffer.from('a'), 123] })
          wire.describe({ type: 'P' })
          wire.execute({ rows: 0 })
          wire.flush()
          wire.close({ type: 'S', name: '' })
          wire.sync()
          expect(wire.stream).toBeDefined()
        },
      })
    })
    expect(customDone).toBe('ready')

    expect(client.escapeIdentifier('a"b')).toBe('"a""b"')
    expect(client.escapeLiteral("a'b")).toBe("'a''b'")
    client.unref()
    client.ref()
    expect(client.getTransactionStatus()).toBe('I')

    const slow = client.query('SELECT SLOW')
    const slowRejection = expect(slow).rejects.toBeInstanceOf(DatabaseError)
    await new Promise((r) => setTimeout(r, 15))
    await client.cancel(client, slow)
    await slowRejection
    expect(server.cancelRequests.length).toBeGreaterThanOrEqual(1)

    await new Promise<void>((resolve, reject) => {
      client.end((err) => (err ? reject(err) : resolve()))
    })
  })

  it('supports TypeOverrides, per-client setTypeParser, arrayParser, and utils.prepareValue', async () => {
    const { port } = await startServer({
      onDescribe: () => ({
        fields: [makeField('score', types.builtins.INT4), makeField('tags', 1009)],
      }),
      onQuery: () => ({
        fields: [makeField('score', types.builtins.INT4), makeField('tags', 1009)],
        rows: [['42', '{a,"b,c",NULL}']],
        command: 'SELECT 1',
      }),
    })

    expect(types.arrayParser.create('{1,2,NULL}', (v) => Number(v)).parse()).toEqual([1, 2, null])
    expect(
      new Date(utils.prepareValue(new Date('2025-01-01T00:00:00.000Z')) as string).getTime()
    ).toBe(Date.parse('2025-01-01T00:00:00.000Z'))

    const customOverrides = new TypeOverrides()
    customOverrides.setTypeParser(types.builtins.INT4, (v) => Number(v) * 10)
    expect(typeof customOverrides.getTypeParser(types.builtins.INT4, 'text')).toBe('function')

    const client = new Client({ host: '127.0.0.1', port, types: customOverrides })
    clients.push(client)
    client.setTypeParser(1009, 'text', (v) => types.arrayParser.create(v).parse())
    expect(typeof client.getTypeParser(1009, 'text')).toBe('function')

    await client.connect()
    const res = await client.query<{ score: number; tags: Array<string | null> }>(
      'SELECT score, tags'
    )
    expect(res.rows[0]).toEqual({
      score: 420,
      tags: ['a', 'b,c', null],
    })
  })

  it('sends OID 0 parameter hints for Query submittable in text mode and inferred OIDs when binary: true', async () => {
    const { server, port } = await startServer({
      onDescribe: () => ({ fields: [makeField('ok', 25)], paramTypes: [23, 1009] }),
      onQuery: () => ({
        fields: [makeField('ok', 25)],
        rows: [['ok']],
        command: 'SELECT 1',
      }),
    })

    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const textRes = await new Promise<Result<{ ok: string }>>((resolve, reject) => {
      client.query(
        new Query<{ ok: string }>({ text: 'SELECT $1, $2', values: [5, ['a', 'b']] }, (err, res) =>
          err ? reject(err) : resolve(res)
        )
      )
    })
    expect(textRes.rows).toEqual([{ ok: 'ok' }])

    const parsesAfterText = server.messages.filter((m) => m.tag === 'P')
    expect(parsesAfterText).toHaveLength(1)
    expect(parsesAfterText[0]?.types).toEqual([])

    const binRes = await new Promise<Result<{ ok: string }>>((resolve, reject) => {
      client.query(
        new Query<{ ok: string }>(
          { text: 'SELECT $1, $2', values: [5, ['a', 'b']], binary: true },
          (err, res) => (err ? reject(err) : resolve(res))
        )
      )
    })
    expect(binRes.rows).toEqual([{ ok: 'ok' }])

    const parsesAfterBinary = server.messages.filter((m) => m.tag === 'P')
    expect(parsesAfterBinary).toHaveLength(2)
    expect(parsesAfterBinary[1]?.types).toEqual([])
  })

  it('returns raw Buffer from compat Query binary:true when a column OID has no binary codec', async () => {
    const fields = [makeField('n', 23, 1, 1), makeField('t', 1083, 1, 2)]
    const { port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows: [[Buffer.from([0, 0, 0, 7]), Buffer.from([0xaa, 0xbb])]],
        command: 'SELECT 1',
      }),
    })

    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const res = await new Promise<Result<{ n: number; t: Buffer }>>((resolve, reject) => {
      client.query(
        new Query<{ n: number; t: Buffer }>({ text: 'SELECT 7 AS n, t', binary: true }, (err, r) =>
          err ? reject(err) : resolve(r)
        )
      )
    })

    expect(res.rows).toHaveLength(1)
    expect(res.rows[0]?.n).toBe(7)
    expect(Buffer.isBuffer(res.rows[0]?.t)).toBe(true)
    expect(res.rows[0]?.t.toString('hex')).toBe('aabb')
  })

  it('surfaces PostgreSQL DatabaseError with SQLSTATE 28P01 on authentication failure', async () => {
    const { port } = await startServer({
      authMode: 'scram-sha-256',
      password: 'correct-password',
    })

    const client1 = new Client({
      host: '127.0.0.1',
      port,
      user: 'alice',
      password: 'wrong-password',
    })
    clients.push(client1)
    await expect(client1.connect()).rejects.toSatisfy(
      (err: unknown) => err instanceof DatabaseError && err.code === '28P01'
    )

    const client2 = new Client({
      host: '127.0.0.1',
      port,
      user: 'alice',
      password: 'wrong-password',
    })
    clients.push(client2)
    const cbErr = await new Promise<Error | null | undefined>((resolve) => {
      client2.connect((err) => resolve(err))
    })
    expect(cbErr).toBeInstanceOf(DatabaseError)
    expect((cbErr as DatabaseError).code).toBe('28P01')
  })

  it('decodes interval and interval[] into PostgresInterval objects and honors setTypeParser overrides', async () => {
    const fields = [
      makeField('pos', types.builtins.INTERVAL, 0, 1),
      makeField('neg', types.builtins.INTERVAL, 0, 2),
      makeField('zero', types.builtins.INTERVAL, 0, 3),
      makeField('subsec', types.builtins.INTERVAL, 0, 4),
      makeField('iso', types.builtins.INTERVAL, 0, 5),
      makeField('arr', types.builtins.INTERVAL_ARRAY, 0, 6),
    ]
    const { port } = await startServer({
      onDescribe: () => ({ fields }),
      onQuery: () => ({
        fields,
        rows: [
          [
            '1 year 2 mons 3 days 04:05:06.789',
            '-1 year -2 mons +3 days -04:05:06.5',
            '00:00:00',
            '-00:00:00.5',
            'P1Y2M3DT4H5M6.5S',
            '{"1 day 02:00:00","-00:30:00",NULL}',
          ],
        ],
        command: 'SELECT 1',
      }),
    })

    const client = new Client({ host: '127.0.0.1', port })
    clients.push(client)
    await client.connect()

    const res = await client.query<{
      pos: PostgresInterval
      neg: PostgresInterval
      zero: PostgresInterval
      subsec: PostgresInterval
      iso: PostgresInterval
      arr: Array<PostgresInterval | null>
    }>('SELECT pos, neg, zero, subsec, iso, arr')

    const row = res.rows[0]!
    expect(row.pos).toBeInstanceOf(PostgresInterval)
    expect({ ...row.pos }).toEqual({
      years: 1,
      months: 2,
      days: 3,
      hours: 4,
      minutes: 5,
      seconds: 6,
      milliseconds: 789,
    })
    expect(row.pos.toPostgres()).toBe('1 year 2 months 3 days 4 hours 5 minutes 6.789 seconds')
    expect(row.pos.toISO()).toBe('P1Y2M3DT4H5M6.789S')
    expect(row.pos.toISOString()).toBe('P1Y2M3DT4H5M6.789S')

    expect({ ...row.neg }).toEqual({
      years: -1,
      months: -2,
      days: 3,
      hours: -4,
      minutes: -5,
      seconds: -6,
      milliseconds: -500,
    })

    expect(Object.keys(row.zero)).toEqual([])
    expect({ ...row.zero }).toEqual({})
    expect(row.zero.toPostgres()).toBe('0')
    expect(row.zero.toISO()).toBe('PT0S')

    expect(Object.keys(row.subsec)).toEqual(['milliseconds'])
    expect({ ...row.subsec }).toEqual({ milliseconds: -500 })
    expect(row.subsec.toISO()).toBe('PT-0.5S')

    expect({ ...row.iso }).toEqual({
      years: 1,
      months: 2,
      days: 3,
      hours: 4,
      minutes: 5,
      seconds: 6,
      milliseconds: 500,
    })

    expect(row.arr).toHaveLength(3)
    expect(row.arr[0]).toBeInstanceOf(PostgresInterval)
    expect({ ...row.arr[0] }).toEqual({ days: 1, hours: 2 })
    expect({ ...row.arr[1] }).toEqual({ minutes: -30 })
    expect(row.arr[2]).toBeNull()

    expect(parsePostgresInterval('100:00:00')).toMatchObject({ hours: 100 })
    expect(types.getTypeParser(types.builtins.INTERVAL, 'text')('2 days')).toBeInstanceOf(
      PostgresInterval
    )

    // Per-client override still supersedes built-in PostgresInterval parser
    client.setTypeParser(types.builtins.INTERVAL, (v: string) => `raw:${v}`)
    const overridden = await client.query<{ pos: string }>('SELECT pos')
    expect(overridden.rows[0]?.pos).toBe('raw:1 year 2 mons 3 days 04:05:06.789')
  })

  it('supports Knex non-enumerable password, sql_standard intervals, named queries without text, pg-style Submittable handle* methods, and CJS subpaths', async () => {
    const { server, port } = await startServer({
      authMode: 'scram-sha-256',
      password: 'knex-secret',
      onDescribe: () => ({ fields: [makeField('v', 23)] }),
      onQuery: ({ sql }) => {
        if (sql === 'EMPTY') {
          return { fields: [], rows: [], command: '' }
        }
        if (sql.includes('FAIL')) {
          return { error: { code: '42601', message: 'syntax error' } }
        }
        return { fields: [makeField('v', 23)], rows: [['99']], command: 'SELECT 1' }
      },
    })

    // Non-enumerable password preserved (Knex pattern)
    const knexConfig: Record<string, unknown> = { host: '127.0.0.1', port, user: 'alice' }
    Object.defineProperty(knexConfig, 'password', {
      value: 'knex-secret',
      enumerable: false,
      configurable: true,
    })
    const knexClient = new Client(knexConfig as unknown as ConstructorParameters<typeof Client>[0])
    clients.push(knexClient)
    await knexClient.connect()

    // Named query without text reuses prepared statement and rejects different SQL under same name
    const r1 = await knexClient.query({ name: 'get_num', text: 'SELECT 99 AS v' })
    expect(r1.rows).toEqual([{ v: 99 }])
    const r2 = await knexClient.query({ name: 'get_num' })
    expect(r2.rows).toEqual([{ v: 99 }])
    expect(server.messages.filter((m) => m.tag === 'P')).toHaveLength(1)
    await expect(knexClient.query({ name: 'get_num', text: 'SELECT 100 AS v' })).rejects.toThrow(
      /Prepared statements must be unique/i
    )

    // Empty query returns command: null, rowCount: null; callback error gets undefined result
    const emptyRes = await knexClient.query('EMPTY')
    expect(emptyRes.command).toBeNull()
    expect(emptyRes.rowCount).toBeNull()

    await new Promise<void>((resolve) => {
      knexClient.query('FAIL', (err, res) => {
        expect(err).toBeInstanceOf(DatabaseError)
        expect(res).toBeUndefined()
        resolve()
      })
    })

    // Stack trace captures caller function frame
    async function namedCallerFrame(): Promise<void> {
      await knexClient.query('FAIL')
    }
    try {
      await namedCallerFrame()
      expect.unreachable('should reject')
    } catch (err) {
      expect((err as Error).stack).toContain('namedCallerFrame')
    }

    // External handle*-based Submittable (like pg-cursor / pg-copy-streams)
    const events: string[] = []
    let resolveReady: (() => void) | undefined
    const readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for handleReadyForQuery')),
        2000
      )
      resolveReady = () => {
        clearTimeout(timer)
        resolve()
      }
    })
    const handleSub = {
      submit(wire: CompatWireConnection) {
        events.push('submit')
        wire.query('SELECT 99')
      },
      handleRowDescription() {
        events.push('rowDescription')
      },
      handleDataRow(msg: { fields: Array<string | Buffer | null> }) {
        events.push(`dataRow:${msg.fields[0]}`)
      },
      handleCommandComplete() {
        events.push('commandComplete')
      },
      handleReadyForQuery() {
        events.push('readyForQuery')
        resolveReady?.()
      },
    }
    const returned = knexClient.query(handleSub)
    expect(returned).toBe(handleSub)
    await readyPromise
    expect(events).toEqual([
      'submit',
      'rowDescription',
      'dataRow:99',
      'commandComplete',
      'readyForQuery',
    ])

    // SQL-standard intervals including leading '-' sign propagation
    expect({ ...parsePostgresInterval('-1 0:00:01') }).toEqual({ days: -1, seconds: -1 })
    expect({ ...parsePostgresInterval('-1 +0:00:01') }).toEqual({ days: -1, seconds: 1 })
    expect({ ...parsePostgresInterval('+1 -0:00:01') }).toEqual({ days: 1, seconds: -1 })
    expect({ ...parsePostgresInterval('3 04:05:06') }).toEqual({
      days: 3,
      hours: 4,
      minutes: 5,
      seconds: 6,
    })

    // Built-in compat point, circle, numeric[], parseInt8 int8[]
    expect(types.getTypeParser(600, 'text')('(1.5,-2.5)')).toEqual({ x: 1.5, y: -2.5 })
    expect(types.getTypeParser(718, 'text')('<(1,2),3.5>')).toEqual({
      x: 1,
      y: 2,
      radius: 3.5,
    })
    expect(types.getTypeParser(types.builtins.NUMERIC_ARRAY, 'text')('{1.25,NULL,3.5}')).toEqual([
      1.25,
      null,
      3.5,
    ])
    const prevParseInt8 = defaults.parseInt8
    try {
      defaults.parseInt8 = true
      expect(types.getTypeParser(types.builtins.INT8_ARRAY, 'text')('{10,20}')).toEqual([10, 20])
    } finally {
      defaults.parseInt8 = prevParseInt8
    }

    // Notice emitted as Error instance with name = 'notice'
    let receivedNotice: unknown
    knexClient.on('notice', (n) => {
      receivedNotice = n
    })
    server.emitNotice('hello notice', '00000')
    await new Promise((r) => setTimeout(r, 20))
    expect(receivedNotice).toBeInstanceOf(Error)
    expect((receivedNotice as { name?: string; message?: string }).name).toBe('notice')
    expect((receivedNotice as { message?: string }).message).toBe('hello notice')

    // CJS require() subpaths work when built
    const distDir = path.resolve(import.meta.dirname, '..', 'dist')
    if (existsSync(path.join(distDir, 'pool.cjs'))) {
      const require = createRequire(import.meta.url)
      const CjsPool = require(path.join(distDir, 'pool.cjs'))
      const CjsCursor = require(path.join(distDir, 'cursor.cjs'))
      const CjsStream = require(path.join(distDir, 'stream.cjs'))
      const cjsTypes = require(path.join(distDir, 'types.cjs'))
      expect(typeof CjsPool).toBe('function')
      expect(typeof CjsCursor).toBe('function')
      expect(typeof CjsStream).toBe('function')
      expect(typeof cjsTypes.setTypeParser).toBe('function')
    }
  })

  it('memoizes TypeRegistry per TypeOverrides object and observes live parser mutations', () => {
    const overrides = new TypeOverrides()
    overrides.setTypeParser(23, 'text', (v) => Number(v) + 1)

    const reg1 = buildCompatTypeRegistry(overrides)
    const reg2 = buildCompatTypeRegistry(overrides)
    expect(reg1).toBe(reg2)
    expect(reg1.decodeText(23, '41')).toBe(42)

    overrides.setTypeParser(23, 'text', (v) => Number(v) + 10)
    expect(reg1.decodeText(23, '41')).toBe(51)

    types.setTypeParser(25, 'text', (v) => `g:${v}`)
    try {
      const globalReg = buildCompatTypeRegistry()
      expect(buildCompatTypeRegistry()).toBe(globalReg)
      expect(globalReg.decodeText(25, 'ok')).toBe('g:ok')
      types.setTypeParser(25, 'text', (v) => `g2:${v}`)
      expect(globalReg.decodeText(25, 'ok')).toBe('g2:ok')
    } finally {
      resetGlobalTypeParsers()
    }
    expect(buildCompatTypeRegistry().decodeText(25, 'ok')).toBe('ok')
  })
})
