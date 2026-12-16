import {
  resolveSslConfig,
  validateChannelBinding,
  validateLoadBalanceHosts,
  validateSslMode,
  validateSslNegotiation,
  validateTargetSessionAttrs,
} from './ssl-mode.js'
import type { HostEndpoint, ParsedConnectionString, ParseOptions } from './types.js'

const DEFAULT_PG_PORT = 5432
const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function safeDecodeKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey)
  } catch {
    return rawKey
  }
}

function redactConnectionString(input: string): string {
  let result = input

  // 1. URI authority userinfo password (matches splitConnectionUri: '/' or '?' ends authority)
  const schemeSep = result.indexOf('//')
  if (schemeSep !== -1) {
    const authStart = schemeSep + 2
    let authEnd = result.length
    for (const delim of ['/', '?']) {
      const idx = result.indexOf(delim, authStart)
      if (idx !== -1 && idx < authEnd) {
        authEnd = idx
      }
    }
    if (authEnd > authStart) {
      const atIdx = result.lastIndexOf('@', authEnd - 1)
      if (atIdx >= authStart) {
        const colonIdx = result.indexOf(':', authStart)
        if (colonIdx !== -1 && colonIdx < atIdx) {
          result = `${result.slice(0, colonIdx + 1)}***${result.slice(atIdx)}`
        }
      }
    }

    // 2. URI query string password / sslpassword (supports percent-encoded keys and '#' in values)
    const queryIdx = result.indexOf('?', authStart)
    if (queryIdx !== -1) {
      const prefix = result.slice(0, queryIdx + 1)
      const query = result.slice(queryIdx + 1)
      const redactedQuery = query
        .split('&')
        .map((part) => {
          const eqIdx = part.indexOf('=')
          if (eqIdx === -1) return part
          const rawKey = part.slice(0, eqIdx)
          const lowerKey = safeDecodeKey(rawKey).toLowerCase()
          if (lowerKey === 'password' || lowerKey === 'sslpassword') {
            return `${rawKey}=***`
          }
          return part
        })
        .join('&')
      result = `${prefix}${redactedQuery}`
    }
  }

  // 3. libpq key=value password / sslpassword (bare with escaped spaces/newlines, single/double-quoted, or unclosed quote)
  result = result.replace(
    /(^|\s)((?:ssl)?password\s*=\s*)(?:'(?:\\.|''|[^'\\])*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|(?:\\[\s\S]|[^\s])*)/gi,
    '$1$2***'
  )

  return result
}

function decodeComponent(value: string, contextInput: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new URIError(
      `Malformed percent-encoding in connection string: ${redactConnectionString(contextInput)}`
    )
  }
}

function parsePortNumber(raw: string, contextInput: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(
      `Invalid port "${raw}" in connection string: ${redactConnectionString(contextInput)}`
    )
  }
  const port = Number(raw)
  if (port < 1 || port > 65535) {
    throw new RangeError(
      `Port out of range (1..65535): "${raw}" in ${redactConnectionString(contextInput)}`
    )
  }
  return port
}

function parseAuthorityHostAndPort(
  rawHost: string,
  rawPort: string | undefined,
  input: string
): HostEndpoint {
  if (rawPort === undefined || rawPort === '') {
    return { host: rawHost }
  }
  return { host: rawHost, port: parsePortNumber(rawPort, input) }
}

