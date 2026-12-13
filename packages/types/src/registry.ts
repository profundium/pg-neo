import { decodeUtf8Bytes } from './arrays.js'
import { buildBuiltinCodecs, deriveArrayCodecs } from './builtins.js'
import {
  type CellDecoder,
  cellBytes,
  toBinaryCellDecoder,
  toTextCellDecoder,
  utf8Cell,
} from './cell-decoders.js'
import {
  type BindParameter,
  encodeBindParameter,
  encodeBindValue,
  encodeParameter,
} from './param-encoder.js'
import type {
  CreateTypeRegistryOptions,
  EncodeContext,
  EncodedParameter,
  LegacyFormat,
  LegacyTypeParsers,
  TypeCodec,
  TypePreset,
  WireFormat,
} from './types.js'

const MAX_CACHED_CELL_DECODERS = 512
const EMPTY_OIDS: readonly number[] = Object.freeze([])

/**
 * Immutable PostgreSQL type registry handling text & binary field decoding
 * and parameter encoding with `pg8` and `modern` presets.
 */
export class TypeRegistry {
  readonly preset: TypePreset
  readonly utcTimestamps: boolean
  private readonly encodeDatesAsUtc: boolean | (() => boolean) | undefined
  private readonly codecs: ReadonlyMap<number, TypeCodec>
  private readonly legacyParsers: LegacyTypeParsers | undefined
  private readonly cellDecoders = new Map<number, CellDecoder>()
  private readonly hasEncodeOverride: boolean

  constructor(
    codecs: ReadonlyMap<number, TypeCodec>,
    options: {
      preset?: TypePreset | undefined
      utcTimestamps?: boolean | undefined
      encodeDatesAsUtc?: boolean | (() => boolean) | undefined
      legacyParsers?: LegacyTypeParsers | undefined
    } = {}
  ) {
    const frozen = new Map<number, TypeCodec>()
    for (const [oid, codec] of codecs) {
      frozen.set(oid, Object.freeze({ ...codec }))
    }
    this.codecs = frozen
    this.preset = options.preset ?? 'pg8'
    this.utcTimestamps = options.utcTimestamps ?? this.preset === 'modern'
    this.encodeDatesAsUtc = options.encodeDatesAsUtc
    this.legacyParsers = options.legacyParsers
    this.hasEncodeOverride = this.encodeParameter !== TypeRegistry.prototype.encodeParameter
  }

  private shouldEncodeDatesAsUtc(utcOverride?: boolean): boolean {
    if (utcOverride !== undefined) {
      return utcOverride
    }
    if (this.encodeDatesAsUtc !== undefined) {
      return typeof this.encodeDatesAsUtc === 'function'
        ? this.encodeDatesAsUtc()
        : this.encodeDatesAsUtc
    }
    return this.utcTimestamps
  }

  /** Returns codec registered for `oid`, if any. */
  getCodec(oid: number): TypeCodec | undefined {
    return this.codecs.get(oid)
  }

  /** Returns true when a binary decoder is available for `oid`. */
  hasBinaryCodec(oid: number): boolean {
    if (this.legacyParsers !== undefined) {
      const legacy = this.legacyParsers.getTypeParser(oid, 'binary')
      if (legacy !== undefined) return true
    }
    return this.codecs.get(oid)?.decodeBinary !== undefined
  }

  /** Decodes a PostgreSQL text-format string value for `oid`. */
  decodeText(oid: number, value: string): unknown {
    if (this.legacyParsers !== undefined) {
      const parser = this.legacyParsers.getTypeParser(oid, 'text')
      if (parser !== undefined) {
        return parser(value)
      }
    }
    const decoder = this.codecs.get(oid)?.decodeText
    return decoder !== undefined ? decoder(value) : value
  }

