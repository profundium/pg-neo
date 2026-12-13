import { decodeTextIntArray, decodeTextStringArray } from './arrays.js'
import {
  decodeBoolBinary,
  decodeFloat4Binary,
  decodeFloat8Binary,
  decodeInt2Binary,
  decodeInt4Binary,
  decodeInt8Binary,
  decodeInt8StringBinary,
  decodeJsonBinary,
  decodeJsonbBinary,
  decodeOidBinary,
  decodeTextBinary,
  decodeUtcDateBinary,
  decodeUtcTimestampBinary,
  decodeUuidBinary,
  HEX,
  MS_PER_DAY,
  PG_EPOCH_MS_NUM,
} from './binary-codecs.js'
import {
  decodeBoolText,
  decodeFloatText,
  decodeIntText,
  decodeLocalDateText,
  decodeStringText,
  decodeUtcDateText,
  decodeUtcTimestampText,
} from './text-codecs.js'
import type { BinaryDecoderFn, TextDecoderFn } from './types.js'

const ASCII_ZERO = 48 /* '0' */
const SHORT_ASCII_MAX = 24

/** Decodes one DataRow cell straight from the wire buffer. */
export type CellDecoder = (buf: Buffer, offset: number, length: number) => unknown

/** Zero-copy view of a cell for decoders that take bytes. */
export function cellBytes(buf: Buffer, offset: number, length: number): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset + offset, length)
}

export function utf8Cell(buf: Buffer, offset: number, length: number): string {
  if (length > SHORT_ASCII_MAX) return buf.toString('utf8', offset, offset + length)
  let bits = 0
  for (let i = offset; i < offset + length; i++) bits |= buf[i]!
  if (bits > 0x7f) return buf.toString('utf8', offset, offset + length)
  return length <= 12
    ? shortAsciiString(buf, offset, length)
    : shortAsciiString(buf, offset, 12) + shortAsciiString(buf, offset + 12, length - 12)
}

// Short ASCII cells avoid TextDecoder/Buffer UTF-8 decoding overhead by calling String.fromCharCode
// with fixed arity.
// biome-ignore format: one case per length reads as a table
function shortAsciiString(b: Buffer, o: number, length: number): string {
  switch (length) {
    case 0: return ''
    case 1: return String.fromCharCode(b[o]!)
    case 2: return String.fromCharCode(b[o]!, b[o + 1]!)
    case 3: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!)
    case 4: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)
    case 5: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!)
    case 6: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!)
    case 7: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!)
    case 8: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!)
    case 9: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!)
    case 10: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!, b[o + 9]!)
    case 11: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!, b[o + 9]!, b[o + 10]!)
    default: return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!, b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!, b[o + 8]!, b[o + 9]!, b[o + 10]!, b[o + 11]!)
  }
}

// Each fast decoder handles canonical PostgreSQL wire encoding directly and delegates non-canonical
// spellings or errors to its matching builtin decoder so return values and error messages match.

function intTextCell(buf: Buffer, offset: number, length: number): unknown {
  const end = offset + length
  const negative = buf[offset] === 45 /* '-' */
  let pos = negative ? offset + 1 : offset
  // Up to 10 digits covers int2/int4/oid and stays far below 2^53
  if (pos < end && end - pos <= 10) {
    let n = 0
    for (; pos < end; pos++) {
      const digit = buf[pos]! - ASCII_ZERO
      if (digit < 0 || digit > 9) break
      n = n * 10 + digit
    }
    if (pos === end) return negative ? -n : n
  }
  return decodeIntText(utf8Cell(buf, offset, length))
}

function boolTextCell(buf: Buffer, offset: number, length: number): unknown {
  if (length === 1) {
    if (buf[offset] === 116 /* 't' */) return true
    if (buf[offset] === 102 /* 'f' */) return false
  }
  return decodeBoolText(utf8Cell(buf, offset, length))
}

/** Exact powers of ten: a mantissa below 2^53 divided by one is correctly rounded like parseFloat. */
const POW10 = Array.from({ length: 23 }, (_, k) => 10 ** k)

