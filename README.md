# pg-neo

TypeScript PostgreSQL driver for Node.js `>= 20.19.0` implementing wire protocol `v3.0` and `v3.2`, ALPN direct TLS, `DataView` binary codecs, bounded auto-prepare LRU caching, pipelining, read/write `ClusterPool`, and an opt-in `pg` v8 compatibility layer (`@pg-neo/compat`).

## Why a separate core instead of patching `pg` v8

`node-postgres` (`pg` v8) maintains backward compatibility with global mutable `pg.types`, unbounded manual prepared-statement names, runtime `EventEmitter` dispatch on every frame, and legacy `sslmode=require` aliases. Changing those defaults in place breaks existing ecosystem assumptions.

`pg-neo` separates the two responsibilities:

1. **Native core (`pg-neo`)**: removes global parser mutation (`TypeRegistry` presets `'pg8'` and `'modern'`), bounds prepared-statement memory per connection (`prepare: { max: 256 }` with `Close('S')` eviction and PgBouncer `26000`/`42P05` fallback), decodes rows directly from wire buffers via `RowDecoder` and `CellDecoder`s, supports implicit extended-query pipelining alongside `pipeline()` batches and opt-in `Pool` `multiplexQueries`, adds `tx()` with `savepoint()` and retries on `40001`/`40P01`, and enforces explicit memory caps (`maxRows`, `maxResultBytes`, `maxQueueDepth`).
2. **Compatibility layer (`@pg-neo/compat`)**: preserves `pg` v8 `Client`, `Pool`, `Query`, `Cursor`, `QueryStream`, `Submittable`, `TypeOverrides`, and callback/promise contracts for gradual migration and ORM adapters (Drizzle, Kysely, Knex).

## Quick start

```bash
pnpm add pg-neo
```

### Single connection with `await using`

```ts
import { Connection } from 'pg-neo'

await using conn = await Connection.connect({
  connectionString: process.env.DATABASE_URL,
  binaryMode: true,
  types: 'modern', // int8 -> bigint, UTC Date timestamps
})

const { rows } = await conn.query<{ id: bigint; email: string }>(
  'SELECT id, email FROM users WHERE active = $1',
  [true]
)
```

### Pool & transactions with `savepoint()` and retry

```ts
import { Pool } from 'pg-neo/pool'

await using pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  min: 2,
  idleTimeoutMs: 30_000,
  dirtyTransactionPolicy: 'rollback',
})

const order = await pool.tx(
  async (tx) => {
    const inserted = await tx.query<{ id: number }>(
      'INSERT INTO orders (account_id) VALUES ($1) RETURNING id',
      [42]
    )
    await tx.savepoint(async (sp) => {
      await sp.query('INSERT INTO audit_events (order_id) VALUES ($1)', [inserted.rows[0]?.id])
    })
    return inserted.rows[0]
  },
  { isolationLevel: 'serializable', retry: 3 }
)
```

### Pipelining independent queries in one flush

```ts
const [profile, metrics] = await conn.pipeline([
  { text: 'SELECT id, email FROM users WHERE id = $1', values: [42] },
  { text: 'SELECT count(*)::int AS total FROM events WHERE user_id = $1', values: [42] },
])
```

## Workspace packages

| Package                     | Role                                                                                                  | Entrypoints                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `pg-neo`                    | Core driver (`Connection`, `Pool`, `ClusterPool`, `Cursor`, `QueryStream`, `errors`)                  | `.`, `./pool`, `./cursor`, `./stream`, `./errors`, `./protocol`, `./types`, `./connection-string` |
| `@pg-neo/compat`            | `pg` v8 compatibility layer (`Client`, `Pool`, `Query`, `Cursor`, `QueryStream`, `types`, `defaults`) | `.`, `./pool`, `./cursor`, `./stream`, `./types`                                                  |
| `@pg-neo/protocol`          | `FrameReader`, `BorrowedDataRow`, `MessageEncoder`, wire v3.0 / v3.2 framing                          | `.`                                                                                               |
| `@pg-neo/types`             | Immutable `TypeRegistry`, `'pg8'` & `'modern'` presets, `DataView` binary codecs                      | `.`                                                                                               |
| `@pg-neo/connection-string` | Multi-host libpq URI, IPv6, Unix socket, and `sslmode` parser                                         | `.`                                                                                               |