  /** Decodes a PostgreSQL binary-format byte slice for `oid`. */
  decodeBinary(oid: number, bytes: Uint8Array): unknown {
    if (this.legacyParsers !== undefined) {
      const parser = this.legacyParsers.getTypeParser(oid, 'binary')
      if (parser !== undefined) {
        return parser(Buffer.from(bytes))
      }
    }
    const decoder = this.codecs.get(oid)?.decodeBinary
    if (decoder !== undefined) {
      return decoder(bytes)
    }
    throw new TypeError(`No binary decoder registered for PostgreSQL OID ${oid}`)
  }

  /** Decodes a field slice directly from `BorrowedDataRow.getFieldBytes()`. */
  decodeField(oid: number, format: WireFormat, bytes: Uint8Array): unknown {
    if (format === 0) {
      return this.decodeText(oid, decodeUtf8Bytes(bytes))
    }
    return this.decodeBinary(oid, bytes)
  }

  /**
   * Returns the decoder for DataRow cells of `oid` in `format`, reading straight from the wire
   * buffer. Resolved once per OID/format, so per-cell work is a single call.
   */
  cellDecoder(oid: number, format: WireFormat): CellDecoder {
    const key = oid * 2 + format
    let decoder = this.cellDecoders.get(key)
    if (decoder === undefined) {
      decoder = this.resolveCellDecoder(oid, format)
      if (this.cellDecoders.size < MAX_CACHED_CELL_DECODERS) {
        this.cellDecoders.set(key, decoder)
      }
    }
    return decoder
  }

  private resolveCellDecoder(oid: number, format: WireFormat): CellDecoder {
    // Subclass overrides and runtime-mutable legacy parsers must see every value
    if (this.decodeField !== TypeRegistry.prototype.decodeField) {
      return (buf, offset, length) => this.decodeField(oid, format, cellBytes(buf, offset, length))
    }
    const custom =
      this.legacyParsers !== undefined ||
      this.decodeText !== TypeRegistry.prototype.decodeText ||
      this.decodeBinary !== TypeRegistry.prototype.decodeBinary
    if (format === 0) {
      const decode = this.codecs.get(oid)?.decodeText
      if (custom)
        return (buf, offset, length) => this.decodeText(oid, utf8Cell(buf, offset, length))
      return decode === undefined ? utf8Cell : toTextCellDecoder(decode)
    }
    if (custom) {
      return (buf, offset, length) => this.decodeBinary(oid, cellBytes(buf, offset, length))
    }
    const decode = this.codecs.get(oid)?.decodeBinary
    if (decode === undefined) {
      return () => {
        throw new TypeError(`No binary decoder registered for PostgreSQL OID ${oid}`)
      }
    }
    return toBinaryCellDecoder(decode)
  }

  /** Encodes a JS parameter value for Extended Query (`Parse`/`Bind`). */
  encodeParameter(value: unknown, partialCtx: Partial<EncodeContext> = {}): EncodedParameter {
    return encodeParameter({
      codecs: this.codecs,
      value,
      ctx: {
        preferredFormat: partialCtx.preferredFormat ?? 0,
        paramTypeOid: partialCtx.paramTypeOid,
        utcTimestamps: this.shouldEncodeDatesAsUtc(partialCtx.utcTimestamps),
      },
    })
  }

  /**
   * @internal Like `encodeParameter`, but leaves text values as strings for `MessageEncoder.bind()`.
   */
  encodeBindParameter(value: unknown, partialCtx: Partial<EncodeContext> = {}): BindParameter {
    if (this.hasEncodeOverride) {
      const encoded = this.encodeParameter(value, partialCtx)
      return { oid: encoded.oid, format: encoded.format, value: encoded.value }
    }
    return encodeBindParameter({
      codecs: this.codecs,
      value,
      ctx: {
        preferredFormat: partialCtx.preferredFormat ?? 0,
        paramTypeOid: partialCtx.paramTypeOid,
        utcTimestamps: this.shouldEncodeDatesAsUtc(partialCtx.utcTimestamps),
      },
    })
  }

