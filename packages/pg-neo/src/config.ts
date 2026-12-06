import { readFileSync } from 'node:fs'
import type { Duplex } from 'node:stream'
import {
  type ChannelBinding,
  type HostEndpoint,
  type LoadBalanceHosts,
  parse as parseConnectionString,
  type ResolvedSslConfig,
  resolveSslConfig,
  type SslMode,
  type SslNegotiation,
  type SslOption,
  type TargetSessionAttrs,
  validateChannelBinding,
  validateLoadBalanceHosts,
  validateSslMode,
  validateSslNegotiation,
  validateTargetSessionAttrs,
} from '@pg-neo/connection-string'
import {
  type CreateTypeRegistryOptions,
  createTypeRegistry,
  type LegacyTypeParsers,
  type TypePreset,
  TypeRegistry,
} from '@pg-neo/types'

export type PasswordProvider = string | (() => string | Promise<string>)

export type TypesOption = TypeRegistry | TypePreset | CreateTypeRegistryOptions | LegacyTypeParsers

export interface SocketFactoryEndpoint {
  host: string
  port: number
  isUnixSocket: boolean
}

export type SocketFactory = (endpoint: SocketFactoryEndpoint) => Duplex

export interface PrepareOption {
  max?: number | undefined
}

/** User-facing configuration accepted by `Connection` / `Client` / `Pool`. */
export interface ConnectionConfig {
  connectionString?: string | undefined
  host?: string | string[] | undefined
  port?: number | number[] | undefined
  hosts?: HostEndpoint[] | undefined
  database?: string | undefined
  user?: string | undefined
  password?: PasswordProvider | undefined
  ssl?: SslOption | undefined
  sslmode?: SslMode | undefined
  sslnegotiation?: SslNegotiation | undefined
  sslcert?: string | undefined
  sslkey?: string | undefined
  sslrootcert?: string | undefined
  sslpassword?: string | undefined
  channel_binding?: ChannelBinding | undefined
  target_session_attrs?: TargetSessionAttrs | undefined
  load_balance_hosts?: LoadBalanceHosts | undefined
  application_name?: string | undefined
  options?: string | undefined
  client_encoding?: string | undefined
  connectTimeoutMs?: number | undefined
  connectionTimeoutMillis?: number | undefined
  queryTimeoutMs?: number | undefined
  query_timeout?: number | undefined
  statementTimeoutMs?: number | undefined
  statement_timeout?: number | undefined
  idleInTransactionSessionTimeoutMs?: number | undefined
  idle_in_transaction_session_timeout?: number | undefined
  protocolVersion?: '3.0' | '3.2' | undefined
  types?: TypesOption | undefined
  binaryMode?: boolean | undefined
  prepare?: boolean | PrepareOption | undefined
  maxMessageSize?: number | undefined
  maxRows?: number | undefined
  maxResultBytes?: number | undefined
  maxQueueDepth?: number | undefined
  keepAlive?: boolean | undefined
  keepAliveInitialDelayMillis?: number | undefined
  socketFactory?: SocketFactory | undefined
}

export interface ResolvedHostEndpoint {
  host: string
  port: number
}

/** Resolved TLS options with file paths for `ca`/`cert`/`key` loaded as Buffers. */
export interface ResolvedConnectionSsl extends Omit<ResolvedSslConfig, 'ca' | 'cert' | 'key'> {
  ca?: string | Buffer | Array<string | Buffer> | undefined
  cert?: string | Buffer | Array<string | Buffer> | undefined
  key?: string | Buffer | Array<string | Buffer> | undefined
}

