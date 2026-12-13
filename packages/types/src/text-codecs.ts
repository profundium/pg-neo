import { buildJsDate, formatCalendarDateParts } from './date-utils.js'

const TIMESTAMP_RE =
  /^(\d{4,})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?(?: ?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?))?(?: (BC|AD))?$/

const DATE_RE = /^(\d{4,})-(\d{2})-(\d{2})(?: (BC|AD))?$/

/** Decodes PostgreSQL text-format `bool` (`'t'`/`'f'`, plus readable aliases). */
export function decodeBoolText(value: string): boolean {
  if (value === 't') return true
  if (value === 'f') return false
  const lower = value.toLowerCase()
  if (lower === 'true' || lower === '1' || lower === 'y' || lower === 'yes' || lower === 'on') {
    return true
  }
  if (lower === 'false' || lower === '0' || lower === 'n' || lower === 'no' || lower === 'off') {
    return false
  }
  throw new SyntaxError(`Invalid PostgreSQL boolean literal: ${value}`)
}

/** Decodes PostgreSQL text-format 16/32-bit integers and OIDs to JS `number`. */
export function decodeIntText(value: string): number {
  const n = Number.parseInt(value, 10)
  if (Number.isNaN(n)) {
    throw new SyntaxError(`Invalid PostgreSQL integer literal: ${value}`)
  }
  return n
}

/** Decodes PostgreSQL text-format `int8` to JS `bigint`. */
export function decodeBigIntText(value: string): bigint {
  return BigInt(value)
}

/** Decodes PostgreSQL text-format `float4`/`float8` (including `NaN`, `Infinity`, `-Infinity`). */
export function decodeFloatText(value: string): number {
  if (value === 'NaN') return Number.NaN
  if (value === 'Infinity') return Number.POSITIVE_INFINITY
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY
  return Number.parseFloat(value)
}

/** Identity text decoder for string-backed PostgreSQL types. */
export function decodeStringText(value: string): string {
  return value
}

/** Decodes PostgreSQL text-format `bytea` (both hex `\\x...` and legacy escape format) to `Buffer`. */
export function decodeByteaText(value: string): Buffer {
  if (value.startsWith('\\x') || value.startsWith('\\X')) {
    return Buffer.from(value.slice(2), 'hex')
  }

  // Legacy PostgreSQL bytea escape format
  const bytes: number[] = []
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i)
    if (ch === 92 /* '\\' */) {
      const next = value.charCodeAt(i + 1)
      if (next === 92 /* '\\' */) {
        bytes.push(92)
        i++
      } else {
        const oct = value.slice(i + 1, i + 4)
        if (oct.length === 3 && /^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8))
          i += 3
        } else {
          throw new SyntaxError(`Invalid escape sequence in bytea at offset ${i}`)
        }
      }
    } else {
      bytes.push(ch)
    }
  }
  return Buffer.from(bytes)
}

/** Decodes PostgreSQL text-format `json` / `jsonb`. */
export function decodeJsonText(value: string): unknown {
  return JSON.parse(value)
}

function parseTzOffsetMs(tz: string): number {
  if (tz === 'Z') return 0
  const sign = tz.charCodeAt(0) === 45 /* '-' */ ? -1 : 1
  const clean = tz.slice(1).replaceAll(':', '')
  const hours = Number.parseInt(clean.slice(0, 2), 10)
  const minutes = clean.length >= 4 ? Number.parseInt(clean.slice(2, 4), 10) : 0
  const seconds = clean.length >= 6 ? Number.parseInt(clean.slice(4, 6), 10) : 0
  return sign * ((hours * 60 + minutes) * 60 + seconds) * 1000
}

/**
 * Parses PostgreSQL text-format `date` (`YYYY-MM-DD`).
 * Returns `Infinity`/`-Infinity` for PostgreSQL infinity literals, matching `pg-types`.
 */
export function parseDateText(value: string, utc = false): Date | number {
  if (value === 'infinity') return Number.POSITIVE_INFINITY
  if (value === '-infinity') return Number.NEGATIVE_INFINITY

  const match = DATE_RE.exec(value)
  if (!match) {
    throw new SyntaxError(`Invalid PostgreSQL date literal: ${value}`)
  }

  let year = Number.parseInt(match[1]!, 10)
  const month = Number.parseInt(match[2]!, 10)
  const day = Number.parseInt(match[3]!, 10)
  if (match[4] === 'BC') {
    year = -(year - 1)
  }

  return buildJsDate(year, month, day, 0, 0, 0, 0, utc)
}

