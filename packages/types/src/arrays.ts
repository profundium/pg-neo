import { decodeIntText, decodeStringText } from './text-codecs.js'
import type { EncodeContext } from './types.js'

const ASCII_ZERO = 48 /* '0' */

const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true })

function findArrayStart(input: string): number {
  let i = 0
  // Optional lower/upper bounds prefix, e.g. [1:3]={1,2,3} or [0:2][0:1]={{1,2}}
  if (input.charCodeAt(0) === 91 /* '[' */) {
    const eqIdx = input.indexOf('=')
    if (eqIdx !== -1) {
      i = eqIdx + 1
    }
  }
  while (i < input.length && input.charCodeAt(i) === 32) {
    i++
  }
  return i
}

function parseArrayDimension<T>(
  input: string,
  pos: number,
  delimiter: string,
  delimCode: number,
  parseElement: (raw: string) => T
): [unknown[], number] {
  if (input.charCodeAt(pos) !== 123) {
    throw new SyntaxError(`Expected '{' at offset ${pos}`)
  }
  pos++ // consume '{'
  const result: unknown[] = []

  if (input.charCodeAt(pos) === 125 /* '}' */) {
    return [result, pos + 1]
  }

  while (pos < input.length) {
    const ch = input.charCodeAt(pos)
    if (ch === 123 /* '{' */) {
      const [nested, nextPos] = parseArrayDimension(input, pos, delimiter, delimCode, parseElement)
      result.push(nested)
      pos = nextPos
    } else if (ch === 34 /* '"' */) {
      pos++ // consume opening '"'
      let quoted = ''
      let segmentStart = pos
      let closed = false
      while (pos < input.length) {
        const c = input.charCodeAt(pos)
        if (c === 92 /* '\\' */) {
          quoted += input.slice(segmentStart, pos)
          pos++
          if (pos >= input.length) {
            throw new SyntaxError('Unterminated escape in quoted array item')
          }
          quoted += input[pos]!
          pos++
          segmentStart = pos
        } else if (c === 34 /* '"' */) {
          quoted += input.slice(segmentStart, pos)
          pos++
          closed = true
          break
        } else {
          pos++
        }
      }
      if (!closed) {
        throw new SyntaxError('Unterminated quoted array item')
      }
      result.push(parseElement(quoted))
    } else {
      const valStart = pos
      while (pos < input.length) {
        const c = input.charCodeAt(pos)
        if (c === delimCode || c === 125 /* '}' */) {
          break
        }
        pos++
      }
      const raw = input.slice(valStart, pos)
      if (raw.length === 4 && raw.toUpperCase() === 'NULL') {
        result.push(null)
      } else {
        result.push(parseElement(raw))
      }
    }

    const sep = input.charCodeAt(pos)
    if (sep === delimCode) {
      pos++
    } else if (sep === 125 /* '}' */) {
      return [result, pos + 1]
    } else {
      throw new SyntaxError(`Expected '${delimiter}' or '}' at offset ${pos} in array literal`)
    }
  }

  throw new SyntaxError('Unexpected end of PostgreSQL array literal')
}

/**
 * Parses a PostgreSQL text-format array literal (including multi-dimensional arrays,
 * quoted elements, escape sequences, unquoted NULL vs quoted "NULL", and dim prefixes).
 */
export function decodeTextArray<T>(
  input: string,
  parseElement: (raw: string) => T,
  delimiter = ','
): unknown[] {
  const start = findArrayStart(input)
  if (input.charCodeAt(start) !== 123 /* '{' */) {
    throw new SyntaxError(`Invalid PostgreSQL array literal: ${input}`)
  }

  const [parsed, pos] = parseArrayDimension(
    input,
    start,
    delimiter,
    delimiter.charCodeAt(0),
    parseElement
  )
  if (pos !== input.length) {
    // Allow trailing whitespace if any, reject garbage
    const rest = input.slice(pos).trim()
    if (rest.length > 0) {
      throw new SyntaxError(`Unexpected trailing content in array: ${rest}`)
    }
  }
  return parsed
}

/** @internal Named codec entry so cell-decoders can match string arrays via FAST_TEXT. */
export function decodeTextStringArray(input: string): unknown[] {
  return decodeTextArray(input, decodeStringText)
}

/** @internal Fast path for flat text int2/int4/oid arrays without quotes or bounds prefixes. */
export function decodeTextIntArray(input: string): unknown[] {
  const end = input.length - 1
  if (end < 1 || input.charCodeAt(0) !== 123 /* '{' */ || input.charCodeAt(end) !== 125 /* '}' */) {
    return decodeTextArray(input, decodeIntText)
  }
  if (end === 1) return []

  const result: (number | null)[] = []
  let pos = 1
  while (pos < end) {
    if (
      pos + 4 <= end &&
      input.charCodeAt(pos) === 78 /* 'N' */ &&
      input.charCodeAt(pos + 1) === 85 /* 'U' */ &&
      input.charCodeAt(pos + 2) === 76 /* 'L' */ &&
      input.charCodeAt(pos + 3) === 76 /* 'L' */
    ) {
      pos += 4
      result.push(null)
    } else {
      const next = parseIntArrayToken(input, pos, end, result)
      if (next === -1) return decodeTextArray(input, decodeIntText)
      pos = next
    }
    if (pos === end) return result
    if (input.charCodeAt(pos++) !== 44 /* ',' */) break
  }
  return decodeTextArray(input, decodeIntText)
}

