import { describe, expect, it } from 'vitest'
import { parse, parseEndpoints } from '../src/index.js'

describe('parseEndpoints', () => {
  it('parses empty authority as empty array', () => {
    expect(parseEndpoints('')).toEqual([])
  })

  it('parses multi-host, mixed ports, IPv6, and percent-encoded unix sockets', () => {
    expect(
      parseEndpoints(
        'h1:5432,h2,[::1]:5433,[2001:db8::1],[::1]:,h3:,%2Fvar%2Frun%2Fpostgresql:5434'
      )
    ).toEqual([
      { host: 'h1', port: 5432 },
      { host: 'h2' },
      { host: '::1', port: 5433 },
      { host: '2001:db8::1' },
      { host: '::1' },
      { host: 'h3' },
      { host: '/var/run/postgresql', port: 5434 },
    ])
  })

  it('rejects empty segments and malformed IPv6 or port values', () => {
    expect(() => parseEndpoints('h1,,h2')).toThrow(/Empty host entry/)
    expect(() => parseEndpoints(',h1')).toThrow(/Empty host entry/)
    expect(() => parseEndpoints(':5432')).toThrow(/Empty host entry/)
    expect(() => parseEndpoints('[::1')).toThrow(/Unclosed IPv6/)
    expect(() => parseEndpoints('[]')).toThrow(/Empty IPv6/)
    expect(() => parseEndpoints('[::1]bad')).toThrow(/Invalid suffix after IPv6/)
    expect(() => parseEndpoints('h1:abc')).toThrow(RangeError)
    expect(() => parseEndpoints('h1:0')).toThrow(RangeError)
    expect(() => parseEndpoints('h1:65536')).toThrow(RangeError)
  })
})