/** @internal Named codec entry so cell-decoders can match UTC text dates via FAST_TEXT. */
export function decodeUtcDateText(value: string): Date | number {
  return parseDateText(value, true)
}

/** @internal Named codec entry so cell-decoders can match local text dates via FAST_TEXT. */
export function decodeLocalDateText(value: string): Date | number {
  return parseDateText(value, false)
}

const ASCII_ZERO = 48 /* '0' */

// Fixed-position ISO output from PostgreSQL. Uncommon spellings and early years
// fall back to the general parser, including BC, date-only, and offset seconds.
function twoDigits(value: string, start: number): number {
  const high = value.charCodeAt(start) - ASCII_ZERO
  const low = value.charCodeAt(start + 1) - ASCII_ZERO
  return high >= 0 && high <= 9 && low >= 0 && low <= 9 ? high * 10 + low : -1
}

function parseIsoTimestamp(value: string, utc: boolean): Date | undefined {
  const len = value.length
  if (
    len < 19 ||
    len > 32 ||
    value.charCodeAt(4) !== 45 /* '-' */ ||
    value.charCodeAt(7) !== 45 /* '-' */ ||
    (value.charCodeAt(10) !== 32 && value.charCodeAt(10) !== 84) /* ' ' or 'T' */ ||
    value.charCodeAt(13) !== 58 /* ':' */ ||
    value.charCodeAt(16) !== 58 /* ':' */
  ) {
    return undefined
  }

  const century = twoDigits(value, 0)
  const yy = twoDigits(value, 2)
  const month = twoDigits(value, 5)
  const day = twoDigits(value, 8)
  const hour = twoDigits(value, 11)
  const minute = twoDigits(value, 14)
  const second = twoDigits(value, 17)
  if (century < 1 || (yy | month | day | hour | minute | second) < 0) return undefined

  let end = 19
  let ms = 0
  if (end < len && value.charCodeAt(end) === 46 /* '.' */) {
    const start = ++end
    let scale = 100
    while (end < len) {
      const digit = value.charCodeAt(end) - ASCII_ZERO
      if (digit < 0 || digit > 9) break
      ms += digit * scale
      scale = (scale / 10) | 0
      end++
    }
    if (end === start) return undefined
  }

  const year = century * 100 + yy
  if (end === len) {
    return utc
      ? new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms))
      : buildJsDate(year, month, day, hour, minute, second, ms, false)
  }

  const rem = len - end
  let offset = 0
  if (rem === 1 && value.charCodeAt(end) === 90 /* 'Z' */) {
    offset = 0
  } else if (rem === 3 || (rem === 6 && value.charCodeAt(end + 3) === 58) /* ':' */) {
    const sign = value.charCodeAt(end)
    if (sign !== 43 /* '+' */ && sign !== 45 /* '-' */) return undefined
    const hours = twoDigits(value, end + 1)
    const minutes = rem === 6 ? twoDigits(value, end + 4) : 0
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return undefined
    offset = (hours * 60 + minutes) * 60_000 * (sign === 45 /* '-' */ ? -1 : 1)
  } else {
    return undefined
  }
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms) - offset)
}

/**
 * Parses PostgreSQL text-format `timestamp` / `timestamptz`.
 * When an explicit offset is present (`timestamptz`), always resolves to that exact UTC instant.
 * When no offset is present (`timestamp`), uses UTC if `utc === true` or local time if `utc === false`.
 */
