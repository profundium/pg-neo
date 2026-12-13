import { encodeBinaryArray } from './arrays.js'
import {
  encodeBoolBinary,
  encodeDateBinary,
  encodeFloat4Binary,
  encodeFloat8Binary,
  encodeInt2Binary,
  encodeInt4Binary,
  encodeInt8Binary,
  encodeJsonBinary,
  encodeJsonbBinary,
  encodeJsonText,
  encodeNumericBinary,
  encodeOidBinary,
  encodeTimestampBinary,
  encodeUuidBinary,
  prefixJsonbVersionByte,
} from './binary-codecs.js'
import { ARRAY_ELEMENT_OID, ELEMENT_ARRAY_OID, OID } from './oids.js'
import { formatByteaText, formatDateText, formatPgArrayText } from './text-codecs.js'
import type { EncodeContext, EncodedParameter, TypeCodec, WireFormat } from './types.js'

export type ResolvedEncodeContext = EncodeContext & { utcTimestamps: boolean }

export interface BindParameter {
  oid: number
  format: WireFormat
  value: Uint8Array | string | null
}

interface ParameterInput {
  codecs: ReadonlyMap<number, TypeCodec>
  value: unknown
  ctx: ResolvedEncodeContext
}

const INT2_MIN = -32768
const INT2_MAX = 32767
const INT4_MIN = -2147483648
const INT4_MAX = 2147483647
const MIN_SAFE_INT = -9007199254740991
const MAX_SAFE_INT = 9007199254740991

const utf8Encoder = new TextEncoder()

function encodeUtf8(value: string): Uint8Array {
  return utf8Encoder.encode(value)
}

function inferArrayElementOid(arr: ReadonlyArray<unknown>): number {
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]
    if (item === null || item === undefined) continue
    if (Array.isArray(item)) {
      const nested = inferArrayElementOid(item)
      if (nested !== 0) return nested
      continue
    }
    if (typeof item === 'boolean') return OID.BOOL
    if (typeof item === 'number') {
      return Number.isInteger(item) && item >= INT4_MIN && item <= INT4_MAX ? OID.INT4 : OID.FLOAT8
    }
    if (typeof item === 'bigint') return OID.INT8
    if (item instanceof Uint8Array) return OID.BYTEA
    if (item instanceof Date) return OID.TIMESTAMPTZ
    if (typeof item === 'string') return OID.TEXT
    if (typeof item === 'object') return OID.JSONB
  }
  return OID.TEXT
}

/**
 * Encodes a parameter for `MessageEncoder.bind()`, leaving text values as JS strings so the
 * protocol encoder writes UTF-8 straight into the wire slab without an intermediate `Uint8Array`.
 */
