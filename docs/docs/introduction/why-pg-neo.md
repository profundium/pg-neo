# Why pg-neo?

`node-postgres` (`pg` v8) remains reliable and widely supported, yet backward compatibility constrains it to global mutable `pg.types`, unbounded manual prepared statement names, text-only default decoding, and legacy `sslmode=require` aliases. `pg-neo` addresses those structural issues in a separate core while offering `@pg-neo/compat` as an incremental migration bridge.

Note: architectural differences listed below describe wire and memory mechanisms verified in source. Local PostgreSQL benchmarks and the standalone harness live in [Performance & benchmarks](/docs/concepts/performance); measure against your workload before switching hot paths.

## Comparison with legacy `pg` v8

| Capability                      | Legacy `pg` v8                                        | `pg-neo`                                                                                                                                         |
| ------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Wire protocol versions**      | `3.0` only                                            | `3.0` and `3.2` (`negotiatedMinorVersion`)                                                                                                       |
| **TLS negotiation (PG 17+)**    | Standard `SSLRequest` round-trip                      | Standard `SSLRequest` plus direct ALPN (`sslnegotiation: 'direct'`)                                                                              |
| **SCRAM channel binding**       | `SCRAM-SHA-256`                                       | `SCRAM-SHA-256` + `SCRAM-SHA-256-PLUS` (`tls-server-end-point`)                                                                                  |
| **Default wire format**         | Text only (unless third-party patches)                | Text by default (`'pg8'`) with buffer-direct `CellDecoder`s, optional binary mode (`binaryMode: true`) with `DataView` codecs                    |
| **Type parser configuration**   | Global mutable `pg.types` singleton                   | Immutable `TypeRegistry` per pool, connection, or query (`'pg8'` / `'modern'` presets)                                                           |
| **Prepared statements**         | Manual `name` per query, unbounded on server          | Bounded auto-prepare LRU (`max: 256`), `Close('S')` eviction, `0A000` reset, PgBouncer `26000`/`42P05` fallback                                  |
| **Query pipelining**            | Queued sequentially over single promise chain         | Implicit pipelining for concurrent extended queries, coalesced `conn.pipeline()` slabs, and opt-in `Pool` `multiplexQueries`                     |
| **Cancellation & timeouts**     | `statement_timeout` only or manual cancel             | First-class `AbortSignal` + `queryTimeoutMs` + out-of-band `CancelRequest`                                                                       |
| **Transactions & savepoints**   | Manual `BEGIN` / `COMMIT` / `ROLLBACK` boilerplate    | `tx()` helper with nested `savepoint()`, isolation options, and retry on `40001`/`40P01`                                                         |
| **Pool wait queue & health**    | Array queue, minimal lifecycle controls               | O(1) doubly-linked `WaitQueue`, direct handoff, `min` warm pool, `maxLifetimeMs` jitter, dirty-tx guard, `testOnBorrow`, `healthCheckIntervalMs` |
| **Read/Write clustering**       | External libraries or manual multiple pools           | Built-in `ClusterPool` with replica selection strategies, cooldown tracking, and primary failover                                                |
| **Result memory safety**        | Unbounded buffering per query                         | Explicit `maxRows`, `maxResultBytes`, `maxQueueDepth` (`BudgetExceededError`), plus native `Cursor` / `QueryStream`                              |
| **Connection string `sslmode`** | Legacy aliases (`require` weakened unless overridden) | Strict `libpq` semantics in `@pg-neo/connection-string` (`disable`, `allow`, `prefer`, `require`, `verify-ca`, `verify-full`)                    |
| **Resource cleanup**            | Manual `.end()` / `.release()`                        | `Symbol.asyncDispose` (`await using`) on connections, pools, pool clients, cursors, and streams                                                  |

## When to stay on `pg` vs adopt `pg-neo`

- **When `pg` remains the simpler choice**: you rely on `pg-native` libpq C extensions (`@pg-neo/compat` exports `native: null`), depend on monkey-patching private `pg.Client.prototype` internals, or need a proven existing Node.js `< 20.19` deployment.
- **Incremental compatibility (`@pg-neo/compat`)**: Replace `'pg'`, `'pg-pool'`, `'pg-cursor'`, `'pg-query-stream'`, and `'pg-types'` imports with `@pg-neo/compat` subpaths. Existing code using Drizzle, Kysely, Knex, or plain `pg.Pool` inherits bounded prepared statement eviction, strict libpq URI parsing, and safety budgets without rewriting query call sites.
- **Native `pg-neo`**: Adopt `Connection`, `Pool`, `ClusterPool`, `pipeline()`, `tx()`, binary codecs, and `AbortSignal` directly when strict type isolation, cancel propagation, or read/write failover matters.
