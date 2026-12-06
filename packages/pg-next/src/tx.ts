import type { Connection, PipelineOptions, QueryRequest, QueryResult } from './connection.js'
import { DatabaseError, PgNextError, PoolError, QueryAbortedError } from './errors.js'

/** PostgreSQL transaction isolation levels. */
export type IsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'serializable'

/** Retry policy options for outer `tx()` blocks. */
export interface TransactionRetryOptions {
  /** Maximum number of retry attempts after the initial attempt fails. Default: `0`. */
  maxRetries?: number | undefined
  /** Initial backoff delay in milliseconds. Default: `50`. */
  baseDelayMs?: number | undefined
  /** Maximum backoff delay in milliseconds. Default: `2000`. */
  maxDelayMs?: number | undefined
  /** Whether to apply full jitter to the exponential delay. Default: `true`. */
  jitter?: boolean | undefined
  /** Custom retry predicate overriding the default (`DatabaseError.safeToRetry || PgNextError.safeToRetry`). */
  shouldRetry?: ((error: unknown, attempt: number) => boolean) | undefined
}

/** Options accepted by `Pool.tx()`, `PoolClient.tx()`, and `ClusterPool.tx()`. */
export interface TransactionOptions {
  isolationLevel?: IsolationLevel | undefined
  readOnly?: boolean | undefined
  deferrable?: boolean | undefined
  retry?: number | TransactionRetryOptions | undefined
  signal?: AbortSignal | undefined
}

/** Options accepted by nested `tx.savepoint()` / `tx.tx()` scopes. */
export interface SavepointOptions {
  name?: string | undefined
}

/** Lifecycle hooks for transaction retry telemetry. */
export interface TransactionHooks {
  onRetry?: ((error: unknown, attempt: number, delayMs: number) => void) | undefined
}

const SAVEPOINT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const ISOLATION_SQL: Record<IsolationLevel, string> = {
  'read uncommitted': 'READ UNCOMMITTED',
  'read committed': 'READ COMMITTED',
  'repeatable read': 'REPEATABLE READ',
  serializable: 'SERIALIZABLE',
}

/** Composes a PostgreSQL `BEGIN` statement from structured transaction options. */
export function buildBeginSql(options?: TransactionOptions): string {
  const parts = ['BEGIN']
  if (options?.isolationLevel !== undefined) {
    parts.push(`ISOLATION LEVEL ${ISOLATION_SQL[options.isolationLevel]}`)
  }
  if (options?.readOnly !== undefined) {
    parts.push(options.readOnly ? 'READ ONLY' : 'READ WRITE')
  }
  if (options?.deferrable !== undefined) {
    parts.push(options.deferrable ? 'DEFERRABLE' : 'NOT DEFERRABLE')
  }
  return parts.join(' ')
}

/** Scoped transaction or savepoint handle passed to `tx()` callbacks. */
export class Transaction {
  readonly connection: Connection
  readonly isNested: boolean
  private nextSavepointId: { value: number }
  private closed = false

  constructor(
    connection: Connection,
    isNested = false,
    nextSavepointId: { value: number } = { value: 0 }
  ) {
    this.connection = connection
    this.isNested = isNested
    this.nextSavepointId = nextSavepointId
  }

  /** Executes a SQL query inside this transaction or savepoint scope. */
  async query<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    this.assertOpen()
    return this.connection.query(textOrRequest, values)
  }

  /** Sends pipelined queries on the underlying connection within the transaction scope. */
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options?: { continueOnError?: false; signal?: AbortSignal | undefined }
  ): Promise<Array<QueryResult>>
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options: { continueOnError: true; signal?: AbortSignal | undefined }
  ): Promise<Array<QueryResult & { error?: Error | undefined }>>
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options?: PipelineOptions
  ): Promise<Array<QueryResult & { error?: Error | undefined }>> {
    this.assertOpen()
    if (options?.continueOnError === true) {
      return this.connection.pipeline(requests, {
        continueOnError: true,
        signal: options.signal,
      })
    }
    return this.connection.pipeline(requests, {
      continueOnError: false,
      signal: options?.signal,
    })
  }

  /** Opens a PostgreSQL `SAVEPOINT` sub-transaction; rolls back to it if `fn` throws. */
  async savepoint<R>(fn: (tx: Transaction) => Promise<R>, options?: SavepointOptions): Promise<R> {
    this.assertOpen()
    const spName = resolveSavepointName(options?.name, this.nextSavepointId)
    await this.connection.query({ text: `SAVEPOINT ${spName}`, prepare: false })
    const child = new Transaction(this.connection, true, this.nextSavepointId)
    try {
      const result = await fn(child)
      child.markClosed()
      await this.connection.query({ text: `RELEASE SAVEPOINT ${spName}`, prepare: false })
      return result
    } catch (err) {
      child.markClosed()
      try {
        if (this.connection.state === 'ready') {
          await this.connection.query({
            text: `ROLLBACK TO SAVEPOINT ${spName}`,
            prepare: false,
          })
        }
      } catch {
        // Ignore rollback failure so the original error is preserved
      }
      throw err
    }
  }

  /** Alias for `savepoint()` matching Drizzle/Postgres.js nested `tx.tx()` ergonomics. */
  tx<R>(fn: (tx: Transaction) => Promise<R>, options?: SavepointOptions): Promise<R> {
    return this.savepoint(fn, options)
  }

  /** @internal Marks this transaction handle as finished after exit. */
  markClosed(): void {
    this.closed = true
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PoolError(
        'CLIENT_RELEASED',
        'Cannot execute operations on a Transaction after it has ended'
      )
    }
  }
}

