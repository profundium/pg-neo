import type { TransactionStatus } from '@pg-neo/protocol'
import { type ConnectionConfig, resolveConnectionConfig } from './config.js'
import {
  Connection,
  type ConnectionHooks,
  type PipelineOptions,
  type QueryRequest,
  type QueryResult,
} from './connection.js'
import { PoolError, QueryAbortedError } from './errors.js'
import { PoolClient, type PooledEntry, type PoolReleaseHost } from './pool-client.js'
import { hasMultipleStatements, mayModifyClientEncoding } from './sql-encoding-guard.js'
import { runTransactionWithRetry, type Transaction, type TransactionOptions } from './tx.js'
import { WaitQueue, type WaitQueueNode } from './wait-queue.js'
import { attachCallerStack } from './wire-helpers.js'

export { PoolClient } from './pool-client.js'

const DEFAULT_WAIT_FOR_READY_MS = 5_000
const MIN_REPLENISH_BACKOFF_MS = 100
const MAX_REPLENISH_BACKOFF_MS = 10_000
const MIN_MAINTENANCE_INTERVAL_MS = 25
const MAX_MAINTENANCE_INTERVAL_MS = 1_000

/** Order in which idle connections are reused from the pool. */
export type IdleStrategy = 'lifo' | 'fifo'

/** Strategy applied when a client is released while still inside an open or aborted transaction (`txStatus !== 'I'`). */
export type DirtyTransactionPolicy = 'rollback' | 'destroy'

/** Optional lifecycle hooks emitted by `Pool`. */
export interface PoolHooks {
  onCreate?: ((conn: Connection) => void) | undefined
  onAcquire?: ((conn: Connection) => void) | undefined
  onRelease?: ((conn: Connection) => void) | undefined
  onDestroy?: ((conn: Connection) => void) | undefined
  onError?: ((error: Error, conn?: Connection) => void) | undefined
  onDirtyTransaction?: ((conn: Connection, txStatus: TransactionStatus) => void) | undefined
  onHealthCheckFail?: ((error: Error, conn: Connection) => void) | undefined
  onRetry?: ((error: unknown, attempt: number, delayMs: number) => void) | undefined
}

/** Configuration accepted by `new Pool(config)`. */
export interface PoolConfig extends ConnectionConfig {
  /** Maximum number of simultaneous physical connections. Default: `10`. */
  max?: number | undefined
  /** Minimum number of warm connections maintained in the pool. Default: `0`. */
  min?: number | undefined
  /** Maximum wait time (ms) when acquiring a client (`0` disables timeout). Default: `30_000`. */
  acquireTimeoutMs?: number | undefined
  /** Idle eviction timeout (ms, `0` disables). Default: `30_000`. */
  idleTimeoutMs?: number | undefined
  /** Maximum lifetime (ms) of a physical connection (`0` disables). Default: `0`. */
  maxLifetimeMs?: number | undefined
  /** Fractional downward jitter `[0, 0.5]` applied to `maxLifetimeMs` to stagger recycling. Default: `0.1`. */
  maxLifetimeJitter?: number | undefined
  /** Idle list reuse strategy: `'lifo'` (hot cache) or `'fifo'` (rotation). Default: `'lifo'`. */
  idleStrategy?: IdleStrategy | undefined
  /** Maximum concurrent callers waiting for a connection before `POOL_EXHAUSTED`. Default: `1024`. */
  maxWaitingClients?: number | undefined
  /** How to handle connections released with `txStatus !== 'I'`. Default: `'rollback'`. */
  dirtyTransactionPolicy?: DirtyTransactionPolicy | undefined
  /** Periodic idle connection health check interval in ms (`0` disables). Default: `0`. */
  healthCheckIntervalMs?: number | undefined
  /** Run `SELECT 1` before returning an idle connection from `connect()`. Default: `false`. */
  testOnBorrow?: boolean | undefined
  /** Call `.unref()` on background timers so idle pools do not pin the Node event loop. Default: `true`. */
  allowExitOnIdle?: boolean | undefined
  /**
   * Opt-in query multiplexing: when `true`, eligible single-statement autocommit `pool.query()` calls
   * share already-established connections at pool capacity instead of queuing, bounded per lane by
   * `maxQueueDepth`. Disabled when `queryTimeoutMs > 0`. Default: `false`.
   */
  multiplexQueries?: boolean | undefined
  hooks?: PoolHooks | undefined
  connectionHooks?: ConnectionHooks | undefined
}

/** Snapshot of current pool counters and cumulative lifetime metrics. */
export interface PoolStats {
  total: number
  idle: number
  active: number
  waiting: number
  pendingCreates: number
  min: number
  max: number
  closed: boolean
  acquiredTotal: number
  releasedTotal: number
  createdTotal: number
  destroyedTotal: number
  dirtyTransactionsTotal: number
}

