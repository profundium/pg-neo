/** PostgreSQL wire format: `0` = text, `1` = binary. */
export type WireFormat = 0 | 1

/** Decodes a PostgreSQL text-format field string into a JS value. */
export type TextDecoderFn<T = unknown> = (value: string) => T

/** Decodes a PostgreSQL binary-format field slice into a JS value. */
export type BinaryDecoderFn<T = unknown> = (bytes: Uint8Array) => T

/** Combined decoder alias (text or binary depending on codec slot). */
export type DecoderFn<T = unknown> = TextDecoderFn<T> | BinaryDecoderFn<T>

/** Context passed to parameter encoders. */
export interface EncodeContext {
  preferredFormat: WireFormat
  paramTypeOid?: number | undefined
  utcTimestamps?: boolean | undefined
}

/** Encoded wire representation of a bound parameter. */
export interface EncodedParameter {
  oid: number
  format: WireFormat
  value: Uint8Array | null
}

/** Encodes a JS value into wire bytes according to EncodeContext. */
export type EncoderFn<T = unknown> = (value: T, ctx: EncodeContext) => EncodedParameter

/** Full codec definition for a PostgreSQL OID. */
export interface TypeCodec<T = unknown> {
  oid: number
  decodeText?: TextDecoderFn<T> | undefined
  decodeBinary?: BinaryDecoderFn<T> | undefined
  encode?: EncoderFn<T> | undefined
}

/** Built-in type preset names. */
export type TypePreset = 'pg8' | 'modern'

/** Legacy `pg-types` parser format discriminator. */
export type LegacyFormat = 'text' | 'binary'

/** Compatible interface for `pg` v8 custom `types` (`pg-types`) objects. */
export interface LegacyTypeParsers {
  getTypeParser(oid: number, format?: 'text'): TextDecoderFn | undefined
  getTypeParser(oid: number, format: 'binary'): ((value: Buffer) => unknown) | undefined
  getTypeParser(oid: number, format?: LegacyFormat): ((value: never) => unknown) | undefined
}

/** Per-OID parser override descriptor accepted by `createTypeRegistry`. */
export type TypeParserOverride =
  | TextDecoderFn
  | {
      text?: TextDecoderFn | undefined
      binary?: BinaryDecoderFn | undefined
    }

/** Options for `createTypeRegistry`. */
export interface CreateTypeRegistryOptions {
  preset?: TypePreset | undefined
  utcTimestamps?: boolean | undefined
  /** Overrides `Date` parameter encoding UTC vs local independently of result decoding (e.g. `pg.defaults.parseInputDatesAsUTC`). */
  encodeDatesAsUtc?: boolean | (() => boolean) | undefined
  codecs?: ReadonlyArray<TypeCodec> | undefined
  parsers?: Readonly<Record<number, TypeParserOverride>> | undefined
  legacyParsers?: LegacyTypeParsers | undefined
}
