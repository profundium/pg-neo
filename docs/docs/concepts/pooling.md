# Pooling & transactions

`Pool` (`pg-neo/pool`) manages connection concurrency with an O(1) doubly-linked `WaitQueue`, direct handoff to waiting callers, real minimum warm connections, jittered connection lifetimes, dirty-transaction cleanup, and built-in transaction/retry helpers.

## Creating and using a Pool

```ts
import { Pool } from 'pg-neo/pool'

await using pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  min: 4,
  acquireTimeoutMs: 10_000,
  idleTimeoutMs: 30_000,
  maxLifetimeMs: 30 * 60_000,
  maxLifetimeJitter: 0.1,
  idleStrategy: 'lifo',
  dirtyTransactionPolicy: 'rollback',
})

// Ad-hoc single query (auto checkout + release)
const { rows } = await pool.query('SELECT id, name FROM projects WHERE active = $1', [true])

// Explicit connection checkout
await using client = await pool.connect()
await client.query('SET LOCAL lock_timeout = $1', ['2s'])
```

### Pool lifecycle guarantees

- **O(1) `WaitQueue` + Direct Handoff**: When all `max` connections are checked out, callers wait in a doubly-linked FIFO queue (`enqueue`, `remove` on abort in O(1)). When a `PoolClient` releases a healthy connection, it is handed directly to the next waiter without bouncing through idle lists.
- **LIFO vs FIFO idle selection**: Defaults to `'lifo'` so hot connections keep warm backend caches and prepared statements, while `'fifo'` rotates connections evenly.
- **Real `min` warm maintenance**: Rebuilds closed/expired connections in the background to maintain `min` open sockets (up to pool end).
- **`maxLifetimeMs` + jitter**: Rotates long-lived connections gently around `maxLifetimeMs * (1 ± maxLifetimeJitter)` (clamped `[0, 0.5]`) instead of expiring an entire pool simultaneously.
- **Dirty transaction guard**: If a `PoolClient` is released while `conn.txStatus !== 'I'` (`'T'` or `'E'`), `'rollback'` automatically executes `ROLLBACK` before returning the socket to idle (or destroys the socket on failure), while `'destroy'` closes it immediately and fires `hooks.onDirtyTransaction`.
- **Health checks**: Configure `testOnBorrow: true` or background `healthCheckIntervalMs` pings (`SELECT 1` style idle validation).

### What breaks without bounded wait queues and dirty-tx guards?

Unbounded waiter queues let traffic spikes turn a slow database into Node.js out-of-memory failures as unresolved promises accumulate without limit; `maxWaitingClients: 1024` and `acquireTimeoutMs: 30_000` force overload to surface early as `PoolError('POOL_EXHAUSTED')` or `PoolError('ACQUIRE_TIMEOUT')`. Meanwhile, returning an uncommitted client without resetting `txStatus` silently inherits the previous request's open snapshot or `25P02` aborted-transaction state onto the next caller (`dirtyTransactionPolicy: 'destroy'` avoids even the `ROLLBACK` round-trip when strict isolation is preferred over slot reuse).

### Opt-in query multiplexing (`multiplexQueries`)

By default (`multiplexQueries: false`), every `pool.query()` acquires an exclusive connection slot so concurrent callers never interleave session state. Setting `multiplexQueries: true` enables shared-lane dispatch for high-concurrency `pool.query()` bursts once all `max` connections are active (as long as `queryTimeoutMs` is not `> 0`), routing eligible calls onto established busy connections up to `maxQueueDepth` in-flight operations per lane:

```ts
await using pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  multiplexQueries: true,
})
```

Multiplexing applies only to single-statement autocommit `SELECT`, `WITH`, `INSERT`, `UPDATE`, `DELETE`, `VALUES`, or `TABLE` queries without `name`, `prepare: false`, `signal`, or positive `timeoutMs`. `pool.connect()`, `pool.tx()`, `pool.pipeline()`, and ineligible queries always acquire an exclusive slot. Because multiplexed callers share underlying connections, keep `multiplexQueries: false` when `pool.query()` changes session settings, relies on temporary tables or advisory locks, or depends on `queryTimeoutMs`.

<PoolWaitDiagram />

## Transactions and savepoints (`tx()`)

`pool.tx(fn, options?)` checks out a connection, begins a transaction (`buildBeginSql(options)`), invokes `fn(tx)`, commits on success, rolls back on error, and releases the client automatically:

```ts
const summary = await pool.tx(
  async (tx) => {
    await tx.query('UPDATE wallets SET balance = balance - $1 WHERE id = $2', [500, fromId])

    // Nested savepoint rolls back only this inner scope if it throws
    await tx.savepoint(
      async (sp) => {
        await sp.query('INSERT INTO promo_bonus (user_id, amount) VALUES ($1, $2)', [toId, 25])
      },
      { name: 'apply_bonus' }
    )

    return { debited: 500 }
  },
  {
    isolationLevel: 'serializable',
    readOnly: false,
    deferrable: false,
    retry: {
      maxRetries: 3,
      baseDelayMs: 25,
      maxDelayMs: 400,
      jitter: true,
    },
  }
)
```

### Automatic retries on transient database errors

When `retry` is set (either a number like `retry: 3` or a `TransactionRetryOptions` object):

- `pg-neo` rolls back the failed attempt and checks `err.safeToRetry` (or a custom `shouldRetry(err, attempt)` predicate).
- Built-in `DatabaseError.safeToRetry` covers serialization failures (`40001` — `isSerializationFailure()`) and deadlocks (`40P01` — `isDeadlock()`).
- Retries wait using exponential backoff with optional jitter before acquiring a fresh attempt.

## Pool observability (`stats()` and `PoolHooks`)

Inspect pool pressure via `pool.stats()`:

```ts
const stats = pool.stats()
// { total, idle, active, waiting, pendingCreates, min, max, closed, acquiredTotal, releasedTotal, createdTotal, destroyedTotal, dirtyTransactionsTotal }
```

Attach `PoolHooks` in `PoolConfig.hooks` for metrics, tracing, and logging (`onCreate`, `onAcquire`, `onRelease`, `onDestroy`, `onError`, `onDirtyTransaction`, `onHealthCheckFail`, `onRetry`).