describe('parse', () => {
  it('rejects empty string and invalid schemes without leaking passwords', () => {
    expect(() => parse('')).toThrow(/must not be empty/)
    expect(() => parse('mysql://alice:supersecret@localhost/db')).toThrow(/alice:\*\*\*@localhost/)
    expect(() => parse('postgresql://alice:supersecret@host/%ZZ')).toThrow(/alice:\*\*\*@host/)

    const cases: Array<[string, string, string]> = [
      ['postgresql://:supersecret@host/%ZZ', 'supersecret', '://:***@host'],
      ['postgresql://alice:sec@ret@host/%ZZ', 'sec@ret', 'alice:***@host'],
      ['postgresql://host/%ZZ?password=supersecret', 'supersecret', '?password=***'],
      [
        'postgresql://host/%ZZ?user=alice&sslpassword=supersecret&sslmode=require',
        'supersecret',
        '&sslpassword=***&sslmode=require',
      ],
      ['postgresql://host/db?password=supersecret&host=', 'supersecret', '?password=***&host='],
      ['postgresql://host/%ZZ?PASSWORD=supersecret', 'supersecret', '?PASSWORD=***'],
      ['postgresql://host/%ZZ?%70assword=sentinel', 'sentinel', '?%70assword=***'],
      ['postgresql://u:demo#tail@host/%ZZ', 'tail', 'u:***@host'],
      ['postgresql://host/db?password=demo#tail&host=', 'tail', '?password=***&host='],
      [
        'host=localhost user=postgres password=supersecret dbname=test',
        'supersecret',
        'password=*** dbname=test',
      ],
      [
        'host=localhost sslpassword=supersecret dbname=test',
        'supersecret',
        'sslpassword=*** dbname=test',
      ],
      ['host=local password=demo\\ tail dbname=test', 'tail', 'password=*** dbname=test'],
      ['host=local password=demo\\\ntail dbname=test', 'tail', 'password=*** dbname=test'],
      [
        "host=localhost password='my \\'secret\\' pass' dbname=test",
        'secret',
        'password=*** dbname=test',
      ],
      ["host=localhost password='unclosed secret", 'unclosed secret', 'password=***'],
    ]

    for (const [connStr, secret, expectedMasked] of cases) {
      let message = ''
      try {
        parse(connStr)
      } catch (err) {
        message = (err as Error).message
      }
      expect(message).not.toBe('')
      expect(message).not.toContain(secret)
      expect(message).toContain(expectedMasked)
    }

    let nonSecretMsg = ''
    try {
      parse('postgresql://alice@host/%ZZ?mypassword=visible')
    } catch (err) {
      nonSecretMsg = (err as Error).message
    }
    expect(nonSecretMsg).toContain('mypassword=visible')
  })

  it('parses unix socket shortcut strings', () => {
    expect(parse('/var/run/postgresql')).toEqual({
      host: '/var/run/postgresql',
      hosts: [{ host: '/var/run/postgresql' }],
      params: Object.create(null),
    })
    expect(parse('/var/run/postgresql mydb')).toEqual({
      host: '/var/run/postgresql',
      database: 'mydb',
      hosts: [{ host: '/var/run/postgresql' }],
      params: Object.create(null),
    })
    expect(parse('/var/run/postgresql   ')).toEqual({
      host: '/var/run/postgresql',
      hosts: [{ host: '/var/run/postgresql' }],
      params: Object.create(null),
    })
  })

  it('parses full single-host and hostless URIs with encoded credentials and path', () => {
    const parsed = parse(
      'POSTGRES://user%40name:p%40ss%3Aword@db.example.com:5433/my%2Fdb?application_name=app&options=-c%20search_path%3Dpublic&client_encoding=UTF8&connect_timeout=10.5'
    )
    expect(parsed.user).toBe('user@name')
    expect(parsed.password).toBe('p@ss:word')
    expect(parsed.host).toBe('db.example.com')
    expect(parsed.port).toBe(5433)
    expect(parsed.hosts).toEqual([{ host: 'db.example.com', port: 5433 }])
    expect(parsed.database).toBe('my/db')
    expect(parsed.application_name).toBe('app')
    expect(parsed.options).toBe('-c search_path=public')
    expect(parsed.client_encoding).toBe('UTF8')
    expect(parsed.connect_timeout).toBe(10.5)

    const userOnly = parse('postgresql://alice@db.local?custom_key=1&&noval')
    expect(userOnly.user).toBe('alice')
    expect(userOnly.password).toBeUndefined()
    expect(userOnly.params.custom_key).toBe('1')
    expect(userOnly.params.noval).toBe('')

    const bare = parse('postgresql://localhost')
    expect(bare.host).toBe('localhost')
    expect(bare.database).toBeUndefined()

    const hostless = parse('postgresql:///mydb')
    expect(hostless.database).toBe('mydb')
    expect(hostless.hosts).toEqual([])
    expect(hostless.host).toBeUndefined()
  })

  it('handles multi-host URIs, mixed ports, and query ?host / ?port overrides', () => {
    const multiNoPorts = parse('postgresql://h1,h2/mydb')
    expect(multiNoPorts.host).toEqual(['h1', 'h2'])
    expect(multiNoPorts.port).toBeUndefined()
    expect(multiNoPorts.hosts).toEqual([{ host: 'h1' }, { host: 'h2' }])

    const multiMixedPorts = parse('postgresql://h1,h2:5433/mydb')
    expect(multiMixedPorts.host).toEqual(['h1', 'h2'])
    expect(multiMixedPorts.port).toEqual([5432, 5433])
    expect(multiMixedPorts.hosts).toEqual([{ host: 'h1' }, { host: 'h2', port: 5433 }])

    const querySharedPort = parse('postgresql:///db?host=[::1],h2&port=6432')
    expect(querySharedPort.host).toEqual(['::1', 'h2'])
    expect(querySharedPort.port).toEqual([6432, 6432])

    const queryEmptySinglePort = parse('postgresql:///db?host=h1&port=%20')
    expect(queryEmptySinglePort.hosts).toEqual([{ host: 'h1' }])
    expect(queryEmptySinglePort.port).toBeUndefined()

    const queryPairedPorts = parse(
      'postgresql:///?host=h1,h2&port=,5434&dbname=override&user=bob&password=pw'
    )
    expect(queryPairedPorts.host).toEqual(['h1', 'h2'])
    expect(queryPairedPorts.port).toEqual([5432, 5434])
    expect(queryPairedPorts.hosts).toEqual([{ host: 'h1' }, { host: 'h2', port: 5434 }])
    expect(queryPairedPorts.database).toBe('override')
    expect(queryPairedPorts.user).toBe('bob')
    expect(queryPairedPorts.password).toBe('pw')

    const emptyDbQuery = parse('postgresql://h1/keepdb?dbname=&port=')
    expect(emptyDbQuery.database).toBe('keepdb')
  })

  it('rejects malformed query host/port/connect_timeout combinations', () => {
    expect(() => parse('postgresql:///db?host=')).toThrow(/Empty host query parameter/)
    expect(() => parse('postgresql:///db?host=h1,,h2')).toThrow(/Empty host entry in query/)
    expect(() => parse('postgresql:///db?port=5432')).toThrow(/requires at least one host/)
    expect(() => parse('postgresql:///db?host=h1,h2&port=5432,5433,5434')).toThrow(
      /Mismatched host/
    )
    expect(() => parse('postgresql://h1/db?connect_timeout=abc')).toThrow(RangeError)
  })

  it('blocks prototype pollution keys in query params', () => {
    const parsed = parse(
      'postgresql://h1/db?__proto__=polluted&constructor=bad&prototype=bad&safe=ok'
    )
    expect(Object.getPrototypeOf(parsed.params)).toBeNull()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(parsed.params.safe).toBe('ok')
    expect(Object.hasOwn(parsed.params, '__proto__')).toBe(false)
    expect(Object.hasOwn(parsed.params, 'constructor')).toBe(false)
    expect(Object.hasOwn(parsed.params, 'prototype')).toBe(false)
  })

  it('parses libpq TLS, negotiation, channel binding, target_session_attrs, and load_balance_hosts', () => {
    const parsed = parse(
      'postgresql://h1/db?sslmode=verify-full&sslnegotiation=direct&channel_binding=require&target_session_attrs=prefer-standby&load_balance_hosts=random&sslrootcert=/ca.pem&sslcert=/c.pem&sslkey=/k.pem&sslpassword=sec'
    )
    expect(parsed.sslmode).toBe('verify-full')
    expect(parsed.sslnegotiation).toBe('direct')
    expect(parsed.channel_binding).toBe('require')
    expect(parsed.target_session_attrs).toBe('prefer-standby')
    expect(parsed.load_balance_hosts).toBe('random')
    expect(parsed.ssl).toEqual({
      mode: 'verify-full',
      rejectUnauthorized: true,
      verifyHostname: true,
      ca: '/ca.pem',
      cert: '/c.pem',
      key: '/k.pem',
      password: 'sec',
    })

    expect(parse('postgresql://h1/db?ssl=true').ssl).toEqual({
      mode: 'verify-full',
      rejectUnauthorized: true,
      verifyHostname: true,
    })
    expect(parse('postgresql://h1/db?ssl=1').ssl).toEqual({
      mode: 'verify-full',
      rejectUnauthorized: true,
      verifyHostname: true,
    })
    expect(parse('postgresql://h1/db?ssl=false').ssl).toBe(false)
    expect(parse('postgresql://h1/db?ssl=0').ssl).toBe(false)
    expect(parse('postgresql://h1/db?ssl=no-verify').ssl).toEqual({
      mode: 'require',
      rejectUnauthorized: false,
      verifyHostname: false,
    })
    expect(() => parse('postgresql://h1/db?ssl=maybe')).toThrow(RangeError)
  })

  it('omits parsed libpq/driver URI keys from params while keeping unknown GUC params', () => {
    const parsed = parse(
      'postgresql://u:pw@h1:5433/db?sslmode=require&channel_binding=require&connect_timeout=5&target_session_attrs=any&load_balance_hosts=random&sslrootcert=/ca.pem&sslcert=/c.pem&sslkey=/k.pem&sslpassword=secret&sslnegotiation=direct&ssl=true&application_name=app&options=-c%20x%3D1&client_encoding=UTF8&search_path=myschema&custom_key=val'
    )
    expect(parsed.params).toEqual(
      Object.assign(Object.create(null), {
        search_path: 'myschema',
        custom_key: 'val',
      })
    )
    for (const omitted of [
      'sslmode',
      'channel_binding',
      'connect_timeout',
      'target_session_attrs',
      'load_balance_hosts',
      'sslrootcert',
      'sslcert',
      'sslkey',
      'sslpassword',
      'sslnegotiation',
      'ssl',
      'application_name',
      'options',
      'client_encoding',
      'password',
    ]) {
      expect(Object.hasOwn(parsed.params, omitted)).toBe(false)
    }
  })

  it('rejects sslnegotiation=direct with weak sslmode while allowing require, verify-ca, and verify-full', () => {
    for (const weakMode of ['disable', 'allow', 'prefer'] as const) {
      expect(() => parse(`postgresql://h1/db?sslmode=${weakMode}&sslnegotiation=direct`)).toThrow(
        RangeError
      )
    }
    for (const strictMode of ['require', 'verify-ca', 'verify-full'] as const) {
      const parsed = parse(`postgresql://h1/db?sslmode=${strictMode}&sslnegotiation=direct`)
      expect(parsed.sslnegotiation).toBe('direct')
      expect(parsed.sslmode).toBe(strictMode)
    }
  })
})
