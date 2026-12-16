import { buildJsDate, formatCalendarDateParts } from './date-utils.js'

export const PG_EPOCH_MS_NUM = 946_684_800_000 // Date.UTC(2000, 0, 1)
const PG_EPOCH_MS_BIG = 946_684_800_000n
export const MS_PER_DAY = 86_400_000

const PG_DATE_PINF = 0x7fffffff
const PG_DATE_NINF = -0x80000000
const PG_TS_PINF = 9223372036854775807n
const PG_TS_NINF = -9223372036854775808n

const INT8_MIN = -9223372036854775808n
const INT8_MAX = 9223372036854775807n

const NUMERIC_POS = 0x0000
const NUMERIC_NEG = 0x4000
const NUMERIC_NAN = 0xc000
const NUMERIC_PINF = 0xd000
const NUMERIC_NINF = 0xf000

export const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true })

function readInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!
  )
}

function assertByteLength(bytes: Uint8Array, expected: number, typeName: string): DataView {
  if (bytes.byteLength !== expected) {
    throw new RangeError(
      `Invalid binary ${typeName} length: expected ${expected} bytes, got ${bytes.byteLength}`
    )
  }
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Decodes PostgreSQL binary `bool` (1 byte). */
export function decodeBoolBinary(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== 1) {
    throw new RangeError(`Invalid binary bool length: expected 1 byte, got ${bytes.byteLength}`)
  }
  return bytes[0] !== 0
}

/** Encodes boolean into PostgreSQL binary `bool` (1 byte). */
export function encodeBoolBinary(value: boolean): Uint8Array {
  return new Uint8Array([value ? 1 : 0])
}

/** Decodes PostgreSQL binary `int2` (2 bytes BE). */
export function decodeInt2Binary(bytes: Uint8Array): number {
  if (bytes.byteLength !== 2) {
    throw new RangeError(`Invalid binary int2 length: expected 2 bytes, got ${bytes.byteLength}`)
  }
  return ((bytes[0]! << 24) | (bytes[1]! << 16)) >> 16
}

/** Encodes 16-bit signed integer into PostgreSQL binary `int2`. */
export function encodeInt2Binary(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < -32768 || value > 32767) {
    throw new RangeError(`Value ${value} is out of int2 range or not an integer`)
  }
  const out = new Uint8Array(2)
  new DataView(out.buffer).setInt16(0, value, false)
  return out
}

/** Decodes PostgreSQL binary `int4` (4 bytes BE). */
export function decodeInt4Binary(bytes: Uint8Array): number {
  if (bytes.byteLength !== 4) {
    throw new RangeError(`Invalid binary int4 length: expected 4 bytes, got ${bytes.byteLength}`)
  }
  return readInt32BE(bytes, 0)
}

/** Encodes 32-bit signed integer into PostgreSQL binary `int4`. */
export function encodeInt4Binary(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    throw new RangeError(`Value ${value} is out of int4 range or not an integer`)
  }
  const out = new Uint8Array(4)
  new DataView(out.buffer).setInt32(0, value, false)
  return out
}

/** Decodes PostgreSQL binary `oid` (4 bytes BE unsigned). */
export function decodeOidBinary(bytes: Uint8Array): number {
  if (bytes.byteLength !== 4) {
    throw new RangeError(`Invalid binary oid length: expected 4 bytes, got ${bytes.byteLength}`)
  }
  return readInt32BE(bytes, 0) >>> 0
}

/** Encodes unsigned 32-bit integer into PostgreSQL binary `oid`. */
export function encodeOidBinary(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`Value ${value} is out of oid range or not an integer`)
  }
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value, false)
  return out
}

/** Decodes PostgreSQL binary `int8` (8 bytes BE signed) to `bigint`. */
export function decodeInt8Binary(bytes: Uint8Array): bigint {
  return assertByteLength(bytes, 8, 'int8').getBigInt64(0, false)
}

/** Decodes PostgreSQL binary `int8` (8 bytes BE signed) to `string` (`pg8` compat). */
export function decodeInt8StringBinary(bytes: Uint8Array): string {
  if (bytes.byteLength !== 8) {
    throw new RangeError(`Invalid binary int8 length: expected 8 bytes, got ${bytes.byteLength}`)
  }
  const hi = readInt32BE(bytes, 0)
  // |value| < 2^53 is exact as a double, skipping BigInt for normal 64-bit IDs
  if (hi >= -0x200000 && hi < 0x200000) {
    return String(hi * 0x1_0000_0000 + (readInt32BE(bytes, 4) >>> 0))
  }
  return decodeInt8Binary(bytes).toString()
}

