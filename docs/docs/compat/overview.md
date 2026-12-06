# `@pg-neo/compat` overview

`@pg-neo/compat` mirrors the public `node-postgres` (`pg` v8) API surface while delegating wire framing, TLS/SCRAM authentication, auto-prepare LRU, pooling, and memory safety budgets to `pg-neo`.

### Scope & explicit non-goals

- **Supported**: `Client`, `Pool`, `Query`, `Result`, `Cursor`, `QueryStream`, `Submittable` custom query adapters, `DatabaseError`, `types` (`getTypeParser` / `setTypeParser`), `TypeOverrides`, `defaults`, `escapeIdentifier`, `escapeLiteral`, `utils`, callback + Promise overloads, and `EventEmitter` events (`connect`, `acquire`, `release`, `remove`, `notice`, `notification`, `end`, `error`).
- **Not included**: `pg.native` C bindings (`pg.native` is `null`), undocumented private prototype properties on legacy `pg.Client` / `pg.Connection`, and legacy weakened `sslmode=require` aliases unless configured explicitly.

## Installation

::: code-group

```bash [pnpm]
pnpm add @pg-neo/compat
```

```bash [npm]
npm install @pg-neo/compat
```

:::

## Exported modules and subpaths

Every common `pg` ecosystem import path has a matching entrypoint in `@pg-neo/compat`:

| `pg` ecosystem package | `@pg-neo/compat` equivalent | Exports                                                                                                                                                                                       |
| ---------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pg`                   | `@pg-neo/compat`            | Default `pg` object + named `Client`, `Pool`, `Query`, `Result`, `Cursor`, `QueryStream`, `DatabaseError`, `types`, `TypeOverrides`, `defaults`, `escapeIdentifier`, `escapeLiteral`, `utils` |
| `pg-pool`              | `@pg-neo/compat/pool`       | `Pool` + default export                                                                                                                                                                       |
| `pg-cursor`            | `@pg-neo/compat/cursor`     | `Cursor` (default + named)                                                                                                                                                                    |
| `pg-query-stream`      | `@pg-neo/compat/stream`     | `QueryStream` (default + named)                                                                                                                                                               |
| `pg-types`             | `@pg-neo/compat/types`      | `types` (`getTypeParser`, `setTypeParser`), `builtins`, `arrayParser`, `TypeOverrides`, `buildCompatTypeRegistry`, `resetGlobalTypeParsers`                                                   |

Both ESM (`import`) and CommonJS (`require`) work identically, including destructuring from `require('@pg-neo/compat')` or `import pg from '@pg-neo/compat'`.

## Compatibility surface

### `Client` and `Pool`

- `new Client(configOrString)` with `connect(cb?)`, `query(sqlOrConfigOrSubmittable, valuesOrCb?, cb?)`, `end(cb?)`, `cancel()`, `escapeIdentifier`, `escapeLiteral`, `ref()`, `unref()`, `getTransactionStatus()`, `processID`, `secretKey`, `connectionParameters`, and `EventEmitter` events (`connect`, `notice`, `notification`, `end`, `error`).
- `new Pool(config?)` with `connect(cb?)`, `query(...)`, `end(cb?)`, `totalCount`, `idleCount`, `waitingCount`, `expiredCount`, `ending`, `ended`, `maxUses`, `idleTimeoutMillis`, `allowExitOnIdle`, and `connect`, `acquire`, `release`, `remove`, `error` events.
- Checked-out `PoolClient` extends `Client` (`client instanceof pg.Client === true`), so libraries using `instanceof` checks work directly.

### `Query`, `Submittable`, `Cursor`, `QueryStream`

- `client.query(new Query(...))` and `pool.query(new Query(...))` emit `'row'`, `'end'`, and `'error'`, plus multi-statement simple query result arrays.
- Custom third-party `Submittable` implementations are adapted via `CompatWireConnection` (`parse`, `bind`, `execute`, `describe`, `close`, `flush`, `sync`, `query`).
- `@pg-neo/compat/cursor` (`new Cursor(text, values?, config?)`) supports callback `cursor.read(n, cb)` / Promise `await cursor.read(n)`, `cursor.close(cb?)`, `rowMode: 'array'`, `AsyncIterable`, and `Symbol.asyncDispose`.
- `@pg-neo/compat/stream` (`new QueryStream(text, values?, config?)`) extends Node `Readable` and supports `client.query(new QueryStream(...))` and `pool.query(new QueryStream(...))`.

### `types` and `defaults`

- `pg.types.setTypeParser(oid, format?, fn)` and per-client `client.setTypeParser(...)` mutate compat `TypeOverrides` instances without modifying unrelated native `pg-neo` connections unless shared intentionally.
- `interval` (`OID.INTERVAL`) and `interval[]` (`OID.INTERVAL_ARRAY`) are parsed into `PostgresInterval` objects (`years`, `months`, `days`, `hours`, `minutes`, `seconds`, `milliseconds`, `toPostgres()`, `toISO()`) matching `pg` v8, while native `pg-neo` returns raw interval strings by default.
- `pg.defaults` exposes standard `pg` v8 global defaults (`poolSize`, `parseInt8` getter/setter, `ssl`, `query_timeout`, `statement_timeout`, `idle_in_transaction_session_timeout`, `parseInputDatesAsUTC`, etc.).
- `pg.native` is `null` (`pg-native` is intentionally not bundled).

## ORM usage (Drizzle, Kysely, Knex)

You can use package aliases in `package.json` (`overrides` / `resolutions` or `npm:` aliasing) or pass `@pg-neo/compat`'s `Pool` directly:

```ts
import { Pool } from '@pg-neo/compat'
import { drizzle } from 'drizzle-orm/node-postgres'
// Or Kysely PostgresDialect / Knex client: 'pg'

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
})

const db = drizzle(pool)
```
