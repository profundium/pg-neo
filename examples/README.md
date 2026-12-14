# `pg-neo` Examples

Runnable TypeScript recipes demonstrating `@pg-neo/compat` with popular ORMs and native `pg-neo` features.

## Prerequisites

- Node.js `>= 20.19.0` (supports native type stripping with `node --experimental-strip-types` on Node 22.6+ or direct execution on Node 23.6+)
- PostgreSQL 12+ (`DATABASE_URL` or `PRIMARY_DATABASE_URL` / `REPLICA_*_URL` set in your environment)
- Workspace packages built (`pnpm build`) or installed from npm

## Recipes

| File                                                     | What it shows                                                                                                   | Extra peer packages  |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------- |
| [`drizzle-compat.ts`](./drizzle-compat.ts)               | Using `@pg-neo/compat` `Pool` with `drizzle-orm/node-postgres`                                                  | `drizzle-orm`        |
| [`kysely-compat.ts`](./kysely-compat.ts)                 | Using `@pg-neo/compat` `Pool` with Kysely `PostgresDialect`                                                     | `kysely`             |
| [`cluster-pool.ts`](./cluster-pool.ts)                   | Read/write routing, `least-busy` replicas, cooldown failover, read-only `tx()`                                  | None (`pg-neo` only) |
| [`pgbouncer-transaction.ts`](./pgbouncer-transaction.ts) | PgBouncer transaction pooling (`26000`/`42P05` fallback), `savepoint()`, retries, `AbortSignal`, memory budgets | None (`pg-neo` only) |
