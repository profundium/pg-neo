# ClusterPool (Primary / Replica routing)

`ClusterPool` (`pg-neo/pool`) routes read and write traffic across a primary node and zero or more read replicas, tracks unhealthy replicas with exponential cooldown backoff, and falls back to the primary when configured.

## Two configuration styles

### Explicit primary and replicas

Use `ClusterExplicitConfig` when your primary and replica endpoints are separate connection configs or URIs:

```ts
import { ClusterPool } from 'pg-neo/pool'

await using cluster = new ClusterPool({
  primary: {
    connectionString: process.env.PRIMARY_DATABASE_URL,
    max: 15,
  },
  replicas: [
    { connectionString: process.env.REPLICA_1_URL, max: 20 },
    { connectionString: process.env.REPLICA_2_URL, max: 20 },
  ],
  replicaStrategy: 'least-busy',
  fallbackToPrimary: true,
  replicaRetryDelayMs: 5_000,
  maxReplicaRetryDelayMs: 60_000,
})
```

### Unified multi-host discovery (`ClusterUnifiedConfig`)

Provide a single base `ConnectionConfig` (such as a multi-host `postgres://h1,h2,h3/app` URI) and `ClusterPool` automatically creates one pool targeting `primarySessionAttrs` (default `'read-write'`) and one replica pool targeting `replicaSessionAttrs` (default `'prefer-standby'`):

```ts
const cluster = new ClusterPool({
  connectionString: 'postgres://pg-1:5432,pg-2:5432,pg-3:5432/app',
  primarySessionAttrs: 'read-write',
  replicaSessionAttrs: 'prefer-standby',
  max: 15,
})
```

## Routing reads and writes

`ClusterPool` exposes explicit role methods (`read()` / `write()`) as well as opt-in SQL classification via `{ role: 'auto' }`:

```ts
// Explicit read -> chooses healthy replica using replicaStrategy
const catalog = await cluster.read('SELECT id, sku FROM products WHERE in_stock = $1', [true])

// Explicit write -> always targets primary
await cluster.write('INSERT INTO orders (user_id) VALUES ($1)', [42])

// Opt-in classification via classifyQueryRole(sql)
const items = await cluster.query('SELECT * FROM orders WHERE user_id = $1', [42], { role: 'auto' }) // -> read
await cluster.query('UPDATE orders SET paid = true WHERE id = $1', [99], { role: 'auto' }) // -> write

// Default cluster.query(...) uses role: 'write' (primary) for read-after-write consistency
const fresh = await cluster.query('SELECT * FROM orders WHERE id = $1', [99])
```

### How `classifyQueryRole(sql)` works

`classifyQueryRole(sql)` strips leading SQL whitespace and comments (`-- ...` and `/* ... */`), checks the first keyword, and returns `'read'` only for statements starting with `SELECT`, `SHOW`, `EXPLAIN`, or `VALUES` without locking clauses (`FOR UPDATE`, `FOR SHARE`, `FOR NO KEY UPDATE`, `FOR KEY SHARE`). All other statements—including all `WITH ...` CTEs—default conservatively to `'write'` on the primary.

### Transactions on `ClusterPool`

- `cluster.tx(fn, options?)` runs on `primary` by default.
- Pass `{ readOnly: true }` (with optional `preferReplica`, default `true`) when executing strictly read-only analytical queries that do not depend on immediately prior writes.

### Trade-off: replication lag and causal reads

`classifyQueryRole(sql)` inspects SQL syntax locally — it has no visibility into WAL replay lag on PostgreSQL replicas. An auto-routed `SELECT` (`{ role: 'auto' }`) immediately after an `INSERT` or `COMMIT` can read stale state from a lagging replica unless callers omit `{ role: 'auto' }` (defaulting to `'write'`) or run the read inside the same `cluster.tx(...)` block.

<ClusterFailoverDiagram />

## Replica selection strategies & failover

| `replicaStrategy`        | Selection behavior                                              |
| ------------------------ | --------------------------------------------------------------- |
| `'least-busy'` (default) | Picks the healthy replica with the lowest active pressure score |
| `'round-robin'`          | Rotates cyclically across currently healthy replicas            |
| `'random'`               | Picks uniformly at random among healthy replicas                |

When a replica checkout or query fails with a transport/failover error (`ConnectionError`, `AuthenticationError`, pool saturation/closed `PoolError` codes, or SQLSTATE `25006`, `57P01`, `57P02`, `57P03`):

1. `ClusterPool` marks that replica unhealthy until `now + cooldown`, doubling cooldown up to `maxReplicaRetryDelayMs`.
2. `hooks.onReplicaUnhealthy(replicaIndex, error, cooldownMs)` fires.
3. If `fallbackToPrimary: true` (default) and no healthy replicas remain, `hooks.onFailover(fromRole, toTarget, error)` fires and traffic routes to `primary` transparently until a replica clears its cooldown and triggers `hooks.onReplicaHealthy(replicaIndex)`.
4. If `fallbackToPrimary: false` and all replicas are unhealthy, a `PoolError` (`'NO_AVAILABLE_HOST'`) is thrown.
