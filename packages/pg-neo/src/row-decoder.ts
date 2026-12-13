import type { BorrowedDataRow, FieldDescription } from '@pg-neo/protocol'
import type { CellDecoder, TypeRegistry, WireFormat } from '@pg-neo/types'
import type { RowMode } from './connection.js'
import { assignObjectField } from './row-utils.js'

export interface RowDecoderOptions {
  fields: readonly FieldDescription[]
  registry: TypeRegistry
  rowMode: RowMode
  /**
   * Bind result formats; a single entry applies to every column. Defaults to each field's format.
   */
  resultFormats?: readonly WireFormat[] | undefined
  /** Ignore DataRow columns beyond `fields` instead of exposing them as `column_N` text. */
  clampToFields?: boolean | undefined
}

/**
 * Materializes the DataRows of one result set. Column names and cell decoders are resolved once
 * per RowDescription, so each row is a single pass over the wire buffer with no per-cell views.
 */
export class RowDecoder {
  readonly fields: readonly FieldDescription[]
  readonly registry: TypeRegistry
  readonly rowMode: RowMode
  private readonly names: string[]
  /** A `__proto__` column needs defineProperty; every other name is a plain property store. */
  private readonly hasProtoColumn: boolean
  private readonly decoders: CellDecoder[]
  private readonly arrayMode: boolean
  private readonly clampToFields: boolean

  constructor(options: RowDecoderOptions) {
    const { fields, registry, resultFormats } = options
    const singleFormat = resultFormats?.length === 1 ? resultFormats[0] : undefined
    this.fields = fields
    this.registry = registry
    this.rowMode = options.rowMode
    this.names = fields.map((field) => field.name)
    this.hasProtoColumn = this.names.includes('__proto__')
    this.decoders = fields.map((field, i) =>
      registry.cellDecoder(field.dataTypeID, singleFormat ?? resultFormats?.[i] ?? field.format)
    )
    this.arrayMode = options.rowMode === 'array'
    this.clampToFields = options.clampToFields ?? false

    // V8 drops incremental `{}` key stores into dictionary mode at 20 properties; seeding
    // the shape for 20..31-column rows keeps them in fast-properties mode without hurting >=32.
    if (!this.arrayMode && !this.hasProtoColumn && this.names.length >= 20 && this.names.length < 32) {
      const entries: Array<[string, null]> = new Array(this.names.length)
      for (let i = 0; i < this.names.length; i++) {
        entries[i] = [this.names[i]!, null]
      }
      Object.fromEntries(entries)
    }
  }

  decode(row: BorrowedDataRow): unknown {
    return this.decodeRaw(row.buffer, row.payloadOffset, row.fieldCount)
  }

  decodeRaw(buf: Buffer, payloadOffset: number, fieldCount: number): unknown {
    const count = this.clampToFields ? Math.min(fieldCount, this.decoders.length) : fieldCount
    if (this.arrayMode) {
      return this.decodeArrayRaw(buf, payloadOffset, count)
    }
    if (!this.hasProtoColumn && count <= this.names.length) {
      return this.decodeObjectFast(buf, payloadOffset, count)
    }
    return this.decodeObjectGeneral(buf, payloadOffset, count)
  }

  private decodeArrayRaw(buf: Buffer, payloadOffset: number, count: number): unknown[] {
    const out = new Array<unknown>(count)
    let offset = payloadOffset + 2
    for (let i = 0; i < count; i++) {
      const length = buf.readInt32BE(offset)
      offset += 4
      if (length === -1) {
        out[i] = null
        continue
      }
      out[i] = this.decodeCell(i, buf, offset, length)
      if (length > 0) offset += length
    }
    return out
  }

  private decodeObjectFast(
    buf: Buffer,
    payloadOffset: number,
    count: number
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    let offset = payloadOffset + 2
    for (let i = 0; i < count; i++) {
      const length = buf.readInt32BE(offset)
      offset += 4
      if (length === -1) {
        out[this.names[i]!] = null
        continue
      }
      out[this.names[i]!] = this.decoders[i]!(buf, offset, length)
      if (length > 0) offset += length
    }
    return out
  }

  private decodeObjectGeneral(
    buf: Buffer,
    payloadOffset: number,
    count: number
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    let offset = payloadOffset + 2
    for (let i = 0; i < count; i++) {
      const length = buf.readInt32BE(offset)
      offset += 4
      const value = length === -1 ? null : this.decodeCell(i, buf, offset, length)
      if (length > 0) offset += length
      const name = this.names[i] ?? `column_${i}`
      if (this.hasProtoColumn) {
        assignObjectField(out, name, value)
      } else {
        out[name] = value
      }
    }
    return out
  }

  private decodeCell(index: number, buf: Buffer, offset: number, length: number): unknown {
    const decode = this.decoders[index]
    // Columns missing from RowDescription are surfaced as raw UTF-8 text
    return decode === undefined
      ? buf.toString('utf8', offset, offset + length)
      : decode(buf, offset, length)
  }
}
