# `pg-neo` Architecture (`v0.1.0`)

`pg-neo` is a TypeScript PostgreSQL driver addressing `node-postgres` (`pg` v8) limitations with binary wire codecs, `AbortSignal`/`CancelRequest`, protocol `3.2`, `tx()` with savepoints, auto-prepare LRU, multi-host/read-write routing, `AsyncDisposable`, and a `pg` v8 compatibility layer (`@pg-neo/compat`) for Drizzle, Kysely, Knex, `pg-cursor`, `pg-query-stream`, and `pg-copy-streams`.

## 1. Design Decisions

| Area                        | Decision                                                                                                                                                                                                                                                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Repo and packages**       | `pnpm` workspaces monorepo with 5 packages: `@pg-neo/protocol`, `@pg-neo/types`, `@pg-neo/connection-string`, `pg-neo` (subpath exports `.`, `./pool`, `./protocol`, `./types`, `./connection-string`, `./cursor`, `./stream`, `./errors`), and `@pg-neo/compat`.                                                                  |
| **Runtime and tooling**     | Node `>= 20.19.0`, dual ESM + CJS, `.d.mts`/`.d.cts` declarations, `tsdown` + `tsc --noEmit`, `vitest`, `biome`. No `pg-native`, `process.domain`, or legacy callback-only internals.                                                                                                                                              |
| **Compatibility defaults**  | `@pg-neo/compat` matches `pg` v8 defaults (`int8`/`numeric` -> `string`, `text` mode by default, `require('@pg-neo/compat')` compatible export shape). The `types: 'modern'` preset enables `BigInt` and UTC `Date`; `sslmode` follows libpq semantics.                                                                            |
| **Hot path vs Submittable** | State machine on the hot path (no per-socket EventEmitter fan-out and no `new Function` codegen). Built-in `Cursor`/`QueryStream` (`AsyncIterable` + `Symbol.asyncDispose`) plus `CompatWireConnection` / `submitSubmittable` for third-party `pg-cursor`, `pg-query-stream`, and `pg-copy-streams`.                               |
| **Auto-prepare and pools**  | Enabled by default with a bounded LRU (`max: 256`), `0A000` invalidation, automatic unnamed fallback on `26000`/`42P05` (PgBouncer transaction pooling), and explicit `prepare: false`.                                                                                                                                            |
| **`v0.1.0` scope**          | **v0.1.0**: wire protocol (binary + v3.2), immutable `TypeRegistry`, `AbortSignal`/`CancelRequest`/`AsyncDisposable`, `Pool`/`tx()`/failover/RW-routing, auto-prepare/pipelining/backpressure/budgets, `@pg-neo/compat`.<br>**Future releases**: `sql` tagged templates, `LISTEN/NOTIFY`, and `COPY` async streams with reconnect. |

## 2. Layers and Packages

```
Compat Layer (@pg-neo/compat): Client, Pool, Query, Cursor, QueryStream, CompatWireConnection / submitSubmittable
  └── Pool & Routing (pg-neo): O(1) WaitQueue, LIFO/FIFO Idle, Direct Handoff, min/max, maxLifetime, Dirty-Tx Guard, ClusterPool
        └── Core Engine (pg-neo): Connection State Machine, Pipeline, Backpressure, Result Budgets, AbortSignal + CancelRequest, Auto-Prepare LRU, Native Crypto & ALPN TLS
              ├── @pg-neo/protocol: Chunked FrameReader, BorrowedDataRow, MessageEncoder, Binary & Text, v3.0/v3.2
              ├── @pg-neo/types: Immutable TypeRegistry, pg8/modern presets, DataView Binary & Text Codecs
              └── @pg-neo/connection-string: libpq Multi-Host URI, IPv6, Unix Sockets, Strict sslmode
```

## 3. Implementation Phases

- **Phase 0 — Bootstrap**: `pnpm` workspaces, `tsconfig.base.json`, `tsdown`, `vitest`, `biome`, `docker/docker-compose.yml`.
- **Phase 1 — `@pg-neo/connection-string` + `@pg-neo/protocol`**: URI parser, `FrameReader`, `BorrowedDataRow`, `MessageEncoder`, binary & text `DataRow`, protocol 3.0/3.2, `DatabaseError`/`ProtocolError`, unit + fragmentation tests.
- **Phase 2 — `@pg-neo/types`**: `TypeRegistry`, `pg8` and `modern` presets, binary + text codecs, arrays, `encodeQueryParam`, round-trip tests.
- **Phase 3 — `pg-neo` Core Engine**: transport + SCRAM-SHA-256(-PLUS) + ALPN TLS + multi-host, state-machine `Connection`, `AbortSignal` + `CancelRequest`, auto-prepare LRU + `0A000` invalidation + PgBouncer fallback, pipelining, backpressure, result budgets, error hierarchy.
- **Phase 4 — `pg-neo` Pool, `tx()` & Routing**: O(1) `WaitQueue`, direct handoff, `min`/`max`, `maxLifetime`, dirty-tx guard, health check, `tx()` + savepoints + retry, `ClusterPool`, `Symbol.asyncDispose`.
- **Phase 5 — `@pg-neo/compat` & Live Verification**: compat `Client`/`Pool`, `Cursor`/`QueryStream`, `CompatWireConnection`, verification against PostgreSQL 16/18, PgBouncer, and ORMs (Drizzle, Kysely, Knex).
- **Phase 6 — Docs**: `README.md`, `MIGRATION.md`, and VitePress documentation site.
