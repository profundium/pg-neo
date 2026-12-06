import { describe, expect, it } from 'vitest'
import {
  resolveSslConfig,
  validateChannelBinding,
  validateLoadBalanceHosts,
  validateSslMode,
  validateSslNegotiation,
  validateTargetSessionAttrs,
} from '../src/index.js'

describe('ssl-mode and libpq option validators', () => {
  it('resolves all strict libpq sslmode variants', () => {
    expect(resolveSslConfig({})).toBe(false)
    expect(resolveSslConfig({ sslmode: 'disable' })).toBe(false)
    expect(resolveSslConfig({ sslmode: 'allow' })).toEqual({
      mode: 'allow',
      rejectUnauthorized: false,
      verifyHostname: false,
    })
    expect(resolveSslConfig({ sslmode: 'prefer' })).toEqual({
      mode: 'prefer',
      rejectUnauthorized: false,
      verifyHostname: false,
    })
    expect(resolveSslConfig({ sslmode: 'require' })).toEqual({
      mode: 'require',
      rejectUnauthorized: false,
      verifyHostname: false,
    })
    expect(resolveSslConfig({ sslmode: 'require', sslrootcert: '/ca.pem' })).toEqual({
      mode: 'require',
      rejectUnauthorized: true,
      verifyHostname: false,
      ca: '/ca.pem',
    })
    expect(resolveSslConfig({ sslmode: 'verify-ca' })).toEqual({
      mode: 'verify-ca',
      rejectUnauthorized: true,
      verifyHostname: false,
    })
    expect(
      resolveSslConfig({
        sslmode: 'verify-full',
        sslrootcert: '/ca.pem',
        sslcert: '/c.pem',
        sslkey: '/k.pem',
        sslpassword: 'pw',
      })
    ).toEqual({
      mode: 'verify-full',
      rejectUnauthorized: true,
      verifyHostname: true,
      ca: '/ca.pem',
      cert: '/c.pem',
      key: '/k.pem',
      password: 'pw',
    })
    expect(resolveSslConfig({ ssl: false })).toBe(false)
    expect(resolveSslConfig({ ssl: {} })).toEqual({
      mode: 'verify-full',
      rejectUnauthorized: true,
      verifyHostname: true,
    })
    expect(resolveSslConfig({ ssl: { rejectUnauthorized: false } })).toEqual({
      mode: 'require',
      rejectUnauthorized: false,
      verifyHostname: false,
    })
  })

  it('validates enum options and throws RangeError on invalid input', () => {
    expect(validateSslMode('verify-full')).toBe('verify-full')
    expect(validateSslNegotiation('direct')).toBe('direct')
    expect(validateChannelBinding('prefer')).toBe('prefer')
    expect(validateTargetSessionAttrs('read-write')).toBe('read-write')
    expect(validateLoadBalanceHosts('random')).toBe('random')

    expect(() => validateSslMode('invalid')).toThrow(RangeError)
    expect(() => validateSslNegotiation('invalid')).toThrow(RangeError)
    expect(() => validateChannelBinding('invalid')).toThrow(RangeError)
    expect(() => validateTargetSessionAttrs('invalid')).toThrow(RangeError)
    expect(() => validateLoadBalanceHosts('invalid')).toThrow(RangeError)
  })
})