  /**
   * @internal Flat-argument version of `encodeBindParameter` avoiding per-parameter context objects.
   */
  encodeBindParam(
    value: unknown,
    preferredFormat: WireFormat,
    paramTypeOid: number | undefined
  ): BindParameter {
    if (this.hasEncodeOverride) {
      const encoded = this.encodeParameter(value, { preferredFormat, paramTypeOid })
      return { oid: encoded.oid, format: encoded.format, value: encoded.value }
    }
    return encodeBindValue(
      this.codecs,
      value,
      preferredFormat,
      paramTypeOid,
      this.shouldEncodeDatesAsUtc(undefined)
    )
  }

  /** Returns a new `TypeRegistry` extending or overriding codecs cleanly. */
  withCodecs(additional: ReadonlyArray<TypeCodec>): TypeRegistry {
    const next = new Map(this.codecs)
    for (const codec of additional) {
      const existing = next.get(codec.oid)
      next.set(codec.oid, { ...existing, ...codec })
    }
    return new TypeRegistry(next, {
      preset: this.preset,
      utcTimestamps: this.utcTimestamps,
      encodeDatesAsUtc: this.encodeDatesAsUtc,
      legacyParsers: this.legacyParsers,
    })
  }
}

/** Creates an immutable `TypeRegistry` configured with a preset and optional overrides. */
export function createTypeRegistry(options: CreateTypeRegistryOptions = {}): TypeRegistry {
  const preset: TypePreset = options.preset ?? 'pg8'
  const utcTimestamps = options.utcTimestamps ?? preset === 'modern'

  const codecMap = new Map<number, TypeCodec>()
  for (const codec of buildBuiltinCodecs(preset, utcTimestamps)) {
    codecMap.set(codec.oid, codec)
  }

  if (options.parsers !== undefined) {
    for (const [oidKey, override] of Object.entries(options.parsers)) {
      const oid = Number.parseInt(oidKey, 10)
      const existing = codecMap.get(oid)
      if (typeof override === 'function') {
        codecMap.set(oid, { ...existing, oid, decodeText: override })
      } else {
        const updated: TypeCodec = { ...existing, oid }
        if (override.text !== undefined) {
          updated.decodeText = override.text
        }
        if (override.binary !== undefined) {
          updated.decodeBinary = override.binary
        }
        codecMap.set(oid, updated)
      }
    }
  }

  if (options.codecs !== undefined) {
    for (const codec of options.codecs) {
      const existing = codecMap.get(codec.oid)
      codecMap.set(codec.oid, { ...existing, ...codec })
    }
  }

  // Derive missing array codecs automatically from scalar codecs (preserving custom overrides)
  deriveArrayCodecs(codecMap)

  return new TypeRegistry(codecMap, {
    preset,
    utcTimestamps,
    encodeDatesAsUtc: options.encodeDatesAsUtc,
    legacyParsers: options.legacyParsers,
  })
}

/**
 * Adapts a `TypeRegistry` into the `pg-types`-compatible `LegacyTypeParsers` interface
 * (`getTypeParser(oid, format)`).
 */
export function wrapLegacyTypeParsers(registry: TypeRegistry): LegacyTypeParsers {
  return {
    getTypeParser(oid: number, format: LegacyFormat = 'text') {
      if (format === 'binary') {
        return (val: string | Uint8Array) =>
          registry.decodeBinary(oid, typeof val === 'string' ? Buffer.from(val) : val)
      }
      return (val: string | Uint8Array) =>
        registry.decodeText(oid, typeof val === 'string' ? val : Buffer.from(val).toString('utf8'))
    },
  }
}

/**
 * Resolves PostgreSQL Parse parameter OIDs consistently across queries, cursors,
 * and compat submittables: explicit OIDs win, otherwise send `[]` so PostgreSQL
 * infers every parameter type (matching `pg` v8 and avoiding wrong Date/extra-param coercion).
 */
export function resolveParamOids(
  _registry: TypeRegistry,
  _values: ReadonlyArray<unknown> | undefined,
  _preferredFormat: WireFormat,
  explicitTypes?: readonly number[]
): readonly number[] {
  return explicitTypes ? [...explicitTypes] : EMPTY_OIDS
}
