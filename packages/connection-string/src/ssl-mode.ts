import type {
  ChannelBinding,
  LoadBalanceHosts,
  ParsedConnectionString,
  ResolvedSslConfig,
  SslMode,
  SslNegotiation,
  TargetSessionAttrs,
} from './types.js'

const VALID_SSL_MODES = new Set<SslMode>([
  'disable',
  'allow',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
])

const VALID_SSL_NEGOTIATION = new Set<SslNegotiation>(['postgres', 'direct'])

const VALID_CHANNEL_BINDING = new Set<ChannelBinding>(['disable', 'prefer', 'require'])

const VALID_TARGET_SESSION_ATTRS = new Set<TargetSessionAttrs>([
  'any',
  'read-write',
  'read-only',
  'primary',
  'standby',
  'prefer-standby',
])

const VALID_LOAD_BALANCE_HOSTS = new Set<LoadBalanceHosts>(['disable', 'random'])

function assertEnum<T extends string>(name: string, value: string, allowed: Set<T>): T {
  if (!allowed.has(value as T)) {
    throw new RangeError(
      `Invalid ${name} value "${value}". Expected one of: ${Array.from(allowed).join(', ')}`
    )
  }
  return value as T
}

export function validateSslMode(value: string): SslMode {
  return assertEnum('sslmode', value, VALID_SSL_MODES)
}

export function validateSslNegotiation(value: string): SslNegotiation {
  return assertEnum('sslnegotiation', value, VALID_SSL_NEGOTIATION)
}

export function validateChannelBinding(value: string): ChannelBinding {
  return assertEnum('channel_binding', value, VALID_CHANNEL_BINDING)
}

export function validateTargetSessionAttrs(value: string): TargetSessionAttrs {
  return assertEnum('target_session_attrs', value, VALID_TARGET_SESSION_ATTRS)
}

export function validateLoadBalanceHosts(value: string): LoadBalanceHosts {
  return assertEnum('load_balance_hosts', value, VALID_LOAD_BALANCE_HOSTS)
}

function attachTlsMaterials(
  base: ResolvedSslConfig,
  parsed: Pick<ParsedConnectionString, 'sslrootcert' | 'sslcert' | 'sslkey' | 'sslpassword'>
): ResolvedSslConfig {
  const config: ResolvedSslConfig = { ...base }
  if (parsed.sslrootcert !== undefined) {
    config.ca = parsed.sslrootcert
  }
  if (parsed.sslcert !== undefined) {
    config.cert = parsed.sslcert
  }
  if (parsed.sslkey !== undefined) {
    config.key = parsed.sslkey
  }
  if (parsed.sslpassword !== undefined) {
    config.password = parsed.sslpassword
  }
  return config
}

/**
 * Resolves libpq SSL settings cleanly without legacy aliases or warnings.
 */
export function resolveSslConfig(
  parsed: Pick<
    ParsedConnectionString,
    'ssl' | 'sslmode' | 'sslrootcert' | 'sslcert' | 'sslkey' | 'sslpassword'
  >
): ResolvedSslConfig | false {
  const mode = parsed.sslmode
  if (mode === 'disable') {
    return false
  }
  if (mode === 'allow' || mode === 'prefer') {
    return attachTlsMaterials(
      {
        mode,
        rejectUnauthorized: false,
        verifyHostname: false,
      },
      parsed
    )
  }
  if (mode === 'require') {
    return attachTlsMaterials(
      {
        mode: 'require',
        rejectUnauthorized: Boolean(parsed.sslrootcert),
        verifyHostname: false,
      },
      parsed
    )
  }
  if (mode === 'verify-ca') {
    return attachTlsMaterials(
      {
        mode: 'verify-ca',
        rejectUnauthorized: true,
        verifyHostname: false,
      },
      parsed
    )
  }
  if (mode === 'verify-full') {
    return attachTlsMaterials(
      {
        mode: 'verify-full',
        rejectUnauthorized: true,
        verifyHostname: true,
      },
      parsed
    )
  }

  if (parsed.ssl === false || parsed.ssl === undefined) {
    return false
  }

  if (typeof parsed.ssl === 'object' && parsed.ssl !== null) {
    const rejectUnauthorized = parsed.ssl.rejectUnauthorized !== false
    return attachTlsMaterials(
      {
        mode: rejectUnauthorized ? 'verify-full' : 'require',
        rejectUnauthorized,
        verifyHostname: rejectUnauthorized,
      },
      parsed
    )
  }

  return attachTlsMaterials(
    {
      mode: 'verify-full',
      rejectUnauthorized: true,
      verifyHostname: true,
    },
    parsed
  )
}