export function encodeBindValue(
  codecs: ReadonlyMap<number, TypeCodec>,
  value: unknown,
  preferredFormat: WireFormat,
  paramTypeOid: number | undefined,
  utcTimestamps: boolean
): BindParameter {
  if (value === null || value === undefined) {
    return { oid: paramTypeOid ?? 0, format: 0, value: null }
  }

  if (
    typeof value === 'object' &&
    'toPostgres' in value &&
    typeof (value as { toPostgres?: unknown }).toPostgres === 'function'
  ) {
    const customVal = (
      value as {
        toPostgres: (prepare: (v: unknown) => unknown) => unknown
      }
    ).toPostgres((inner) => inner)
    return encodeBindValue(codecs, customVal, preferredFormat, paramTypeOid, utcTimestamps)
  }

  if (paramTypeOid !== undefined) {
    const customCodec = codecs.get(paramTypeOid)
    if (customCodec?.encode !== undefined) {
      return customCodec.encode(value, { preferredFormat, paramTypeOid, utcTimestamps })
    }
  }

  const useBinary = preferredFormat === 1

  if (typeof value === 'string') {
    return encodeStringValue(value, preferredFormat, paramTypeOid)
  }

  if (typeof value === 'number') {
    return encodeNumberValue(value, preferredFormat, paramTypeOid)
  }

  if (typeof value === 'boolean') {
    const oid = paramTypeOid ?? OID.BOOL
    if (useBinary && (paramTypeOid === undefined || paramTypeOid === OID.BOOL)) {
      return { oid, format: 1, value: encodeBoolBinary(value) }
    }
    return { oid, format: 0, value: value ? 'true' : 'false' }
  }

  if (value instanceof Uint8Array) {
    const oid = paramTypeOid ?? OID.BYTEA
    return useBinary ? { oid, format: 1, value } : { oid, format: 0, value: formatByteaText(value) }
  }

  if (typeof value === 'bigint') {
    const fitsInt64 = value >= -9223372036854775808n && value <= 9223372036854775807n
    const oid = paramTypeOid ?? (fitsInt64 ? OID.INT8 : OID.NUMERIC)
    if (useBinary && oid === OID.INT8 && fitsInt64) {
      return { oid, format: 1, value: encodeInt8Binary(value) }
    }
    if (useBinary && oid === OID.NUMERIC) {
      return { oid, format: 1, value: encodeNumericBinary(value) }
    }
    return { oid, format: 0, value: value.toString() }
  }

  if (value instanceof Date) {
    return encodeDateValue(value, preferredFormat, paramTypeOid, utcTimestamps)
  }

  if (Array.isArray(value)) {
    return encodeArrayValue(codecs, value, preferredFormat, paramTypeOid, utcTimestamps)
  }

  if (typeof value === 'symbol' || typeof value === 'function') {
    throw new TypeError(`Cannot encode ${typeof value} as a PostgreSQL query parameter`)
  }

  // Plain objects serialize as JSON
  const oid = paramTypeOid ?? 0
  if (useBinary && oid === OID.JSONB) {
    return { oid, format: 1, value: encodeJsonbBinary(value) }
  }
  if (useBinary && oid === OID.JSON) {
    return { oid, format: 1, value: encodeJsonBinary(value) }
  }
  return { oid, format: 0, value: encodeJsonText(value) }
}

export function encodeParameter({ codecs, value, ctx }: ParameterInput): EncodedParameter {
  const bound = encodeBindValue(
    codecs,
    value,
    ctx.preferredFormat,
    ctx.paramTypeOid,
    ctx.utcTimestamps
  )
  return typeof bound.value === 'string'
    ? { oid: bound.oid, format: bound.format, value: encodeUtf8(bound.value) }
    : (bound as EncodedParameter)
}

export function encodeBindParameter({ codecs, value, ctx }: ParameterInput): BindParameter {
  return encodeBindValue(codecs, value, ctx.preferredFormat, ctx.paramTypeOid, ctx.utcTimestamps)
}

function encodeNumberValue(
  value: number,
  preferredFormat: WireFormat,
  paramTypeOid: number | undefined
): BindParameter {
  const inferredOid =
    paramTypeOid ??
    (Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX
      ? OID.INT4
      : Number.isSafeInteger(value)
        ? OID.INT8
        : OID.FLOAT8)

  if (preferredFormat === 1) {
    switch (inferredOid) {
      case OID.INT2:
        if (Number.isInteger(value) && value >= INT2_MIN && value <= INT2_MAX) {
          return { oid: OID.INT2, format: 1, value: encodeInt2Binary(value) }
        }
        break
      case OID.INT4:
        if (Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX) {
          return { oid: OID.INT4, format: 1, value: encodeInt4Binary(value) }
        }
        break
      case OID.OID:
        if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) {
          return { oid: OID.OID, format: 1, value: encodeOidBinary(value) }
        }
        break
      case OID.INT8:
        if (Number.isInteger(value) && value >= MIN_SAFE_INT && value <= MAX_SAFE_INT) {
          return { oid: OID.INT8, format: 1, value: encodeInt8Binary(value) }
        }
        break
      case OID.FLOAT4:
        return { oid: OID.FLOAT4, format: 1, value: encodeFloat4Binary(value) }
      case OID.FLOAT8:
        return { oid: OID.FLOAT8, format: 1, value: encodeFloat8Binary(value) }
      case OID.NUMERIC:
        return { oid: OID.NUMERIC, format: 1, value: encodeNumericBinary(value) }
    }
  }

  return { oid: inferredOid, format: 0, value: Number.isNaN(value) ? 'NaN' : String(value) }
}

