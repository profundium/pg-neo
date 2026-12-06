import type { FieldDescription } from '@pg-neo/protocol'
import type { TypeRegistry } from '@pg-neo/types'
import type { ConnectionConfig, PoolConfig as PgNextPoolConfig } from 'pg-neo'
import type { ClientConfig } from './client.js'
import { defaults } from './defaults.js'
import type { PoolConfig } from './pool.js'
import type { Submittable } from './submittable.js'
import { type CustomTypesConfig, TypeOverrides } from './types.js'

/** Copies both enumerable and non-enumerable own properties (e.g. Knex's non-enumerable `password`). */
export function copyOwnProps<T extends object>(input?: T): T {
  if (!input) {
    return {} as T
  }
  return Object.defineProperties({}, Object.getOwnPropertyDescriptors(input)) as T
}

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

export function captureCallerStack<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((err: unknown) => {
    if (err instanceof Error && typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(err)
    }
    throw err
  })
}

/** Returns the promise when no callback is given; otherwise settles the callback and returns `undefined`. */
export function toCallbackOrPromise<T>(
  promise: Promise<T>,
  callback: ((err: Error | null, value: T) => void) | undefined
): Promise<T> | undefined {
  if (callback === undefined) {
    return promise
  }
  promise.then(
    (value) => callback(null, value),
    (err: unknown) => callback(toError(err), undefined as unknown as T)
  )
  return undefined
}

/** Returns `types` as a `TypeOverrides`, wrapping a `CustomTypesConfig`; any other value yields `undefined`. */
export function normalizeTypeOverrides(types: unknown): TypeOverrides | undefined {
  if (types instanceof TypeOverrides) {
    return types
  }
  if (typeof types === 'object' && types !== null && 'getTypeParser' in types) {
    return new TypeOverrides(types as CustomTypesConfig)
  }
  return undefined
}

export function isSubmittable(value: unknown): value is Submittable {
  return (
    typeof value === 'object' &&
    value !== null &&
    'submit' in value &&
    typeof (value as { submit?: unknown }).submit === 'function'
  )
}

type CompatConfig = ClientConfig & PoolConfig

/** Fills `pg` v8 defaults into a copy of `input`; the copy keeps non-enumerable properties. */
export function applyCompatDefaults(
  input: string | ClientConfig | undefined,
  target: 'connection'
): ConnectionConfig
export function applyCompatDefaults(input: PoolConfig | undefined, target: 'pool'): PgNextPoolConfig
export function applyCompatDefaults(
  input: string | ClientConfig | PoolConfig | undefined,
  target: 'connection' | 'pool'
): ConnectionConfig | PgNextPoolConfig {
  const cfg = (
    typeof input === 'string' ? { connectionString: input } : copyOwnProps(input)
  ) as CompatConfig

  if (cfg.connectionString === undefined) {
    applyEndpointDefaults(cfg)
  }
  if (target === 'connection') {
    applyClientDefaults(cfg)
  } else {
    applyPoolDefaults(cfg)
  }
  applyConnectionTimeoutDefault(cfg)
  applyBinaryModeDefault(cfg)

  return target === 'pool' ? (cfg as PgNextPoolConfig) : (cfg as ConnectionConfig)
}

function applyEndpointDefaults(cfg: CompatConfig): void {
  if (cfg.host === undefined && cfg.hosts === undefined) {
    cfg.host = defaults.host
  }
  if (cfg.port === undefined && cfg.hosts === undefined) {
    cfg.port = defaults.port
  }
  if (cfg.database === undefined && defaults.database !== undefined) {
    cfg.database = defaults.database
  }
  if (cfg.user === undefined && defaults.user !== undefined) {
    cfg.user = defaults.user
  }
  if (cfg.password === undefined && defaults.password !== undefined) {
    cfg.password = defaults.password
  }
  if (cfg.ssl === undefined && defaults.ssl !== false) {
    cfg.ssl = defaults.ssl
  }
}

