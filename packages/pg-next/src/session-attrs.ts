import type { ResolvedConnectionConfig, ResolvedHostEndpoint } from './config.js'
import type { QueryResult } from './connection.js'
import { ConnectionError, QueryAbortedError } from './errors.js'

export interface SessionAttrCheckOptions {
  tsa: ResolvedConnectionConfig['target_session_attrs']
  allowStandbyFallback: boolean
  endpoint: ResolvedHostEndpoint
  connectTimeoutMs: number
  parameters: ReadonlyMap<string, string>
  signal?: AbortSignal | undefined
  deadline?: number | undefined
  query: <T>(request: {
    text: string
    signal?: AbortSignal | undefined
    timeoutMs?: number | undefined
  }) => Promise<QueryResult<T>>
}

/** Verifies whether an authenticated endpoint satisfies `target_session_attrs`. */
export async function checkTargetSessionAttrs(opts: SessionAttrCheckOptions): Promise<boolean> {
  const { tsa, allowStandbyFallback, endpoint, parameters, signal, deadline } = opts
  if (tsa === 'any') return true
  if (tsa === 'prefer-standby' && allowStandbyFallback) return true

  let inHotStandby = parameters.get('in_hot_standby')
  let defaultRo = parameters.get('default_transaction_read_only')

  if (inHotStandby === undefined) {
    let timeoutMs: number | undefined
    if (deadline !== undefined) {
      timeoutMs = deadline - Date.now()
      if (timeoutMs <= 0) {
        throw createTimeoutError(endpoint, opts.connectTimeoutMs)
      }
    }

    try {
      const probe = await opts.query<{ standby: boolean | string; ro: string }>({
        text: "SELECT pg_is_in_recovery() AS standby, current_setting('transaction_read_only') AS ro",
        signal,
        timeoutMs,
      })
      const row = probe.rows[0]
      if (row) {
        inHotStandby = row.standby === true || row.standby === 't' ? 'on' : 'off'
        defaultRo = row.ro
      }
    } catch (err) {
      if (err instanceof QueryAbortedError && err.code === 'QUERY_TIMEOUT') {
        throw createTimeoutError(endpoint, opts.connectTimeoutMs, err)
      }
      throw err
    }
  }

  const isStandby = inHotStandby === 'on'
  const isReadOnly = isStandby || defaultRo === 'on'

  switch (tsa) {
    case 'primary':
      return !isStandby
    case 'standby':
    case 'prefer-standby':
      return isStandby
    case 'read-write':
      return !isReadOnly
    case 'read-only':
      return isReadOnly
  }
}

function createTimeoutError(
  endpoint: ResolvedHostEndpoint,
  connectTimeoutMs: number,
  cause?: unknown
): ConnectionError {
  return new ConnectionError(
    'CONNECTION_TIMEOUT',
    `Connection timeout after ${connectTimeoutMs}ms to ${endpoint.host}:${endpoint.port}`,
    {
      outcome: 'not-sent',
      host: endpoint.host,
      port: endpoint.port,
      ...(cause !== undefined ? { cause } : {}),
    }
  )
}
