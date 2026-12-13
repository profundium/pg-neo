import type { TypeRegistry, WireFormat } from '@pg-neo/types'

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

export interface ParsedCommandTag {
  command: string
  rowCount: number | null
  oid: number | null
}

const COMMON_COMMAND_TAGS: Readonly<Record<string, ParsedCommandTag>> = {
  'SELECT 1': Object.freeze({ command: 'SELECT', rowCount: 1, oid: null }),
  'SELECT 0': Object.freeze({ command: 'SELECT', rowCount: 0, oid: null }),
  'INSERT 0 1': Object.freeze({ command: 'INSERT', rowCount: 1, oid: 0 }),
  BEGIN: Object.freeze({ command: 'BEGIN', rowCount: null, oid: null }),
  COMMIT: Object.freeze({ command: 'COMMIT', rowCount: null, oid: null }),
  ROLLBACK: Object.freeze({ command: 'ROLLBACK', rowCount: null, oid: null }),
}

function parseDigits(str: string, start: number, end: number): number | null {
  if (start >= end) return null
  let value = 0
  for (let i = start; i < end; i++) {
    const digit = str.charCodeAt(i) - 48 /* '0' */
    if (digit < 0 || digit > 9) return null
    value = value * 10 + digit
  }
  return value
}

/** Parses a PostgreSQL `CommandComplete` tag (e.g. `INSERT 0 3`, `SELECT 10`). */
export function parseCommandTag(commandTag: string): ParsedCommandTag {
  if (!commandTag) {
    return { command: '', rowCount: null, oid: null }
  }
  const cached = COMMON_COMMAND_TAGS[commandTag]
  if (cached !== undefined) {
    return cached
  }
  const firstSpace = commandTag.indexOf(' ')
  if (firstSpace === -1) {
    return { command: commandTag, rowCount: null, oid: null }
  }
  const command = commandTag.slice(0, firstSpace)
  const lastSpace = commandTag.lastIndexOf(' ')
  if (command === 'INSERT' && lastSpace > firstSpace) {
    const middleSpace = commandTag.indexOf(' ', firstSpace + 1)
    if (middleSpace === lastSpace) {
      return {
        command,
        oid: parseDigits(commandTag, firstSpace + 1, middleSpace),
        rowCount: parseDigits(commandTag, lastSpace + 1, commandTag.length),
      }
    }
  }
  return {
    command,
    rowCount: parseDigits(commandTag, lastSpace + 1, commandTag.length),
    oid: null,
  }
}

export const EMPTY_WIRE_FORMATS: readonly WireFormat[] = Object.freeze([])
export const EMPTY_PARAM_VALUES: ReadonlyArray<Uint8Array | string | null> = Object.freeze([])
export const EMPTY_ENCODED_PARAMS: {
  paramFormats: readonly WireFormat[]
  paramValues: ReadonlyArray<Uint8Array | string | null>
} = Object.freeze({
  paramFormats: EMPTY_WIRE_FORMATS,
  paramValues: EMPTY_PARAM_VALUES,
})

/** Encodes query parameters into monomorphic format/value arrays using known or inferred OIDs. */
export function encodeQueryParams(
  registry: TypeRegistry,
  values: readonly unknown[],
  knownOids: readonly number[],
  fallbackOids: readonly number[],
  binaryMode: boolean
): {
  paramFormats: readonly WireFormat[]
  paramValues: ReadonlyArray<Uint8Array | string | null>
} {
  const len = values.length
  if (len === 0) {
    return EMPTY_ENCODED_PARAMS
  }
  let paramFormats: WireFormat[] | undefined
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
    const encoded = registry.encodeBindParam(
      values[i],
      binaryMode && resolvedOid !== undefined ? 1 : 0,
      resolvedOid
    )
    if (encoded.format === 1) {
      if (paramFormats === undefined) {
        paramFormats = new Array<WireFormat>(len).fill(0)
      }
      paramFormats[i] = 1
    }
    paramValues[i] = encoded.value
  }

  return { paramFormats: paramFormats ?? EMPTY_WIRE_FORMATS, paramValues }
}
