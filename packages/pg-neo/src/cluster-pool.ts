import { parse as parseConnectionString, type TargetSessionAttrs } from '@pg-neo/connection-string'
import type { PipelineOptions, QueryRequest, QueryResult } from './connection.js'
import { AuthenticationError, ConnectionError, DatabaseError, PoolError } from './errors.js'
import {
  Pool,
  type PoolClient,
  type PoolConfig,
  type PoolHooks,
  type PoolStats,
} from './pool-impl.js'
import type { Transaction, TransactionOptions } from './tx.js'
import { SQLSTATE } from './wire-helpers.js'

/** Target role for explicit `ClusterPool` operations. */
export type ClusterRole = 'write' | 'read'

/** Query routing mode accepted by `ClusterPool.query()`. `'auto'` sends pure read statements to replicas. */
export type ClusterQueryRole = ClusterRole | 'auto'

/** Replica selection load-balancing strategy. */
export type ReplicaStrategy = 'least-busy' | 'round-robin' | 'random'

/** Lifecycle hooks emitted by `ClusterPool`. */
export interface ClusterPoolHooks {
  onReplicaUnhealthy?:
    | ((replicaIndex: number, error: Error, cooldownMs: number) => void)
    | undefined
  onReplicaHealthy?: ((replicaIndex: number) => void) | undefined
  onFailover?: ((fromRole: ClusterRole, toTarget: string, error: Error) => void) | undefined
}

interface ClusterRoutingOptions {
  replicaStrategy?: ReplicaStrategy | undefined
  fallbackToPrimary?: boolean | undefined
  replicaRetryDelayMs?: number | undefined
  maxReplicaRetryDelayMs?: number | undefined
  hooks?: ClusterPoolHooks | undefined
}

/** Explicit primary + replicas cluster configuration. */
export interface ClusterExplicitConfig extends ClusterRoutingOptions {
  primary: string | PoolConfig
  replicas?: ReadonlyArray<string | PoolConfig> | undefined
}

/** Unified multi-host cluster configuration splitting endpoints by `target_session_attrs`. */
export interface ClusterUnifiedConfig extends Omit<PoolConfig, 'hooks'>, ClusterRoutingOptions {
  primary?: undefined
  replicas?: undefined
  primarySessionAttrs?: TargetSessionAttrs | undefined
  replicaSessionAttrs?: TargetSessionAttrs | undefined
  poolHooks?: PoolHooks | undefined
}

/** Configuration accepted by `new ClusterPool(config)`. */
export type ClusterPoolConfig = ClusterExplicitConfig | ClusterUnifiedConfig

/** Snapshot of primary and replica pool metrics. */
export interface ClusterPoolStats {
  primary: PoolStats
  replicas: Array<
    PoolStats & {
      index: number
      healthy: boolean
      consecutiveFailures: number
    }
  >
  closed: boolean
}

interface ReplicaSlot {
  index: number
  pool: Pool
  healthy: boolean
  unhealthyUntil: number
  consecutiveFailures: number
}

function isExplicitConfig(config: ClusterPoolConfig): config is ClusterExplicitConfig {
  return 'primary' in config && config.primary !== undefined
}

function normalizeInputConfig(input: string | PoolConfig): PoolConfig {
  return typeof input === 'string' ? { connectionString: input } : input
}

function applyDefaultSessionAttrs(
  input: string | PoolConfig,
  defaultTsa: TargetSessionAttrs,
  forceOverride = false
): PoolConfig {
  const cfg = normalizeInputConfig(input)
  if (forceOverride) {
    return { ...cfg, target_session_attrs: defaultTsa }
  }
  if (cfg.target_session_attrs !== undefined) {
    return cfg
  }
  if (cfg.connectionString !== undefined) {
    const parsed = parseConnectionString(cfg.connectionString)
    if (parsed.target_session_attrs !== undefined) {
      return cfg
    }
  }
  return { ...cfg, target_session_attrs: defaultTsa }
}