function floatTextCell(buf: Buffer, offset: number, length: number): unknown {
  const end = offset + length
  const negative = buf[offset] === 45 /* '-' */
  let pos = negative ? offset + 1 : offset
  let mantissa = 0
  let digits = 0
  let fractionDigits = -1
  for (; pos < end; pos++) {
    const byte = buf[pos]!
    if (byte === 46 /* '.' */ && fractionDigits === -1) {
      fractionDigits = 0
      continue
    }
    const digit = byte - ASCII_ZERO
    if (digit < 0 || digit > 9) break
    mantissa = mantissa * 10 + digit
    digits++
    if (fractionDigits !== -1) fractionDigits++
  }
  if (pos === end && digits > 0 && digits <= 15) {
    const value = fractionDigits > 0 ? mantissa / POW10[fractionDigits]! : mantissa
    return negative ? -value : value
  }
  return decodeFloatText(utf8Cell(buf, offset, length))
}

function twoDigits(buf: Buffer, pos: number): number {
  const hi = buf[pos]! - ASCII_ZERO
  const lo = buf[pos + 1]! - ASCII_ZERO
  return hi >= 0 && hi <= 9 && lo >= 0 && lo <= 9 ? hi * 10 + lo : -1
}

/** Days from 1970-01-01 to a proleptic Gregorian date, matching `Date.UTC` for in-range fields. */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yearOfEra = y - era * 400
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146097 + dayOfEra - 719468
}

/** `YYYY-MM-DD HH:MM:SS[.ffffff][Z|±HH[:MM]]`, the server's ISO output for UTC timestamps. */
function utcTimestampTextCell(buf: Buffer, offset: number, length: number): unknown {
  if (
    length < 19 ||
    length > 32 ||
    buf[offset + 4] !== 45 /* '-' */ ||
    buf[offset + 7] !== 45 /* '-' */ ||
    (buf[offset + 10] !== 32 && buf[offset + 10] !== 84) /* ' ' or 'T' */ ||
    buf[offset + 13] !== 58 /* ':' */ ||
    buf[offset + 16] !== 58 /* ':' */
  ) {
    return decodeUtcTimestampText(utf8Cell(buf, offset, length))
  }

  const century = twoDigits(buf, offset)
  const yy = twoDigits(buf, offset + 2)
  const month = twoDigits(buf, offset + 5)
  const day = twoDigits(buf, offset + 8)
  const hour = twoDigits(buf, offset + 11)
  const minute = twoDigits(buf, offset + 14)
  const second = twoDigits(buf, offset + 17)
  if (
    century < 1 ||
    yy < 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return decodeUtcTimestampText(utf8Cell(buf, offset, length))
  }

  const end = offset + length
  let pos = offset + 19
  let ms = 0
  if (pos < end && buf[pos] === 46 /* '.' */) {
    const fracStart = ++pos
    let scale = 100
    while (pos < end) {
      const digit = buf[pos]! - ASCII_ZERO
      if (digit < 0 || digit > 9) break
      ms += digit * scale
      scale = (scale / 10) | 0
      pos++
    }
    if (pos === fracStart) {
      return decodeUtcTimestampText(utf8Cell(buf, offset, length))
    }
  }

  const rem = end - pos
  let offsetMs = 0
  if (rem === 0 || (rem === 1 && buf[pos] === 90) /* 'Z' */) {
    offsetMs = 0
  } else if (rem === 3 || (rem === 6 && buf[pos + 3] === 58) /* ':' */) {
    const sign = buf[pos]!
    if (sign !== 43 /* '+' */ && sign !== 45 /* '-' */) {
      return decodeUtcTimestampText(utf8Cell(buf, offset, length))
    }
    const offsetHours = twoDigits(buf, pos + 1)
    const offsetMinutes = rem === 6 ? twoDigits(buf, pos + 4) : 0
    if (offsetHours < 0 || offsetHours > 23 || offsetMinutes < 0 || offsetMinutes > 59) {
      return decodeUtcTimestampText(utf8Cell(buf, offset, length))
    }
    offsetMs = (offsetHours * 60 + offsetMinutes) * 60_000 * (sign === 45 /* '-' */ ? -1 : 1)
  } else {
    return decodeUtcTimestampText(utf8Cell(buf, offset, length))
  }

  const days = daysFromCivil(century * 100 + yy, month, day)
  return new Date(days * MS_PER_DAY + ((hour * 60 + minute) * 60 + second) * 1000 + ms - offsetMs)
}