/** Fully normalized connection configuration used internally by `Connection` and `Transport`. */
export interface ResolvedConnectionConfig {
  endpoints: ResolvedHostEndpoint[]
  database: string
  user: string
  password: PasswordProvider | undefined
  ssl: ResolvedConnectionSsl | false
  sslnegotiation: SslNegotiation
  channel_binding: ChannelBinding
  target_session_attrs: TargetSessionAttrs
  load_balance_hosts: LoadBalanceHosts
  application_name: string | undefined
  options: string | undefined
  client_encoding: string | undefined
  connectTimeoutMs: number
  queryTimeoutMs: number | undefined
  statementTimeoutMs: number | undefined
  idleInTransactionSessionTimeoutMs: number | undefined
  protocolVersion: '3.0' | '3.2'
  typeRegistry: TypeRegistry
  binaryMode: boolean
  prepareEnabled: boolean
  prepareMax: number
  maxMessageSize: number
  maxRows: number | undefined
  maxResultBytes: number | undefined
  maxQueueDepth: number
  keepAlive: boolean
  keepAliveInitialDelayMillis: number
  socketFactory: SocketFactory | undefined
  params: Record<string, string>
}

function buildExplicitEndpoints(config: ConnectionConfig): ResolvedHostEndpoint[] | undefined {
  if (config.hosts && config.hosts.length > 0) {
    return config.hosts.map((ep) => ({
      host: ep.host,
      port: ep.port ?? 5432,
    }))
  }
  if (config.host !== undefined) {
    const hosts = Array.isArray(config.host) ? config.host : [config.host]
    const ports = Array.isArray(config.port)
      ? config.port
      : config.port !== undefined
        ? [config.port]
        : []
    return hosts.map((h, i) => ({
      host: h,
      port: ports[i] ?? ports[0] ?? 5432,
    }))
  }
  return undefined
}

function resolveTypeRegistry(types: TypesOption | undefined): TypeRegistry {
  if (types === undefined) {
    return createTypeRegistry()
  }
  if (types instanceof TypeRegistry) {
    return types
  }
  if (typeof types === 'string') {
    return createTypeRegistry({ preset: types })
  }
  if ('getTypeParser' in types && typeof types.getTypeParser === 'function') {
    return createTypeRegistry({ legacyParsers: types })
  }
  return createTypeRegistry(types as CreateTypeRegistryOptions)
}

function shuffleEndpoints<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = out[i]!
    out[i] = out[j]!
    out[j] = tmp
  }
  return out
}

function defaultEnvUser(): string {
  return process.env.PGUSER || process.env.USER || process.env.USERNAME || 'postgres'
}

type RawTlsMaterial = string | Buffer | ReadonlyArray<string | Buffer>

function isTlsMaterial(value: unknown): value is RawTlsMaterial {
  return (
    typeof value === 'string' ||
    Buffer.isBuffer(value) ||
    (Array.isArray(value) && value.every((v) => typeof v === 'string' || Buffer.isBuffer(v)))
  )
}

function resolvePemOrFile(
  value: RawTlsMaterial | undefined
): string | Buffer | Array<string | Buffer> | undefined {
  if (value === undefined || Buffer.isBuffer(value)) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      Buffer.isBuffer(item) ? item : item.includes('-----BEGIN') ? item : readFileSync(item)
    )
  }
  if (typeof value === 'string') {
    return value.includes('-----BEGIN') ? value : readFileSync(value)
  }
  return undefined
}

function resolveTlsMaterials(base: ResolvedSslConfig, rawSsl: unknown): ResolvedConnectionSsl {
  const sslObj =
    typeof rawSsl === 'object' && rawSsl !== null ? (rawSsl as Record<string, unknown>) : undefined
  const rawCa = base.ca ?? (isTlsMaterial(sslObj?.ca) ? sslObj.ca : undefined)
  const rawCert = base.cert ?? (isTlsMaterial(sslObj?.cert) ? sslObj.cert : undefined)
  const rawKey = base.key ?? (isTlsMaterial(sslObj?.key) ? sslObj.key : undefined)
  const rawPassword =
    base.password ?? (typeof sslObj?.passphrase === 'string' ? sslObj.passphrase : undefined)

  const out: ResolvedConnectionSsl = {
    mode: base.mode,
    rejectUnauthorized: base.rejectUnauthorized,
    verifyHostname: base.verifyHostname,
  }
  const ca = resolvePemOrFile(rawCa)
  const cert = resolvePemOrFile(rawCert)
  const key = resolvePemOrFile(rawKey)
  if (ca !== undefined) out.ca = ca
  if (cert !== undefined) out.cert = cert
  if (key !== undefined) out.key = key
  if (rawPassword !== undefined) out.password = rawPassword
  return out
}