function parseSingleAuthoritySegment(segment: string, contextInput: string): HostEndpoint {
  if (segment === '') {
    throw new Error(
      `Empty host entry in connection string: ${redactConnectionString(contextInput)}`
    )
  }

  if (segment.startsWith('[')) {
    const closeIdx = segment.indexOf(']')
    if (closeIdx === -1) {
      throw new Error(
        `Unclosed IPv6 host bracket in connection string: ${redactConnectionString(contextInput)}`
      )
    }
    const host = decodeComponent(segment.slice(1, closeIdx), contextInput)
    if (host === '') {
      throw new Error(
        `Empty IPv6 host in connection string: ${redactConnectionString(contextInput)}`
      )
    }
    const remainder = segment.slice(closeIdx + 1)
    if (remainder === '') {
      return parseAuthorityHostAndPort(host, undefined, contextInput)
    }
    if (!remainder.startsWith(':')) {
      throw new Error(
        `Invalid suffix after IPv6 host in connection string: ${redactConnectionString(contextInput)}`
      )
    }
    return parseAuthorityHostAndPort(host, remainder.slice(1), contextInput)
  }

  const colonIdx = segment.lastIndexOf(':')
  if (colonIdx === -1) {
    return { host: decodeComponent(segment, contextInput) }
  }

  const host = decodeComponent(segment.slice(0, colonIdx), contextInput)
  if (host === '') {
    throw new Error(
      `Empty host entry in connection string: ${redactConnectionString(contextInput)}`
    )
  }
  return parseAuthorityHostAndPort(host, segment.slice(colonIdx + 1), contextInput)
}

/**
 * Parses a comma-separated PostgreSQL authority/endpoint list (host[:port],...).
 */
export function parseEndpoints(authority: string): HostEndpoint[] {
  if (authority === '') {
    return []
  }
  const segments = authority.split(',')
  return segments.map((segment) => parseSingleAuthoritySegment(segment, authority))
}

function parseQueryHosts(rawHostParam: string, contextInput: string): HostEndpoint[] {
  if (rawHostParam === '') {
    throw new Error(
      `Empty host query parameter in connection string: ${redactConnectionString(contextInput)}`
    )
  }
  return rawHostParam.split(',').map((raw) => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      throw new Error(
        `Empty host entry in query parameter: ${redactConnectionString(contextInput)}`
      )
    }
    const unwrapped =
      trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length > 2
        ? trimmed.slice(1, -1)
        : trimmed
    return { host: unwrapped }
  })
}

function parseQueryPorts(rawPortParam: string, contextInput: string): Array<number | undefined> {
  if (rawPortParam === '') {
    return []
  }
  return rawPortParam.split(',').map((raw) => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      return undefined
    }
    return parsePortNumber(trimmed, contextInput)
  })
}

function parseSslQueryParam(value: string): boolean | { rejectUnauthorized: false } {
  const normalized = value.toLowerCase()
  if (normalized === 'true' || normalized === '1') {
    return true
  }
  if (normalized === 'false' || normalized === '0') {
    return false
  }
  if (normalized === 'no-verify') {
    return { rejectUnauthorized: false }
  }
  throw new RangeError(`Invalid ssl value "${value}". Expected true, false, 1, 0, or no-verify`)
}

function parseUnixSocketShortcut(input: string): ParsedConnectionString {
  const spaceIdx = input.indexOf(' ')
  const params = Object.create(null) as Record<string, string>
  if (spaceIdx === -1) {
    return {
      host: input,
      hosts: [{ host: input }],
      params,
    }
  }
  const host = input.slice(0, spaceIdx)
  const database = input.slice(spaceIdx + 1).trim()
  const result: ParsedConnectionString = {
    host,
    hosts: [{ host }],
    params,
  }
  if (database !== '') {
    result.database = database
  }
  return result
}

