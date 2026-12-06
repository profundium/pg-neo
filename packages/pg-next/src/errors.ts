export {
  DatabaseError,
  type DatabaseErrorFields,
  ProtocolError,
  type ProtocolErrorCode,
} from '@pg-neo/protocol'

/** Error execution certainty for safe retry decisions. */
export type ErrorOutcome = 'not-sent' | 'unknown' | 'server-error' | 'cancelled'

/** Base class for driver-originated errors in `pg-neo`. */
export class PgNextError extends Error {
  readonly code: string
  readonly outcome: ErrorOutcome
  readonly safeToRetry: boolean

  constructor(
    code: string,
    message: string,
    outcome: ErrorOutcome,
    safeToRetry: boolean,
    cause?: unknown
  ) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = new.target.name
    this.code = code
    this.outcome = outcome
    this.safeToRetry = safeToRetry
  }
}

export type ConnectionErrorCode =
  | 'CONNECTION_FAILED'
  | 'CONNECTION_CLOSED'
  | 'CONNECTION_TIMEOUT'
  | 'TLS_REQUIRED'
  | 'TLS_ERROR'
  | 'SESSION_ATTRS_MISMATCH'
  | 'ALL_HOSTS_FAILED'

/** Transport or session-establishment failure. */
export class ConnectionError extends PgNextError {
  readonly host: string | undefined
  readonly port: number | undefined
  readonly errors: Error[] | undefined

  constructor(
    code: ConnectionErrorCode,
    message: string,
    options: {
      outcome?: ErrorOutcome | undefined
      host?: string | undefined
      port?: number | undefined
      errors?: Error[] | undefined
      cause?: unknown
    } = {}
  ) {
    const outcome = options.outcome ?? 'unknown'
    super(code, message, outcome, outcome === 'not-sent', options.cause)
    this.host = options.host
    this.port = options.port
    this.errors = options.errors
  }
}

export type AuthenticationErrorCode =
  | 'AUTH_FAILED'
  | 'AUTH_UNSUPPORTED'
  | 'SCRAM_ERROR'
  | 'CHANNEL_BINDING_FAILED'

/** Authentication or SCRAM/channel-binding verification failure. */
export class AuthenticationError extends PgNextError {
  constructor(code: AuthenticationErrorCode, message: string, cause?: unknown) {
    super(code, message, 'not-sent', false, cause)
  }
}

export type QueryAbortedErrorCode = 'QUERY_ABORTED' | 'QUERY_TIMEOUT'

/** Query cancelled via `AbortSignal` or query timeout. */
export class QueryAbortedError extends PgNextError {
  constructor(
    code: QueryAbortedErrorCode,
    message: string,
    outcome: 'not-sent' | 'unknown' | 'cancelled' = 'unknown',
    cause?: unknown
  ) {
    super(code, message, outcome, false, cause)
  }
}

export type BudgetExceededErrorCode =
  | 'MAX_ROWS_EXCEEDED'
  | 'MAX_RESULT_BYTES_EXCEEDED'
  | 'MAX_QUEUE_DEPTH_EXCEEDED'

/** Query aborted locally because a row, byte, or queue-depth budget was exceeded. */
export class BudgetExceededError extends PgNextError {
  readonly limit: number
  readonly actual: number

  constructor(code: BudgetExceededErrorCode, message: string, limit: number, actual: number) {
    super(code, message, code === 'MAX_QUEUE_DEPTH_EXCEEDED' ? 'not-sent' : 'cancelled', false)
    this.limit = limit
    this.actual = actual
  }
}

export type PoolErrorCode =
  | 'POOL_EXHAUSTED'
  | 'POOL_CLOSED'
  | 'ACQUIRE_TIMEOUT'
  | 'NO_AVAILABLE_HOST'
  | 'CLIENT_RELEASED'

/** Connection pool lifecycle or checkout error. */
export class PoolError extends PgNextError {
  constructor(
    code: PoolErrorCode,
    message: string,
    outcome: ErrorOutcome = 'not-sent',
    cause?: unknown
  ) {
    super(code, message, outcome, outcome === 'not-sent', cause)
  }
}