export function parseTimestampText(value: string, utc = false): Date | number {
  if (value === 'infinity') return Number.POSITIVE_INFINITY
  if (value === '-infinity') return Number.NEGATIVE_INFINITY

  const iso = parseIsoTimestamp(value, utc)
  if (iso !== undefined) return iso

  const match = TIMESTAMP_RE.exec(value)
  if (!match) {
    throw new SyntaxError(`Invalid PostgreSQL timestamp literal: ${value}`)
  }

  let year = Number.parseInt(match[1]!, 10)
  const month = Number.parseInt(match[2]!, 10)
  const day = Number.parseInt(match[3]!, 10)
  const hour = match[4] ? Number.parseInt(match[4], 10) : 0
  const minute = match[5] ? Number.parseInt(match[5], 10) : 0
  const second = match[6] ? Number.parseInt(match[6], 10) : 0
  const ms = match[7] ? Number.parseInt(match[7].padEnd(3, '0').slice(0, 3), 10) : 0
  const tz = match[8]
  if (match[9] === 'BC') {
    year = -(year - 1)
  }

  if (tz !== undefined) {
    const d = buildJsDate(year, month, day, hour, minute, second, ms, true)
    const offsetMs = parseTzOffsetMs(tz)
    return offsetMs === 0 ? d : new Date(d.getTime() - offsetMs)
  }

  return buildJsDate(year, month, day, hour, minute, second, ms, utc)
}

/** `timestamptz` (and `timestamp` with `utcTimestamps`) text: always an exact UTC instant. */
export function decodeUtcTimestampText(value: string): Date | number {
  return parseTimestampText(value, true)
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

function pad3(n: number): string {
  if (n < 10) return `00${n}`
  if (n < 100) return `0${n}`
  return `${n}`
}

function pad4(n: number): string {
  return String(n).padStart(4, '0')
}

/** Formats a JS `Date` into a PostgreSQL text-format ISO timestamp string. */
export function formatDateText(date: Date, utc = true): string {
  const time = date.getTime()
  if (!Number.isFinite(time)) {
    throw new RangeError('Cannot encode invalid Date')
  }
  const p = formatCalendarDateParts(date, utc)
  const isBc = p.year <= 0
  const year = pad4(isBc ? 1 - p.year : p.year)
  const base =
    `${year}-${pad2(p.month)}-${pad2(p.day)}T` +
    `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}.${pad3(p.millisecond)}` +
    formatTzOffset(date, utc)
  return isBc ? `${base} BC` : base
}

/** Local offset is explicit (not `Z`) for pg8 round-trip fidelity. */
function formatTzOffset(date: Date, utc: boolean): string {
  if (utc) return '+00:00'
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMinutes)
  return `${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`
}

/** Formats raw bytes into PostgreSQL hex `bytea` text format (`\\x...`). */
export function formatByteaText(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')}`
}

function escapeArrayElementText(val: string): string {
  let needsQuotes = val.length === 0 || val.toUpperCase() === 'NULL'
  if (!needsQuotes) {
    for (let i = 0; i < val.length; i++) {
      const ch = val.charCodeAt(i)
      if (
        ch === 34 || // "
        ch === 92 || // \
        ch === 123 || // {
        ch === 125 || // }
        ch === 44 || // ,
        ch <= 32 // whitespace/control
      ) {
        needsQuotes = true
        break
      }
    }
  }
  if (!needsQuotes) return val
  return `"${val.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** Formats a JS array (1D or multi-dimensional) into a PostgreSQL text array literal `{...}`. */
export function formatPgArrayText(arr: ReadonlyArray<unknown>, utcTimestamps = false): string {
  const parts: string[] = []
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]
    if (item === null || item === undefined) {
      parts.push('NULL')
    } else if (Array.isArray(item)) {
      parts.push(formatPgArrayText(item, utcTimestamps))
    } else if (item instanceof Date) {
      parts.push(escapeArrayElementText(formatDateText(item, utcTimestamps)))
    } else if (item instanceof Uint8Array) {
      parts.push(escapeArrayElementText(formatByteaText(item)))
    } else if (typeof item === 'boolean') {
      parts.push(item ? 'true' : 'false')
    } else if (typeof item === 'number' || typeof item === 'bigint') {
      parts.push(String(item))
    } else if (typeof item === 'string') {
      parts.push(escapeArrayElementText(item))
    } else if (
      typeof item === 'object' &&
      'toPostgres' in item &&
      typeof (item as { toPostgres?: unknown }).toPostgres === 'function'
    ) {
      const custom = (item as { toPostgres: () => unknown }).toPostgres()
      parts.push(
        custom === null || custom === undefined ? 'NULL' : escapeArrayElementText(String(custom))
      )
    } else {
      parts.push(escapeArrayElementText(JSON.stringify(item)))
    }
  }
  return `{${parts.join(',')}}`
}
