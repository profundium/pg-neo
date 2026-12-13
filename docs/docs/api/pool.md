# Pool, Transactions & ClusterPool API

Entrypoint: `pg-neo/pool` (also re-exported from `pg-neo`)

## `Pool`

Bounded connection pool built around an O(1) doubly-linked `WaitQueue`, direct waiter handoff, dirty-transaction guards, and lifetime jitter.

### `PoolConfig`

Extends `ConnectionConfig` with:

| Option                   | Type                      | Default      | Description                                                                                                                             |
| :----------------------- | :------------------------ | :----------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `max`                    | `number`                  | `10`         | Maximum total open and connecting slots                                                                                                 |
| `min`                    | `number`                  | `0`          | Target idle warm slots maintained while pool is open                                                                                    |
| `acquireTimeoutMs`       | `number`                  | `30_000`     | Max wait for checkout before `PoolError('ACQUIRE_TIMEOUT')`                                                                             |
| `idleTimeoutMs`          | `number`                  | `30_000`     | Closes idle slots above `min` after inactivity                                                                                          |
| `maxLifetimeMs`          | `number`                  | `0`          | Max lifetime per connection (`0` disables rotation)                                                                                     |
| `maxLifetimeJitter`      | `number`                  | `0.1`        | Spread factor clamped to `[0, 0.5]` preventing thundering-herd reconnects                                                               |
| `idleStrategy`           | `'lifo' \| 'fifo'`        | `'lifo'`     | Reuse warm cache-hot slots (`'lifo'`) or spread load (`'fifo'`)                                                                         |
| `maxWaitingClients`      | `number`                  | `1024`       | Bounded waiter capacity before `PoolError('POOL_EXHAUSTED')`                                                                            |
| `dirtyTransactionPolicy` | `'rollback' \| 'destroy'` | `'rollback'` | Action when a released client has `txStatus !== 'I'`                                                                                    |
| `healthCheckIntervalMs`  | `number`                  | `0`          | Background probe interval (`0` disables)                                                                                                |
| `testOnBorrow`           | `boolean`                 | `false`      | Validates slot readiness before handing it to a caller                                                                                  |
| `allowExitOnIdle`        | `boolean`                 | `true`       | Calls `.unref()` on idle sockets so Node.js exits cleanly                                                                               |
| `multiplexQueries`       | `boolean`                 | `false`      | Shares established connections across eligible autocommit `pool.query()` calls up to `maxQueueDepth` when `queryTimeoutMs` is not `> 0` |
| `hooks`                  | `PoolHooks`               | —            | Acquisition, release, connect, error lifecycle callbacks                                                                                |
| `connectionHooks`        | `ConnectionHooks`         | —            | Passed down to every underlying `Connection`                                                                                            |

### `Pool` Methods & `PoolClient`

| Method                  | Signature                                                                                                 | Behavior                                                                                                            |
| :---------------------- | :-------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| `connect`               | `connect(signal?: AbortSignal): Promise<PoolClient>`                                                      | Checks out an exclusive `PoolClient`                                                                                |
| `query`                 | `query<T>(sqlOrRequest: string \| QueryRequest<T>, values?: readonly unknown[]): Promise<QueryResult<T>>` | Borrows an exclusive slot (or dispatches onto a shared established lane when `multiplexQueries: true` and eligible) |
| `pipeline`              | `pipeline<T>(requests: T, options?: PipelineOptions)`                                                     | Runs an atomic or coalesced pipeline on one checked-out slot                                                        |
| `tx`                    | `tx<R>(fn: (tx: Transaction) => Promise<R>, options?: TransactionOptions): Promise<R>`                    | Opens `BEGIN`, invokes `fn`, commits or rolls back, with optional retries                                           |
| `stats`                 | `stats(): PoolStats`                                                                                      | Snapshot of `total`, `idle`, `active`, `waiting`, `pendingCreates`, and cumulative counters                         |
| `end` / `close`         | `end(): Promise<void>` / `close(): Promise<void>`                                                         | Drains active clients/waiters and closes all underlying connections                                                 |
| `[Symbol.asyncDispose]` | `[Symbol.asyncDispose](): Promise<void>`                                                                  | Delegates to `close()`                                                                                              |

`PoolClient` exposes `Connection`'s `query`, `pipeline`, `cursor`, and `stream`, adds `tx`, and provides underlying connection state via `client.connection` (`client.connection.state`, `client.connection.txStatus`), plus:

- `release(destroyOrError?: boolean | Error): void` — returns slot to the pool (idempotent after first call; marks `CLIENT_RELEASED` on subsequent queries)
- `[Symbol.asyncDispose](): Promise<void>` — supports `await using client = await pool.connect()`.

## `Transaction` & `TransactionOptions`

```ts
export type IsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'serializable'

export interface TransactionRetryOptions {
  maxRetries?: number // default: 0
  baseDelayMs?: number // default: 50
  maxDelayMs?: number // default: 2000
  jitter?: boolean // default: true
  shouldRetry?: (error: unknown, attempt: number) => boolean
}

export interface TransactionOptions {
  isolationLevel?: IsolationLevel
  readOnly?: boolean
  deferrable?: boolean
  retry?: number | TransactionRetryOptions
  signal?: AbortSignal
}
```

Inside `pool.tx(async (tx) => { ... })`:

- `tx.query(...)` and `tx.pipeline(...)` execute within the transaction block.
- `tx.savepoint(fn)` (aliased as `tx.tx(fn)`) allocates an internal counter `SAVEPOINT pg_neo_sp_N`, executes `fn`, runs `RELEASE SAVEPOINT` on resolve or `ROLLBACK TO SAVEPOINT` on throw.
- When `retry` is configured and the top-level block throws a transient error (`40001` serialization failure or `40P01` deadlock by default), `runTransactionWithRetry` rolls back, waits with exponential jittered backoff, and restarts the transaction.

## `ClusterPool`

Routes reads and writes across one primary `Pool` and zero or more replica `Pool` instances.

### Configuration Forms

```ts
export interface ClusterExplicitConfig extends ClusterRoutingOptions {
  primary: PoolConfig | string
  replicas?: readonly (PoolConfig | string)[]
}

export interface ClusterUnifiedConfig extends Omit<PoolConfig, 'hooks'>, ClusterRoutingOptions {
  connectionString?: string // multi-host URI; primary and replica pools split by target_session_attrs
  primary?: undefined
  replicas?: undefined
  primarySessionAttrs?: TargetSessionAttrs
  replicaSessionAttrs?: TargetSessionAttrs
  poolHooks?: PoolHooks
}
```

`ClusterRoutingOptions` includes:

- `replicaStrategy`: `'least-busy' | 'round-robin' | 'random'` (defaults to `'least-busy'`).
- `fallbackToPrimary`: `boolean` (defaults to `true`).
- `replicaRetryDelayMs`: defaults to `5_000`; doubles on repeated failure up to `maxReplicaRetryDelayMs` (`60_000` default).
- `hooks`: `ClusterPoolHooks`.

### Methods & Classification

| Member                                                                           | Behavior                                                                                                                               |
| :------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| `primary`                                                                        | Exposes the underlying primary `Pool` instance                                                                                         |
| `connect(role?: 'read' \| 'write', signal?: AbortSignal)`                        | Borrows a client from primary (`'write'`) or healthy replica (`'read'`)                                                                |
| `write(sqlOrRequest, values?)`                                                   | Forces primary execution                                                                                                               |
| `read(sqlOrRequest, values?)`                                                    | Selects a healthy replica (or primary if `fallbackToPrimary: true` and all replicas are in cooldown)                                   |
| `query(sqlOrRequest, values?, options?: { role?: 'read' \| 'write' \| 'auto' })` | Defaults to `'write'` (primary); pass `{ role: 'auto' }` to classify via `classifyQueryRole(sql)`                                      |
| `pipeline(requests, options?)`                                                   | Routes using `options?.role ?? 'write'` (does not call `classifyQueryRole`)                                                            |
| `tx(fn, options?)`                                                               | Uses a replica when `options?.readOnly === true && options.preferReplica !== false` (with primary fallback); otherwise runs on primary |
| `classifyQueryRole(sql: string): 'read' \| 'write'`                              | Returns `'read'` for leading `SELECT`/`SHOW`/`EXPLAIN`/`VALUES` without locking clauses; otherwise `'write'`                           |
| `stats(): ClusterPoolStats`                                                      | Returns primary and per-replica `PoolStats` plus cooldown state                                                                        |

## `WaitQueue<T>`

Intrusive O(1) doubly-linked FIFO queue (`WaitQueue<T>`) supporting O(1) arbitrary waiter cancellation on abort or timeout, exposed for instrumentation and custom pooling tests.