function int8StringCell(buf: Buffer, offset: number, length: number): unknown {
  if (length === 8) {
    const hi = buf.readInt32BE(offset)
    if (hi >= -0x200000 && hi < 0x200000) {
      return String(hi * 0x1_0000_0000 + buf.readUInt32BE(offset + 4))
    }
  }
  return decodeInt8StringBinary(cellBytes(buf, offset, length))
}

function utcDateCell(buf: Buffer, offset: number, length: number): unknown {
  if (length === 4) {
    const days = buf.readInt32BE(offset)
    if (days !== 0x7fffffff && days !== -0x80000000) {
      return new Date(PG_EPOCH_MS_NUM + days * MS_PER_DAY)
    }
  }
  return decodeUtcDateBinary(cellBytes(buf, offset, length))
}

function utcTimestampCell(buf: Buffer, offset: number, length: number): unknown {
  if (length === 8) {
    const hi = buf.readInt32BE(offset)
    if (hi >= -0x200000 && hi < 0x200000) {
      const usec = hi * 0x1_0000_0000 + buf.readUInt32BE(offset + 4)
      return new Date(PG_EPOCH_MS_NUM + Math.floor(usec / 1000))
    }
  }
  return decodeUtcTimestampBinary(cellBytes(buf, offset, length))
}

function uuidCell(buf: Buffer, offset: number, length: number): unknown {
  if (length === 16) {
    return (
      HEX[buf[offset]!]! +
      HEX[buf[offset + 1]!]! +
      HEX[buf[offset + 2]!]! +
      HEX[buf[offset + 3]!]! +
      '-' +
      HEX[buf[offset + 4]!]! +
      HEX[buf[offset + 5]!]! +
      '-' +
      HEX[buf[offset + 6]!]! +
      HEX[buf[offset + 7]!]! +
      '-' +
      HEX[buf[offset + 8]!]! +
      HEX[buf[offset + 9]!]! +
      '-' +
      HEX[buf[offset + 10]!]! +
      HEX[buf[offset + 11]!]! +
      HEX[buf[offset + 12]!]! +
      HEX[buf[offset + 13]!]! +
      HEX[buf[offset + 14]!]! +
      HEX[buf[offset + 15]!]!
    )
  }
  return decodeUuidBinary(cellBytes(buf, offset, length))
}

function jsonbCell(buf: Buffer, offset: number, length: number): unknown {
  if (length > 0 && buf[offset] === 1 /* jsonb version */) {
    return JSON.parse(utf8Cell(buf, offset + 1, length - 1))
  }
  return decodeJsonbBinary(cellBytes(buf, offset, length))
}

function dateTextCell(
  buf: Buffer,
  offset: number,
  length: number,
  utc: boolean,
  fallback: (raw: string) => unknown
): unknown {
  if (length === 10 && buf[offset + 4] === 45 /* '-' */ && buf[offset + 7] === 45 /* '-' */) {
    const century = twoDigits(buf, offset)
    const yy = twoDigits(buf, offset + 2)
    const month = twoDigits(buf, offset + 5)
    const day = twoDigits(buf, offset + 8)
    if (century >= 1 && yy >= 0 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const year = century * 100 + yy
      return utc
        ? new Date(daysFromCivil(year, month, day) * MS_PER_DAY)
        : new Date(year, month - 1, day)
    }
  }
  return fallback(utf8Cell(buf, offset, length))
}

function utcDateTextCell(buf: Buffer, offset: number, length: number): unknown {
  return dateTextCell(buf, offset, length, true, decodeUtcDateText)
}

function localDateTextCell(buf: Buffer, offset: number, length: number): unknown {
  return dateTextCell(buf, offset, length, false, decodeLocalDateText)
}