interface Waiter {
  node: WaitQueueNode<Waiter> | undefined
  signal: AbortSignal | undefined
  resolve: (entry: PooledEntry) => void
  reject: (error: Error) => void
  cleanup: (() => void) | undefined
  settled: boolean
}

function normalizePoolConfig(input?: string | PoolConfig): PoolConfig {
  if (typeof input === 'string') {
    return { connectionString: input }
  }
  return input ?? {}
}

function validateNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Pool '${name}' must be a non-negative integer, received ${value}`)
  }
}

// Only single-statement autocommit SQL commands are eligible for shared connection lanes
const AUTOCOMMIT_STATEMENT_RE = /^\s*(?:select|with|insert|update|delete|values|table)\b/i

interface SharedLane {
  entry?: PooledEntry | undefined
  inflight: number
}

interface QuerySnapshot<T> {
  readonly shareable: boolean
  readonly request: string | QueryRequest<T>
  readonly values: ReadonlyArray<unknown> | undefined
  readonly signal: AbortSignal | undefined
}

function isShareableQuery<T>(req: QueryRequest<T>): boolean {
  if (typeof req.text !== 'string') return false
  if (req.name !== undefined || req.prepare === false || req.signal !== undefined) return false
  if (req.timeoutMs !== undefined && req.timeoutMs > 0) return false
  return (
    AUTOCOMMIT_STATEMENT_RE.test(req.text) &&
    !hasMultipleStatements(req.text) &&
    !mayModifyClientEncoding(req.text)
  )
}

function snapshotQueryRequest<T>(
  textOrRequest: string | QueryRequest<T>,
  values?: ReadonlyArray<unknown>
): QuerySnapshot<T> {
  if (typeof textOrRequest === 'string') {
    return {
      shareable:
        AUTOCOMMIT_STATEMENT_RE.test(textOrRequest) && !hasMultipleStatements(textOrRequest),
      request: textOrRequest,
      values: values !== undefined ? [...values] : undefined,
      signal: undefined,
    }
  }
  const requestCopy: QueryRequest<T> = {
    text: textOrRequest.text,
    values: textOrRequest.values !== undefined ? [...textOrRequest.values] : undefined,
    name: textOrRequest.name,
    types: textOrRequest.types !== undefined ? [...textOrRequest.types] : undefined,
    typeRegistry: textOrRequest.typeRegistry,
    binary: textOrRequest.binary,
    prepare: textOrRequest.prepare,
    rowMode: textOrRequest.rowMode,
    signal: textOrRequest.signal,
    timeoutMs: textOrRequest.timeoutMs,
    maxRows: textOrRequest.maxRows,
    maxResultBytes: textOrRequest.maxResultBytes,
    onRow: textOrRequest.onRow,
    onSimpleResult: textOrRequest.onSimpleResult,
  }
  return {
    shareable: isShareableQuery(requestCopy),
    request: requestCopy,
    values: undefined,
    signal: requestCopy.signal,
  }
}

/** PostgreSQL connection pool with O(1) wait queue, direct handoff, min/max sizing, maxLifetime, and dirty-transaction cleanup. */
export class Pool implements AsyncDisposable, PoolReleaseHost {
  private readonly rawConfig: PoolConfig
  private readonly max: number
  private readonly min: number
  private readonly acquireTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly maxLifetimeMs: number
  private readonly maxLifetimeJitter: number
  private readonly idleStrategy: IdleStrategy
  private readonly maxWaitingClients: number
  private readonly dirtyTransactionPolicy: DirtyTransactionPolicy
  private readonly healthCheckIntervalMs: number
  private readonly testOnBorrow: boolean
  private readonly allowExitOnIdle: boolean
  private readonly hooks: PoolHooks

  private readonly entries = new Set<PooledEntry>()
  private readonly idle: PooledEntry[] = []
  private readonly waitQueue = new WaitQueue<Waiter>()
  private readonly multiplexQueries: boolean
  private readonly maxLaneInflight: number
  private readonly sharedLanes: SharedLane[] = []

  private pendingCreates = 0
  private closed = false
  private closingPromise: Promise<void> | undefined
  private resolveClosing: (() => void) | undefined
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined
  private minRetryTimer: ReturnType<typeof setTimeout> | undefined
  private minBackoffMs = 0

  private acquiredTotal = 0
  private releasedTotal = 0
  private createdTotal = 0
  private destroyedTotal = 0
  private dirtyTransactionsTotal = 0

  constructor(config?: string | PoolConfig) {
    const normalized = normalizePoolConfig(config)
    // Eagerly validate connection configuration so invalid URLs/options fail fast
    const resolved = resolveConnectionConfig(normalized)
    // A positive per-query timeout makes each query a pipeline barrier, so multiplexing adds queuing
    this.multiplexQueries =
      (normalized.multiplexQueries ?? false) &&
      !(resolved.queryTimeoutMs !== undefined && resolved.queryTimeoutMs > 0)
    this.maxLaneInflight = resolved.maxQueueDepth

    const max = normalized.max ?? 10
    const min = normalized.min ?? 0
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError(`Pool 'max' must be an integer >= 1, received ${max}`)
    }
    validateNonNegativeInt('min', min)
    if (min > max) {
      throw new RangeError(`Pool 'min' (${min}) cannot exceed 'max' (${max})`)
    }

    const acquireTimeoutMs = normalized.acquireTimeoutMs ?? 30_000
    const idleTimeoutMs = normalized.idleTimeoutMs ?? 30_000
    const maxLifetimeMs = normalized.maxLifetimeMs ?? 0
    const healthCheckIntervalMs = normalized.healthCheckIntervalMs ?? 0
    const maxWaitingClients = normalized.maxWaitingClients ?? 1024
    validateNonNegativeInt('acquireTimeoutMs', acquireTimeoutMs)
    validateNonNegativeInt('idleTimeoutMs', idleTimeoutMs)
    validateNonNegativeInt('maxLifetimeMs', maxLifetimeMs)
    validateNonNegativeInt('healthCheckIntervalMs', healthCheckIntervalMs)
    validateNonNegativeInt('maxWaitingClients', maxWaitingClients)

    const rawJitter = normalized.maxLifetimeJitter ?? 0.1
    const maxLifetimeJitter = Math.min(0.5, Math.max(0, rawJitter))

    this.rawConfig = normalized
    this.max = max
    this.min = min
    this.acquireTimeoutMs = acquireTimeoutMs
    this.idleTimeoutMs = idleTimeoutMs
    this.maxLifetimeMs = maxLifetimeMs
    this.maxLifetimeJitter = maxLifetimeJitter
    this.idleStrategy = normalized.idleStrategy ?? 'lifo'
    this.maxWaitingClients = maxWaitingClients
    this.dirtyTransactionPolicy = normalized.dirtyTransactionPolicy ?? 'rollback'
    this.healthCheckIntervalMs = healthCheckIntervalMs
    this.testOnBorrow = normalized.testOnBorrow ?? false
    this.allowExitOnIdle = normalized.allowExitOnIdle ?? true
    this.hooks = normalized.hooks ?? {}

    if (this.min > 0) {
      this.ensureMin()
    }
    this.ensureMaintenanceTimer()
  }

  /** Returns the resolved pool configuration (read-only). */
  get config(): Readonly<PoolConfig> {
    return this.rawConfig
  }

  get totalCount(): number {
    return this.entries.size
  }

  get idleCount(): number {
    return this.idle.length
  }

  get waitingCount(): number {
    return this.waitQueue.size
  }

  /** Returns a point-in-time snapshot of pool state and cumulative counters. */
  stats(): PoolStats {
    let active = 0
    for (const entry of this.entries) {
      if (entry.status === 'active') {
        active++
      }
    }
    return {
      total: this.entries.size,
      idle: this.idle.length,
      active,
      waiting: this.waitQueue.size,
      pendingCreates: this.pendingCreates,
      min: this.min,
      max: this.max,
      closed: this.closed,
      acquiredTotal: this.acquiredTotal,
      releasedTotal: this.releasedTotal,
      createdTotal: this.createdTotal,
      destroyedTotal: this.destroyedTotal,
      dirtyTransactionsTotal: this.dirtyTransactionsTotal,
    }
  }

  /** Borrows a connected `PoolClient` from the pool, creating one or waiting in O(1) queue if needed. */
  async connect(signal?: AbortSignal): Promise<PoolClient> {
    try {
      return await this.connectInternal(signal)
    } catch (err) {
      attachCallerStack(err)
      throw err
    }
  }

  private async connectInternal(signal?: AbortSignal): Promise<PoolClient> {
    const entry = await this.connectEntryInternal(signal)
    return new PoolClient(this, entry)
  }

  private async connectEntryInternal(signal?: AbortSignal): Promise<PooledEntry> {
    if (this.closed) {
      throw new PoolError('POOL_CLOSED', 'Cannot acquire client from a closed Pool')
    }
    if (signal?.aborted) {
      throw new QueryAbortedError('QUERY_ABORTED', 'Pool connect aborted before start', 'not-sent')
    }

    // 1. Try reusing an existing idle connection
    while (true) {
      const entry = this.popHealthyIdleEntry()
      if (!entry) break
      if (this.testOnBorrow) {
        entry.status = 'checking'
        const ok = await this.probeEntry(entry)
        if (!ok || this.closed) {
          this.destroyEntry(entry)
          continue
        }
      }
      return this.activateEntry(entry)
    }

    // 2. If capacity allows, dial a new physical connection
    if (this.entries.size + this.pendingCreates < this.max) {
      return this.acquireWithNewConnection(signal)
    }

    // 3. Otherwise enqueue waiter (O(1) queue + O(1) timeout/abort unlink)
    if (this.waitQueue.size >= this.maxWaitingClients) {
      throw new PoolError(
        'POOL_EXHAUSTED',
        `Pool waiting queue reached maxWaitingClients (${this.maxWaitingClients})`
      )
    }

    return new Promise<PooledEntry>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiter: Waiter = {
        node: undefined,
        signal,
        resolve,
        reject,
        settled: false,
        cleanup: undefined,
      }

      let onAbort: (() => void) | undefined
      if (signal) {
        onAbort = () => {
          if (waiter.settled) return
          waiter.settled = true
          if (waiter.node) {
            this.waitQueue.remove(waiter.node)
          }
          waiter.cleanup?.()
          reject(new QueryAbortedError('QUERY_ABORTED', 'Pool connect aborted', 'not-sent'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      if (this.acquireTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (waiter.settled) return
          waiter.settled = true
          if (waiter.node) {
            this.waitQueue.remove(waiter.node)
          }
          waiter.cleanup?.()
          reject(
            new PoolError(
              'ACQUIRE_TIMEOUT',
              `Timed out waiting for a connection after ${this.acquireTimeoutMs}ms`
            )
          )
        }, this.acquireTimeoutMs)
        timer.unref?.()
      }

      if (signal !== undefined || timer !== undefined) {
        waiter.cleanup = () => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort)
          }
        }
      }

      waiter.node = this.waitQueue.enqueue(waiter)
    })
  }

  /** Convenience helper that acquires a client, executes one query, and releases it. */
  query<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    if (this.closed) {
      const err = new PoolError('POOL_CLOSED', 'Cannot acquire client from a closed Pool')
      attachCallerStack(err)
      return Promise.reject(err)
    }
    const signal = typeof textOrRequest === 'string' ? undefined : textOrRequest.signal
    if (signal?.aborted) {
      const err = new QueryAbortedError(
        'QUERY_ABORTED',
        'Pool connect aborted before start',
        'not-sent'
      )
      attachCallerStack(err)
      return Promise.reject(err)
    }
    if (!this.multiplexQueries) {
      let entry: PooledEntry | undefined
      try {
        entry = this.tryAcquireIdleEntrySync()
      } catch (err) {
        attachCallerStack(err)
        return Promise.reject(err)
      }
      if (entry !== undefined) {
        return entry.conn.query(textOrRequest, values).then(
          (res) => {
            this.releaseEntry(entry, false)
            return res
          },
          (err) => {
            this.releaseEntry(entry, false)
            attachCallerStack(err)
            throw err
          }
        )
      }
      return this.queryExclusive(textOrRequest, values, signal)
    }
    return this.executeShared(textOrRequest, values)
  }

  private executeShared<T>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    if (this.closed) {
      return Promise.reject(
        new PoolError('POOL_CLOSED', 'Cannot acquire client from a closed Pool')
      )
    }

    const shareable =
      typeof textOrRequest === 'string'
        ? AUTOCOMMIT_STATEMENT_RE.test(textOrRequest) &&
          !hasMultipleStatements(textOrRequest) &&
          !mayModifyClientEncoding(textOrRequest)
        : isShareableQuery(textOrRequest)
    if (!shareable) {
      const signal = typeof textOrRequest === 'string' ? undefined : textOrRequest.signal
      return this.queryExclusive(textOrRequest, values, signal)
    }

    if (
      this.idle.length === 0 &&
      this.entries.size + this.pendingCreates >= this.max &&
      this.waitQueue.size === 0
    ) {
      const existing = this.pickSharedLane()
      if (existing !== undefined) {
        existing.inflight++
        return existing.entry!.conn.query(textOrRequest, values).then(
          (res) => {
            this.releaseLaneRef(existing)
            return res
          },
          (err) => {
            this.releaseLaneRef(existing)
            attachCallerStack(err)
            throw err
          }
        )
      }
    }

    let idleEntry: PooledEntry | undefined
    try {
      idleEntry = this.tryAcquireIdleEntrySync()
    } catch (err) {
      attachCallerStack(err)
      return Promise.reject(err)
    }
    if (idleEntry !== undefined) {
      const lane: SharedLane = { entry: idleEntry, inflight: 1 }
      this.sharedLanes.push(lane)
      return idleEntry.conn.query(textOrRequest, values).then(
        (res) => {
          this.releaseLaneRef(lane)
          return res
        },
        (err) => {
          this.releaseLaneRef(lane)
          attachCallerStack(err)
          throw err
        }
      )
    }

    if (
      this.waitQueue.size === 0 &&
      (this.idle.length > 0 || this.entries.size + this.pendingCreates < this.max)
    ) {
      return this.executeSharedCold(snapshotQueryRequest(textOrRequest, values))
    }

    const signal = typeof textOrRequest === 'string' ? undefined : textOrRequest.signal
    return this.queryExclusive(textOrRequest, values, signal)
  }

  private async executeSharedCold<T>(snapshot: QuerySnapshot<T>): Promise<QueryResult<T>> {
    const lane: SharedLane = { inflight: 1 }
    this.sharedLanes.push(lane)
    try {
      const entry = await this.connectEntryInternal(snapshot.signal)
      lane.entry = entry
      if (this.closed) {
        throw new PoolError('POOL_CLOSED', 'Pool is closing')
      }
      return await entry.conn.query(snapshot.request, snapshot.values)
    } catch (err) {
      attachCallerStack(err)
      throw err
    } finally {
      this.releaseLaneRef(lane)
    }
  }

  private pickSharedLane(): SharedLane | undefined {
    let best: SharedLane | undefined
    for (let i = 0; i < this.sharedLanes.length; i++) {
      const lane = this.sharedLanes[i]!
      const conn = lane.entry?.conn
      if (
        conn === undefined ||
        (conn.state !== 'ready' && conn.state !== 'busy') ||
        lane.inflight >= this.maxLaneInflight
      ) {
        continue
      }
      if (best === undefined || lane.inflight < best.inflight) {
        best = lane
      }
    }
    return best
  }

  private releaseLaneRef(lane: SharedLane): void {
    lane.inflight--
    if (lane.inflight === 0) {
      const idx = this.sharedLanes.indexOf(lane)
      if (idx !== -1) {
        this.sharedLanes.splice(idx, 1)
      }
      if (lane.entry !== undefined && lane.entry.status === 'active') {
        this.releaseEntry(lane.entry, false)
      }
    }
  }

  private async queryExclusive<T>(
    textOrRequest: string | QueryRequest<T>,
    values: ReadonlyArray<unknown> | undefined,
    signal: AbortSignal | undefined
  ): Promise<QueryResult<T>> {
    try {
      const entry = await this.connectEntryInternal(signal)
      try {
        return await entry.conn.query(textOrRequest, values)
      } finally {
        this.releaseEntry(entry, false)
      }
    } catch (err) {
      attachCallerStack(err)
      throw err
    }
  }

  private popHealthyIdleEntry(): PooledEntry | undefined {
    while (this.idle.length > 0) {
      const entry = this.idleStrategy === 'fifo' ? this.idle.shift() : this.idle.pop()
      if (!entry) break
      if (this.allowExitOnIdle) {
        entry.conn.ref()
      }
      if (!this.isEntryHealthy(entry)) {
        this.destroyEntry(entry)
        continue
      }
      return entry
    }
    return undefined
  }

  private activateEntry(entry: PooledEntry): PooledEntry {
    entry.status = 'active'
    entry.lastUsedAt = Date.now()
    this.acquiredTotal++
    try {
      this.hooks.onAcquire?.(entry.conn)
    } catch (err) {
      if (this.releaseEntryToClean(entry, entry.conn.state === 'busy', true)) {
        this.returnCleanEntry(entry)
      }
      throw err
    }
    return entry
  }

  private tryAcquireIdleEntrySync(): PooledEntry | undefined {
    if (this.closed || this.testOnBorrow || this.waitQueue.size > 0 || this.idle.length === 0) {
      return undefined
    }
    const entry = this.popHealthyIdleEntry()
    return entry !== undefined ? this.activateEntry(entry) : undefined
  }

  /** Convenience helper that acquires a client, runs a coalesced pipeline, and releases it. */
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options?: { continueOnError?: false; signal?: AbortSignal | undefined }
  ): Promise<Array<QueryResult>>
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options: { continueOnError: true; signal?: AbortSignal | undefined }
  ): Promise<Array<QueryResult & { error?: Error | undefined }>>
  async pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options?: PipelineOptions
  ): Promise<Array<QueryResult & { error?: Error | undefined }>> {
    try {
      const client = await this.connect(options?.signal)
      try {
        if (options?.continueOnError === true) {
          return await client.pipeline(requests, {
            continueOnError: true,
            signal: options.signal,
          })
        }
        return await client.pipeline(requests, {
          continueOnError: false,
          signal: options?.signal,
        })
      } finally {
        client.release()
      }
    } catch (err) {
      attachCallerStack(err)
      throw err
    }
  }

  /** Executes a transaction on a pooled connection with optional automatic retry for safe errors. */
  tx<R>(fn: (tx: Transaction) => Promise<R>, options?: TransactionOptions): Promise<R> {
    if (this.closed) {
      return Promise.reject(
        new PoolError('POOL_CLOSED', 'Cannot start transaction on a closed Pool')
      )
    }
    return runTransactionWithRetry(
      async () => {
        const client = await this.connect(options?.signal)
        try {
          return await client.tx(fn, options)
        } finally {
          client.release()
        }
      },
      options,
      { onRetry: this.hooks.onRetry }
    )
  }

  /** Shuts down the pool, rejects queued waiters, and closes idle and returned connections. */
  async end(): Promise<void> {
    if (this.closingPromise) {
      return this.closingPromise
    }
    this.closed = true
    this.sharedLanes.length = 0

    if (this.maintenanceTimer !== undefined) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = undefined
    }
    if (this.minRetryTimer !== undefined) {
      clearTimeout(this.minRetryTimer)
      this.minRetryTimer = undefined
    }

    const closeErr = new PoolError('POOL_CLOSED', 'Pool is closing')
    for (const waiter of this.waitQueue.clear()) {
      if (!waiter.settled) {
        waiter.settled = true
        waiter.cleanup?.()
        waiter.reject(closeErr)
      }
    }

    while (this.idle.length > 0) {
      const entry = this.idle.pop()
      if (entry) {
        this.destroyEntry(entry)
      }
    }

    for (const entry of [...this.entries]) {
      if (entry.status === 'releasing') {
        this.destroyEntry(entry)
      }
    }

    if (this.entries.size === 0 && this.pendingCreates === 0) {
      return
    }

    this.closingPromise = new Promise<void>((resolve) => {
      this.resolveClosing = resolve
    })
    return this.closingPromise
  }

  close(): Promise<void> {
    return this.end()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.end()
  }

  /** @internal Called by `PoolClient.release()`. */
  releaseEntry(entry: PooledEntry, forceDestroy: boolean): void {
    if (this.releaseEntryToClean(entry, forceDestroy)) {
      this.returnCleanEntry(entry)
    }
  }

  private releaseEntryToClean(
    entry: PooledEntry,
    forceDestroy: boolean,
    suppressHookErrors = false
  ): boolean {
    if (entry.status === 'destroyed' || entry.status === 'releasing') {
      return false
    }
    entry.status = 'releasing'
    this.releasedTotal++
    if (suppressHookErrors) {
      try {
        this.hooks.onRelease?.(entry.conn)
      } catch {
        // Keep waiter-handoff cleanup moving if onRelease throws after onAcquire failed
      }
    } else {
      this.hooks.onRelease?.(entry.conn)
    }

    if (this.closed || forceDestroy || Date.now() >= entry.expiresAt) {
      this.destroyEntryAndReplenish(entry, suppressHookErrors)
      return false
    }

    if (entry.conn.state === 'busy') {
      if (suppressHookErrors) {
        // Destroy busy connections after a failing onAcquire hook so pending async work
        // (including binaryMode preflight queries) cannot execute on a future waiter's lease.
        this.destroyEntryAndReplenish(entry, true)
        return false
      }
      void this.drainAndReturn(entry, suppressHookErrors)
      return false
    }

    if (!this.isEntryHealthy(entry)) {
      this.destroyEntryAndReplenish(entry, suppressHookErrors)
      return false
    }

    return this.prepareReadyEntryForReturn(entry, suppressHookErrors)
  }

  private finishReleaseReadyEntry(entry: PooledEntry, suppressHookErrors = false): void {
    if (this.prepareReadyEntryForReturn(entry, suppressHookErrors)) {
      this.returnCleanEntry(entry)
    }
  }

  private prepareReadyEntryForReturn(entry: PooledEntry, suppressHookErrors = false): boolean {
    if (entry.conn.txStatus !== 'I') {
      this.dirtyTransactionsTotal++
      if (suppressHookErrors) {
        try {
          this.hooks.onDirtyTransaction?.(entry.conn, entry.conn.txStatus)
        } catch {
          // Keep dirty-transaction cleanup moving if hook throws during waiter recovery
        }
      } else {
        this.hooks.onDirtyTransaction?.(entry.conn, entry.conn.txStatus)
      }

      if (this.dirtyTransactionPolicy === 'destroy') {
        this.destroyEntryAndReplenish(entry)
        return false
      }

      void this.rollbackAndReturn(entry)
      return false
    }

    return true
  }

  private async drainAndReturn(entry: PooledEntry, suppressHookErrors = false): Promise<void> {
    const ready = await entry.conn.waitForReady(DEFAULT_WAIT_FOR_READY_MS)
    if (entry.status === 'destroyed') {
      return
    }
    if (!ready || this.closed || !this.isEntryHealthy(entry)) {
      this.destroyEntryAndReplenish(entry)
      return
    }
    this.finishReleaseReadyEntry(entry, suppressHookErrors)
  }

  private async rollbackAndReturn(entry: PooledEntry): Promise<void> {
    try {
      await entry.conn.query({ text: 'ROLLBACK', prepare: false })
    } catch {
      this.destroyEntryAndReplenish(entry)
      return
    }

    if (this.closed || entry.conn.txStatus !== 'I' || !this.isEntryHealthy(entry)) {
      this.destroyEntryAndReplenish(entry)
      return
    }

    this.returnCleanEntry(entry)
  }

  private returnCleanEntry(entry: PooledEntry): void {
    if (this.handOffToWaiter(entry)) {
      return
    }
    if (this.closed) {
      this.destroyEntry(entry)
      this.maybeResolveClosing()
      return
    }
    entry.status = 'idle'
    entry.lastUsedAt = Date.now()
    if (this.allowExitOnIdle) {
      entry.conn.unref()
    }
    this.idle.push(entry)
    this.ensureMaintenanceTimer()
    this.maybeResolveClosing()
  }

  private handOffToWaiter(entry: PooledEntry): boolean {
    while (this.waitQueue.size > 0) {
      const waiter = this.waitQueue.dequeue()
      if (!waiter || waiter.settled) continue
      waiter.settled = true
      waiter.cleanup?.()

      entry.status = 'active'
      entry.lastUsedAt = Date.now()
      this.acquiredTotal++

      try {
        this.hooks.onAcquire?.(entry.conn)
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)))
        if (!this.releaseEntryToClean(entry, false, true)) {
          return true
        }
        continue
      }

      waiter.resolve(entry)
      return true
    }
    return false
  }

  private async acquireWithNewConnection(signal?: AbortSignal): Promise<PooledEntry> {
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined

    let onExternalAbort: (() => void) | undefined
    if (signal) {
      onExternalAbort = () => controller.abort()
      signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    if (this.acquireTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, this.acquireTimeoutMs)
      timer.unref?.()
    }

    try {
      const entry = await this.createEntry(controller.signal)
      if (this.closed) {
        this.destroyEntry(entry)
        this.maybeResolveClosing()
        throw new PoolError('POOL_CLOSED', 'Pool was closed while connecting')
      }
      return this.activateEntry(entry)
    } catch (err) {
      if (timedOut) {
        throw new PoolError(
          'ACQUIRE_TIMEOUT',
          `Timed out acquiring new connection after ${this.acquireTimeoutMs}ms`,
          'not-sent',
          err
        )
      }
      throw err
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      if (signal && onExternalAbort) {
        signal.removeEventListener('abort', onExternalAbort)
      }
    }
  }

  private async createEntry(signal?: AbortSignal): Promise<PooledEntry> {
    this.pendingCreates++
    const now = Date.now()
    const expiresAt =
      this.maxLifetimeMs > 0
        ? now +
          Math.max(1, Math.floor(this.maxLifetimeMs * (1 - Math.random() * this.maxLifetimeJitter)))
        : Number.POSITIVE_INFINITY

    const entry: PooledEntry = {
      // Initialized below once Connection is constructed
      conn: undefined as unknown as Connection,
      createdAt: now,
      expiresAt,
      lastUsedAt: now,
      lastHealthCheckAt: now,
      status: 'checking',
    }

    const userConnHooks = this.rawConfig.connectionHooks
    const connHooks: ConnectionHooks = {
      onNotice: userConnHooks?.onNotice,
      onNotification: userConnHooks?.onNotification,
      onParameterStatus: userConnHooks?.onParameterStatus,
      onError: (err) => {
        userConnHooks?.onError?.(err)
        this.handleEntryDropped(entry, err)
      },
      onEnd: () => {
        userConnHooks?.onEnd?.()
        this.handleEntryDropped(entry)
      },
    }

    const conn = new Connection(this.rawConfig, connHooks)
    entry.conn = conn

    let failed = false
    try {
      await conn.connect(signal)
      this.minBackoffMs = 0
      this.entries.add(entry)
      this.createdTotal++
      this.hooks.onCreate?.(conn)
      return entry
    } catch (err) {
      failed = true
      entry.status = 'destroyed'
      const error = err instanceof Error ? err : new Error(String(err))
      this.hooks.onError?.(error, conn)
      throw err
    } finally {
      this.pendingCreates--
      this.maybeResolveClosing()
      if (failed && !this.closed && this.waitQueue.size > 0) {
        this.pumpWaiters()
      }
    }
  }

  private handleEntryDropped(entry: PooledEntry, err?: Error): void {
    if (entry.status === 'destroyed') {
      return
    }
    const idx = this.idle.indexOf(entry)
    if (idx !== -1) {
      this.idle.splice(idx, 1)
    }
    if (err) {
      this.hooks.onError?.(err, entry.conn)
    }
    this.destroyEntryAndReplenish(entry)
  }

  private destroyEntryAndReplenish(entry: PooledEntry, suppressHookErrors = false): void {
    try {
      this.destroyEntry(entry)
    } catch (err) {
      if (!suppressHookErrors) {
        throw err
      }
    } finally {
      this.pumpCapacityOrMin()
      this.maybeResolveClosing()
    }
  }

  private destroyEntry(entry: PooledEntry): void {
    if (entry.status === 'destroyed') {
      return
    }
    entry.status = 'destroyed'
    const deleted = this.entries.delete(entry)
    try {
      if (deleted) {
        this.destroyedTotal++
        this.hooks.onDestroy?.(entry.conn)
      }
    } finally {
      void entry.conn.close().catch(() => {
        // Ignore socket close error during destruction
      })
    }
  }

  private isEntryHealthy(entry: PooledEntry, now = Date.now()): boolean {
    if (entry.status === 'destroyed') return false
    if (entry.conn.state !== 'ready') return false
    if (now >= entry.expiresAt) return false
    return true
  }

  private async probeEntry(entry: PooledEntry): Promise<boolean> {
    try {
      await entry.conn.query({ text: 'SELECT 1', prepare: false })
      entry.lastHealthCheckAt = Date.now()
      return entry.conn.state === 'ready' && entry.conn.txStatus === 'I'
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.hooks.onHealthCheckFail?.(error, entry.conn)
      return false
    }
  }

  private pumpWaiters(): void {
    if (this.closed) return
    while (this.waitQueue.size > 0 && this.entries.size + this.pendingCreates < this.max) {
      const waiter = this.waitQueue.dequeue()
      if (!waiter || waiter.settled) continue
      waiter.settled = true
      waiter.cleanup?.()
      this.acquireWithNewConnection(waiter.signal).then(waiter.resolve, waiter.reject)
    }
  }

  private pumpCapacityOrMin(): void {
    if (this.closed) return
    this.pumpWaiters()
    this.ensureMin()
  }

  private ensureMin(): void {
    if (this.closed) return
    while (
      this.entries.size + this.pendingCreates < this.min &&
      this.entries.size + this.pendingCreates < this.max
    ) {
      void this.createEntry().then(
        (entry) => {
          if (this.closed) {
            this.destroyEntry(entry)
            this.maybeResolveClosing()
            return
          }
          if (!this.handOffToWaiter(entry)) {
            entry.status = 'idle'
            entry.lastUsedAt = Date.now()
            if (this.allowExitOnIdle) {
              entry.conn.unref()
            }
            this.idle.push(entry)
            this.ensureMaintenanceTimer()
          }
        },
        () => {
          this.scheduleMinRetry()
        }
      )
    }
  }

  private scheduleMinRetry(): void {
    if (this.closed || this.min === 0 || this.minRetryTimer !== undefined) {
      return
    }
    this.minBackoffMs =
      this.minBackoffMs === 0
        ? MIN_REPLENISH_BACKOFF_MS
        : Math.min(MAX_REPLENISH_BACKOFF_MS, this.minBackoffMs * 2)
    this.minRetryTimer = setTimeout(() => {
      this.minRetryTimer = undefined
      this.ensureMin()
    }, this.minBackoffMs)
    if (this.allowExitOnIdle) {
      this.minRetryTimer.unref?.()
    }
  }

  private ensureMaintenanceTimer(): void {
    if (this.closed || this.maintenanceTimer !== undefined) {
      return
    }
    const candidates = [this.idleTimeoutMs, this.maxLifetimeMs, this.healthCheckIntervalMs].filter(
      (v) => v > 0
    )
    if (candidates.length === 0) {
      return
    }
    const minConfigured = Math.min(...candidates)
    const intervalMs = Math.max(
      MIN_MAINTENANCE_INTERVAL_MS,
      Math.min(
        MAX_MAINTENANCE_INTERVAL_MS,
        Math.floor(minConfigured / 2) || MIN_MAINTENANCE_INTERVAL_MS
      )
    )
    this.maintenanceTimer = setInterval(() => {
      this.runMaintenance()
    }, intervalMs)
    if (this.allowExitOnIdle) {
      this.maintenanceTimer.unref?.()
    }
  }

  private runMaintenance(): void {
    if (this.closed || this.idle.length === 0) {
      return
    }
    const now = Date.now()
    const survivors: PooledEntry[] = []
    const toProbe: PooledEntry[] = []
    let remainingTotal = this.entries.size

    for (let i = 0; i < this.idle.length; i++) {
      const entry = this.idle[i]!
      if (!this.isEntryHealthy(entry, now)) {
        this.destroyEntry(entry)
        remainingTotal--
        continue
      }
      if (
        this.idleTimeoutMs > 0 &&
        now - entry.lastUsedAt >= this.idleTimeoutMs &&
        remainingTotal > this.min
      ) {
        this.destroyEntry(entry)
        remainingTotal--
        continue
      }
      if (
        this.healthCheckIntervalMs > 0 &&
        now - entry.lastHealthCheckAt >= this.healthCheckIntervalMs
      ) {
        if (this.allowExitOnIdle) {
          entry.conn.ref()
        }
        entry.status = 'checking'
        toProbe.push(entry)
        continue
      }
      survivors.push(entry)
    }

    this.idle.length = 0
    this.idle.push(...survivors)

    for (const entry of toProbe) {
      this.probeIdleEntry(entry)
    }

    this.ensureMin()
  }

  private probeIdleEntry(entry: PooledEntry): void {
    void this.probeEntry(entry).then((ok) => {
      if (!ok || this.closed) {
        this.destroyEntryAndReplenish(entry)
        return
      }
      this.returnCleanEntry(entry)
    })
  }

  private maybeResolveClosing(): void {
    if (
      this.closed &&
      this.entries.size === 0 &&
      this.pendingCreates === 0 &&
      this.resolveClosing
    ) {
      const resolve = this.resolveClosing
      this.resolveClosing = undefined
      resolve()
    }
  }
}