function parseIntArrayToken(
  input: string,
  pos: number,
  end: number,
  out: (number | null)[]
): number {
  const negative = input.charCodeAt(pos) === 45 /* '-' */
  if (negative) pos++
  const start = pos
  let n = 0
  while (pos < end) {
    const digit = input.charCodeAt(pos) - ASCII_ZERO
    if (digit < 0 || digit > 9) break
    n = n * 10 + digit
    pos++
  }
  // Outside canonical integer widths, fall back to the general parser
  if (pos === start || pos - start > 10) return -1
  out.push(negative ? -n : n)
  return pos
}

/**
 * Decodes a PostgreSQL binary-format array (`array_send` layout):
 * - int32 ndim
 * - int32 hasNull
 * - uint32 elementOid
 * - ndim * (int32 dim, int32 lowerBound)
 * - elements as (int32 length, byte[length]) where length === -1 is NULL
 */
export function decodeBinaryArray<T>(
  bytes: Uint8Array,
  decodeElement: (elementBytes: Uint8Array) => T
): unknown[] {
  if (bytes.byteLength < 12) {
    throw new RangeError(`Binary array header too short: ${bytes.byteLength} bytes`)
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ndim = view.getInt32(0, false)
  // _hasNull at offset 4, elementOid at offset 8
  if (ndim < 0) {
    throw new RangeError(`Invalid negative binary array ndim: ${ndim}`)
  }
  if (ndim === 0) {
    return []
  }

  const headerEnd = 12 + ndim * 8
  if (bytes.byteLength < headerEnd) {
    throw new RangeError(
      `Binary array dimensions truncated: expected at least ${headerEnd} bytes, got ${bytes.byteLength}`
    )
  }

  const dims = new Array<number>(ndim)
  for (let i = 0; i < ndim; i++) {
    const dim = view.getInt32(12 + i * 8, false)
    if (dim < 0) {
      throw new RangeError(`Invalid negative binary array dimension: ${dim}`)
    }
    dims[i] = dim
  }

  if (dims.some((d) => d === 0)) {
    return []
  }

  let offset = headerEnd

  const readDimension = (dimIdx: number): unknown[] => {
    const count = dims[dimIdx]!
    const out = new Array<unknown>(count)

    if (dimIdx < ndim - 1) {
      for (let i = 0; i < count; i++) {
        out[i] = readDimension(dimIdx + 1)
      }
      return out
    }

    for (let i = 0; i < count; i++) {
      if (offset + 4 > bytes.byteLength) {
        throw new RangeError('Unexpected end of binary array element length')
      }
      const len = view.getInt32(offset, false)
      offset += 4
      if (len === -1) {
        out[i] = null
      } else if (len < 0 || offset + len > bytes.byteLength) {
        throw new RangeError(`Invalid binary array element length ${len} at offset ${offset - 4}`)
      } else {
        out[i] = decodeElement(bytes.subarray(offset, offset + len))
        offset += len
      }
    }
    return out
  }

  return readDimension(0)
}

/** Decodes a UTF-8 slice into a JS string (used by array text helper & decoders). */
export function decodeUtf8Bytes(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

function collectArrayShapeAndLeaves(
  arr: ReadonlyArray<unknown>,
  depth = 0,
  dims: number[] = [],
  leaves: unknown[] = []
): { dims: number[]; leaves: unknown[] } {
  if (dims.length === depth) {
    dims.push(arr.length)
  } else if (dims[depth] !== arr.length) {
    throw new RangeError('PostgreSQL arrays must have rectangular dimensions')
  }

  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]
    if (Array.isArray(item)) {
      collectArrayShapeAndLeaves(item, depth + 1, dims, leaves)
    } else {
      leaves.push(item)
    }
  }
  return { dims, leaves }
}

/**
 * Encodes a JS array into PostgreSQL binary `array_send` format.
 * Empty arrays encode cleanly with `ndim = 0`.
 */
export function encodeBinaryArray(
  arr: ReadonlyArray<unknown>,
  elementOid: number,
  encodeElement: (value: unknown, ctx: EncodeContext) => Uint8Array | null,
  ctx: EncodeContext
): Uint8Array {
  if (arr.length === 0) {
    const buf = new Uint8Array(12)
    const view = new DataView(buf.buffer)
    view.setInt32(0, 0, false) // ndim = 0
    view.setInt32(4, 0, false) // hasNull = 0
    view.setUint32(8, elementOid >>> 0, false)
    return buf
  }

  const { dims, leaves } = collectArrayShapeAndLeaves(arr)
  let hasNull = 0
  let payloadSize = 0
  const encodedLeaves = new Array<Uint8Array | null>(leaves.length)

  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]
    if (leaf === null || leaf === undefined) {
      hasNull = 1
      encodedLeaves[i] = null
      payloadSize += 4
    } else {
      const encoded = encodeElement(leaf, ctx)
      if (encoded === null) {
        hasNull = 1
        encodedLeaves[i] = null
        payloadSize += 4
      } else {
        encodedLeaves[i] = encoded
        payloadSize += 4 + encoded.byteLength
      }
    }
  }

  const headerSize = 12 + dims.length * 8
  const out = new Uint8Array(headerSize + payloadSize)
  const view = new DataView(out.buffer)
  view.setInt32(0, dims.length, false)
  view.setInt32(4, hasNull, false)
  view.setUint32(8, elementOid >>> 0, false)

  for (let i = 0; i < dims.length; i++) {
    view.setInt32(12 + i * 8, dims[i]!, false)
    view.setInt32(12 + i * 8 + 4, 1, false) // lowerBound = 1
  }

  let offset = headerSize
  for (let i = 0; i < encodedLeaves.length; i++) {
    const item = encodedLeaves[i]!
    if (item === null) {
      view.setInt32(offset, -1, false)
      offset += 4
    } else {
      view.setInt32(offset, item.byteLength, false)
      offset += 4
      out.set(item, offset)
      offset += item.byteLength
    }
  }

  return out
}