function intArrayTextCell(buf: Buffer, offset: number, length: number): unknown {
  const end = offset + length - 1
  if (length < 2 || buf[offset] !== 123 /* '{' */ || buf[end] !== 125 /* '}' */) {
    return decodeTextIntArray(utf8Cell(buf, offset, length))
  }
  if (length === 2) return []

  const result: Array<number | null> = []
  let pos = offset + 1
  while (pos < end) {
    if (
      pos + 4 <= end &&
      buf[pos] === 78 /* 'N' */ &&
      buf[pos + 1] === 85 /* 'U' */ &&
      buf[pos + 2] === 76 /* 'L' */ &&
      buf[pos + 3] === 76 /* 'L' */
    ) {
      pos += 4
      result.push(null)
    } else {
      const negative = buf[pos] === 45 /* '-' */
      if (negative) pos++
      const start = pos
      let n = 0
      while (pos < end) {
        const digit = buf[pos]! - ASCII_ZERO
        if (digit < 0 || digit > 9) break
        n = n * 10 + digit
        pos++
      }
      if (pos === start || pos - start > 10) {
        return decodeTextIntArray(utf8Cell(buf, offset, length))
      }
      result.push(negative ? -n : n)
    }
    if (pos === end) return result
    if (buf[pos++] !== 44 /* ',' */) break
  }
  return decodeTextIntArray(utf8Cell(buf, offset, length))
}

function textArrayTextCell(buf: Buffer, offset: number, length: number): unknown {
  const end = offset + length - 1
  if (length < 2 || buf[offset] !== 123 /* '{' */ || buf[end] !== 125 /* '}' */) {
    return decodeTextStringArray(utf8Cell(buf, offset, length))
  }
  if (length === 2) return []

  const result: Array<string | null> = []
  let pos = offset + 1
  while (pos < end) {
    const b = buf[pos]!
    if (b === 123 /* '{' */) {
      return decodeTextStringArray(utf8Cell(buf, offset, length))
    }
    if (b === 34 /* '"' */) {
      pos++
      const tokStart = pos
      let closed = false
      while (pos < end) {
        const c = buf[pos]!
        if (c === 92 /* '\\' */) {
          return decodeTextStringArray(utf8Cell(buf, offset, length))
        }
        if (c === 34 /* '"' */) {
          closed = true
          break
        }
        pos++
      }
      if (!closed) {
        return decodeTextStringArray(utf8Cell(buf, offset, length))
      }
      result.push(utf8Cell(buf, tokStart, pos - tokStart))
      pos++ // consume closing '"'
    } else {
      const tokStart = pos
      while (pos < end) {
        const c = buf[pos]!
        if (c === 44 /* ',' */) break
        if (c === 125 /* '}' */) {
          return decodeTextStringArray(utf8Cell(buf, offset, length))
        }
        pos++
      }
      const tokLen = pos - tokStart
      if (
        tokLen === 4 &&
        (buf[tokStart]! & 0xdf) === 78 /* 'N' */ &&
        (buf[tokStart + 1]! & 0xdf) === 85 /* 'U' */ &&
        (buf[tokStart + 2]! & 0xdf) === 76 /* 'L' */ &&
        (buf[tokStart + 3]! & 0xdf) === 76 /* 'L' */
      ) {
        result.push(null)
      } else {
        result.push(utf8Cell(buf, tokStart, tokLen))
      }
    }
    if (pos === end) return result
    if (buf[pos++] !== 44 /* ',' */ || pos === end) {
      return decodeTextStringArray(utf8Cell(buf, offset, length))
    }
  }
  return decodeTextStringArray(utf8Cell(buf, offset, length))
}

function fixedWidth(width: number, read: CellDecoder, decode: BinaryDecoderFn): CellDecoder {
  return (buf, offset, length) =>
    length === width ? read(buf, offset, length) : decode(cellBytes(buf, offset, length))
}

const FAST_TEXT = new Map<TextDecoderFn, CellDecoder>([
  [decodeStringText, utf8Cell],
  [decodeIntText, intTextCell],
  [decodeBoolText, boolTextCell],
  [decodeFloatText, floatTextCell],
  [decodeUtcDateText, utcDateTextCell],
  [decodeLocalDateText, localDateTextCell],
  [decodeUtcTimestampText, utcTimestampTextCell],
  [decodeTextIntArray, intArrayTextCell],
  [decodeTextStringArray, textArrayTextCell],
])