function encodeDateValue(
  value: Date,
  preferredFormat: WireFormat,
  paramTypeOid: number | undefined,
  utcTimestamps: boolean
): BindParameter {
  const oid = paramTypeOid ?? OID.TIMESTAMPTZ
  if (preferredFormat === 1) {
    if (oid === OID.DATE) {
      return { oid, format: 1, value: encodeDateBinary(value, utcTimestamps) }
    }
    if (oid === OID.TIMESTAMP) {
      return { oid, format: 1, value: encodeTimestampBinary(value, utcTimestamps) }
    }
    if (oid === OID.TIMESTAMPTZ) {
      return { oid, format: 1, value: encodeTimestampBinary(value, true) }
    }
  }
  return { oid, format: 0, value: formatDateText(value, utcTimestamps) }
}

function encodeStringValue(
  value: string,
  preferredFormat: WireFormat,
  paramTypeOid: number | undefined
): BindParameter {
  const oid = paramTypeOid ?? 0
  if (preferredFormat === 1 && oid !== 0) {
    switch (oid) {
      case OID.TEXT:
      case OID.VARCHAR:
      case OID.BPCHAR:
      case OID.NAME:
      case OID.CHAR:
      case OID.XML:
      case OID.JSON:
        return { oid, format: 1, value }
      case OID.UUID:
        return { oid, format: 1, value: encodeUuidBinary(value) }
      case OID.NUMERIC:
        return { oid, format: 1, value: encodeNumericBinary(value) }
      case OID.INT8:
        return { oid, format: 1, value: encodeInt8Binary(value) }
      case OID.JSONB:
        return { oid, format: 1, value: prefixJsonbVersionByte(encodeUtf8(value)) }
    }
  }
  return { oid, format: 0, value }
}

function encodeArrayValue(
  codecs: ReadonlyMap<number, TypeCodec>,
  arr: ReadonlyArray<unknown>,
  preferredFormat: WireFormat,
  paramTypeOid: number | undefined,
  utcTimestamps: boolean
): BindParameter {
  let elemOid: number
  let arrayOid: number
  if (paramTypeOid !== undefined && paramTypeOid !== 0) {
    const mappedElem = ARRAY_ELEMENT_OID.get(paramTypeOid)
    if (mappedElem !== undefined) {
      arrayOid = paramTypeOid
      elemOid = mappedElem
    } else {
      elemOid = paramTypeOid
      arrayOid = ELEMENT_ARRAY_OID.get(elemOid) ?? 0
    }
  } else {
    elemOid = inferArrayElementOid(arr)
    arrayOid = ELEMENT_ARRAY_OID.get(elemOid) ?? 0
  }

  if (preferredFormat === 1 && arrayOid !== 0 && elemOid !== 0) {
    let canBinary = true
    const ctx: ResolvedEncodeContext = { preferredFormat: 1, paramTypeOid: elemOid, utcTimestamps }
    const elemBinary = encodeBinaryArray(
      arr,
      elemOid,
      (item) => {
        const encoded = encodeBindValue(codecs, item, 1, elemOid, utcTimestamps)
        if (encoded.format !== 1) {
          canBinary = false
        }
        return typeof encoded.value === 'string' ? encodeUtf8(encoded.value) : encoded.value
      },
      ctx
    )
    if (canBinary) {
      return { oid: arrayOid, format: 1, value: elemBinary }
    }
  }

  return { oid: arrayOid, format: 0, value: formatPgArrayText(arr, utcTimestamps) }
}
