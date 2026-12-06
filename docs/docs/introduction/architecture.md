# Architecture

`pg-neo` is structured as a layered monorepo of focused packages. Low-level framing, type codecs, and connection-string parsing have zero external dependencies, while pooling and `pg` v8 compatibility sit cleanly above the core state machine.

## Layer diagram

```text
@pg-neo/compat (Client, Pool, Query, Cursor, QueryStream, TypeOverrides, defaults)
  └── pg-neo/pool (Pool, PoolClient, Transaction, ClusterPool, O(1) WaitQueue)
        ├── pg-neo/cursor & pg-neo/stream (Cursor, QueryStream, RawBatchHandler)
        └── pg-neo Core Engine (Connection state machine, Auto-Prepare LRU, AbortSignal, Budgets)
              ├── @pg-neo/protocol (FrameReader, BorrowedDataRow, MessageEncoder, v3.0 / v3.2)
              ├── @pg-neo/types (Immutable TypeRegistry, pg8 & modern presets, DataView Codecs)
              └── @pg-neo/connection-string (libpq Multi-Host URI, IPv6, Unix Sockets, sslmode)
```

## Design principles

### 1. State machine on the hot path

Legacy Node PostgreSQL drivers route every wire frame through nested `EventEmitter` listeners and generate per-row parser functions at runtime using `new Function`. What happens if the core path drops both?

- `Connection` drives socket reads through `@pg-neo/protocol`'s `FrameReader`.
- `BorrowedDataRow` reads column byte slices directly out of the active `Buffer` slab without allocating an intermediate `DataRow` object per row unless ownership is needed.
- **Accepted trade-off**: `EventEmitter` semantics (`client.on('notice', ...)`, `Submittable`, callbacks) move into `@pg-neo/compat` instead of sharing the native state machine, so native callers use `ConnectionHooks` or `AsyncIterable` cursors rather than `.on('row', ...)`.

### 2. Single-slab encoding and coalesced pipelines

`@pg-neo/protocol`'s `MessageEncoder` writes outgoing frontend packets (`Parse`, `Bind`, `Describe`, `Execute`, `Flush`, `Sync`) into a pre-allocated slab (`65536` bytes by default) and flushes them in a single `socket.write()` call. When `conn.pipeline(...)` receives independent statements, all messages serialize contiguously into one network write instead of paying one syscall and round-trip per `await conn.query()` (under `binaryMode: true`, uncached statements first run an `ensurePrepared()` `Parse`/`Describe`/`Sync` preflight before the coalesced batch write).

- **Accepted trade-off**: `continueOnError: false` (default) wraps the batch in one trailing `Sync`, so any mid-batch PostgreSQL error causes the server to ignore remaining statements in that batch until `Sync`. Callers that need per-statement isolation pass `{ continueOnError: true }` to emit a `Sync` after every item in the same TCP write.

### 3. Immutable per-registry types

Instead of mutating a process-global parser table (`pg.types.setTypeParser`), `@pg-neo/types` models codecs as immutable `TypeRegistry` instances created via `createTypeRegistry()` and derived locally via `registry.withCodecs(...)`. Presets distinguish legacy string safety (`'pg8'`) from native modern JS types (`'modern'`, returning `bigint` for `int8` and UTC `Date` instances).

### 4. Structured failure semantics

Every runtime error class in `pg-neo/errors` inherits from `PgNextError`, `ProtocolError`, or `DatabaseError` and exposes:

- `code`: machine-readable driver or SQLSTATE code
- `outcome`: `'not-sent' | 'unknown' | 'server-error' | 'cancelled'`
- `safeToRetry`: boolean indicating whether retrying the operation on a fresh connection or transaction attempt is safe

`Pool.tx(..., { retry })` uses `safeToRetry` (including SQLSTATE serialization failures `40001` and deadlocks `40P01`) to back off and replay transactions safely.

### 5. Scope boundaries (`v0.1.0` vs future releases)

The `v0.1.0` release delivers the wire engine (`v3.0`/`v3.2`, ALPN direct TLS, SCRAM-SHA-256-PLUS), binary codecs, bounded auto-prepare LRU, pipelining, `Pool`, `tx()` with savepoints, `ClusterPool`, `Cursor`, `QueryStream`, safety budgets, and `@pg-neo/compat`.

Future releases on top of existing internal hooks may add a tagged-template `sql` helper and high-level `LISTEN`/`NOTIFY` and `COPY` async streams with automatic reconnect.