const FAST_BINARY = new Map<BinaryDecoderFn, CellDecoder>([
  [decodeBoolBinary, fixedWidth(1, (buf, offset) => buf[offset] !== 0, decodeBoolBinary)],
  [decodeInt2Binary, fixedWidth(2, (buf, offset) => buf.readInt16BE(offset), decodeInt2Binary)],
  [decodeInt4Binary, fixedWidth(4, (buf, offset) => buf.readInt32BE(offset), decodeInt4Binary)],
  [decodeOidBinary, fixedWidth(4, (buf, offset) => buf.readUInt32BE(offset), decodeOidBinary)],
  [decodeFloat4Binary, fixedWidth(4, (buf, offset) => buf.readFloatBE(offset), decodeFloat4Binary)],
  [
    decodeFloat8Binary,
    fixedWidth(8, (buf, offset) => buf.readDoubleBE(offset), decodeFloat8Binary),
  ],
  [decodeInt8Binary, fixedWidth(8, (buf, offset) => buf.readBigInt64BE(offset), decodeInt8Binary)],
  [decodeInt8StringBinary, int8StringCell],
  [decodeUtcDateBinary, utcDateCell],
  [decodeUtcTimestampBinary, utcTimestampCell],
  [decodeUuidBinary, uuidCell],
  [decodeTextBinary, utf8Cell],
  [decodeJsonBinary, (buf, offset, length) => JSON.parse(utf8Cell(buf, offset, length))],
  [decodeJsonbBinary, jsonbCell],
])

/** Binary array codecs derived from an element codec, so arrays decode elements in place. */
const ARRAY_ELEMENT_DECODERS = new WeakMap<BinaryDecoderFn, BinaryDecoderFn>()

/** Wraps `decodeArray` so cell decoding can bypass per-element `Uint8Array` views. */
export function registerBinaryArrayDecoder(
  decodeArray: BinaryDecoderFn,
  decodeElement: BinaryDecoderFn
): BinaryDecoderFn {
  ARRAY_ELEMENT_DECODERS.set(decodeArray, decodeElement)
  return decodeArray
}

export function toTextCellDecoder(decode: TextDecoderFn): CellDecoder {
  return FAST_TEXT.get(decode) ?? ((buf, offset, length) => decode(utf8Cell(buf, offset, length)))
}

export function toBinaryCellDecoder(decode: BinaryDecoderFn): CellDecoder {
  const fast = FAST_BINARY.get(decode)
  if (fast !== undefined) return fast
  const decodeElement = ARRAY_ELEMENT_DECODERS.get(decode)
  if (decodeElement !== undefined) {
    return binaryArrayCell(toBinaryCellDecoder(decodeElement), decode)
  }
  return (buf, offset, length) => decode(cellBytes(buf, offset, length))
}

const BINARY_ARRAY_1D_HEADER = 20 // ndim(4) + hasNull(4) + elemOid(4) + dim(4) + lowerBound(4)

function decodeOneDimensionalArray(
  buf: Buffer,
  offset: number,
  length: number,
  decodeElement: CellDecoder
): unknown[] | undefined {
  if (length < BINARY_ARRAY_1D_HEADER || buf.readInt32BE(offset) !== 1) {
    return undefined
  }
  const count = buf.readInt32BE(offset + 12)
  if (count < 0 || count * 4 > length - BINARY_ARRAY_1D_HEADER) {
    return undefined
  }
  const out = new Array<unknown>(count)
  const end = offset + length
  let pos = offset + BINARY_ARRAY_1D_HEADER
  for (let i = 0; i < count; i++) {
    if (pos + 4 > end) return undefined
    const len = buf.readInt32BE(pos)
    pos += 4
    if (len === -1) {
      out[i] = null
      continue
    }
    if (len < 0 || pos + len > end) return undefined
    out[i] = decodeElement(buf, pos, len)
    pos += len
  }
  return pos === end ? out : undefined
}

function binaryArrayCell(decodeElement: CellDecoder, decodeArray: BinaryDecoderFn): CellDecoder {
  return (buf, offset, length) =>
    decodeOneDimensionalArray(buf, offset, length, decodeElement) ??
    decodeArray(cellBytes(buf, offset, length))
}
