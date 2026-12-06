export type SslMode = 'disable' | 'allow' | 'prefer' | 'require' | 'verify-ca' | 'verify-full'

export type SslNegotiation = 'postgres' | 'direct'

export type ChannelBinding = 'disable' | 'prefer' | 'require'

export type TargetSessionAttrs =
  | 'any'
  | 'read-write'
  | 'read-only'
  | 'primary'
  | 'standby'
  | 'prefer-standby'

export type LoadBalanceHosts = 'disable' | 'random'

export interface HostEndpoint {
  host: string
  port?: number
}

export interface ResolvedSslConfig {
  mode: Exclude<SslMode, 'disable'>
  rejectUnauthorized: boolean
  verifyHostname: boolean
  ca?: string
  cert?: string
  key?: string
  password?: string
}

export type SslOption = boolean | ResolvedSslConfig | Record<string, unknown>

export interface ParseOptions {
  /**
   * Preserved as an explicit option flag; strict libpq semantics are enabled by default.
   */
  useLibpqCompat?: boolean
}

export interface ParsedConnectionString {
  host?: string | string[]
  port?: number | number[]
  hosts: HostEndpoint[]
  database?: string
  user?: string
  password?: string
  ssl?: SslOption
  sslmode?: SslMode
  sslnegotiation?: SslNegotiation
  sslcert?: string
  sslkey?: string
  sslrootcert?: string
  sslpassword?: string
  channel_binding?: ChannelBinding
  target_session_attrs?: TargetSessionAttrs
  load_balance_hosts?: LoadBalanceHosts
  application_name?: string
  connect_timeout?: number
  options?: string
  client_encoding?: string
  params: Record<string, string>
}