/**
 * Resolves a string URI or `ConnectionConfig` object into a normalized
 * `ResolvedConnectionConfig`, applying `URI < explicit config` and `PG*` env fallbacks.
 */
export function resolveConnectionConfig(
  input: string | ConnectionConfig = {}
): ResolvedConnectionConfig {
  const config: ConnectionConfig = typeof input === 'string' ? { connectionString: input } : input

  const parsedUri = config.connectionString
    ? parseConnectionString(config.connectionString)
    : undefined

  const explicitEndpoints = buildExplicitEndpoints(config)
  let endpoints: ResolvedHostEndpoint[]
  if (explicitEndpoints && explicitEndpoints.length > 0) {
    endpoints = explicitEndpoints
  } else if (parsedUri && parsedUri.hosts.length > 0) {
    endpoints = parsedUri.hosts.map((ep) => ({
      host: ep.host,
      port: ep.port ?? 5432,
    }))
  } else {
    const envHost = process.env.PGHOST
    const envPort = process.env.PGPORT ? Number.parseInt(process.env.PGPORT, 10) : 5432
    const singlePort =
      typeof config.port === 'number'
        ? config.port
        : Array.isArray(config.port)
          ? (config.port[0] ?? envPort)
          : envPort
    endpoints = [
      {
        host: envHost || 'localhost',
        port: Number.isFinite(singlePort) ? singlePort : 5432,
      },
    ]
  }

  const user = config.user ?? parsedUri?.user ?? defaultEnvUser()
  const database = config.database ?? parsedUri?.database ?? process.env.PGDATABASE ?? user
  const password: PasswordProvider | undefined =
    config.password ?? parsedUri?.password ?? process.env.PGPASSWORD

  const envSslMode = process.env.PGSSLMODE ? validateSslMode(process.env.PGSSLMODE) : undefined
  const sslmode = config.sslmode ?? parsedUri?.sslmode ?? envSslMode

  const rawSsl = config.ssl ?? parsedUri?.ssl
  const rawSslRootCert = config.sslrootcert ?? parsedUri?.sslrootcert ?? process.env.PGSSLROOTCERT
  const rawSslCert = config.sslcert ?? parsedUri?.sslcert ?? process.env.PGSSLCERT
  const rawSslKey = config.sslkey ?? parsedUri?.sslkey ?? process.env.PGSSLKEY
  const rawSslPassword = config.sslpassword ?? parsedUri?.sslpassword ?? process.env.PGSSLPASSWORD

  const resolvedBaseSsl = resolveSslConfig({
    ...(rawSsl !== undefined ? { ssl: rawSsl } : {}),
    ...(sslmode !== undefined ? { sslmode } : {}),
    ...(rawSslRootCert !== undefined ? { sslrootcert: rawSslRootCert } : {}),
    ...(rawSslCert !== undefined ? { sslcert: rawSslCert } : {}),
    ...(rawSslKey !== undefined ? { sslkey: rawSslKey } : {}),
    ...(rawSslPassword !== undefined ? { sslpassword: rawSslPassword } : {}),
  })
  const ssl: ResolvedConnectionSsl | false =
    resolvedBaseSsl === false ? false : resolveTlsMaterials(resolvedBaseSsl, rawSsl)

  const envNegotiation = process.env.PGSSLNEGOTIATION
    ? validateSslNegotiation(process.env.PGSSLNEGOTIATION)
    : undefined
  const sslnegotiation =
    config.sslnegotiation ?? parsedUri?.sslnegotiation ?? envNegotiation ?? 'postgres'

  if (
    sslnegotiation === 'direct' &&
    (ssl === false || ssl.mode === 'allow' || ssl.mode === 'prefer')
  ) {
    throw new RangeError(
      `sslnegotiation="direct" requires sslmode "require", "verify-ca", or "verify-full" (got "${ssl === false ? 'disable' : ssl.mode}")`
    )
  }

  const envChannelBinding = process.env.PGCHANNELBINDING
    ? validateChannelBinding(process.env.PGCHANNELBINDING)
    : undefined
  const channel_binding =
    config.channel_binding ?? parsedUri?.channel_binding ?? envChannelBinding ?? 'prefer'

  const envTargetSessionAttrs = process.env.PGTARGETSESSIONATTRS
    ? validateTargetSessionAttrs(process.env.PGTARGETSESSIONATTRS)
    : undefined
  const target_session_attrs =
    config.target_session_attrs ?? parsedUri?.target_session_attrs ?? envTargetSessionAttrs ?? 'any'

  const envLoadBalance = process.env.PGLOADBALANCEHOSTS
    ? validateLoadBalanceHosts(process.env.PGLOADBALANCEHOSTS)
    : undefined
  const load_balance_hosts =
    config.load_balance_hosts ?? parsedUri?.load_balance_hosts ?? envLoadBalance ?? 'disable'

  if (load_balance_hosts === 'random' && endpoints.length > 1) {
    endpoints = shuffleEndpoints(endpoints)
  }

  const parsedEnvTimeout = process.env.PGCONNECT_TIMEOUT
    ? Number.parseInt(process.env.PGCONNECT_TIMEOUT, 10)
    : undefined
  const envConnectTimeoutSec =
    parsedEnvTimeout !== undefined && Number.isFinite(parsedEnvTimeout)
      ? parsedEnvTimeout * 1000
      : undefined
  const uriConnectTimeoutMs =
    parsedUri?.connect_timeout !== undefined ? parsedUri.connect_timeout * 1000 : undefined
  const connectTimeoutMs =
    config.connectTimeoutMs ??
    config.connectionTimeoutMillis ??
    uriConnectTimeoutMs ??
    envConnectTimeoutSec ??
    10_000

  let prepareEnabled = true
  let prepareMax = 256
  if (config.prepare === false) {
    prepareEnabled = false
    prepareMax = 0
  } else if (typeof config.prepare === 'object') {
    prepareMax = Math.max(1, config.prepare.max ?? 256)
  }

  const rawClientEncoding =
    config.client_encoding ?? parsedUri?.client_encoding ?? process.env.PGCLIENTENCODING ?? 'UTF8'
  const normEncoding = rawClientEncoding.trim().toUpperCase()
  if (normEncoding !== 'UTF8' && normEncoding !== 'UTF-8' && normEncoding !== 'UNICODE') {
    throw new RangeError(
      `Unsupported client_encoding "${rawClientEncoding}": pg-neo only supports UTF8`
    )
  }

  return {
    endpoints,
    database,
    user,
    password,
    ssl,
    sslnegotiation,
    channel_binding,
    target_session_attrs,
    load_balance_hosts,
    application_name:
      config.application_name ?? parsedUri?.application_name ?? process.env.PGAPPNAME,
    options: config.options ?? parsedUri?.options ?? process.env.PGOPTIONS,
    client_encoding: rawClientEncoding,
    connectTimeoutMs,
    queryTimeoutMs: config.queryTimeoutMs ?? config.query_timeout,
    statementTimeoutMs: config.statementTimeoutMs ?? config.statement_timeout,
    idleInTransactionSessionTimeoutMs:
      config.idleInTransactionSessionTimeoutMs ?? config.idle_in_transaction_session_timeout,
    protocolVersion: config.protocolVersion ?? '3.0',
    typeRegistry: resolveTypeRegistry(config.types),
    binaryMode: config.binaryMode ?? false,
    prepareEnabled,
    prepareMax,
    maxMessageSize: config.maxMessageSize ?? 64 * 1024 * 1024,
    maxRows: config.maxRows,
    maxResultBytes: config.maxResultBytes,
    maxQueueDepth: config.maxQueueDepth ?? 1024,
    keepAlive: config.keepAlive ?? true,
    keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis ?? 10_000,
    socketFactory: config.socketFactory,
    params: parsedUri?.params ? { ...parsedUri.params } : {},
  }
}
