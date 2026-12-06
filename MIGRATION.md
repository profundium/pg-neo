# Migrating from `pg` v8 to `pg-neo`

Adopting `pg-neo` happens in two independent steps:

1. **Swap imports to `@pg-neo/compat`**: run existing `pg` / `pg-pool` / `pg-cursor` / `pg-query-stream` code and ORM adapters (Drizzle, Kysely, Knex) directly on the `pg-neo` wire engine.
2. **Adopt native `pg-neo` incrementally**: move hot paths to `Connection`, `Pool`, `pool.tx()`, `pipeline()`, `ClusterPool`, `AbortSignal`, and scoped `TypeRegistry` presets.

---

## Stage 1: Compatibility layer (`@pg-neo/compat`)

Install `@pg-neo/compat`:

```bash
pnpm add @pg-neo/compat
```

Replace package imports:

```diff
- import pg from 'pg'
- import Pool from 'pg-pool'
- import Cursor from 'pg-cursor'
- import QueryStream from 'pg-query-stream'
+ import pg from '@pg-neo/compat'
+ import Pool from '@pg-neo/compat/pool'
+ import Cursor from '@pg-neo/compat/cursor'
+ import QueryStream from '@pg-neo/compat/stream'
```

### Behavioral changes to check before deploying

1. **Strict `libpq` `sslmode` parsing**: `@pg-neo/connection-string` applies PostgreSQL `libpq` `sslmode` semantics (`disable`, `allow`, `prefer`, `require`, `verify-ca`, `verify-full`). If legacy URIs relied on old `pg-connection-string` behavior without CA verification, verify your query parameters (`sslmode=verify-full` vs explicit `ssl: { rejectUnauthorized: false }`).
2. **No `pg-native` (`pg.native === null`)**: C++ libpq bindings are not bundled; native `pg-neo` runs pure TypeScript `FrameReader` and `DataView` codecs.
3. **Configuration hygiene**: prototype-pollution keys (`__proto__`, `constructor`, `prototype`) in URI query parameters are stripped, and malformed multi-host endpoints throw eagerly with passwords redacted.
4. **Transaction-mode PgBouncer**: `pg-neo` defaults to bounded auto-prepare (`prepare: { max: 256 }`) and auto-disables prepared names upon receiving SQLSTATE `26000` or `42P05`, or set `prepare: false` explicitly to avoid the initial fallback round-trip.
5. **PostgreSQL `interval` values**: `@pg-neo/compat` parses `interval` and `interval[]` into `PostgresInterval` objects (`years`, `months`, `days`, `hours`, `minutes`, `seconds`, `milliseconds`, `toPostgres()`, `toISO()`) matching `pg` v8. Native `pg-neo` returns raw PostgreSQL interval strings by default (override via `createTypeRegistry({ parsers: { [OID.INTERVAL]: ... } })` if needed).

---

## Stage 2: Migrating hot paths to native `pg-neo`

### Connections: `pg.Client` -> `Connection`

```diff
- import { Client } from 'pg'
- const client = new Client({ connectionString })
- await client.connect()
- try {
-   const res = await client.query('SELECT $1::int AS n', [1])
- } finally {
-   await client.end()
- }
+ import { Connection } from 'pg-neo'
+ await using conn = await Connection.connect({
+   connectionString,
+   binaryMode: true,
+   types: 'modern',
+ })
+ const res = await conn.query<{ n: number }>('SELECT $1::int AS n', [1])
```

### Pools & transactions: manual `BEGIN`/`COMMIT` -> `Pool.tx()`

```diff
- import { Pool } from 'pg'
- const pool = new Pool({ connectionString, idleTimeoutMillis: 30_000 })
- const client = await pool.connect()
- try {
-   await client.query('BEGIN')
-   await client.query('INSERT INTO items (name) VALUES ($1)', ['widget'])
-   await client.query('COMMIT')
- } catch (err) {
-   await client.query('ROLLBACK')
-   throw err
- } finally {
-   client.release()
- }
+ import { Pool } from 'pg-neo/pool'
+ await using pool = new Pool({ connectionString, idleTimeoutMs: 30_000 })
+ await pool.tx(async (tx) => {
+   await tx.query('INSERT INTO items (name) VALUES ($1)', ['widget'])
+ })
```

Option names in native `pg-neo` use camelCase milliseconds (`idleTimeoutMs`, `acquireTimeoutMs`, `connectTimeoutMs`, `queryTimeoutMs`), while `ConnectionConfig` also accepts `connectionTimeoutMillis` and `query_timeout` aliases.

### Type parsers: mutable `pg.types` -> scoped `TypeRegistry`

```diff
- import pg from 'pg'
- pg.types.setTypeParser(20, (v) => BigInt(v))
+ import { Pool } from 'pg-neo/pool'
+ const pool = new Pool({
+   connectionString,
+   types: 'modern', // returns bigint for int8 and UTC Date timestamps without mutating globals
+ })
```

### Typed error handling: raw SQLSTATE inspection -> `pg-neo/errors`

```ts
import { BudgetExceededError, DatabaseError, PoolError, QueryAbortedError } from 'pg-neo/errors'

if (err instanceof DatabaseError && err.isUniqueViolation()) {
  // SQLSTATE 23505
} else if (err instanceof QueryAbortedError) {
  // AbortSignal / queryTimeoutMs
} else if (err instanceof BudgetExceededError) {
  // maxRows / maxResultBytes / maxQueueDepth (exposes err.limit, err.actual)
} else if (err instanceof PoolError && err.safeToRetry) {
  // outcome === 'not-sent'
}
```
