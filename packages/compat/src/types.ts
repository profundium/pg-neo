import {
  createTypeRegistry,
  decodeTextArray,
  type LegacyTypeParsers,
  OID,
  TypeRegistry,
} from '@pg-neo/types'
import { PostgresInterval, parsePostgresInterval } from './interval.js'

export { PostgresInterval, parsePostgresInterval }

export type TypeFormat = 'text' | 'binary'
// biome-ignore lint/suspicious/noExplicitAny: pg-types allows polymorphic parser callbacks
export type TypeParser<T = any, V = any> = (value: V) => T

export interface CustomTypesConfig {
  getTypeParser(oid: number, format?: TypeFormat): TypeParser | undefined
}

export const builtins = OID

export const arrayParser = {
  create(source: string, transform?: (value: string) => unknown) {
    return {
      parse: (): unknown[] => decodeTextArray(source, transform ?? ((raw) => raw)),
    }
  },
  parse(source: string, transform?: (value: string) => unknown): unknown[] {
    return decodeTextArray(source, transform ?? ((raw) => raw))
  },
}

let parseInputDatesAsUtcGetter: () => boolean = () => false

/** @internal Connects `defaults.parseInputDatesAsUTC` without introducing a module init cycle. */
export function registerParseInputDatesAsUtcGetter(getter: () => boolean): void {
  parseInputDatesAsUtcGetter = getter
}

function parsePointText(raw: string): { x: number; y: number } | null {
  if (!raw.startsWith('(') || !raw.endsWith(')')) {
    return null
  }
  const inner = raw.slice(1, -1)
  const comma = inner.indexOf(',')
  if (comma === -1) {
    return null
  }
  return {
    x: Number.parseFloat(inner.slice(0, comma)),
    y: Number.parseFloat(inner.slice(comma + 1)),
  }
}

function parseCircleText(raw: string): { x: number; y: number; radius: number } | null {
  if (!raw.startsWith('<(') || !raw.endsWith('>')) {
    return null
  }
  const closeParen = raw.indexOf('),', 2)
  if (closeParen === -1) {
    return null
  }
  const pointPart = raw.slice(2, closeParen)
  const comma = pointPart.indexOf(',')
  if (comma === -1) {
    return null
  }
  return {
    x: Number.parseFloat(pointPart.slice(0, comma)),
    y: Number.parseFloat(pointPart.slice(comma + 1)),
    radius: Number.parseFloat(raw.slice(closeParen + 2, -1)),
  }
}

const COMPAT_OID = {
  POINT: 600,
  POINT_ARRAY: 1017,
  CIRCLE: 718,
  CIRCLE_ARRAY: 719,
} as const

const globalTextParsers = new Map<number, TypeParser>()
const globalBinaryParsers = new Map<number, TypeParser>()
const compatDefaultParsers = {
  [OID.INTERVAL]: parsePostgresInterval,
  [OID.INTERVAL_ARRAY]: (raw: string) => decodeTextArray(raw, parsePostgresInterval),
  [COMPAT_OID.POINT]: parsePointText,
  [COMPAT_OID.POINT_ARRAY]: (raw: string) => decodeTextArray(raw, parsePointText),
  [COMPAT_OID.CIRCLE]: parseCircleText,
  [COMPAT_OID.CIRCLE_ARRAY]: (raw: string) => decodeTextArray(raw, parseCircleText),
  [OID.NUMERIC_ARRAY]: (raw: string) => decodeTextArray(raw, (v) => Number.parseFloat(v)),
}
const basePg8Registry = createTypeRegistry({
  preset: 'pg8',
  parsers: compatDefaultParsers,
  encodeDatesAsUtc: () => parseInputDatesAsUtcGetter(),
})
const identityParser: TypeParser = (value: unknown) => value

export const types = {
  builtins,
  arrayParser,

  getTypeParser(oid: number, format: TypeFormat = 'text'): TypeParser {
    if (format === 'binary') {
      const custom = globalBinaryParsers.get(oid)
      if (custom !== undefined) {
        return custom
      }
      if (basePg8Registry.hasBinaryCodec(oid)) {
        return (val: Uint8Array | string) =>
          basePg8Registry.decodeBinary(oid, typeof val === 'string' ? Buffer.from(val) : val)
      }
      return identityParser
    }

    const custom = globalTextParsers.get(oid)
    if (custom !== undefined) {
      return custom
    }
    if (basePg8Registry.getCodec(oid)?.decodeText !== undefined) {
      return (val: string) => basePg8Registry.decodeText(oid, val)
    }
    return identityParser
  },

  setTypeParser(oid: number, formatOrFn: TypeFormat | TypeParser, parseFn?: TypeParser): void {
    if (typeof formatOrFn === 'function') {
      globalTextParsers.set(oid, formatOrFn)
      return
    }
    if (parseFn === undefined) {
      throw new TypeError('setTypeParser requires a parser function')
    }
    if (formatOrFn === 'binary') {
      globalBinaryParsers.set(oid, parseFn)
    } else {
      globalTextParsers.set(oid, parseFn)
    }
  },
}

