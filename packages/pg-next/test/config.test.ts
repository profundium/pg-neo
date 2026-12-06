import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTypeRegistry, OID, wrapLegacyTypeParsers } from '@pg-neo/types'
import { describe, expect, it } from 'vitest'
import { resolveConnectionConfig } from '../src/config.js'

describe('resolveConnectionConfig', () => {
  it('merges connectionString, explicit overrides, types presets, and timeouts', () => {
    const resolved = resolveConnectionConfig({
      connectionString:
        'postgres://u1:p1@h1:5433,h2:5434/db1?sslmode=disable&target_session_attrs=read-write&connect_timeout=5',
      user: 'override_user',
      types: 'modern',
      prepare: { max: 64 },
      queryTimeoutMs: 2500,
    })

    expect(resolved.user).toBe('override_user')
    expect(resolved.password).toBe('p1')
    expect(resolved.database).toBe('db1')
    expect(resolved.endpoints).toEqual([
      { host: 'h1', port: 5433 },
      { host: 'h2', port: 5434 },
    ])
    expect(resolved.ssl).toBe(false)
    expect(resolved.target_session_attrs).toBe('read-write')
    expect(resolved.connectTimeoutMs).toBe(5000)
    expect(resolved.queryTimeoutMs).toBe(2500)
    expect(resolved.prepareMax).toBe(64)
    expect(resolved.typeRegistry.preset).toBe('modern')
    expect(resolved.typeRegistry.decodeText(OID.INT8, '42')).toBe(42n)
  })

  it('accepts LegacyTypeParsers, CreateTypeRegistryOptions, prepare: false, and random load balancing', () => {
    const customLegacy = wrapLegacyTypeParsers(
      createTypeRegistry({ parsers: { [OID.INT4]: (s) => Number(s) + 100 } })
    )
    const c1 = resolveConnectionConfig({
      hosts: [
        { host: 'a', port: 1 },
        { host: 'b', port: 2 },
      ],
      load_balance_hosts: 'random',
      prepare: false,
      types: customLegacy,
    })
    expect(c1.prepareEnabled).toBe(false)
    expect(c1.prepareMax).toBe(0)
    expect(c1.endpoints.length).toBe(2)
    expect(c1.typeRegistry.decodeText(OID.INT4, '5')).toBe(105)

    const c2 = resolveConnectionConfig('postgresql://localhost/testdb?sslmode=disable')
    expect(c2.database).toBe('testdb')
  })

  it('reads sslrootcert, sslcert, and sslkey files while preserving inline PEM strings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-next-ssl-'))
    try {
      const caPath = join(dir, 'ca.pem')
      const certPath = join(dir, 'client.crt')
      const keyPath = join(dir, 'client.key')
      const makePem = (label: string, body: string) =>
        `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`
      const caPem = makePem('CERTIFICATE', 'FAKECA')
      const certPem = makePem('CERTIFICATE', 'FAKECERT')
      const keyPem = makePem('PRIVATE KEY', 'FAKEKEY')

      writeFileSync(caPath, caPem, 'utf8')
      writeFileSync(certPath, certPem, 'utf8')
      writeFileSync(keyPath, keyPem, 'utf8')

      const fromPaths = resolveConnectionConfig(
        `postgresql://localhost/testdb?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}&sslcert=${encodeURIComponent(certPath)}&sslkey=${encodeURIComponent(keyPath)}`
      )
      expect(typeof fromPaths.ssl).toBe('object')
      if (typeof fromPaths.ssl === 'object') {
        expect(Buffer.isBuffer(fromPaths.ssl.ca)).toBe(true)
        expect(Buffer.isBuffer(fromPaths.ssl.cert)).toBe(true)
        expect(Buffer.isBuffer(fromPaths.ssl.key)).toBe(true)
        expect(fromPaths.ssl.ca?.toString('utf8')).toBe(caPem)
        expect(fromPaths.ssl.cert?.toString('utf8')).toBe(certPem)
        expect(fromPaths.ssl.key?.toString('utf8')).toBe(keyPem)
      }

      const inline = resolveConnectionConfig({
        host: 'localhost',
        ssl: { ca: caPem, cert: certPem, key: keyPem, rejectUnauthorized: true },
      })
      expect(typeof inline.ssl).toBe('object')
      if (typeof inline.ssl === 'object') {
        expect(inline.ssl.ca).toBe(caPem)
        expect(inline.ssl.cert).toBe(certPem)
        expect(inline.ssl.key).toBe(keyPem)
      }

      const headerCaPem = `subject=CN = test\n${caPem}`
      const withHeader = resolveConnectionConfig({
        host: 'localhost',
        ssl: { ca: headerCaPem, rejectUnauthorized: true },
      })
      expect(typeof withHeader.ssl).toBe('object')
      if (typeof withHeader.ssl === 'object') {
        expect(withHeader.ssl.ca).toBe(headerCaPem)
      }

      for (const weak of ['disable', 'allow', 'prefer'] as const) {
        expect(() =>
          resolveConnectionConfig({ host: 'localhost', sslmode: weak, sslnegotiation: 'direct' })
        ).toThrow(RangeError)
        expect(() =>
          resolveConnectionConfig(`postgresql://localhost/db?sslmode=${weak}&sslnegotiation=direct`)
        ).toThrow(RangeError)
      }
      const strictDirect = resolveConnectionConfig({
        host: 'localhost',
        sslmode: 'require',
        sslnegotiation: 'direct',
      })
      expect(strictDirect.sslnegotiation).toBe('direct')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