function splitConnectionUri(input: string): {
  rawUserInfo?: string
  rawAuthority: string
  rawPath?: string
  rawQuery?: string
} {
  const schemeMatch = /^(postgres|postgresql):\/\//i.exec(input)
  if (!schemeMatch) {
    throw new Error(`Invalid PostgreSQL connection URI: ${redactConnectionString(input)}`)
  }
  const rest = input.slice(schemeMatch[0].length)

  const slashIdx = rest.indexOf('/')
  const queryIdx = rest.indexOf('?')
  let authorityEnd = rest.length
  if (slashIdx !== -1 && queryIdx !== -1) {
    authorityEnd = Math.min(slashIdx, queryIdx)
  } else if (slashIdx !== -1) {
    authorityEnd = slashIdx
  } else if (queryIdx !== -1) {
    authorityEnd = queryIdx
  }

  const beforePathOrQuery = rest.slice(0, authorityEnd)
  const atIdx = beforePathOrQuery.lastIndexOf('@')
  const rawUserInfo = atIdx === -1 ? undefined : beforePathOrQuery.slice(0, atIdx)
  const rawAuthority = atIdx === -1 ? beforePathOrQuery : beforePathOrQuery.slice(atIdx + 1)

  const tail = rest.slice(authorityEnd)
  let rawPath: string | undefined
  let rawQuery: string | undefined

  if (tail.startsWith('/')) {
    const tailQueryIdx = tail.indexOf('?')
    if (tailQueryIdx === -1) {
      rawPath = tail.slice(1)
    } else {
      rawPath = tail.slice(1, tailQueryIdx)
      rawQuery = tail.slice(tailQueryIdx + 1)
    }
  } else if (tail.startsWith('?')) {
    rawQuery = tail.slice(1)
  }

  const out: {
    rawUserInfo?: string
    rawAuthority: string
    rawPath?: string
    rawQuery?: string
  } = { rawAuthority }

  if (rawUserInfo !== undefined) {
    out.rawUserInfo = rawUserInfo
  }
  if (rawPath !== undefined) {
    out.rawPath = rawPath
  }
  if (rawQuery !== undefined) {
    out.rawQuery = rawQuery
  }
  return out
}

function decodeQueryPair(
  part: string,
  contextInput: string
): { key: string; value: string } | undefined {
  if (part === '') {
    return undefined
  }
  const eqIdx = part.indexOf('=')
  const key = decodeComponent(eqIdx === -1 ? part : part.slice(0, eqIdx), contextInput)
  if (FORBIDDEN_PARAM_KEYS.has(key)) {
    return undefined
  }
  const rawValue = eqIdx === -1 ? '' : part.slice(eqIdx + 1)
  return { key, value: decodeComponent(rawValue, contextInput) }
}

function applyConnectionParam(result: ParsedConnectionString, key: string, value: string): void {
  switch (key) {
    case 'dbname':
      if (value !== '') {
        result.database = value
      }
      break
    case 'user':
      result.user = value
      break
    case 'password':
      result.password = value
      break
    case 'sslmode':
      result.sslmode = validateSslMode(value)
      break
    case 'sslnegotiation':
      result.sslnegotiation = validateSslNegotiation(value)
      break
    case 'sslrootcert':
      result.sslrootcert = value
      break
    case 'sslcert':
      result.sslcert = value
      break
    case 'sslkey':
      result.sslkey = value
      break
    case 'sslpassword':
      result.sslpassword = value
      break
    case 'channel_binding':
      result.channel_binding = validateChannelBinding(value)
      break
    case 'target_session_attrs':
      result.target_session_attrs = validateTargetSessionAttrs(value)
      break
    case 'load_balance_hosts':
      result.load_balance_hosts = validateLoadBalanceHosts(value)
      break
    case 'application_name':
      result.application_name = value
      break
    case 'options':
      result.options = value
      break
    case 'client_encoding':
      result.client_encoding = value
      break
    case 'connect_timeout':
      if (!/^\d+(\.\d+)?$/.test(value)) {
        throw new RangeError(`Invalid connect_timeout "${value}"`)
      }
      result.connect_timeout = Number(value)
      break
    case 'ssl':
      result.ssl = parseSslQueryParam(value)
      break
    default:
      result.params[key] = value
      break
  }
}

function applyQueryParams(
  result: ParsedConnectionString,
  rawQuery: string,
  contextInput: string
): { queryHosts?: HostEndpoint[]; queryPorts?: Array<number | undefined> } {
  let queryHosts: HostEndpoint[] | undefined
  let queryPorts: Array<number | undefined> | undefined

  for (const part of rawQuery.split('&')) {
    const pair = decodeQueryPair(part, contextInput)
    if (pair === undefined) {
      continue
    }
    if (pair.key === 'host') {
      queryHosts = parseQueryHosts(pair.value, contextInput)
      continue
    }
    if (pair.key === 'port') {
      queryPorts = parseQueryPorts(pair.value, contextInput)
      continue
    }
    applyConnectionParam(result, pair.key, pair.value)
  }

  const out: { queryHosts?: HostEndpoint[]; queryPorts?: Array<number | undefined> } = {}
  if (queryHosts !== undefined) {
    out.queryHosts = queryHosts
  }
  if (queryPorts !== undefined) {
    out.queryPorts = queryPorts
  }
  return out
}

