import { describe, expect, it } from 'vitest'
import {
  decodeBigIntText,
  decodeBoolText,
  decodeByteaText,
  decodeFloatText,
  decodeIntText,
  decodeJsonText,
  decodeStringText,
  formatByteaText,
  formatDateText,
  formatPgArrayText,
  parseDateText,
  parseTimestampText,
} from '../src/text-codecs.js'

describe('text-codecs', () => {
  it('decodes booleans across PG wire forms and readable aliases', () => {
    expect(decodeBoolText('t')).toBe(true)
    expect(decodeBoolText('f')).toBe(false)
    expect(decodeBoolText('true')).toBe(true)
    expect(decodeBoolText('TRUE')).toBe(true)
    expect(decodeBoolText('1')).toBe(true)
    expect(decodeBoolText('yes')).toBe(true)
    expect(decodeBoolText('on')).toBe(true)
    expect(decodeBoolText('false')).toBe(false)
    expect(decodeBoolText('0')).toBe(false)
    expect(decodeBoolText('no')).toBe(false)
    expect(decodeBoolText('off')).toBe(false)
    expect(() => decodeBoolText('maybe')).toThrow(SyntaxError)
  })

  it('decodes integers, bigints, floats and strings', () => {
    expect(decodeIntText('-42')).toBe(-42)
    expect(decodeIntText('2147483647')).toBe(2147483647)
    expect(() => decodeIntText('abc')).toThrow(SyntaxError)

    expect(decodeBigIntText('9223372036854775807')).toBe(9223372036854775807n)
    expect(decodeBigIntText('-9223372036854775808')).toBe(-9223372036854775808n)

    expect(decodeFloatText('2.75')).toBeCloseTo(2.75)
    expect(Number.isNaN(decodeFloatText('NaN'))).toBe(true)
    expect(decodeFloatText('Infinity')).toBe(Number.POSITIVE_INFINITY)
    expect(decodeFloatText('-Infinity')).toBe(Number.NEGATIVE_INFINITY)
    expect(decodeStringText('hello')).toBe('hello')
  })

  it('decodes and formats bytea (hex and legacy escape format)', () => {
    const hex = decodeByteaText('\\xdeadbeef00ff')
    expect(Buffer.isBuffer(hex)).toBe(true)
    expect(hex.equals(Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]))).toBe(true)

    const hexUpper = decodeByteaText('\\XCAFE')
    expect(hexUpper.equals(Buffer.from([0xca, 0xfe]))).toBe(true)

    const escaped = decodeByteaText('A\\\\\\000\\377z')
    expect(escaped.equals(Buffer.from([0x41, 0x5c, 0x00, 0xff, 0x7a]))).toBe(true)

    expect(() => decodeByteaText('\\999')).toThrow(SyntaxError)

    expect(formatByteaText(new Uint8Array([0x01, 0xab]))).toBe('\\x01ab')
  })

  it('decodes JSON and JSONB text values', () => {
    expect(decodeJsonText('{"a":1,"b":[true,null]}')).toEqual({
      a: 1,
      b: [true, null],
    })
  })

  it('parses DATE in UTC and local modes including infinity and BC', () => {
    expect(parseDateText('infinity', true)).toBe(Number.POSITIVE_INFINITY)
    expect(parseDateText('-infinity', false)).toBe(Number.NEGATIVE_INFINITY)

    const utcDate = parseDateText('2024-05-15', true) as Date
    expect(utcDate.toISOString()).toBe('2024-05-15T00:00:00.000Z')

    const localDate = parseDateText('2024-05-15', false) as Date
    expect(localDate.getFullYear()).toBe(2024)
    expect(localDate.getMonth()).toBe(4)
    expect(localDate.getDate()).toBe(15)

    const bcDate = parseDateText('0044-03-15 BC', true) as Date
    expect(bcDate.getUTCFullYear()).toBe(-43)

    expect(() => parseDateText('not-a-date', true)).toThrow(SyntaxError)
  })

  it('parses TIMESTAMP and TIMESTAMPTZ with fractional ms, offsets, infinity, and BC', () => {
    expect(parseTimestampText('infinity', true)).toBe(Number.POSITIVE_INFINITY)
    expect(parseTimestampText('-infinity', true)).toBe(Number.NEGATIVE_INFINITY)

    const tsOffsetPos = parseTimestampText('2024-05-01 15:30:45.123456+03:00', false) as Date
    expect(tsOffsetPos.toISOString()).toBe('2024-05-01T12:30:45.123Z')

    const tsOffsetNeg = parseTimestampText('2024-05-01 07:00:00.5-05', true) as Date
    expect(tsOffsetNeg.toISOString()).toBe('2024-05-01T12:00:00.500Z')

    const tsOffsetSec = parseTimestampText('2024-05-01T12:00:30+00:00:30', true) as Date
    expect(tsOffsetSec.toISOString()).toBe('2024-05-01T12:00:00.000Z')

    const tsZ = parseTimestampText('2024-05-01T12:00:00Z', true) as Date
    expect(tsZ.toISOString()).toBe('2024-05-01T12:00:00.000Z')

    const tsNaiveUtc = parseTimestampText('1999-12-31 23:59:59.999', true) as Date
    expect(tsNaiveUtc.toISOString()).toBe('1999-12-31T23:59:59.999Z')

    const tsNaiveLocal = parseTimestampText('2024-05-01 08:09:10.007', false) as Date
    expect(tsNaiveLocal.getFullYear()).toBe(2024)
    expect(tsNaiveLocal.getHours()).toBe(8)
    expect(tsNaiveLocal.getMinutes()).toBe(9)
    expect(tsNaiveLocal.getSeconds()).toBe(10)
    expect(tsNaiveLocal.getMilliseconds()).toBe(7)

    const tsBc = parseTimestampText('0001-01-01 00:00:00 BC', true) as Date
    expect(tsBc.getUTCFullYear()).toBe(0)

    expect(() => parseTimestampText('bad-ts', true)).toThrow(SyntaxError)
  })

  it('formats dates and PG text array literals', () => {
    const d = new Date('2024-06-15T10:20:30.045Z')
    expect(formatDateText(d, true)).toBe('2024-06-15T10:20:30.045+00:00')
    const localFormatted = formatDateText(d, false)
    expect(localFormatted).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/)
    expect(() => formatDateText(new Date(Number.NaN), true)).toThrow(RangeError)

    const formattedArr = formatPgArrayText(
      [
        1,
        null,
        undefined,
        'plain',
        'a,b"c\\d',
        '',
        'NULL',
        true,
        false,
        42n,
        new Uint8Array([0x0a, 0xff]),
        d,
        { k: 1 },
        { toPostgres: () => 'custom' },
        { toPostgres: () => null },
        ['nested', 'item'],
      ],
      true
    )
    expect(formattedArr).toBe(
      '{1,NULL,NULL,plain,"a,b\\"c\\\\d","","NULL",true,false,42,"\\\\x0aff",2024-06-15T10:20:30.045+00:00,"{\\"k\\":1}",custom,NULL,{nested,item}}'
    )
  })
})
