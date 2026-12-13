import {
  type BorrowedDataRow,
  type FieldDescription,
  FrameReader,
  ProtocolError,
} from '@pg-neo/protocol'
import { createTypeRegistry, TypeRegistry, type WireFormat } from '@pg-neo/types'
import { describe, expect, it } from 'vitest'
import type { RowMode } from '../src/connection.js'
import { RowDecoder } from '../src/row-decoder.js'

function makeField(name: string, dataTypeID: number): FieldDescription {
  return {
    name,
    tableID: 0,
    columnID: 1,
    dataTypeID,
    dataTypeSize: -1,
    dataTypeModifier: -1,
    format: 0,
  }
}

function buildDataRow(columns: ReadonlyArray<Buffer | string | null>): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)]
  parts[0]!.writeInt16BE(columns.length, 0)
  for (const col of columns) {
    if (col === null) {
      const len = Buffer.alloc(4)
      len.writeInt32BE(-1, 0)
      parts.push(len)
    } else {
      const bytes = typeof col === 'string' ? Buffer.from(col, 'utf8') : col
      const len = Buffer.alloc(4)
      len.writeInt32BE(bytes.length, 0)
      parts.push(len, bytes)
    }
  }
  const body = Buffer.concat(parts)
  const frame = Buffer.alloc(5 + body.length)
  frame[0] = 0x44 /* 'D' */
  frame.writeInt32BE(4 + body.length, 1)
  body.copy(frame, 5)
  return frame
}

function decodeWithBothPaths(
  columns: ReadonlyArray<Buffer | string | null>,
  fields: readonly FieldDescription[],
  registry: TypeRegistry,
  rowMode: RowMode,
  resultFormats?: readonly WireFormat[],
  clampToFields = false
): { borrowed: unknown; raw: unknown } {
  const decoder = new RowDecoder({ fields, registry, rowMode, resultFormats, clampToFields })
  const wire = buildDataRow(columns)

  let borrowed: unknown
  new FrameReader({
    onMessage: () => {},
    onDataRow: (row: BorrowedDataRow) => {
      borrowed = decoder.decode(row)
    },
  }).push(wire)

  let raw: unknown
  new FrameReader({
    onMessage: () => {},
    onDataRowRaw: (buf, payloadOffset, _len, fieldCount) => {
      raw = decoder.decodeRaw(buf, payloadOffset, fieldCount)
    },
  }).push(wire)

  return { borrowed, raw }
}

describe('RowDecoder', () => {
  it('decodes UTF-8 BOM, multibyte strings, null, empty text, and binary ints consistently', () => {
    const intBytes = Buffer.alloc(4)
    intBytes.writeInt32BE(-123)
    const fields = [
      makeField('label', 25),
      makeField('nullable', 25),
      makeField('empty', 25),
      makeField('id', 23),
    ]
    const formats: WireFormat[] = [0, 0, 0, 1]
    const columns = ['\uFEFFhéllo👋', null, '', intBytes]
    const registry = createTypeRegistry()

    const arr = decodeWithBothPaths(columns, fields, registry, 'array', formats)
    expect(arr.borrowed).toEqual(['\uFEFFhéllo👋', null, '', -123])
    expect(arr.raw).toEqual(arr.borrowed)

    const obj = decodeWithBothPaths(columns, fields, registry, 'object', formats)
    expect(obj.borrowed).toEqual({
      label: '\uFEFFhéllo👋',
      nullable: null,
      empty: '',
      id: -123,
    })
    expect(obj.raw).toEqual(obj.borrowed)
  })

  it('handles missing RowDescription fields, clampToFields, duplicate names, and __proto__', () => {
    const fields: FieldDescription[] = [
      makeField('name', 25),
      makeField('__proto__', 25),
      makeField('name', 25),
    ]
    const registry = createTypeRegistry()
    const columns = ['first', 'polluted', 'second', 'extra']

    const full = decodeWithBothPaths(columns, fields, registry, 'object')
    expect(Object.getPrototypeOf(full.raw)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(full.raw, '__proto__')?.value).toBe('polluted')
    expect((full.raw as Record<string, unknown>).name).toBe('second')
    expect((full.raw as Record<string, unknown>).column_3).toBe('extra')
    expect(full.borrowed).toStrictEqual(full.raw)

    const clamped = decodeWithBothPaths(columns, fields, registry, 'array', undefined, true)
    expect(clamped.raw).toEqual(['first', 'polluted', 'second'])
    expect(clamped.borrowed).toEqual(clamped.raw)
  })

  it('preserves a TypeRegistry subclass overriding decodeField', () => {
    class CustomRegistry extends TypeRegistry {
      override decodeField(oid: number, format: WireFormat, bytes: Uint8Array): unknown {
        return [oid, format, Array.from(bytes)]
      }
    }
    const res = decodeWithBothPaths(
      ['hi'],
      [makeField('name', 25)],
      new CustomRegistry(new Map()),
      'array'
    )
    expect(res.raw).toEqual([[25, 0, [104, 105]]])
  })

  it('validates column lengths and trailing bytes in decodeRaw when payloadByteLength is given', () => {
    const registry = createTypeRegistry()
    const fields = [makeField('a', 25)]
    const decoder = new RowDecoder({ fields, registry, rowMode: 'object' })

    // Truncated column length header (fieldCount=1, only 2 bytes of colLen)
    const truncatedHeader = Buffer.from([0, 1, 0, 0])
    expect(() => decoder.decodeRaw(truncatedHeader, 0, 1, truncatedHeader.length)).toThrow(
      ProtocolError
    )

    // Column length extends past payload end
    const oversizedCol = Buffer.alloc(7)
    oversizedCol.writeInt16BE(1, 0)
    oversizedCol.writeInt32BE(10, 2)
    expect(() => decoder.decodeRaw(oversizedCol, 0, 1, oversizedCol.length)).toThrow(ProtocolError)

    // Trailing byte after declared columns
    const valid = buildDataRow(['ok'])
    const validPayload = valid.subarray(5)
    const withTrailing = Buffer.concat([validPayload, Buffer.from([0x99])])
    expect(() => decoder.decodeRaw(withTrailing, 0, 1, withTrailing.length)).toThrow(ProtocolError)

    // clampToFields still validates skipped trailing columns and trailing bytes
    const clampedDecoder = new RowDecoder({
      fields,
      registry,
      rowMode: 'object',
      clampToFields: true,
    })
    const twoCols = buildDataRow(['ok', 'extra']).subarray(5)
    expect(clampedDecoder.decodeRaw(twoCols, 0, 2, twoCols.length)).toEqual({ a: 'ok' })
    const badExtraCol = Buffer.concat([
      validPayload,
      Buffer.from([0, 0, 0, 99, 1]), // claims 99 bytes for extra col
    ])
    expect(() => clampedDecoder.decodeRaw(badExtraCol, 0, 2, badExtraCol.length)).toThrow(
      ProtocolError
    )
  })
})