function mergeEndpoints(
  authorityHosts: HostEndpoint[],
  queryHosts: HostEndpoint[] | undefined,
  queryPorts: Array<number | undefined> | undefined
): HostEndpoint[] {
  const hosts = queryHosts ?? authorityHosts
  if (!queryPorts || queryPorts.length === 0) {
    return hosts
  }
  if (hosts.length === 0) {
    throw new RangeError('Query parameter "port" requires at least one host')
  }
  if (queryPorts.length === 1) {
    const sharedPort = queryPorts[0]
    return hosts.map((endpoint) => {
      const port = endpoint.port ?? sharedPort
      return port === undefined ? { host: endpoint.host } : { host: endpoint.host, port }
    })
  }
  if (queryPorts.length !== hosts.length) {
    throw new RangeError(
      `Mismatched host (${hosts.length}) and port (${queryPorts.length}) counts in connection string`
    )
  }
  return hosts.map((endpoint, idx) => {
    const port = endpoint.port ?? queryPorts[idx]
    return port === undefined ? { host: endpoint.host } : { host: endpoint.host, port }
  })
}

/**
 * Parses a PostgreSQL URI or Unix socket connection string into normalized options.
 */
export function parse(input: string, _options?: ParseOptions): ParsedConnectionString {
  if (input === '') {
    throw new Error('Connection string must not be empty')
  }

  if (input.startsWith('/')) {
    return parseUnixSocketShortcut(input)
  }

  const { rawUserInfo, rawAuthority, rawPath, rawQuery } = splitConnectionUri(input)
  const params = Object.create(null) as Record<string, string>
  const result: ParsedConnectionString = {
    hosts: [],
    params,
  }

  if (rawUserInfo !== undefined && rawUserInfo !== '') {
    const colonIdx = rawUserInfo.indexOf(':')
    if (colonIdx === -1) {
      result.user = decodeComponent(rawUserInfo, input)
    } else {
      result.user = decodeComponent(rawUserInfo.slice(0, colonIdx), input)
      result.password = decodeComponent(rawUserInfo.slice(colonIdx + 1), input)
    }
  }

  const authorityHosts = parseEndpoints(rawAuthority)

  if (rawPath !== undefined && rawPath !== '') {
    result.database = decodeComponent(rawPath, input)
  }

  let queryHosts: HostEndpoint[] | undefined
  let queryPorts: Array<number | undefined> | undefined
  if (rawQuery !== undefined && rawQuery !== '') {
    const parsedQuery = applyQueryParams(result, rawQuery, input)
    queryHosts = parsedQuery.queryHosts
    queryPorts = parsedQuery.queryPorts
  }

  const endpoints = mergeEndpoints(authorityHosts, queryHosts, queryPorts)
  result.hosts = endpoints

  if (endpoints.length === 1) {
    const first = endpoints[0]!
    result.host = first.host
    if (first.port !== undefined) {
      result.port = first.port
    }
  } else if (endpoints.length > 1) {
    result.host = endpoints.map((e) => e.host)
    if (endpoints.some((e) => e.port !== undefined)) {
      result.port = endpoints.map((e) => e.port ?? DEFAULT_PG_PORT)
    }
  }

  if (
    result.sslnegotiation === 'direct' &&
    result.sslmode !== undefined &&
    (result.sslmode === 'disable' || result.sslmode === 'allow' || result.sslmode === 'prefer')
  ) {
    throw new RangeError(
      `sslnegotiation="direct" requires sslmode "require", "verify-ca", or "verify-full" (got "${result.sslmode}")`
    )
  }

  if (result.sslmode !== undefined || result.ssl !== undefined) {
    result.ssl = resolveSslConfig(result)
  }

  return result
}
