import type { FieldDescription } from '@pg-neo/protocol'
import type { QueryResult } from 'pg-neo'
import type { TypeParser } from './types.js'

/** Column descriptor matching `pg` v8 `FieldDef`. */
export interface CompatFieldDef {
  name: string
  tableID: number
  columnID: number
  dataTypeID: number
  dataTypeSize: number
  dataTypeModifier: number
  format: 'text' | 'binary'
}

export function toCompatField(field: FieldDescription): CompatFieldDef {
  return {
    name: field.name,
    tableID: field.tableID,
    columnID: field.columnID,
    dataTypeID: field.dataTypeID,
    dataTypeSize: field.dataTypeSize,
    dataTypeModifier: field.dataTypeModifier,
    format: field.format === 1 ? 'binary' : 'text',
  }
}

export function parseCommandTagInfo(tagText: string): {
  command: string
  rowCount: number | null
  oid: number | null
} {
  if (tagText.length === 0) {
    return { command: '', rowCount: null, oid: null }
  }
  const parts = tagText.split(' ')
  const command = parts[0] ?? ''
  if (command === 'INSERT' && parts.length === 3) {
    const parsedOid = Number.parseInt(parts[1]!, 10)
    const parsedRows = Number.parseInt(parts[2]!, 10)
    return {
      command,
      oid: Number.isNaN(parsedOid) ? null : parsedOid,
      rowCount: Number.isNaN(parsedRows) ? null : parsedRows,
    }
  }
  if (parts.length >= 2) {
    const parsedRows = Number.parseInt(parts[parts.length - 1]!, 10)
    if (!Number.isNaN(parsedRows)) {
      return { command, rowCount: parsedRows, oid: null }
    }
  }
  return { command, rowCount: null, oid: null }
}

/** `pg` v8 compatible `Result` container populated by queries and cursors. */
export class Result<R = Record<string, unknown>> {
  command: string | null = null
  rowCount: number | null = null
  oid: number | null = null
  rows: R[] = []
  fields: CompatFieldDef[] = []
  _parsers: TypeParser[] = []
  readonly rowAsArray: boolean

  constructor(rowAsArray = false) {
    this.rowAsArray = rowAsArray
  }

  addFields(fieldDescriptions: readonly FieldDescription[]): void {
    this.fields = fieldDescriptions.map(toCompatField)
  }

  addRow(row: R): void {
    this.rows.push(row)
  }

  addCommandComplete(tagText: string): void {
    const parsed = parseCommandTagInfo(tagText)
    this.command = parsed.command
    this.rowCount = parsed.rowCount
    this.oid = parsed.oid
  }
}

/** Converts a native `pg-neo` `QueryResult` into a `pg` v8 `Result`. */
export function toCompatResult<R = Record<string, unknown>>(
  res: QueryResult<R>,
  rowAsArray = false
): Result<R> {
  const result = new Result<R>(rowAsArray)
  if (res.command === '') {
    result.command = null
    result.rowCount = null
  } else {
    result.command = res.command
    result.rowCount = res.rowCount
  }
  result.oid = res.oid ?? null
  result.rows = [...res.rows]
  result.fields = res.fields.map(toCompatField)
  return result
}
