import { decodeBinaryArray, decodeTextArray } from './arrays.js'
import {
  decodeBoolBinary,
  decodeByteaBinary,
  decodeDateBinary,
  decodeFloat4Binary,
  decodeFloat8Binary,
  decodeInetBinary,
  decodeInt2Binary,
  decodeInt4Binary,
  decodeInt8Binary,
  decodeInt8StringBinary,
  decodeJsonBinary,
  decodeJsonbBinary,
  decodeMacaddrBinary,
  decodeNumericBinary,
  decodeOidBinary,
  decodeTextBinary,
  decodeTimestampBinary,
  decodeUuidBinary,
} from './binary-codecs.js'
import { ARRAY_ELEMENT_OID, OID } from './oids.js'
import {
  decodeBigIntText,
  decodeBoolText,
  decodeByteaText,
  decodeFloatText,
  decodeIntText,
  decodeJsonText,
  decodeStringText,
  parseDateText,
  parseTimestampText,
} from './text-codecs.js'
import type { TypeCodec, TypePreset } from './types.js'

export function buildBuiltinCodecs(preset: TypePreset, utcTimestamps: boolean): TypeCodec[] {
  const codecs: TypeCodec[] = [
    {
      oid: OID.BOOL,
      decodeText: decodeBoolText,
      decodeBinary: decodeBoolBinary,
    },
    {
      oid: OID.BYTEA,
      decodeText: decodeByteaText,
      decodeBinary: decodeByteaBinary,
    },
    {
      oid: OID.INT2,
      decodeText: decodeIntText,
      decodeBinary: decodeInt2Binary,
    },
    {
      oid: OID.INT4,
      decodeText: decodeIntText,
      decodeBinary: decodeInt4Binary,
    },
    {
      oid: OID.OID,
      decodeText: decodeIntText,
      decodeBinary: decodeOidBinary,
    },
    {
      oid: OID.INT8,
      decodeText: preset === 'modern' ? decodeBigIntText : decodeStringText,
      decodeBinary: preset === 'modern' ? decodeInt8Binary : decodeInt8StringBinary,
    },
    {
      oid: OID.FLOAT4,
      decodeText: decodeFloatText,
      decodeBinary: decodeFloat4Binary,
    },
    {
      oid: OID.FLOAT8,
      decodeText: decodeFloatText,
      decodeBinary: decodeFloat8Binary,
    },
    {
      oid: OID.NUMERIC,
      decodeText: decodeStringText,
      decodeBinary: decodeNumericBinary,
    },
    {
      oid: OID.JSON,
      decodeText: decodeJsonText,
      decodeBinary: decodeJsonBinary,
    },
    {
      oid: OID.JSONB,
      decodeText: decodeJsonText,
      decodeBinary: decodeJsonbBinary,
    },
    {
      oid: OID.UUID,
      decodeText: decodeStringText,
      decodeBinary: decodeUuidBinary,
    },
    {
      oid: OID.INET,
      decodeText: decodeStringText,
      decodeBinary: decodeInetBinary,
    },
    {
      oid: OID.CIDR,
      decodeText: decodeStringText,
      decodeBinary: decodeInetBinary,
    },
    {
      oid: OID.MACADDR,
      decodeText: decodeStringText,
      decodeBinary: decodeMacaddrBinary,
    },
    {
      oid: OID.DATE,
      decodeText: (raw) => parseDateText(raw, utcTimestamps),
      decodeBinary: (bytes) => decodeDateBinary(bytes, utcTimestamps),
    },
    {
      oid: OID.TIMESTAMP,
      decodeText: (raw) => parseTimestampText(raw, utcTimestamps),
      decodeBinary: (bytes) => decodeTimestampBinary(bytes, utcTimestamps),
    },
    {
      oid: OID.TIMESTAMPTZ,
      // TIMESTAMPTZ always resolves to an exact UTC Date instant
      decodeText: (raw) => parseTimestampText(raw, true),
      decodeBinary: (bytes) => decodeTimestampBinary(bytes, true),
    },
  ]

  // Ensure TEXT / VARCHAR / BPCHAR / NAME / CHAR / XML have binary UTF-8 decoders
  for (const oid of [OID.TEXT, OID.VARCHAR, OID.BPCHAR, OID.NAME, OID.CHAR, OID.XML]) {
    codecs.push({
      oid,
      decodeText: decodeStringText,
      decodeBinary: decodeTextBinary,
    })
  }

  return codecs
}

export function deriveArrayCodecs(codecMap: Map<number, TypeCodec>): void {
  for (const [arrayOid, elementOid] of ARRAY_ELEMENT_OID) {
    if (codecMap.has(arrayOid)) continue
    const elemCodec = codecMap.get(elementOid)
    const decodeElemText = elemCodec?.decodeText ?? decodeStringText
    const decodeElemBinary = elemCodec?.decodeBinary

    const arrayCodec: TypeCodec = {
      oid: arrayOid,
      decodeText: (raw) => decodeTextArray(raw, decodeElemText),
    }
    if (decodeElemBinary !== undefined) {
      arrayCodec.decodeBinary = (bytes) => decodeBinaryArray(bytes, decodeElemBinary)
    }
    codecMap.set(arrayOid, arrayCodec)
  }
}
