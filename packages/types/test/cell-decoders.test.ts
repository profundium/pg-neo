import { describe, expect, it } from 'vitest'
import { OID } from '../src/oids.js'
import { createTypeRegistry, TypeRegistry } from '../src/registry.js'
import type { WireFormat } from '../src/types.js'

function decodeBoth(registry: TypeRegistry, oid: number, format: WireFormat, cell: Uint8Array) {
  // Place cell at non-zero offset inside a larger wire buffer, matching real DataRow frames.
  const buf = Buffer.concat([Buffer.from('xyz'), cell, Buffer.from('!')])
  const attempt = (fn: () => unknown) => {
    try {
      return { value: fn() }
    } catch (err) {
      return { error: (err as Error).constructor.name }
    }
  }
  return {
    fast: attempt(() => registry.cellDecoder(oid, format)(buf, 3, cell.byteLength)),
    generic: attempt(() => registry.decodeField(oid, format, Uint8Array.from(cell))),
  }
}

function binaryInt4Array(header: { dims: number; count: number }, cells: Array<number | null>) {
  const parts = [Buffer.alloc(12)]
  parts[0]!.writeInt32BE(header.dims, 0)
  parts[0]!.writeInt32BE(cells.includes(null) ? 1 : 0, 4)
  parts[0]!.writeInt32BE(OID.INT4, 8)
  if (header.dims > 0) {
    const dim = Buffer.alloc(8)
    dim.writeInt32BE(header.count, 0)
    dim.writeInt32BE(1, 4)
    parts.push(dim)
  }
  for (const cell of cells) {
    const item = Buffer.alloc(cell === null ? 4 : 8)
    item.writeInt32BE(cell === null ? -1 : 4, 0)
    if (cell !== null) item.writeInt32BE(cell, 4)
    parts.push(item)
  }
  return Buffer.concat(parts)
}