/** Per-client or per-query `pg` v8 compatible type parser overrides. */
export class TypeOverrides implements CustomTypesConfig {
  private readonly textParsers = new Map<number, TypeParser>()
  private readonly binaryParsers = new Map<number, TypeParser>()
  private readonly userTypes: CustomTypesConfig | undefined

  constructor(userTypes?: CustomTypesConfig) {
    this.userTypes = userTypes
  }

  setTypeParser(oid: number, formatOrFn: TypeFormat | TypeParser, parseFn?: TypeParser): void {
    if (typeof formatOrFn === 'function') {
      this.textParsers.set(oid, formatOrFn)
      return
    }
    if (parseFn === undefined) {
      throw new TypeError('setTypeParser requires a parser function')
    }
    if (formatOrFn === 'binary') {
      this.binaryParsers.set(oid, parseFn)
    } else {
      this.textParsers.set(oid, parseFn)
    }
  }

  getTypeParser(oid: number, format: TypeFormat = 'text'): TypeParser {
    const map = format === 'binary' ? this.binaryParsers : this.textParsers
    const own = map.get(oid)
    if (own !== undefined) {
      return own
    }
    if (this.userTypes !== undefined) {
      const delegated = this.userTypes.getTypeParser(oid, format)
      if (delegated !== undefined) {
        return delegated
      }
    }
    return types.getTypeParser(oid, format)
  }

  /** @internal Returns only explicit overrides (never built-in fallbacks) so binary codec detection stays accurate. */
  getOverrideParser(oid: number, format: TypeFormat = 'text'): TypeParser | undefined {
    const map = format === 'binary' ? this.binaryParsers : this.textParsers
    const own = map.get(oid)
    if (own !== undefined) {
      return own
    }
    if (this.userTypes instanceof TypeOverrides) {
      return this.userTypes.getOverrideParser(oid, format)
    }
    if (this.userTypes !== undefined && format === 'text') {
      return this.userTypes.getTypeParser(oid, 'text')
    }
    return format === 'binary' ? globalBinaryParsers.get(oid) : globalTextParsers.get(oid)
  }
}

/** Builds a `TypeRegistry` honoring `pg-types` global/instance overrides while keeping built-in binary codecs intact. */
export function buildCompatTypeRegistry(
  overrides?: CustomTypesConfig | TypeOverrides | TypeRegistry
): TypeRegistry {
  if (overrides instanceof TypeRegistry) {
    return overrides
  }

  if (overrides === undefined && globalTextParsers.size === 0 && globalBinaryParsers.size === 0) {
    return basePg8Registry
  }

  // The registry reads overrides and global parsers live, so one per overrides object stays correct
  // and keeps its decoder caches across queries instead of rebuilding every codec per query
  const key = overrides ?? GLOBAL_PARSERS_KEY
  let registry = compatRegistries.get(key)
  if (registry === undefined) {
    registry = createCompatTypeRegistry(overrides)
    compatRegistries.set(key, registry)
  }
  return registry
}

const GLOBAL_PARSERS_KEY = {}
const compatRegistries = new WeakMap<object, TypeRegistry>()

function createCompatTypeRegistry(
  overrides: CustomTypesConfig | TypeOverrides | undefined
): TypeRegistry {
  const legacyParsers: LegacyTypeParsers = {
    getTypeParser(oid, format = 'text') {
      if (overrides instanceof TypeOverrides) {
        return overrides.getOverrideParser(oid, format)
      }
      if (overrides !== undefined && format === 'text') {
        return overrides.getTypeParser(oid, 'text')
      }
      return format === 'binary' ? globalBinaryParsers.get(oid) : globalTextParsers.get(oid)
    },
  }

  return createTypeRegistry({
    preset: 'pg8',
    parsers: compatDefaultParsers,
    encodeDatesAsUtc: () => parseInputDatesAsUtcGetter(),
    legacyParsers,
  })
}

/** @internal Clears all global `types.setTypeParser` registrations (useful in test suites). */
export function resetGlobalTypeParsers(): void {
  globalTextParsers.clear()
  globalBinaryParsers.clear()
}

export default types
