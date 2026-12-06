# Migrating from `pg` v8

You can adopt `pg-neo` in two stages: switching imports to `@pg-neo/compat`, followed by incremental adoption of native `pg-neo` APIs (`Connection`, `Pool`, `ClusterPool`, `tx()`, `pipeline()`, `AbortSignal`, `Symbol.asyncDispose`).

## Option A: Compatibility layer via `@pg-neo/compat`

Install `@pg-neo/compat`:

::: code-group

```bash [pnpm]
pnpm add @pg-neo/compat
```

```bash [npm]
npm install @pg-neo/compat
```

:::

Replace your `pg*` imports:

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

Or map `"pg"` in your bundler / TypeScript config / package manager while keeping application code unchanged.

### Notable behavioral differences to check

1. **Strict `sslmode` semantics in connection strings**: `@pg-neo/connection-string` follows standard PostgreSQL `libpq` `sslmode` rules (`require`, `verify-ca`, `verify-full`). If a legacy connection string relies on `pg-connection-string`'s old quirks without CA verification, verify whether `?sslmode=verify-full` or explicit `ssl: { rejectUnauthorized: false }` matches your infrastructure.
2. **No `pg-native` bindings**: `@pg-neo/compat` exports `native: null`. Remove `pg.native` usage; native `pg-neo` uses `Buffer`/`DataView` codecs and `MessageEncoder` slabs in pure TypeScript.
3. **Strict config validation**: Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) in URL query parameters are stripped automatically, and malformed multi-host URIs fail eagerly with descriptive errors (passwords redacted).
4. **PostgreSQL `interval` decoding**: `@pg-neo/compat` decodes `interval` and `interval[]` into `PostgresInterval` objects matching `pg` v8 (`toPostgres()`, `toISO()`, non-zero component fields). When migrating to native `pg-neo`, `interval` columns are returned as raw strings by default unless a custom parser is registered on `TypeRegistry`.

## Option B: Adopting native `pg-neo`

Once running on `@pg-neo/compat`, migrate hot paths to `pg-neo` to use direct `Connection` state-machine hooks without `EventEmitter` dispatch:

### 1. Single connection: `Client` -> `Connection`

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

### 2. Pools & manual transactions -> `Pool` + `pool.tx()`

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

Note the camelCase duration options in `pg-neo` (`idleTimeoutMs`, `connectTimeoutMs`, `acquireTimeoutMs`, `queryTimeoutMs`), though `pg`-style `connectionTimeoutMillis` and `query_timeout` aliases are also accepted on `ConnectionConfig`.

### 3. Global `pg.types` -> Immutable `TypeRegistry`

```diff
- import pg from 'pg'
- pg.types.setTypeParser(20, (v) => BigInt(v))
+ import { Pool } from 'pg-neo/pool'
+ const pool = new Pool({
+   connectionString,
+   types: 'modern', // int8 -> bigint, UTC dates, immutable per pool
+ })
```

### 4. Error handling upgrades

Instead of inspecting untyped `.code` strings ad-hoc on raw errors, import typed classes from `pg-neo/errors`:

```ts
import { DatabaseError, QueryAbortedError, BudgetExceededError } from 'pg-neo/errors'

if (err instanceof DatabaseError && err.isUniqueViolation()) {
  // handle 23505
} else if (err instanceof QueryAbortedError) {
  // handle AbortSignal / queryTimeoutMs cancellation
} else if (err instanceof BudgetExceededError) {
  // handle maxRows / maxResultBytes / maxQueueDepth limits
}
```
