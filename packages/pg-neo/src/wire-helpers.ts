import type { BorrowedDataRow, FieldDescription } from '@pg-neo/protocol'
import type { TypeRegistry, WireFormat } from '@pg-neo/types'
import type { RowMode } from './connection.js'
import { assignObjectField } from './row-utils.js'

/** Named PostgreSQL SQLSTATE codes referenced across connection, cursor, and cluster logic. */
export const SQLSTATE = {
  READ_ONLY_SQL_TRANSACTION: '25006',
  INVALID_SQL_STATEMENT: '26000',
  DUPLICATE_PREPARED_STATEMENT: '42P05',
  CACHED_PLAN_CHANGED: '0A000',
  QUERY_CANCELED: '57014',
  ADMIN_SHUTDOWN: '57P01',
  CRASH_SHUTDOWN: '57P02',
  CANNOT_CONNECT_NOW: '57P03',
} as const

/** Captures the caller's async stack trace on an error before rethrowing. */
export function attachCallerStack(err: unknown): void {
  if (err instanceof Error && typeof Error.captureStackTrace === 'function') {
    Error.captureStackTrace(err)
  }
}

/** Parses a PostgreSQL `CommandComplete` tag (e.g. `INSERT 0 3`, `SELECT 10`). */
export function parseCommandTag(commandTag: string): {
  command: string
  rowCount: number | null
  oid: number | null
} {
  if (!commandTag) {
    return { command: '', rowCount: null, oid: null }
  }
  const parts = commandTag.split(' ')
  const command = parts[0] ?? commandTag
  if (command === 'INSERT' && parts.length === 3) {
    const oid = Number.parseInt(parts[1]!, 10)
    const rows = Number.parseInt(parts[2]!, 10)
    return {
      command,
      oid: Number.isFinite(oid) ? oid : null,
      rowCount: Number.isFinite(rows) ? rows : null,
    }
  }
  if (parts.length >= 2) {
    const trailing = parts[parts.length - 1]!
    const parsed = Number.parseInt(trailing, 10)
    if (Number.isFinite(parsed) && String(parsed) === trailing) {
      return { command, rowCount: parsed, oid: null }
    }
  }
  return { command, rowCount: null, oid: null }
}

/** Encodes query parameters into monomorphic format/value arrays using known or inferred OIDs. */
export function encodeQueryParams(
  registry: TypeRegistry,
  values: readonly unknown[],
  knownOids: readonly number[],
  fallbackOids: readonly number[],
  binaryMode: boolean
): { paramFormats: WireFormat[]; paramValues: Array<Uint8Array | string | null> } {
  const len = values.length
  const paramFormats: WireFormat[] = new Array(len)
  const paramValues: Array<Uint8Array | string | null> = new Array(len)

  for (let i = 0; i < len; i++) {
    const known = knownOids[i]
    const fallback = fallbackOids[i]
    const resolvedOid =
      known !== undefined && known !== 0
        ? known
        : fallback !== undefined && fallback !== 0
          ? fallback
          : undefined
    const encoded = registry.encodeParameter(values[i], {
      preferredFormat: binaryMode && resolvedOid !== undefined ? 1 : 0,
      paramTypeOid: resolvedOid,
    })
    paramFormats[i] = encoded.format
    paramValues[i] = encoded.value
  }

  return { paramFormats, paramValues }
}

/**
 * Decodes a zero-copy `BorrowedDataRow` frame synchronously into an array or plain object.
 * Kept allocation-lean on the hot path with zero per-row closures.
 */
export function materializeBorrowedRow(
  row: BorrowedDataRow,
  fields: readonly FieldDescription[],
  registry: TypeRegistry,
  rowMode: RowMode,
  resultFormats?: readonly WireFormat[],
  clampToFields = false
): unknown {
  const colCount = clampToFields ? Math.min(row.fieldCount, fields.length) : row.fieldCount
  const singleResultFormat =
    resultFormats !== undefined && resultFormats.length === 1 ? resultFormats[0]! : undefined

  if (rowMode === 'array') {
    const arr = new Array<unknown>(colCount)
    for (let i = 0; i < colCount; i++) {
      const bytes = row.getFieldBytes(i)
      if (bytes === null) {
        arr[i] = null
        continue
      }
      const field = fields[i]
      if (field === undefined) {
        arr[i] = row.getFieldUtf8(i)
        continue
      }
      const fmt = singleResultFormat ?? resultFormats?.[i] ?? field.format
      arr[i] = registry.decodeField(field.dataTypeID, fmt, bytes)
    }
    return arr
  }

  const obj: Record<string, unknown> = {}
  for (let i = 0; i < colCount; i++) {
    const field = fields[i]
    const colName = field?.name ?? `column_${i}`
    const bytes = row.getFieldBytes(i)
    if (bytes === null) {
      assignObjectField(obj, colName, null)
      continue
    }
    if (field === undefined) {
      assignObjectField(obj, colName, row.getFieldUtf8(i))
      continue
    }
    const fmt = singleResultFormat ?? resultFormats?.[i] ?? field.format
    assignObjectField(obj, colName, registry.decodeField(field.dataTypeID, fmt, bytes))
  }
  return obj
}