function stripClusterFields(cfg: ClusterUnifiedConfig): PoolConfig {
  const {
    primary: _primary,
    replicas: _replicas,
    primarySessionAttrs: _pAttrs,
    replicaSessionAttrs: _rAttrs,
    replicaStrategy: _strategy,
    fallbackToPrimary: _fb,
    replicaRetryDelayMs: _retry,
    maxReplicaRetryDelayMs: _maxRetry,
    hooks: _hooks,
    poolHooks,
    ...poolCfg
  } = cfg
  return poolHooks ? { ...poolCfg, hooks: poolHooks } : poolCfg
}

function isReplicaFailoverError(err: unknown): boolean {
  if (err instanceof ConnectionError || err instanceof AuthenticationError) {
    return true
  }
  if (err instanceof PoolError) {
    return (
      err.code === 'POOL_EXHAUSTED' ||
      err.code === 'ACQUIRE_TIMEOUT' ||
      err.code === 'NO_AVAILABLE_HOST' ||
      err.code === 'POOL_CLOSED'
    )
  }
  if (err instanceof DatabaseError) {
    return (
      err.code === SQLSTATE.READ_ONLY_SQL_TRANSACTION ||
      err.code === SQLSTATE.ADMIN_SHUTDOWN ||
      err.code === SQLSTATE.CRASH_SHUTDOWN ||
      err.code === SQLSTATE.CANNOT_CONNECT_NOW
    )
  }
  return false
}

const READ_LEADING_RE = /^(?:SELECT|SHOW|EXPLAIN|VALUES)\b/i
const WRITE_GUARD_RE =
  /\b(?:FOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)|INTO|INSERT|UPDATE|DELETE|MERGE)\b/i

function stripLeadingComments(sql: string): string {
  let rest = sql.trimStart()
  for (;;) {
    if (rest.startsWith('--')) {
      const nl = rest.indexOf('\n')
      rest = nl === -1 ? '' : rest.slice(nl + 1).trimStart()
      continue
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/')
      rest = end === -1 ? '' : rest.slice(end + 2).trimStart()
      continue
    }
    break
  }
  return rest
}

/** Classifies a SQL statement conservatively as `'read'` or `'write'`. */
export function classifyQueryRole(sql: string): ClusterRole {
  if (sql.includes(';')) {
    const trimmed = sql.trim()
    const semiIdx = trimmed.indexOf(';')
    if (semiIdx !== -1 && semiIdx < trimmed.length - 1) {
      return 'write'
    }
  }
  const body = stripLeadingComments(sql)
  if (!READ_LEADING_RE.test(body)) {
    return 'write'
  }
  if (WRITE_GUARD_RE.test(body)) {
    return 'write'
  }
  return 'read'
}

/** Read/write cluster router built on top of `Pool` with health tracking and automatic failover. */
export class ClusterPool implements AsyncDisposable {
  readonly primary: Pool
  private readonly replicaSlots: ReplicaSlot[] = []
  private readonly replicaStrategy: ReplicaStrategy
  private readonly fallbackToPrimary: boolean
  private readonly replicaRetryDelayMs: number
  private readonly maxReplicaRetryDelayMs: number
  private readonly hooks: ClusterPoolHooks

  private rrCursor = 0
  private closed = false

  constructor(config: ClusterPoolConfig) {
    this.replicaStrategy = config.replicaStrategy ?? 'least-busy'
    this.fallbackToPrimary = config.fallbackToPrimary ?? true
    this.replicaRetryDelayMs = config.replicaRetryDelayMs ?? 5_000
    this.maxReplicaRetryDelayMs = config.maxReplicaRetryDelayMs ?? 60_000
    this.hooks = config.hooks ?? {}

    if (isExplicitConfig(config)) {
      this.primary = new Pool(applyDefaultSessionAttrs(config.primary, 'read-write'))
      const replicas = config.replicas ?? []
      for (let i = 0; i < replicas.length; i++) {
        const rep = replicas[i]!
        this.replicaSlots.push({
          index: i,
          pool: new Pool(applyDefaultSessionAttrs(rep, 'read-only')),
          healthy: true,
          unhealthyUntil: 0,
          consecutiveFailures: 0,
        })
      }
    } else {
      const basePoolCfg = stripClusterFields(config)
      this.primary = new Pool(
        applyDefaultSessionAttrs(basePoolCfg, config.primarySessionAttrs ?? 'read-write', true)
      )
      this.replicaSlots.push({
        index: 0,
        pool: new Pool(
          applyDefaultSessionAttrs(
            basePoolCfg,
            config.replicaSessionAttrs ?? 'prefer-standby',
            true
          )
        ),
        healthy: true,
        unhealthyUntil: 0,
        consecutiveFailures: 0,
      })
    }
  }