function applyClientDefaults(cfg: CompatConfig): void {
  if (cfg.application_name === undefined) {
    cfg.application_name = defaults.application_name ?? defaults.fallback_application_name
  }
  if (cfg.client_encoding === undefined && defaults.client_encoding !== '') {
    cfg.client_encoding = defaults.client_encoding
  }
  if (
    cfg.statement_timeout === undefined &&
    cfg.statementTimeoutMs === undefined &&
    typeof defaults.statement_timeout === 'number'
  ) {
    cfg.statement_timeout = defaults.statement_timeout
  }
  if (
    cfg.idle_in_transaction_session_timeout === undefined &&
    cfg.idleInTransactionSessionTimeoutMs === undefined &&
    typeof defaults.idle_in_transaction_session_timeout === 'number'
  ) {
    cfg.idle_in_transaction_session_timeout = defaults.idle_in_transaction_session_timeout
  }
  if (
    cfg.query_timeout === undefined &&
    cfg.queryTimeoutMs === undefined &&
    typeof defaults.query_timeout === 'number'
  ) {
    cfg.query_timeout = defaults.query_timeout
  }
}

/** Reads `connectionTimeoutMillis` before its default is applied, so `acquireTimeoutMs` keeps the caller's value. */
function applyPoolDefaults(cfg: CompatConfig): void {
  if (cfg.max === undefined) {
    cfg.max = defaults.poolSize
  }
  if (cfg.idleTimeoutMs === undefined) {
    cfg.idleTimeoutMs = cfg.idleTimeoutMillis ?? defaults.poolIdleTimeout
  }
  if (cfg.acquireTimeoutMs === undefined) {
    if (cfg.connectionTimeoutMillis !== undefined) {
      cfg.acquireTimeoutMs = cfg.connectionTimeoutMillis
    } else if (defaults.connectionTimeoutMillis > 0) {
      cfg.acquireTimeoutMs = defaults.connectionTimeoutMillis
    } else {
      cfg.acquireTimeoutMs = 0
    }
  }
}

function applyConnectionTimeoutDefault(cfg: CompatConfig): void {
  if (cfg.connectionTimeoutMillis === undefined && defaults.connectionTimeoutMillis > 0) {
    cfg.connectionTimeoutMillis = defaults.connectionTimeoutMillis
  }
}

function applyBinaryModeDefault(cfg: CompatConfig): void {
  if (cfg.binaryMode !== undefined) {
    return
  }
  if (cfg.binary !== undefined) {
    cfg.binaryMode = cfg.binary
  } else if (defaults.binary) {
    cfg.binaryMode = true
  }
}

interface CompatRowInput {
  fields: readonly FieldDescription[]
  rawFields: readonly (string | Buffer | null | undefined)[]
  registry: TypeRegistry
  rowMode: 'array' | undefined
}

/** Decodes one wire row into a `pg` v8 row object, or into an array when `rowMode` is `'array'`. */
export function decodeCompatRow<R>({ fields, rawFields, registry, rowMode }: CompatRowInput): R {
  const len = Math.min(rawFields.length, fields.length)
  if (rowMode === 'array') {
    const row = new Array<unknown>(len)
    for (let i = 0; i < len; i++) {
      row[i] = decodeCompatValue(rawFields[i] ?? null, fields[i]!.dataTypeID, registry)
    }
    return row as R
  }
  const row: Record<string, unknown> = {}
  for (let i = 0; i < len; i++) {
    const field = fields[i]!
    row[field.name] = decodeCompatValue(rawFields[i] ?? null, field.dataTypeID, registry)
  }
  return row as R
}

function decodeCompatValue(
  raw: string | Buffer | null,
  oid: number,
  registry: TypeRegistry
): unknown {
  if (raw === null) {
    return null
  }
  if (typeof raw === 'string') {
    return registry.decodeText(oid, raw)
  }
  return registry.hasBinaryCodec(oid) ? registry.decodeBinary(oid, raw) : raw
}