## Benchmarks

Measured against local PostgreSQL 16.16 using [benchmarks/run.mjs](./benchmarks/run.mjs) under `node --disallow-code-generation-from-strings` across 15 interleaved rounds (`Node v26.13.1`, `Apple M3 Max`, `tcp:127.0.0.1`, `pool.max=10`, `800ms/round`, `300ms warmup`). All suites won `15/15` rounds (`p = 6.10e-5`, two-sided sign test) against both `postgres` and `pg`:

| Workload        | `pg-neo` | `pg-neo` (`multiplexQueries`) | `postgres` |     `pg` |  vs best external |
| :-------------- | -------: | ----------------------------: | ---------: | -------: | ----------------: |
| `select1`       | 37,304/s |                      36,681/s |   28,989/s | 31,482/s |             1.17x |
| `point`         | 31,272/s |                      30,893/s |   25,237/s | 20,943/s |             1.25x |
| `concurrent100` |    768/s |                       1,997/s |      238/s |    612/s | 1.25x (3.26x mux) |
| `insert`        | 19,339/s |                      19,417/s |    7,617/s | 14,943/s |             1.30x |
| `pool`          |  2,445/s |                       3,649/s |      426/s |  1,896/s | 1.28x (1.93x mux) |
| `rows10k`       |    295/s |                         298/s |      145/s |     99/s |             2.06x |
| `wide20`        |    737/s |                         736/s |      392/s |    373/s |             1.88x |
| `wide40`        |    667/s |                         669/s |      229/s |    274/s |             2.44x |
| `arrays`        |  1,737/s |                       1,740/s |    1,016/s |    737/s |             1.71x |

Run all 12 TCP workloads locally with:

```bash
pnpm build && npm --prefix benchmarks install --no-package-lock && node --disallow-code-generation-from-strings benchmarks/run.mjs --rounds 15 --duration 800 --warmup 300
```

See [benchmarks/README.md](./benchmarks/README.md) and [docs/docs/concepts/performance.md](./docs/docs/concepts/performance.md) for all 12 TCP workloads, Unix domain socket numbers (up to 93,962/s on `select1`), PG 17/18/19 checks, and methodology.

## Scope & non-goals (`v0.1.0`)

- **Included**: Wire `v3.0`/`v3.2`, ALPN direct TLS (`sslnegotiation: 'direct'`), SCRAM-SHA-256-PLUS (`tls-server-end-point`), auto-prepare LRU, `pipeline()`, `Pool` (`WaitQueue`, direct handoff, `maxLifetimeJitter`, `testOnBorrow`, dirty-tx guard), `ClusterPool` (`least-busy` / `round-robin` / `random`, exponential cooldown, `fallbackToPrimary`), `Cursor`, `QueryStream`, `AbortSignal` + `CancelRequest`, `BudgetExceededError`, and `@pg-neo/compat`.
- **Deferred to future releases**: tagged-template `sql` helper and auto-reconnecting `LISTEN`/`NOTIFY` or `COPY` stream wrappers (low-level `ConnectionHooks.onNotification` is available today).
- **Explicit non-goals**: `pg-native` C bindings (`@pg-neo/compat` exports `native: null`), Node.js `< 20.19.0`, and runtime `new Function` JIT row-builders.

## Documentation & local development

```bash
pnpm install
pnpm docs:dev      # local VitePress documentation server
pnpm docs:build    # production static build into docs/.vitepress/dist
pnpm test          # run workspace test suite
```

See [MIGRATION.md](./MIGRATION.md) for upgrading from `pg` v8, and [ARCHITECTURE.md](./ARCHITECTURE.md) for internal invariants.
