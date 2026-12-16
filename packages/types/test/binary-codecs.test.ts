import { describe, expect, it } from 'vitest'
import {
  decodeBoolBinary,
  decodeByteaBinary,
  decodeDateBinary,
  decodeFloat4Binary,
  decodeFloat8Binary,
  decodeInetBinary,
  decodeInt2Binary,
  decodeInt4Binary,
  decodeInt8Binary,
  decodeInt8StringBinary,
  decodeJsonBinary,
  decodeJsonbBinary,
  decodeMacaddrBinary,
  decodeNumericBinary,
  decodeOidBinary,
  decodeTextBinary,
  decodeTimestampBinary,
  decodeUuidBinary,
  encodeBoolBinary,
  encodeDateBinary,
  encodeFloat4Binary,
  encodeFloat8Binary,
  encodeInt2Binary,
  encodeInt4Binary,
  encodeInt8Binary,
  encodeJsonBinary,
  encodeJsonbBinary,
  encodeNumericBinary,
  encodeOidBinary,
  encodeTimestampBinary,
  encodeUuidBinary,
} from '../src/binary-codecs.js'

describe('binary-codecs', () => {
  it('round-trips bool, int2, int4, oid, int8, float4, float8', () => {
    expect(decodeBoolBinary(encodeBoolBinary(true))).toBe(true)
    expect(decodeBoolBinary(encodeBoolBinary(false))).toBe(false)
    expect(() => decodeBoolBinary(new Uint8Array(2))).toThrow(RangeError)

    expect(decodeInt2Binary(encodeInt2Binary(-32768))).toBe(-32768)
    expect(decodeInt2Binary(encodeInt2Binary(32767))).toBe(32767)
    expect(() => decodeInt2Binary(new Uint8Array(1))).toThrow(RangeError)

    expect(decodeInt4Binary(encodeInt4Binary(-2147483648))).toBe(-2147483648)
    expect(decodeInt4Binary(encodeInt4Binary(2147483647))).toBe(2147483647)

    expect(decodeOidBinary(encodeOidBinary(4294967295))).toBe(4294967295)

    expect(decodeInt8Binary(encodeInt8Binary(-9223372036854775808n))).toBe(-9223372036854775808n)
    expect(decodeInt8StringBinary(encodeInt8Binary(9223372036854775807n))).toBe(
      '9223372036854775807'
    )
    expect(decodeInt8Binary(encodeInt8Binary('0'))).toBe(0n)
    expect(decodeInt8Binary(encodeInt8Binary('-42'))).toBe(-42n)
    expect(decodeInt8Binary(encodeInt8Binary('+123'))).toBe(123n)
    expect(decodeInt8Binary(encodeInt8Binary('  9223372036854775807  '))).toBe(9223372036854775807n)
    for (const bad of ['', '   ', '0x10', '0b10', '0o10', '1_000', '1.0', '+ 1', '1e5']) {
      expect(() => encodeInt8Binary(bad)).toThrow(SyntaxError)
    }
    expect(() => encodeInt8Binary('9223372036854775808')).toThrow(RangeError)
    expect(() => encodeInt8Binary('-9223372036854775809')).toThrow(RangeError)
    expect(() => encodeInt8Binary(Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError)

    expect(decodeFloat4Binary(encodeFloat4Binary(1.5))).toBe(1.5)
    expect(decodeFloat8Binary(encodeFloat8Binary(-123456.789012))).toBeCloseTo(-123456.789012)
    expect(Number.isNaN(decodeFloat8Binary(encodeFloat8Binary(Number.NaN)))).toBe(true)
  })

  it('copies bytea so wire slab mutation does not corrupt decoded buffer', () => {
    const wire = new Uint8Array([0x10, 0x20, 0x30])
    const decoded = decodeByteaBinary(wire)
    expect(Buffer.isBuffer(decoded)).toBe(true)
    wire[0] = 0xff
    expect(decoded.equals(Buffer.from([0x10, 0x20, 0x30]))).toBe(true)
  })

  it('round-trips UTF-8 text, uuid, json, and jsonb', () => {
    const textBytes = Buffer.from('héllo postgres 🚀', 'utf8')
    expect(decodeTextBinary(textBytes)).toBe('héllo postgres 🚀')

    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    expect(decodeUuidBinary(encodeUuidBinary(uuid))).toBe(uuid)
    expect(decodeUuidBinary(encodeUuidBinary(`{${uuid}}`))).toBe(uuid)
    expect(decodeUuidBinary(encodeUuidBinary('{550e8400e29b41d4a716446655440000}'))).toBe(uuid)
    expect(decodeUuidBinary(encodeUuidBinary(`  {${uuid}}  `))).toBe(uuid)
    expect(decodeUuidBinary(encodeUuidBinary('550e8400e29b41d4a716446655440000'))).toBe(uuid)
    expect(decodeUuidBinary(encodeUuidBinary('550e-8400-e29b-41d4-a716-4466-5544-0000'))).toBe(uuid)
    for (const badUuid of [
      'bad-uuid',
      `{${uuid}`,
      `${uuid}}`,
      `{{${uuid}}}`,
      `{ ${uuid} }`,
      `-${uuid}`,
      `${uuid}-`,
      '550e8400--e29b-41d4-a716-446655440000',
      '5-50e8400e29b41d4a716446655440000',
      '55-0e8400e29b41d4a716446655440000',
    ]) {
      expect(() => encodeUuidBinary(badUuid)).toThrow(SyntaxError)
    }
    expect(() => decodeUuidBinary(new Uint8Array(15))).toThrow(RangeError)

    const obj = { ok: true, items: [1, 'x'] }
    expect(decodeJsonBinary(encodeJsonBinary(obj))).toEqual(obj)

    const jsonbBytes = encodeJsonbBinary(obj)
    expect(jsonbBytes[0]).toBe(1)
    expect(decodeJsonbBinary(jsonbBytes)).toEqual(obj)
    expect(() => decodeJsonbBinary(new Uint8Array(0))).toThrow(RangeError)
    expect(() => decodeJsonbBinary(new Uint8Array([2, 0x7b, 0x7d]))).toThrow(RangeError)
  })

  it('round-trips dates and timestamps including negative pre-2000 and infinity', () => {
    const pinfDate = new Uint8Array(4)
    new DataView(pinfDate.buffer).setInt32(0, 0x7fffffff, false)
    expect(decodeDateBinary(pinfDate, true)).toBe(Number.POSITIVE_INFINITY)

    const ninfDate = new Uint8Array(4)
    new DataView(ninfDate.buffer).setInt32(0, -0x80000000, false)
    expect(decodeDateBinary(ninfDate, true)).toBe(Number.NEGATIVE_INFINITY)

    const d2024 = new Date('2024-02-29T00:00:00.000Z')
    expect((decodeDateBinary(encodeDateBinary(d2024, true), true) as Date).toISOString()).toBe(
      '2024-02-29T00:00:00.000Z'
    )

    const d1999 = new Date('1999-12-31T00:00:00.000Z')
    expect((decodeDateBinary(encodeDateBinary(d1999, true), true) as Date).toISOString()).toBe(
      '1999-12-31T00:00:00.000Z'
    )

    const localInputD2024 = new Date(2024, 1, 29)
    const localD = decodeDateBinary(encodeDateBinary(localInputD2024, false), false) as Date
    expect(localD.getFullYear()).toBe(2024)
    expect(localD.getMonth()).toBe(1)
    expect(localD.getDate()).toBe(29)

    // Timestamp infinity
    const pinfTs = new Uint8Array(8)
    new DataView(pinfTs.buffer).setBigInt64(0, 9223372036854775807n, false)
    expect(decodeTimestampBinary(pinfTs, true)).toBe(Number.POSITIVE_INFINITY)

    const ninfTs = new Uint8Array(8)
    new DataView(ninfTs.buffer).setBigInt64(0, -9223372036854775808n, false)
    expect(decodeTimestampBinary(ninfTs, true)).toBe(Number.NEGATIVE_INFINITY)

    // Pre-2000 negative microseconds (-1500 usec = 1999-12-31T23:59:59.9985 -> floors to .998)
    const subMsPre2000 = new Uint8Array(8)
    new DataView(subMsPre2000.buffer).setBigInt64(0, -1500n, false)
    expect((decodeTimestampBinary(subMsPre2000, true) as Date).toISOString()).toBe(
      '1999-12-31T23:59:59.998Z'
    )

    const pre2000 = new Date('1975-07-04T11:22:33.456Z')
    expect(
      (decodeTimestampBinary(encodeTimestampBinary(pre2000, true), true) as Date).toISOString()
    ).toBe('1975-07-04T11:22:33.456Z')

    const localTs = new Date(2024, 6, 4, 15, 30, 45, 789)
    const decodedLocalTs = decodeTimestampBinary(
      encodeTimestampBinary(localTs, false),
      false
    ) as Date
    expect(decodedLocalTs.getTime()).toBe(localTs.getTime())

    expect(() => encodeDateBinary(new Date(Number.NaN))).toThrow(RangeError)
    expect(() => encodeTimestampBinary(new Date(Number.NaN))).toThrow(RangeError)
  })

  it('round-trips PostgreSQL base-10000 binary numeric values', () => {
    const cases = [
      '0',
      '0.000',
      '1',
      '-42',
      '10000',
      '1000000',
      '12345678901234567890.001234500',
      '0.5',
      '-0.000012',
      '0.000001',
      'NaN',
      'Infinity',
      '-Infinity',
    ]
    for (const c of cases) {
      expect(decodeNumericBinary(encodeNumericBinary(c))).toBe(c)
    }

    const expCases: Array<[string | number, string]> = [
      ['1e5', '100000'],
      [1e-7, '0.0000001'],
      [1e21, '1000000000000000000000'],
      ['-1.5e-3', '-0.0015'],
      ['1.20e1', '12.0'],
      ['1.20e2', '120'],
      ['.5e2', '50'],
      ['5.e2', '500'],
      ['0e5', '0'],
      ['0e-5', '0.00000'],
      ['-0.00e-3', '0.00000'],
    ]
    for (const [input, expected] of expCases) {
      expect(decodeNumericBinary(encodeNumericBinary(input))).toBe(expected)
    }

    const huge = encodeNumericBinary('1e10000')
    const hugeView = new DataView(huge.buffer)
    expect(hugeView.getInt16(0, false)).toBe(1)
    expect(hugeView.getInt16(2, false)).toBe(2500)
    expect(hugeView.getUint16(6, false)).toBe(0)
    expect(hugeView.getUint16(8, false)).toBe(1)

    const wide = '1'.repeat(131072)
    const wideEncoded = encodeNumericBinary(wide)
    const wideView = new DataView(wideEncoded.buffer)
    expect(wideView.getUint16(0, false)).toBe(32768)
    expect(wideView.getInt16(2, false)).toBe(32767)
    expect(decodeNumericBinary(wideEncoded)).toBe(wide)

    for (const badNumeric of ['abc', '1e', 'e5', '.e5', '1e5.5']) {
      expect(() => encodeNumericBinary(badNumeric)).toThrow(SyntaxError)
    }
    expect(() => encodeNumericBinary('1e-20000')).toThrow(RangeError)
    expect(() => encodeNumericBinary('1e200000')).toThrow(RangeError)
    expect(() => decodeNumericBinary(new Uint8Array(4))).toThrow(RangeError)

    const badSign = new Uint8Array(8)
    new DataView(badSign.buffer).setUint16(4, 0x1234, false)
    expect(() => decodeNumericBinary(badSign)).toThrow(RangeError)

    const badLen = new Uint8Array(8)
    new DataView(badLen.buffer).setInt16(0, 2, false)
    expect(() => decodeNumericBinary(badLen)).toThrow(RangeError)
  })

  it('decodes binary inet/cidr (IPv4 & IPv6) and macaddr', () => {
    // IPv4 host 192.168.1.10/32 (inet -> strips /32)
    expect(decodeInetBinary(new Uint8Array([2, 32, 0, 4, 192, 168, 1, 10]))).toBe('192.168.1.10')

    // IPv4 CIDR 10.0.0.0/8 (isCidr=1)
    expect(decodeInetBinary(new Uint8Array([2, 8, 1, 4, 10, 0, 0, 0]))).toBe('10.0.0.0/8')

    // IPv6 ::1/128 -> ::1
    const ipv6Loopback = new Uint8Array([
      3, 128, 0, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
    ])
    expect(decodeInetBinary(ipv6Loopback)).toBe('::1')

    // IPv6 subnet 2001:db8::/32
    const ipv6Subnet = new Uint8Array([
      3, 32, 1, 16, 0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
    expect(decodeInetBinary(ipv6Subnet)).toBe('2001:db8::/32')

    expect(() => decodeInetBinary(new Uint8Array(4))).toThrow(RangeError)
    expect(() => decodeInetBinary(new Uint8Array([2, 32, 0, 5, 1, 2, 3, 4]))).toThrow(RangeError)
    expect(() => decodeInetBinary(new Uint8Array([9, 32, 0, 4, 1, 2, 3, 4]))).toThrow(RangeError)

    expect(decodeMacaddrBinary(new Uint8Array([0x08, 0x00, 0x2b, 0x01, 0x02, 0x03]))).toBe(
      '08:00:2b:01:02:03'
    )
    expect(() => decodeMacaddrBinary(new Uint8Array(5))).toThrow(RangeError)
  })
})