  /** Borrows a client explicitly from `'write'` (primary) or `'read'` (replica with failover). */
  async connect(role: ClusterRole = 'write', signal?: AbortSignal): Promise<PoolClient> {
    this.assertOpen()
    if (role === 'write') {
      return this.primary.connect(signal)
    }

    return this.runOnReplicaWithFailover({
      run: (slot) => slot.pool.connect(signal),
      onFallbackPrimary: () => this.primary.connect(signal),
    })
  }

  /** Executes a query unconditionally against the primary (write) pool. */
  async write<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    this.assertOpen()
    const signal = typeof textOrRequest === 'string' ? undefined : textOrRequest.signal
    const client = await this.primary.connect(signal)
    let destroyOnRelease = false
    try {
      return await client.query(textOrRequest, values)
    } catch (err) {
      if (err instanceof DatabaseError && err.code === SQLSTATE.READ_ONLY_SQL_TRANSACTION) {
        destroyOnRelease = true
        this.hooks.onFailover?.('write', 'primary', err)
      }
      throw err
    } finally {
      client.release(destroyOnRelease)
    }
  }

  /** Executes a read query against healthy replicas, failing over cleanly to other replicas or primary. */
  async read<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>
  ): Promise<QueryResult<T>> {
    this.assertOpen()
    const signal = typeof textOrRequest === 'string' ? undefined : textOrRequest.signal
    return this.runOnReplicaWithFailover({
      run: (slot) => slot.pool.query(textOrRequest, values),
      onFallbackPrimary: () => this.primary.query(textOrRequest, values),
      signal,
      rethrowLastOnAbort: true,
    })
  }

  /** Routes a query according to `role` (`'write'` default, `'read'`, or `'auto'` SQL classification). */
  query<T = Record<string, unknown>>(
    textOrRequest: string | QueryRequest<T>,
    values?: ReadonlyArray<unknown>,
    options?: { role?: ClusterQueryRole | undefined }
  ): Promise<QueryResult<T>> {
    const requested = options?.role ?? 'write'
    const sql = typeof textOrRequest === 'string' ? textOrRequest : textOrRequest.text
    const effectiveRole: ClusterRole =
      requested === 'auto' ? (sql !== undefined ? classifyQueryRole(sql) : 'write') : requested
    return effectiveRole === 'read'
      ? this.read(textOrRequest, values)
      : this.write(textOrRequest, values)
  }

  /** Executes a coalesced query pipeline against primary or replicas. */
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options?: {
      continueOnError?: false
      signal?: AbortSignal | undefined
      role?: ClusterRole | undefined
    }
  ): Promise<Array<QueryResult>>
  pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options: {
      continueOnError: true
      signal?: AbortSignal | undefined
      role?: ClusterRole | undefined
    }
  ): Promise<Array<QueryResult & { error?: Error | undefined }>>
  async pipeline(
    requests: ReadonlyArray<string | QueryRequest>,
    options: PipelineOptions & { role?: ClusterRole | undefined } = {}
  ): Promise<Array<QueryResult & { error?: Error | undefined }>> {
    const client = await this.connect(options.role ?? 'write', options.signal)
    try {
      if (options.continueOnError === true) {
        return await client.pipeline(requests, {
          continueOnError: true,
          signal: options.signal,
        })
      }
      return await client.pipeline(requests, {
        continueOnError: false,
        signal: options.signal,
      })
    } finally {
      client.release()
    }
  }

  /** Executes a transaction on primary, or on a replica when `readOnly: true` and `preferReplica !== false`. */
  async tx<R>(
    fn: (tx: Transaction) => Promise<R>,
    options?: TransactionOptions & { preferReplica?: boolean | undefined }
  ): Promise<R> {
    this.assertOpen()
    if (options?.readOnly === true && options.preferReplica !== false) {
      return this.runOnReplicaWithFailover({
        run: (slot) => slot.pool.tx(fn, options),
        onFallbackPrimary: () => this.primary.tx(fn, options),
      })
    }

    return this.primary.tx(fn, options)
  }

  private async runOnReplicaWithFailover<R>(opts: {
    run: (slot: ReplicaSlot) => Promise<R>
    onFallbackPrimary: () => Promise<R>
    signal?: AbortSignal | undefined
    rethrowLastOnAbort?: boolean
  }): Promise<R> {
    const candidates = this.selectReplicaCandidates()
    let lastError: Error | undefined

    for (const slot of candidates) {
      try {
        const result = await opts.run(slot)
        this.markReplicaHealthy(slot)
        return result
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        lastError = error
        if (!isReplicaFailoverError(err)) {
          throw err
        }
        this.markReplicaUnhealthy(slot, error)
      }
    }

    if (this.fallbackToPrimary) {
      if (lastError) {
        this.hooks.onFailover?.('read', 'primary', lastError)
      }
      return opts.onFallbackPrimary()
    }

    if (opts.rethrowLastOnAbort && opts.signal?.aborted && lastError) {
      throw lastError
    }

    throw new PoolError(
      'NO_AVAILABLE_HOST',
      lastError
        ? `No healthy read replicas available: ${lastError.message}`
        : 'No healthy read replicas configured',
      'not-sent',
      lastError
    )
  }

  /** Returns combined primary + per-replica statistics and health status. */
  stats(): ClusterPoolStats {
    return {
      primary: this.primary.stats(),
      replicas: this.replicaSlots.map((slot) => ({
        ...slot.pool.stats(),
        index: slot.index,
        healthy: slot.healthy,
        consecutiveFailures: slot.consecutiveFailures,
      })),
      closed: this.closed,
    }
  }

  async end(): Promise<void> {
    this.closed = true
    await Promise.all([this.primary.end(), ...this.replicaSlots.map((s) => s.pool.end())])
  }

  close(): Promise<void> {
    return this.end()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.end()
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PoolError('POOL_CLOSED', 'Cannot execute operations on a closed ClusterPool')
    }
  }

  private selectReplicaCandidates(): ReplicaSlot[] {
    const now = Date.now()
    const eligible = this.replicaSlots.filter((slot) => slot.healthy || now >= slot.unhealthyUntil)
    if (eligible.length <= 1) {
      return eligible
    }

    if (this.replicaStrategy === 'round-robin') {
      const start = this.rrCursor % eligible.length
      this.rrCursor = (this.rrCursor + 1) % eligible.length
      return [...eligible.slice(start), ...eligible.slice(0, start)]
    }

    if (this.replicaStrategy === 'random') {
      const start = Math.floor(Math.random() * eligible.length)
      return [...eligible.slice(start), ...eligible.slice(0, start)]
    }

    // least-busy: prefer fewest active+waiting, then most idle
    return [...eligible].sort((a, b) => {
      const sa = a.pool.stats()
      const sb = b.pool.stats()
      const loadDiff = sa.active + sa.waiting - (sb.active + sb.waiting)
      if (loadDiff !== 0) return loadDiff
      return sb.idle - sa.idle
    })
  }

  private markReplicaUnhealthy(slot: ReplicaSlot, error: Error): void {
    slot.healthy = false
    slot.consecutiveFailures++
    const cooldown = Math.min(
      this.maxReplicaRetryDelayMs,
      this.replicaRetryDelayMs * 2 ** (slot.consecutiveFailures - 1)
    )
    slot.unhealthyUntil = Date.now() + cooldown
    this.hooks.onReplicaUnhealthy?.(slot.index, error, cooldown)
  }

  private markReplicaHealthy(slot: ReplicaSlot): void {
    if (!slot.healthy) {
      slot.healthy = true
      slot.consecutiveFailures = 0
      slot.unhealthyUntil = 0
      this.hooks.onReplicaHealthy?.(slot.index)
    }
  }
}
