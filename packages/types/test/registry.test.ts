import { describe, expect, it } from 'vitest'
import { decodeUtf8Bytes } from '../src/arrays.js'
import {
  decodeTextBinary,
  encodeDateBinary,
  encodeInt4Binary,
  encodeInt8Binary,
  encodeTimestampBinary,
  encodeUuidBinary,
} from '../src/binary-codecs.js'
import { OID } from '../src/oids.js'
import {
  createTypeRegistry,
  resolveParamOids,
  TypeRegistry,
  wrapLegacyTypeParsers,
} from '../src/registry.js'
import { formatDateText } from '../src/text-codecs.js'
import type { EncodeContext, EncodedParameter } from '../src/types.js'

describe('TypeRegistry presets and codecs', () => {
  it('pg8 preset matches pg v8 semantics (int8/numeric string, text default)', () => {
    const reg = createTypeRegistry()
    expect(reg.preset).toBe('pg8')
    expect(reg.utcTimestamps).toBe(false)

    expect(reg.decodeText(OID.INT8, '9007199254740993')).toBe('9007199254740993')
    expect(reg.decodeBinary(OID.INT8, encodeInt8Binary(9007199254740993n))).toBe('9007199254740993')
    expect(reg.decodeText(OID.NUMERIC, '12345.67890')).toBe('12345.67890')
    expect(reg.decodeText(OID.INT8_ARRAY, '{1,2,NULL}')).toEqual(['1', '2', null])
    expect(reg.decodeText(OID.BOOL, 't')).toBe(true)
    expect(reg.decodeText(OID.INT4, '42')).toBe(42)

    const ts = reg.decodeText(OID.TIMESTAMPTZ, '2024-01-02 03:04:05+00') as Date
    expect(ts.toISOString()).toBe('2024-01-02T03:04:05.000Z')
  })

  it('modern preset returns BigInt for int8 and UTC Dates for date/timestamp', () => {
    const reg = createTypeRegistry({ preset: 'modern' })
    expect(reg.preset).toBe('modern')
    expect(reg.utcTimestamps).toBe(true)

    expect(reg.decodeText(OID.INT8, '9007199254740993')).toBe(9007199254740993n)
    expect(reg.decodeBinary(OID.INT8, encodeInt8Binary(9007199254740993n))).toBe(9007199254740993n)
    expect(reg.decodeText(OID.INT8_ARRAY, '{10,20,NULL}')).toEqual([10n, 20n, null])

    const d = reg.decodeText(OID.DATE, '2024-05-01') as Date
    expect(d.toISOString()).toBe('2024-05-01T00:00:00.000Z')
    const ts = reg.decodeText(OID.TIMESTAMP, '2024-05-01 12:00:00') as Date
    expect(ts.toISOString()).toBe('2024-05-01T12:00:00.000Z')

    // decodeField dispatches both text and binary from Uint8Array wire slices
    expect(reg.decodeField(OID.TEXT, 0, Buffer.from('abc', 'utf8'))).toBe('abc')
    expect(
      reg.decodeField(OID.UUID, 1, encodeUuidBinary('550e8400-e29b-41d4-a716-446655440000'))
    ).toBe('550e8400-e29b-41d4-a716-446655440000')
  })

  it('supports immutable withCodecs, parser overrides, legacyParsers, and fallback', () => {
    const base = createTypeRegistry()
    const customOid = 99999
    const extended = base.withCodecs([
      {
        oid: customOid,
        decodeText: (s) => `custom:${s}`,
        decodeBinary: (b) => b.byteLength,
        encode: (v) => ({
          oid: customOid,
          format: 0,
          value: Buffer.from(String(v), 'utf8'),
        }),
      },
    ])

    expect(base.getCodec(customOid)).toBeUndefined()
    expect(extended.decodeText(customOid, 'x')).toBe('custom:x')
    expect(extended.decodeBinary(customOid, new Uint8Array(5))).toBe(5)
    expect(extended.hasBinaryCodec(customOid)).toBe(true)
    expect(extended.hasBinaryCodec(123456)).toBe(false)
    expect(extended.decodeText(123456, 'raw')).toBe('raw')
    expect(() => extended.decodeBinary(123456, new Uint8Array(1))).toThrow(TypeError)
    expect(extended.encodeParameter(77, { paramTypeOid: customOid }).value?.toString()).toBe('77')

    const withParsers = createTypeRegistry({
      parsers: {
        [OID.INT4]: (s) => Number(s) * 2,
        [OID.TEXT]: { text: (s) => s.toUpperCase(), binary: (b) => b.length },
      },
    })
    expect(withParsers.decodeText(OID.INT4, '21')).toBe(42)
    expect(withParsers.decodeText(OID.TEXT, 'hi')).toBe('HI')
    expect(withParsers.decodeBinary(OID.TEXT, Buffer.from('abc'))).toBe(3)

    const legacyAdapter = wrapLegacyTypeParsers(withParsers)
    expect(legacyAdapter.getTypeParser(OID.INT4, 'text')?.('5')).toBe(10)
    expect(legacyAdapter.getTypeParser(OID.TEXT, 'binary')?.(Buffer.from('abcd'))).toBe(4)

    const fromLegacy = createTypeRegistry({ legacyParsers: legacyAdapter })
    expect(fromLegacy.hasBinaryCodec(OID.TEXT)).toBe(true)
    expect(fromLegacy.decodeText(OID.INT4, '7')).toBe(14)
    expect(fromLegacy.decodeBinary(OID.TEXT, new Uint8Array(3))).toBe(3)
  })

  it('encodes parameters cleanly in both text and binary formats', () => {
    const reg = createTypeRegistry({ preset: 'modern' })

    expect(reg.encodeParameter(null)).toEqual({ oid: 0, format: 0, value: null })
    expect(reg.encodeParameter(undefined, { paramTypeOid: OID.INT4 })).toEqual({
      oid: OID.INT4,
      format: 0,
      value: null,
    })

    // Unhinted string preserves oid = 0 so PostgreSQL coerces uuid/enum/jsonb
    const strText = reg.encodeParameter('550e8400-e29b-41d4-a716-446655440000', {
      preferredFormat: 1,
    })
    expect(strText.oid).toBe(0)
    expect(strText.format).toBe(0)

    // Hinted string encodes binary for UUID, JSONB, TEXT
    const uuidBin = reg.encodeParameter('550e8400-e29b-41d4-a716-446655440000', {
      preferredFormat: 1,
      paramTypeOid: OID.UUID,
    })
    expect(uuidBin.format).toBe(1)
    expect(reg.decodeBinary(OID.UUID, uuidBin.value!)).toBe('550e8400-e29b-41d4-a716-446655440000')

    const jsonbStrBin = reg.encodeParameter('{"k":1}', {
      preferredFormat: 1,
      paramTypeOid: OID.JSONB,
    })
    expect(jsonbStrBin.format).toBe(1)
    expect(reg.decodeBinary(OID.JSONB, jsonbStrBin.value!)).toEqual({ k: 1 })

    // Numbers & BigInt
    const n4 = reg.encodeParameter(42, { preferredFormat: 1 })
    expect(n4.oid).toBe(OID.INT4)
    expect(reg.decodeBinary(OID.INT4, n4.value!)).toBe(42)

    const n8 = reg.encodeParameter(9007199254740991, { preferredFormat: 1 })
    expect(n8.oid).toBe(OID.INT8)

    const nf = reg.encodeParameter(3.5, { preferredFormat: 1 })
    expect(nf.oid).toBe(OID.FLOAT8)
    expect(reg.decodeBinary(OID.FLOAT8, nf.value!)).toBe(3.5)

    const hugeBigInt = reg.encodeParameter(123456789012345678901234567890n, {
      preferredFormat: 1,
    })
    expect(hugeBigInt.oid).toBe(OID.NUMERIC)
    expect(reg.decodeBinary(OID.NUMERIC, hugeBigInt.value!)).toBe('123456789012345678901234567890')

    // Boolean & Bytea
    const boolParam = reg.encodeParameter(true, { preferredFormat: 1 })
    expect(reg.decodeBinary(OID.BOOL, boolParam.value!)).toBe(true)

    const bytesParam = reg.encodeParameter(new Uint8Array([1, 2]), {
      preferredFormat: 0,
    })
    expect(Buffer.from(bytesParam.value!).toString()).toBe('\\x0102')

    // Dates in binary & text
    const now = new Date('2024-08-10T14:15:16.789Z')
    const tsBin = reg.encodeParameter(now, {
      preferredFormat: 1,
      paramTypeOid: OID.TIMESTAMPTZ,
    })
    expect((reg.decodeBinary(OID.TIMESTAMPTZ, tsBin.value!) as Date).toISOString()).toBe(
      now.toISOString()
    )

    const dateBin = reg.encodeParameter(new Date('2024-08-10T00:00:00.000Z'), {
      preferredFormat: 1,
      paramTypeOid: OID.DATE,
    })
    expect((reg.decodeBinary(OID.DATE, dateBin.value!) as Date).toISOString()).toBe(
      '2024-08-10T00:00:00.000Z'
    )

    // Objects & toPostgres
    const jsonObjBin = reg.encodeParameter(
      { ok: true },
      { preferredFormat: 1, paramTypeOid: OID.JSONB }
    )
    expect(reg.decodeBinary(OID.JSONB, jsonObjBin.value!)).toEqual({ ok: true })

    const customParam = reg.encodeParameter({
      toPostgres: () => 'serialized-via-hook',
    })
    expect(Buffer.from(customParam.value!).toString()).toBe('serialized-via-hook')

    // Arrays in binary and text
    const arrBin = reg.encodeParameter([1, 2, null], { preferredFormat: 1 })
    expect(arrBin.oid).toBe(OID.INT4_ARRAY)
    expect(arrBin.format).toBe(1)
    expect(reg.decodeBinary(OID.INT4_ARRAY, arrBin.value!)).toEqual([1, 2, null])

    const arrText = reg.encodeParameter(['a', 'b'], { preferredFormat: 0 })
    expect(arrText.oid).toBe(OID.TEXT_ARRAY)
    expect(Buffer.from(arrText.value!).toString()).toBe('{a,b}')
  })

  it('keeps time, timetz, interval, money, bit, and varbit on text format instead of fake UTF-8 binary codecs', () => {
    const reg = createTypeRegistry()
    const scalarTextOnlyCases: ReadonlyArray<readonly [number, string]> = [
      [OID.TIME, '12:34:56'],
      [OID.TIMETZ, '12:34:56+03'],
      [OID.INTERVAL, '1 day 02:03:04'],
      [OID.MONEY, '$12.34'],
      [OID.BIT, '1010'],
      [OID.VARBIT, '10110'],
    ]
    for (const [oid, sample] of scalarTextOnlyCases) {
      expect(reg.hasBinaryCodec(oid)).toBe(false)
      expect(reg.decodeText(oid, sample)).toBe(sample)
    }

    const arrayTextOnlyCases: ReadonlyArray<readonly [number, string, string[]]> = [
      [OID.TIME_ARRAY, '{12:34:56}', ['12:34:56']],
      [OID.TIMETZ_ARRAY, '{12:34:56+03}', ['12:34:56+03']],
      [OID.INTERVAL_ARRAY, '{"1 day"}', ['1 day']],
      [OID.MONEY_ARRAY, '{$12.34}', ['$12.34']],
      [OID.BIT_ARRAY, '{1010}', ['1010']],
      [OID.VARBIT_ARRAY, '{10110}', ['10110']],
    ]
    for (const [oid, pgArray, expected] of arrayTextOnlyCases) {
      expect(reg.hasBinaryCodec(oid)).toBe(false)
      expect(reg.decodeText(oid, pgArray)).toEqual(expected)
    }
  })

  it('encodes booleans as true/false in text mode and falls back on non-int binary bounds', () => {
    const reg = createTypeRegistry()
    const bTrue = reg.encodeParameter(true, { preferredFormat: 0 })
    const bFalse = reg.encodeParameter(false, { preferredFormat: 0 })
    expect(Buffer.from(bTrue.value!).toString()).toBe('true')
    expect(Buffer.from(bFalse.value!).toString()).toBe('false')

    const bInt = reg.encodeParameter(true, { preferredFormat: 1, paramTypeOid: OID.INT4 })
    expect(bInt.format).toBe(0)
    expect(Buffer.from(bInt.value!).toString()).toBe('true')

    const fInt = reg.encodeParameter(1.5, { preferredFormat: 1, paramTypeOid: OID.INT4 })
    expect(fInt.format).toBe(0)
    expect(Buffer.from(fInt.value!).toString()).toBe('1.5')

    expect(() => encodeInt4Binary(1.5)).toThrow(RangeError)
    expect(() => reg.encodeParameter(Symbol('s'))).toThrow(TypeError)
    expect(() => reg.encodeParameter(() => 1)).toThrow(TypeError)
  })

  it('preserves UTF-8 BOM, keeps local/UTC Date encoding consistent, and omits inferred Parse OIDs', () => {
    const bomBytes = Buffer.from('\uFEFFhello', 'utf8')
    expect(decodeUtf8Bytes(bomBytes)).toBe('\uFEFFhello')
    expect(decodeTextBinary(bomBytes)).toBe('\uFEFFhello')

    let utcFlag = false
    const pg8Reg = createTypeRegistry({ preset: 'pg8', encodeDatesAsUtc: () => utcFlag })
    const sample = new Date('2024-06-15T12:00:00.000Z')
    const localEncoded = pg8Reg.encodeParameter(sample, {
      preferredFormat: 0,
      paramTypeOid: OID.TIMESTAMPTZ,
    })
    const localStr = Buffer.from(localEncoded.value!).toString()
    expect(localStr.endsWith('Z')).toBe(false)
    expect(new Date(localStr).getTime()).toBe(sample.getTime())

    utcFlag = true
    const utcEncoded = pg8Reg.encodeParameter(sample, { preferredFormat: 0 })
    expect(Buffer.from(utcEncoded.value!).toString()).toBe('2024-06-15T12:00:00.000+00:00')

    const bcDate = new Date(Date.UTC(0, 0, 1))
    bcDate.setUTCFullYear(-43) // 44 BC
    expect(formatDateText(bcDate, true)).toMatch(/^0044-01-01T00:00:00\.000\+00:00 BC$/)

    const resolvedOids = resolveParamOids(pg8Reg, [5, 'a'], 1)
    expect(resolvedOids).toEqual([])
    expect(Object.isFrozen(resolvedOids)).toBe(false)
    resolvedOids.push(23)
    expect(resolveParamOids(pg8Reg, [5, 'a'], 1)).toEqual([])
    expect(resolveParamOids(pg8Reg, [5], 1, [23])).toEqual([23])
  })

  it('preserves TypeRegistry subclass encodeParameter method and field overrides on bind path', () => {
    class CustomEncodeRegistry extends TypeRegistry {
      override encodeParameter(value: unknown, ctx: Partial<EncodeContext> = {}): EncodedParameter {
        if (value === 'magic') {
          return { oid: OID.TEXT, format: 0, value: Buffer.from('OVERRIDE', 'utf8') }
        }
        return super.encodeParameter(value, ctx)
      }
    }
    const reg = new CustomEncodeRegistry(new Map())
    expect(reg.encodeBindParam('magic', 0, undefined).value).toEqual(
      Buffer.from('OVERRIDE', 'utf8')
    )
    expect(Buffer.from(reg.encodeBindParam('plain', 0, undefined).value!).toString()).toBe('plain')

    class FieldEncodeRegistry extends TypeRegistry {
      override encodeParameter = (): EncodedParameter => ({
        oid: OID.TEXT,
        format: 0 as const,
        value: Buffer.from('FIELD_OVERRIDE', 'utf8'),
      })
    }
    const fieldReg = new FieldEncodeRegistry(new Map())
    expect(fieldReg.encodeBindParam('anything', 0, undefined).value).toEqual(
      Buffer.from('FIELD_OVERRIDE', 'utf8')
    )
  })

  it('preserves prototype methods on class-based TypeCodec instances', () => {
    class TagCodec {
      constructor(
        readonly oid: number,
        private readonly prefix: string
      ) {}
      decodeText(value: string): string {
        return `${this.prefix}:${value}`
      }
    }
    const codec = new TagCodec(999_001, 'tag')
    const base = new TypeRegistry(new Map([[codec.oid, codec]]))
    expect(base.decodeText(999_001, 'ok')).toBe('tag:ok')
    expect(base.cellDecoder(999_001, 0)(Buffer.from('ok'), 0, 2)).toBe('tag:ok')

    const extended = createTypeRegistry().withCodecs([new TagCodec(999_002, 'ext')])
    expect(extended.cellDecoder(999_002, 0)(Buffer.from('ok'), 0, 2)).toBe('ext:ok')
  })

  it('rejects objects whose toJSON returns undefined instead of encoding SQL NULL', () => {
    const reg = createTypeRegistry()
    const bad = { toJSON: () => undefined }
    expect(() => reg.encodeParameter(bad)).toThrow(TypeError)
    expect(() => reg.encodeBindParam(bad, 0, undefined)).toThrow(TypeError)
    expect(() => reg.encodeBindParam(bad, 1, OID.JSON)).toThrow(TypeError)
    expect(() => reg.encodeBindParam(bad, 1, OID.JSONB)).toThrow(TypeError)
  })

  it('freezes stored codecs so getCodec callers cannot stale cached cell decoders', () => {
    const reg = createTypeRegistry()
    const textCodec = reg.getCodec(OID.TEXT)
    expect(Object.isFrozen(textCodec)).toBe(true)
    expect(reg.cellDecoder(OID.TEXT, 0)(Buffer.from('ok'), 0, 2)).toBe('ok')
  })

  it('caps cached cell decoders for arbitrary unknown OIDs', () => {
    const reg = createTypeRegistry()
    const buf = Buffer.from('42')
    for (let oid = 1_000_000; oid < 1_000_700; oid++) {
      expect(reg.cellDecoder(oid, 0)(buf, 0, 2)).toBe('42')
    }
    const cache = (reg as unknown as { cellDecoders: Map<number, unknown> }).cellDecoders
    expect(cache.size).toBeLessThanOrEqual(512)
  })

  it('decodes binary uuid, utc date, and utc timestamp via fast cell decoders', () => {
    const reg = createTypeRegistry({ preset: 'modern' })
    const uuidBytes = encodeUuidBinary('550e8400-e29b-41d4-a716-446655440000')
    expect(reg.cellDecoder(OID.UUID, 1)(Buffer.from(uuidBytes), 0, 16)).toBe(
      '550e8400-e29b-41d4-a716-446655440000'
    )

    const d = new Date('2025-03-15T00:00:00.000Z')
    const dateBuf = Buffer.from(encodeDateBinary(d, true))
    expect((reg.cellDecoder(OID.DATE, 1)(dateBuf, 0, 4) as Date).toISOString()).toBe(
      '2025-03-15T00:00:00.000Z'
    )

    const ts = new Date('2025-03-15T12:34:56.789Z')
    const tsBuf = Buffer.from(encodeTimestampBinary(ts, true))
    expect((reg.cellDecoder(OID.TIMESTAMP, 1)(tsBuf, 0, 8) as Date).toISOString()).toBe(
      '2025-03-15T12:34:56.789Z'
    )
  })

  it('honors explicit undefined in withCodecs to remove inherited decoders and encoders', () => {
    const clearedText = createTypeRegistry().withCodecs([{ oid: OID.INT4, decodeText: undefined }])
    expect(clearedText.decodeText(OID.INT4, '42')).toBe('42')
    expect(clearedText.cellDecoder(OID.INT4, 0)(Buffer.from('42'), 0, 2)).toBe('42')
    expect(clearedText.decodeBinary(OID.INT4, Buffer.from([0, 0, 0, 42]))).toBe(42)

    const withEncoder = createTypeRegistry().withCodecs([
      {
        oid: OID.INT4,
        encode: (value) => ({ oid: OID.INT4, format: 0, value: Buffer.from(`x:${String(value)}`) }),
      },
    ])
    const clearedEncoder = withEncoder.withCodecs([{ oid: OID.INT4, encode: undefined }])
    expect(clearedEncoder.encodeBindParam(42, 0, OID.INT4)).toEqual({
      oid: OID.INT4,
      format: 0,
      value: '42',
    })
  })
})