function resolveSavepointName(customName: string | undefined, counter: { value: number }): string {
  if (customName === undefined) {
    counter.value++
    return `pg_next_sp_${counter.value}`
  }
  if (!SAVEPOINT_NAME_RE.test(customName)) {
    throw new TypeError(
      `Invalid savepoint name '${customName}': expected /^[A-Za-z_][A-Za-z0-9_]*$/`
    )
  }
  return customName
}

/** Runs `BEGIN` -> `fn(tx)` -> `COMMIT` (or `ROLLBACK` on throw) on an already-acquired `Connection`. */
export async function runTransactionOnConnection<R>(
  conn: Connection,
  fn: (tx: Transaction) => Promise<R>,
  options?: TransactionOptions
): Promise<R> {
  if (options?.signal?.aborted) {
    throw new QueryAbortedError('QUERY_ABORTED', 'Transaction aborted before BEGIN', 'not-sent')
  }

  const beginSql = buildBeginSql(options)
  await conn.query({
    text: beginSql,
    prepare: false,
    signal: options?.signal,
  })

  const tx = new Transaction(conn, false)
  try {
    const result = await fn(tx)
    tx.markClosed()
    const commitRes = await conn.query({ text: 'COMMIT', prepare: false })
    if (commitRes.command === 'ROLLBACK') {
      throw new PgNextError(
        'TRANSACTION_ABORTED',
        'Transaction was rolled back by the server on COMMIT',
        'server-error',
        false
      )
    }
    return result
  } catch (err) {
    tx.markClosed()
    try {
      if (conn.state === 'ready' && conn.txStatus !== 'I') {
        await conn.query({ text: 'ROLLBACK', prepare: false })
      }
    } catch {
      // Ignore rollback error so caller receives the failure cause
    }
    throw err
  }
}

interface NormalizedRetryOptions {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  jitter: boolean
  shouldRetry: (error: unknown, attempt: number) => boolean
}

function defaultShouldRetry(error: unknown): boolean {
  if (error instanceof DatabaseError) {
    return error.safeToRetry
  }
  if (error instanceof PgNextError) {
    return error.safeToRetry
  }
  return false
}

function normalizeRetryOptions(
  retry: number | TransactionRetryOptions | undefined
): NormalizedRetryOptions {
  if (retry === undefined) {
    return {
      maxRetries: 0,
      baseDelayMs: 50,
      maxDelayMs: 2000,
      jitter: true,
      shouldRetry: defaultShouldRetry,
    }
  }
  if (typeof retry === 'number') {
    const maxRetries = Math.max(0, Math.floor(retry))
    return {
      maxRetries,
      baseDelayMs: 50,
      maxDelayMs: 2000,
      jitter: true,
      shouldRetry: defaultShouldRetry,
    }
  }
  return {
    maxRetries: Math.max(0, Math.floor(retry.maxRetries ?? 0)),
    baseDelayMs: Math.max(0, retry.baseDelayMs ?? 50),
    maxDelayMs: Math.max(0, retry.maxDelayMs ?? 2000),
    jitter: retry.jitter ?? true,
    shouldRetry: retry.shouldRetry ?? defaultShouldRetry,
  }
}

function computeBackoffDelay(opts: NormalizedRetryOptions, attempt: number): number {
  const exp = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** (attempt - 1))
  if (exp <= 0) return 0
  return opts.jitter ? Math.floor(Math.random() * (exp + 1)) : exp
}

async function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return
  if (signal?.aborted) {
    throw new QueryAbortedError(
      'QUERY_ABORTED',
      'Transaction aborted during retry backoff',
      'not-sent'
    )
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    timer.unref?.()

    const onAbort = () => {
      clearTimeout(timer)
      reject(
        new QueryAbortedError(
          'QUERY_ABORTED',
          'Transaction aborted during retry backoff',
          'not-sent'
        )
      )
    }

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Retries an outer transaction executor with exponential backoff + jitter on retryable errors. */
export async function runTransactionWithRetry<R>(
  executeAttempt: () => Promise<R>,
  options?: TransactionOptions,
  hooks?: TransactionHooks
): Promise<R> {
  const retry = normalizeRetryOptions(options?.retry)

  let attempt = 0
  for (;;) {
    if (options?.signal?.aborted) {
      throw new QueryAbortedError('QUERY_ABORTED', 'Transaction aborted', 'not-sent')
    }
    try {
      return await executeAttempt()
    } catch (err) {
      attempt++
      if (
        attempt > retry.maxRetries ||
        options?.signal?.aborted ||
        !retry.shouldRetry(err, attempt)
      ) {
        throw err
      }
      const delayMs = computeBackoffDelay(retry, attempt)
      hooks?.onRetry?.(err, attempt, delayMs)
      await sleepWithAbort(delayMs, options?.signal)
    }
  }
}
