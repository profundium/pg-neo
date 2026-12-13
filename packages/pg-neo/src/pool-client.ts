import type { Connection, PipelineOptions, QueryRequest, QueryResult } from './connection.js'
import type { Cursor, CursorOptions } from './cursor.js'
import { PoolError } from './errors.js'
import type { QueryStream, QueryStreamOptions } from './stream.js'
import { runTransactionOnConnection, type Transaction, type TransactionOptions } from './tx.js'

/** @internal Metadata tracked by `Pool` for each physical connection. */
export interface PooledEntry {
  conn: Connection
  createdAt: number
  expiresAt: number
  lastUsedAt: number
  lastHealthCheckAt: number
  status: 'idle' | 'active' | 'checking' | 'releasing' | 'destroyed'
}

/** @internal Narrow pool contract needed by `PoolClient.release()` to avoid circular imports. */
export interface PoolReleaseHost {
  releaseEntry(entry: PooledEntry, forceDestroy: boolean): void
}

/** Borrowed connection lease returned by `Pool.connect()`. */
export class PoolClient implements AsyncDisposable {
  private readonly host: PoolReleaseHost
  private readonly entry: PooledEntry
  private _released = false

  /** Underlying connected `Connection` instance. */
  get connection(): Connection {
    return this.entry.conn
  }

  /** Whether this lease has already been returned to the pool. */
  get released(): boolean {
    return this._released
  }

  /** @internal */
  constructor(host: PoolReleaseHost, entry: PooledEntry) {
    this.host = host
    this.entry = entry
  }

  /** Executes a single query on the borrowed connection. */
  query<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    if (this._released) {
      return Promise.reject(
        new PoolError('CLIENT_RELEASED', 'PoolClient has already been released')
      )
    }
    return this.entry.conn.query(textOrRequest, values)
  }

  /** Executes pipelined queries on the borrowed connection. */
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
    this.assertNotReleased()
    if (options?.continueOnError === true) {
      return this.entry.conn.pipeline(requests, {
        continueOnError: true,
        signal: options.signal,
      })
    }
    return this.entry.conn.pipeline(requests, {
      continueOnError: false,
      signal: options?.signal,
    })
  }

  /** Runs a transaction block (`BEGIN`/`COMMIT`/`ROLLBACK`) on this borrowed connection. */
  tx<R>(fn: (tx: Transaction) => Promise<R>, options?: TransactionOptions): Promise<R> {
    this.assertNotReleased()
    return runTransactionOnConnection(this.entry.conn, fn, options)
  }

  /** Opens a protocol-level cursor over a parameterized SQL statement on this borrowed connection. */
  cursor<T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>,
    options?: CursorOptions
  ): Cursor<T>
  cursor<T = Record<string, unknown>>(
    request: CursorOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }
  ): Cursor<T>
  cursor<T = Record<string, unknown>>(
    textOrRequest:
      | string
      | (CursorOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }),
    values?: ReadonlyArray<unknown>,
    options?: CursorOptions
  ): Cursor<T> {
    this.assertNotReleased()
    if (typeof textOrRequest === 'string') {
      return this.entry.conn.cursor<T>(textOrRequest, values, options)
    }
    return this.entry.conn.cursor<T>(textOrRequest)
  }

  /** Opens an objectMode Readable stream backed by a protocol cursor on this borrowed connection. */
  stream<T = Record<string, unknown>>(
    text: string,
    values?: ReadonlyArray<unknown>,
    options?: QueryStreamOptions
  ): QueryStream<T>
  stream<T = Record<string, unknown>>(
    request: QueryStreamOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }
  ): QueryStream<T>
  stream<T = Record<string, unknown>>(
    textOrRequest:
      | string
      | (QueryStreamOptions & { text: string; values?: ReadonlyArray<unknown> | undefined }),
    values?: ReadonlyArray<unknown>,
    options?: QueryStreamOptions
  ): QueryStream<T> {
    this.assertNotReleased()
    if (typeof textOrRequest === 'string') {
      return this.entry.conn.stream<T>(textOrRequest, values, options)
    }
    return this.entry.conn.stream<T>(textOrRequest)
  }

  /** Returns the connection to the pool (idempotent). Pass `true` or an `Error` to destroy it instead. */
  release(destroyOrError?: boolean | Error): void {
    if (this._released) {
      return
    }
    this._released = true
    this.host.releaseEntry(this.entry, Boolean(destroyOrError))
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.release()
  }

  private assertNotReleased(): void {
    if (this._released) {
      throw new PoolError('CLIENT_RELEASED', 'PoolClient has already been released')
    }
  }
}