/** Encodes `bigint`, safe integer, or decimal integer string into PostgreSQL binary `int8`. */
export function encodeInt8Binary(value: bigint | number | string): Uint8Array {
  let big: bigint
  if (typeof value === 'bigint') {
    big = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Value ${value} is not a safe integer`)
    }
    big = BigInt(value)
  } else {
    if (!/^\s*[+-]?\d+\s*$/.test(value)) {
      throw new SyntaxError(`Invalid int8 value: ${value}`)
    }
    big = BigInt(value.trim())
  }
  if (big < INT8_MIN || big > INT8_MAX) {
    throw new RangeError(`Value ${value} is out of int8 range`)
  }
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigInt64(0, big, false)
  return out
}

/** Decodes PostgreSQL binary `float4` (4 bytes BE IEEE-754). */
export function decodeFloat4Binary(bytes: Uint8Array): number {
  return assertByteLength(bytes, 4, 'float4').getFloat32(0, false)
}

/** Encodes number into PostgreSQL binary `float4`. */
export function encodeFloat4Binary(value: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setFloat32(0, value, false)
  return out
}

/** Decodes PostgreSQL binary `float8` (8 bytes BE IEEE-754). */
export function decodeFloat8Binary(bytes: Uint8Array): number {
  return assertByteLength(bytes, 8, 'float8').getFloat64(0, false)
}

/** Encodes number into PostgreSQL binary `float8`. */
export function encodeFloat8Binary(value: number): Uint8Array {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setFloat64(0, value, false)
  return out
}

/**
 * Decodes PostgreSQL binary `bytea`.
 * Always copies out of the wire slice, so BorrowedDataRow reuse cannot mutate returned buffers.
 */
export function decodeByteaBinary(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes)
}

/** Decodes PostgreSQL UTF-8 binary text-like types (`text`, `varchar`, `bpchar`, `name`, `xml`). */
export function decodeTextBinary(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes)
}

/** Decodes PostgreSQL binary `json` (UTF-8 JSON bytes). */
export function decodeJsonBinary(bytes: Uint8Array): unknown {
  return JSON.parse(utf8Decoder.decode(bytes))
}

/** Serializes a JS value to JSON text, rejecting values whose `toJSON()` yields `undefined`. */
export function encodeJsonText(value: unknown): string {
  const json = JSON.stringify(value)
  if (json === undefined) {
    throw new TypeError('Cannot encode value as JSON: JSON.stringify returned undefined')
  }
  return json
}

/** Encodes JS value into PostgreSQL binary `json` (UTF-8 JSON bytes). */
export function encodeJsonBinary(value: unknown): Uint8Array {
  return Buffer.from(encodeJsonText(value), 'utf8')
}

/** Decodes PostgreSQL binary `jsonb` (`0x01` version byte + UTF-8 JSON bytes). */
export function decodeJsonbBinary(bytes: Uint8Array): unknown {
  if (bytes.byteLength < 1) {
    throw new RangeError('Empty binary jsonb payload')
  }
  const version = bytes[0]
  if (version !== 1) {
    throw new RangeError(`Unsupported jsonb binary version: ${version}`)
  }
  return JSON.parse(utf8Decoder.decode(bytes.subarray(1)))
}

/** Prefixes UTF-8 JSON bytes with the `jsonb` version byte (`0x01`). */
export function prefixJsonbVersionByte(json: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + json.byteLength)
  out[0] = 1
  out.set(json, 1)
  return out
}

/** Encodes JS value into PostgreSQL binary `jsonb` (`0x01` version byte + UTF-8 JSON). */
export function encodeJsonbBinary(value: unknown): Uint8Array {
  return prefixJsonbVersionByte(Buffer.from(encodeJsonText(value), 'utf8'))
}

/** Decodes PostgreSQL binary `uuid` (16 bytes) into canonical lowercase string. */
export function decodeUuidBinary(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) {
    throw new RangeError(`Invalid binary uuid length: expected 16 bytes, got ${bytes.byteLength}`)
  }
  return (
    HEX[bytes[0]!]! +
    HEX[bytes[1]!]! +
    HEX[bytes[2]!]! +
    HEX[bytes[3]!]! +
    '-' +
    HEX[bytes[4]!]! +
    HEX[bytes[5]!]! +
    '-' +
    HEX[bytes[6]!]! +
    HEX[bytes[7]!]! +
    '-' +
    HEX[bytes[8]!]! +
    HEX[bytes[9]!]! +
    '-' +
    HEX[bytes[10]!]! +
    HEX[bytes[11]!]! +
    HEX[bytes[12]!]! +
    HEX[bytes[13]!]! +
    HEX[bytes[14]!]! +
    HEX[bytes[15]!]!
  )
}

/** Encodes UUID string (standard, compact, 4-hex hyphenated, or `{...}` wrapped) into 16 binary bytes. */
export function encodeUuidBinary(uuid: string): Uint8Array {
  let body = uuid.trim()
  if (body.startsWith('{') && body.endsWith('}')) {
    body = body.slice(1, -1)
  }
  if (!/^(?:[0-9a-fA-F]{4}-?){7}[0-9a-fA-F]{4}$/.test(body)) {
    throw new SyntaxError(`Invalid UUID string: ${uuid}`)
  }
  return Buffer.from(body.replaceAll('-', ''), 'hex')
}

/** Decodes PostgreSQL binary `date` (4-byte signed days since 2000-01-01). */
export function decodeDateBinary(bytes: Uint8Array, utc = false): Date | number {
  if (bytes.byteLength !== 4) {
    throw new RangeError(`Invalid binary date length: expected 4 bytes, got ${bytes.byteLength}`)
  }
  const days = readInt32BE(bytes, 0)
  if (days === PG_DATE_PINF) return Number.POSITIVE_INFINITY
  if (days === PG_DATE_NINF) return Number.NEGATIVE_INFINITY

  const utcDate = new Date(PG_EPOCH_MS_NUM + days * MS_PER_DAY)
  if (utc) return utcDate

  const p = formatCalendarDateParts(utcDate, true)
  return buildJsDate(p.year, p.month, p.day, 0, 0, 0, 0, false)
}

/** Decodes binary `date` to a UTC `Date` (used when `utcTimestamps` is enabled). */
export function decodeUtcDateBinary(bytes: Uint8Array): Date | number {
  return decodeDateBinary(bytes, true)
}

/** Encodes JS `Date` into PostgreSQL binary `date` (4-byte signed days since 2000-01-01). */
export function encodeDateBinary(date: Date, utc = true): Uint8Array {
  const time = date.getTime()
  if (!Number.isFinite(time)) {
    throw new RangeError('Cannot encode invalid Date')
  }
  const dayMs = utc
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
    : Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  const days = Math.trunc((dayMs - PG_EPOCH_MS_NUM) / MS_PER_DAY)
  const out = new Uint8Array(4)
  new DataView(out.buffer).setInt32(0, days, false)
  return out
}

/**
 * Decodes PostgreSQL binary `timestamp` / `timestamptz` (8-byte BE microseconds since 2000-01-01Z).
 * Handles negative pre-2000 microseconds and `+/-infinity`.
 */
export function decodeTimestampBinary(bytes: Uint8Array, utc = false): Date | number {
  if (bytes.byteLength !== 8) {
    throw new RangeError(
      `Invalid binary timestamp length: expected 8 bytes, got ${bytes.byteLength}`
    )
  }
  const hi = readInt32BE(bytes, 0)
  let epochMs: number
  // Within ±2^53 µs (years ~1715..2285) the double path is exact; outside it and for ±infinity,
  // use BigInt.
  if (hi >= -0x200000 && hi < 0x200000) {
    const usecNum = hi * 0x1_0000_0000 + (readInt32BE(bytes, 4) >>> 0)
    epochMs = PG_EPOCH_MS_NUM + Math.floor(usecNum / 1000)
  } else {
    const usec = assertByteLength(bytes, 8, 'timestamp').getBigInt64(0, false)
    if (usec === PG_TS_PINF) return Number.POSITIVE_INFINITY
    if (usec === PG_TS_NINF) return Number.NEGATIVE_INFINITY
    const msOffset = usec >= 0n ? usec / 1000n : (usec - 999n) / 1000n
    epochMs = Number(PG_EPOCH_MS_BIG + msOffset)
  }
  const utcDate = new Date(epochMs)
  if (utc) return utcDate

  const p = formatCalendarDateParts(utcDate, true)
  return buildJsDate(p.year, p.month, p.day, p.hour, p.minute, p.second, p.millisecond, false)
}

/** Decodes binary `timestamptz` (and `timestamp` under UTC presets) to a UTC `Date`. */
export function decodeUtcTimestampBinary(bytes: Uint8Array): Date | number {
  return decodeTimestampBinary(bytes, true)
}

/** Encodes JS `Date` into PostgreSQL binary `timestamp` / `timestamptz` (int64 microseconds). */
export function encodeTimestampBinary(date: Date, utc = true): Uint8Array {
  const time = date.getTime()
  if (!Number.isFinite(time)) {
    throw new RangeError('Cannot encode invalid Date')
  }

  const utcMsBig = utc
    ? BigInt(Math.trunc(time))
    : BigInt(Math.trunc(time)) - BigInt(date.getTimezoneOffset()) * 60_000n

  const usec = (utcMsBig - PG_EPOCH_MS_BIG) * 1000n
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigInt64(0, usec, false)
  return out
}

/**
 * Decodes PostgreSQL binary `numeric` (base-10000 digits, `weight`, `sign`, `dscale`)
 * into an exact decimal string (`pg8` and `modern` preserve arbitrary decimal precision).
 */
export function decodeNumericBinary(bytes: Uint8Array): string {
  if (bytes.byteLength < 8) {
    throw new RangeError(
      `Invalid binary numeric header: expected at least 8 bytes, got ${bytes.byteLength}`
    )
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ndigits = view.getUint16(0, false)
  const weight = view.getInt16(2, false)
  const sign = view.getUint16(4, false)
  const dscale = view.getUint16(6, false)

  if (sign === NUMERIC_NAN) return 'NaN'
  if (sign === NUMERIC_PINF) return 'Infinity'
  if (sign === NUMERIC_NINF) return '-Infinity'
  if (sign !== NUMERIC_POS && sign !== NUMERIC_NEG) {
    throw new RangeError(`Unknown numeric sign flag: 0x${sign.toString(16)}`)
  }
  if (bytes.byteLength !== 8 + ndigits * 2) {
    throw new RangeError(
      `Invalid binary numeric length: ndigits=${ndigits}, bytes=${bytes.byteLength}`
    )
  }

  let result = sign === NUMERIC_NEG && ndigits > 0 ? '-' : ''

  if (weight < 0 || ndigits === 0) {
    result += '0'
  } else {
    for (let k = 0; k <= weight; k++) {
      const digit = k < ndigits ? view.getUint16(8 + k * 2, false) : 0
      const str = String(digit)
      result += k === 0 ? str : str.padStart(4, '0')
    }
  }

  if (dscale > 0) {
    let frac = ''
    let w = -1
    while (frac.length < dscale) {
      const k = weight - w
      const digit = k >= 0 && k < ndigits ? view.getUint16(8 + k * 2, false) : 0
      frac += String(digit).padStart(4, '0')
      w--
    }
    result += `.${frac.slice(0, dscale)}`
  }

  return result
}

const NUMERIC_DSCALE_MAX = 0x3fff

function buildSpecialNumeric(sign: number): Uint8Array {
  const out = new Uint8Array(8)
  const view = new DataView(out.buffer)
  view.setUint16(4, sign, false)
  return out
}

/** Encodes decimal or scientific string, number, or bigint into PostgreSQL binary `numeric` (base-10000). */
export function encodeNumericBinary(value: string | number | bigint): Uint8Array {
  const raw = String(value).trim()
  if (raw === 'NaN') return buildSpecialNumeric(NUMERIC_NAN)
  if (raw === 'Infinity' || raw === '+Infinity') {
    return buildSpecialNumeric(NUMERIC_PINF)
  }
  if (raw === '-Infinity') return buildSpecialNumeric(NUMERIC_NINF)

  const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw)
  if (!match) {
    throw new SyntaxError(`Invalid numeric value: ${raw}`)
  }

  const exp = match[5] !== undefined ? Number(match[5]) : 0
  if (!Number.isSafeInteger(exp)) {
    throw new RangeError(`Numeric exponent out of range: ${raw}`)
  }

  const isNeg = match[1] === '-'
  const rawInt = match[2] ?? ''
  const rawFrac = match[3] ?? match[4] ?? ''
  const dscale = Math.max(0, rawFrac.length - exp)
  if (!Number.isSafeInteger(dscale) || dscale > NUMERIC_DSCALE_MAX) {
    throw new RangeError(`Numeric display scale out of range: ${raw}`)
  }

  const allDigits = rawInt + rawFrac
  let firstNonZero = -1
  let lastNonZero = -1
  for (let i = 0; i < allDigits.length; i++) {
    if (allDigits[i] !== '0') {
      if (firstNonZero === -1) firstNonZero = i
      lastNonZero = i
    }
  }

  if (firstNonZero === -1) {
    const out = new Uint8Array(8)
    const view = new DataView(out.buffer)
    view.setInt16(0, 0, false)
    view.setInt16(2, 0, false)
    view.setUint16(4, NUMERIC_POS, false)
    view.setUint16(6, dscale, false)
    return out
  }

  const sig = allDigits.slice(firstNonZero, lastNonZero + 1)
  const msdPow = rawInt.length - 1 - firstNonZero + exp
  const lsdPow = msdPow - (sig.length - 1)
  const weight = Math.floor(msdPow / 4)
  const minGroup = Math.floor(lsdPow / 4)

  if (weight < -32768 || weight > 32767) {
    throw new RangeError(`Numeric weight out of range: ${raw}`)
  }
  const numGroups = weight - minGroup + 1
  if (numGroups > 0xffff) {
    throw new RangeError(`Numeric digit count out of range: ${raw}`)
  }

  const padLeft = 3 - (msdPow - weight * 4)
  const padRight = lsdPow - minGroup * 4
  const padded = `${'0'.repeat(padLeft)}${sig}${'0'.repeat(padRight)}`

  const out = new Uint8Array(8 + numGroups * 2)
  const view = new DataView(out.buffer)
  view.setUint16(0, numGroups, false)
  view.setInt16(2, weight, false)
  view.setUint16(4, isNeg ? NUMERIC_NEG : NUMERIC_POS, false)
  view.setUint16(6, dscale, false)
  for (let i = 0; i < numGroups; i++) {
    const offset = i * 4
    view.setUint16(8 + i * 2, Number(padded.slice(offset, offset + 4)), false)
  }
  return out
}

function formatIpv6(bytes: Uint8Array, offset: number): string {
  const groups = new Array<number>(8)
  for (let i = 0; i < 8; i++) {
    groups[i] = (bytes[offset + i * 2]! << 8) | bytes[offset + i * 2 + 1]!
  }

  // RFC 5952 longest zero-run compression
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i
      curLen++
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }
  if (bestLen < 2) {
    bestStart = -1
    bestLen = 0
  }

  let out = ''
  for (let i = 0; i < 8; i++) {
    if (i === bestStart) {
      out += '::'
      i += bestLen - 1
      continue
    }
    if (i > 0 && !out.endsWith('::')) {
      out += ':'
    }
    out += groups[i]!.toString(16)
  }
  return out
}

/** Decodes PostgreSQL binary `inet` / `cidr` (family, bits, isCidr, nb, addr). */
export function decodeInetBinary(bytes: Uint8Array): string {
  if (bytes.byteLength < 8) {
    throw new RangeError(`Invalid binary inet/cidr length: ${bytes.byteLength}`)
  }
  const family = bytes[0]!
  const bits = bytes[1]!
  const isCidr = bytes[2]!
  const nb = bytes[3]!
  if (bytes.byteLength !== 4 + nb) {
    throw new RangeError(
      `Invalid binary inet/cidr address length: expected ${4 + nb}, got ${bytes.byteLength}`
    )
  }

  if (family === 2 && nb === 4) {
    const ip = `${bytes[4]}.${bytes[5]}.${bytes[6]}.${bytes[7]}`
    return isCidr === 1 || bits < 32 ? `${ip}/${bits}` : ip
  }
  if (family === 3 && nb === 16) {
    const ip = formatIpv6(bytes, 4)
    return isCidr === 1 || bits < 128 ? `${ip}/${bits}` : ip
  }
  throw new RangeError(`Unsupported binary inet family=${family}, nb=${nb}`)
}

/** Decodes PostgreSQL binary `macaddr` (6 bytes). */
export function decodeMacaddrBinary(bytes: Uint8Array): string {
  if (bytes.byteLength !== 6) {
    throw new RangeError(`Invalid binary macaddr length: expected 6 bytes, got ${bytes.byteLength}`)
  }
  return (
    HEX[bytes[0]!]! +
    ':' +
    HEX[bytes[1]!]! +
    ':' +
    HEX[bytes[2]!]! +
    ':' +
    HEX[bytes[3]!]! +
    ':' +
    HEX[bytes[4]!]! +
    ':' +
    HEX[bytes[5]!]!
  )
}
