# Querying & pipelining

`pg-neo` executes both Simple Query (`Query` wire message, no parameters) and Extended Query (`Parse` / `Bind` / `Describe` / `Execute` / `Sync`) flows through `conn.query()`, `pool.query()`, and `pipeline()`.

## Simple vs Extended queries

For `conn.query()` and `pool.query()`, when you pass SQL without `values` or `name` **and** either the SQL contains multiple semicolon-separated statements (regardless of `binaryMode` or `binary`) or `prepare: false` is set without `binaryMode`/`binary`, `pg-neo` uses the Simple Query protocol (emitting per-statement results via `onSimpleResult` when supplied). Otherwise—including `pipeline()` calls, single-statement SQL strings under default `prepare: { max: 256 }`, or whenever `values`, `binary`, or `name` are present—`pg-neo` runs Extended Query:

```ts
// Single-statement SQL (uses Extended Query when auto-prepare is active, or Simple Query with prepare: false)
const now = await conn.query<{ now: Date }>('SELECT NOW() AS now')

// Explicit Simple Query (no Parse/Bind round-trip)
const simple = await conn.query({ text: 'SELECT NOW() AS now', prepare: false })

// Parameterized extended query ($1, $2, ...)
const user = await conn.query<{ id: number; email: string }>(
  'SELECT id, email FROM users WHERE org_id = $1 AND active = $2',
  [10, true]
)

// Full request object with per-query overrides
const rows = await conn.query<[number, string]>({
  text: 'SELECT id, email FROM users WHERE org_id = $1',
  values: [10],
  rowMode: 'array',
  binary: true,
  name: 'get_active_users',
})
```

### `rowMode`: `'object'` vs `'array'`

- `'object'` (default): each entry in `result.rows` is an object keyed by column name.
- `'array'`: each entry in `result.rows` is a positional tuple matching `result.fields`, avoiding object key allocation and column-name collisions in `JOIN`s.

## Automatic prepared statement LRU

By default (`prepare: { max: 256 }`), parameterized queries are automatically prepared once per connection under generated names (`_pgn_<random>_<counter>`) and reused via `PreparedStatementCache`:

1. Cache key combines `(sql, paramOids, explicitName)`.
2. When a connection exceeds `max` cached statements, the least recently used statement is evicted and `Close('S', name)` is sent to free backend memory.
3. If PostgreSQL returns `0A000` (`cached plan must not change result type` after DDL changes), `pg-neo` invalidates the stale entry, re-parses, and retries automatically.
4. If a transaction/statement pooler (PgBouncer or Odyssey) returns `26000` (`invalid_sql_statement_name`) or `42P05` (`duplicate_prepared_statement`), `pg-neo` automatically falls back to unnamed prepared execution (`isAutoPrepareDisabled` becomes `true` for that connection).

Disable auto-prepare explicitly when targeting transaction-mode poolers by setting `prepare: false` in `ConnectionConfig`, `PoolConfig`, or on individual `QueryRequest` objects.

### When auto-prepare loses

Auto-prepare trades an extra LRU lookup and `Close('S')` frame for avoiding repeat `Parse`/`Describe` CPU work on PostgreSQL. If an application constructs ad-hoc SQL strings with varying constants inline or hundreds of dynamic `IN (...)` shapes instead of fixed `$1` templates, the 256-slot LRU thrashes (`Close('S')` + re-`Parse` on every call). Parameterize values or pass `prepare: false` on dynamic reporting queries.

<QueryWireDiagram />

## Request pipelining

Sequential `await conn.query(...)` calls serialize one network round-trip after another. Concurrent extended-mode `conn.query(...)` calls issued in parallel (for example via `Promise.all`) are automatically pipelined onto the wire without waiting for prior `ReadyForQuery` frames whenever the query has no `signal`, no positive timeout, and is not a `COPY` statement, with selective socket corking coalescing pipelined writes into fewer syscalls.

For explicit multi-statement batches on one connection or checked-out `PoolClient`, use `pipeline()` to encode every request into a single contiguous `MessageEncoder` slab with per-batch `continueOnError` control and `ensurePrepared()` preflight when `binaryMode: true` is active and statements are uncached:

```ts
const [orders, invoices, balance] = await conn.pipeline([
  { text: 'SELECT * FROM orders WHERE account_id = $1 LIMIT 20', values: [42] },
  { text: 'SELECT * FROM invoices WHERE account_id = $1 LIMIT 20', values: [42] },
  { text: 'SELECT balance FROM accounts WHERE id = $1', values: [42] },
])
```

### Error handling modes in `pipeline()`

`PipelineOptions` supports two error strategies:

- **`continueOnError: false` (default)**: Wraps the batch with a trailing `Sync`. If statement `k` fails on the server, PostgreSQL skips the remaining statements until `Sync` and rejects the `pipeline()` promise on that failure.
- **`continueOnError: true`**: Emits an individual `Sync` after each statement in the same TCP write. The returned array has one slot per input request; failed slots include `error?: Error` alongside an empty `QueryResult` instead of aborting the rest of the batch:

```ts
const results = await conn.pipeline(
  [
    { text: 'SELECT 1 AS ok' },
    { text: 'SELECT * FROM missing_table' },
    { text: 'SELECT 2 AS still_runs' },
  ],
  { continueOnError: true }
)

for (const res of results) {
  if (res.error) {
    console.warn('Statement failed:', res.error.message)
  } else {
    console.log(res.rows)
  }
}
```