describe('TypeRegistry.cellDecoder', () => {
  const registries = {
    pg8: createTypeRegistry(),
    modern: createTypeRegistry({ preset: 'modern' }),
  }

  it.each(Object.entries(registries))('matches decodeField for text cells (%s)', (_, registry) => {
    const cases: Array<[number, string]> = [
      [OID.INT4, '0'],
      [OID.INT4, '-7'],
      [OID.INT4, '2147483647'],
      [OID.INT4, '-2147483648'],
      [OID.INT4, '12345678901'],
      [OID.INT4, '007'],
      [OID.INT4, '+5'],
      [OID.INT4, ' 1'],
      [OID.INT4, '1.5'],
      [OID.INT4, ''],
      [OID.INT4, 'x'],
      [OID.INT4, '-x'],
      [OID.INT4, '-'],
      [OID.INT4, '12x'],
      [OID.INT2, '-32768'],
      [OID.INT8, '9223372036854775807'],
      [OID.BOOL, 't'],
      [OID.BOOL, 'f'],
      [OID.BOOL, 'true'],
      [OID.TEXT, 'héllo👋'],
      [OID.TEXT, ''],
      ...Array.from(
        { length: 26 },
        (_, n) => [OID.TEXT, 'abcdefghijklmnopqrstuvwxyz'.slice(0, n)] as [number, string]
      ),
      [OID.TEXT, 'é'],
      [OID.TEXT, 'naïve'],
      [OID.TEXT, 'abcdefghijk€'],
      [OID.TEXT, 'abcdefghijklmnopqr€'],
      [OID.TEXT, '\x7f~ '],
      [OID.DATE, '2024-02-29'],
      [OID.DATE, '2026-12-11'],
      [OID.DATE, '0050-01-01'],
      [OID.DATE, '0044-03-15 BC'],
      [OID.DATE, 'infinity'],
      [OID.DATE, '-infinity'],
      [OID.DATE, 'not-a-date'],
      [OID.FLOAT8, '-1.5e-300'],
      [OID.TIMESTAMPTZ, '2026-12-11 13:45:12.123456+03'],
      [OID.TIMESTAMPTZ, '2026-12-11 13:45:12+03'],
      [OID.TIMESTAMPTZ, '2026-12-11 13:45:12.1-05:30'],
      [OID.TIMESTAMPTZ, '2025-01-01 00:00:00.123'],
      [OID.TIMESTAMPTZ, '2025-01-01 00:00:00.1+0'],
      [OID.TIMESTAMPTZ, '2025-01-01 00:00:00+01X30'],
      [OID.TIMESTAMPTZ, '2025-01-01 00:00:00+99:00'],
      [OID.TIMESTAMPTZ, '1970-01-01 00:00:00+00'],
      [OID.TIMESTAMPTZ, '2000-02-29 23:59:59.999+00'],
      [OID.TIMESTAMPTZ, '9999-12-31 23:59:59.999999+14'],
      [OID.TIMESTAMPTZ, '0099-01-01 00:00:00+00'],
      [OID.TIMESTAMPTZ, '0044-03-15 12:00:00+00 BC'],
      [OID.TIMESTAMPTZ, '1883-11-18 12:00:00+05:53:28'],
      [OID.TIMESTAMPTZ, '2026-12-11 13:45:12Z'],
      [OID.TIMESTAMPTZ, '2026-12-11T13:45:12+00'],
      [OID.TIMESTAMPTZ, '2026-12-11 13:45:12.+03'],
      [OID.TIMESTAMPTZ, '2026-13-01 00:00:00+00'],
      [OID.TIMESTAMPTZ, '2026-02-31 00:00:00+00'],
      [OID.TIMESTAMPTZ, 'infinity'],
      [OID.TIMESTAMPTZ, '-infinity'],
      [OID.FLOAT8, '0'],
      [OID.FLOAT8, '-0'],
      [OID.FLOAT8, '1.5'],
      [OID.FLOAT8, '-1542.25'],
      [OID.FLOAT8, '.5'],
      [OID.FLOAT8, '1.'],
      [OID.FLOAT8, '123456789012345'],
      [OID.FLOAT8, '1234567890123456'],
      [OID.FLOAT8, '0.1'],
      [OID.FLOAT8, '0.30000000000000004'],
      [OID.FLOAT8, '1e+100'],
      [OID.FLOAT8, 'NaN'],
      [OID.FLOAT8, 'Infinity'],
      [OID.FLOAT8, '-Infinity'],
      [OID.FLOAT8, '1.2.3'],
      [OID.FLOAT8, '-'],
      [OID.FLOAT8, ''],
      [OID.FLOAT4, '3.4028235e+38'],
      [OID.FLOAT4, '1.5'],
      [OID.JSONB, '{"a":[1,"é"]}'],
      [OID.INT4_ARRAY, '{}'],
      [OID.INT4_ARRAY, '{1,NULL,-3}'],
      [OID.INT4_ARRAY, '{0,2147483647,-2147483648,4294967295}'],
      [OID.INT4_ARRAY, '[1:2]={1,2}'],
      [OID.INT4_ARRAY, '{{1,2},{3,4}}'],
      [OID.INT4_ARRAY, '{null}'],
      [OID.INT4_ARRAY, '{1,}'],
      [OID.INT4_ARRAY, '{1,bad}'],
      [OID.TEXT_ARRAY, '{}'],
      [OID.TEXT_ARRAY, '{foo,bar,baz}'],
      [OID.TEXT_ARRAY, '{NULL,null,"NULL"}'],
      [OID.TEXT_ARRAY, '{"hello world","a,b",""}'],
      [OID.TEXT_ARRAY, '{"a b",NULL,"\\"q\\""}'],
      [OID.TEXT_ARRAY, '{{a,b},{c,d}}'],
      [OID.TEXT_ARRAY, '{,a}'],
      [OID.TEXT_ARRAY, '{a,}'],
      [OID.TEXT_ARRAY, '{"café",é}'],
      [OID.TEXT_ARRAY, '{a}b}'],
      [999_999, 'unknown type'],
    ]
    for (const [oid, text] of cases) {
      const { fast, generic } = decodeBoth(registry, oid, 0, Buffer.from(text))
      expect(fast, `${oid} ${JSON.stringify(text)}`).toEqual(generic)
    }
  })

  it('rejects malformed timezone offset +01X30 with SyntaxError on both fast and generic paths', () => {
    const buf = Buffer.from('2025-01-01 00:00:00+01X30')
    expect(() => registries.pg8.cellDecoder(OID.TIMESTAMPTZ, 0)(buf, 0, buf.length)).toThrow(
      SyntaxError
    )
    expect(() => registries.pg8.decodeText(OID.TIMESTAMPTZ, buf.toString('utf8'))).toThrow(
      SyntaxError
    )
  })

  it.each(Object.entries(registries))(
    'matches decodeField for binary cells (%s)',
    (_, registry) => {
      const i8 = Buffer.alloc(8)
      i8.writeBigInt64BE(9223372036854775807n)
      const i8neg = Buffer.alloc(8)
      i8neg.writeBigInt64BE(-9007199254740992n)
      const tsPre = Buffer.alloc(8)
      tsPre.writeBigInt64BE(-1500n)
      const tsInf = Buffer.alloc(8)
      tsInf.writeBigInt64BE(9223372036854775807n)

      const cases: Array<[number, Buffer]> = [
        [OID.BOOL, Buffer.from([1])],
        [OID.BOOL, Buffer.from([0, 1])],
        [OID.INT2, Buffer.from([0xff, 0xf6])],
        [OID.INT4, Buffer.from([0x7f, 0xff, 0xff, 0xff])],
        [OID.OID, Buffer.from([0xff, 0xff, 0xff, 0xff])],
        [OID.INT8, i8],
        [OID.INT8, i8neg],
        [OID.TIMESTAMPTZ, tsPre],
        [OID.TIMESTAMPTZ, tsInf],
        [OID.FLOAT4, Buffer.from([0x3f, 0xc0, 0x00, 0x00])],
        [OID.FLOAT8, Buffer.from([0x80, 0, 0, 0, 0, 0, 0, 0])],
        [OID.TEXT, Buffer.from('héllo👋')],
        [OID.JSON, Buffer.from('{"k":1}')],
        [OID.JSONB, Buffer.from('\x01{"k":1}')],
        [OID.JSONB, Buffer.from([2])],
        [OID.INT4_ARRAY, binaryInt4Array({ dims: 1, count: 3 }, [10, null, -5])],
        [OID.INT4_ARRAY, binaryInt4Array({ dims: 0, count: 0 }, [])],
        [
          OID.INT4_ARRAY,
          Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 23, 0, 0, 0, 1, 0, 0, 0, 1]),
        ],
        [999_999, Buffer.from([1])],
      ]
      for (const [oid, bytes] of cases) {
        const { fast, generic } = decodeBoth(registry, oid, 1, bytes)
        expect(fast, `oid=${oid}`).toEqual(generic)
      }
    }
  )

  it('respects TypeRegistry subclass overrides for decodeText, decodeBinary, and decodeField', () => {
    class TextOverride extends TypeRegistry {
      override decodeText(oid: number, value: string): unknown {
        return `t:${oid}:${value}`
      }
    }
    class BinaryOverride extends TypeRegistry {
      override decodeBinary(oid: number, bytes: Uint8Array): unknown {
        return `b:${oid}:${bytes.byteLength}`
      }
    }
    class FieldOverride extends TypeRegistry {
      override decodeField(oid: number, format: WireFormat, bytes: Uint8Array): unknown {
        return `f:${oid}:${format}:${bytes.byteLength}`
      }
    }
    const buf = Buffer.from('abc')
    expect(new TextOverride(new Map()).cellDecoder(OID.TEXT, 0)(buf, 0, 3)).toBe('t:25:abc')
    expect(new BinaryOverride(new Map()).cellDecoder(OID.INT4, 1)(buf, 0, 3)).toBe('b:23:3')
    expect(new FieldOverride(new Map()).cellDecoder(OID.INT4, 0)(buf, 0, 3)).toBe('f:23:0:3')
  })

  it('skips custom encoder lookup when none exist while honoring custom codec encoders', () => {
    const defaultReg = createTypeRegistry()
    expect(defaultReg.encodeBindParam(42, 0, OID.INT4)).toEqual({
      oid: OID.INT4,
      format: 0,
      value: '42',
    })

    const encodedCustom = Buffer.from('custom:42')
    const customReg = defaultReg.withCodecs([
      {
        oid: OID.INT4,
        encode: (value) => ({
          oid: OID.INT4,
          format: 0,
          value: Buffer.from(`custom:${String(value)}`),
        }),
      },
    ])
    expect(customReg.encodeBindParam(42, 0, OID.INT4)).toEqual({
      oid: OID.INT4,
      format: 0,
      value: encodedCustom,
    })
  })
})
