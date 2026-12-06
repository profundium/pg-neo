# Getting started

`pg-neo` targets Node.js `>= 20.19.0` and PostgreSQL wire protocols `v3.0` and `v3.2`, pairing a single-chunk fast-path `FrameReader` (`BorrowedDataRow`) and `DataView` binary codecs with bounded prepared-statement caches and explicit resource disposal (`Symbol.asyncDispose`).

## Scope & boundaries (`v0.1.0`)

- **Included**: `Connection`, `Pool`, `ClusterPool`, `Transaction` with `savepoint()` and bounded retries, `Cursor`, `QueryStream`, SCRAM-SHA-256-PLUS, ALPN direct TLS (`v3.2`), safety budgets (`maxRows`, `maxResultBytes`, `maxQueueDepth`), and `@pg-neo/compat`.
- **Not included in `v0.1.0`**: tagged-template `sql` helpers and auto-reconnecting `LISTEN`/`NOTIFY` or `COPY` stream wrappers (deferred to future releases on top of existing `ConnectionHooks` and `RawBatchHandler` internals), plus `pg-native` C bindings.

## Requirements

- **Node.js**: `>= 20.19.0`
- **PostgreSQL**: PostgreSQL 12+ (`sslnegotiation: 'direct'` requires PostgreSQL 17+; `protocolVersion: '3.2'` targets PostgreSQL 18+)
- **TypeScript**: optional, full `.d.mts` and `.d.cts` declarations bundled in every package

## Installation

Install `pg-neo` for the native API (`Connection`, `Pool`, `ClusterPool`, `Cursor`, `QueryStream`):

::: code-group

```bash [pnpm]
pnpm add pg-neo
```

```bash [npm]
npm install pg-neo
```

```bash [yarn]
yarn add pg-neo
```

```bash [bun]
bun add pg-neo
```

:::

If you are migrating an existing codebase or ORM setup that imports `pg`, install `@pg-neo/compat` alongside or instead:

::: code-group

```bash [pnpm]
pnpm add @pg-neo/compat
```

```bash [npm]
npm install @pg-neo/compat
```

:::

## Connect and query

### Single connection

Use [`Connection.connect`](/docs/api/connection) for scripts, workers, or dedicated sessions. Pair it with `await using` so the socket closes cleanly when the scope exits:

::: code-group

```ts [ESM]
import { Connection } from 'pg-neo'

await using conn = await Connection.connect({
  connectionString: process.env.DATABASE_URL,
  binaryMode: true,
  types: 'modern',
})

const { rows } = await conn.query<{ id: bigint; email: string }>(
  'SELECT id, email FROM users WHERE active = $1 ORDER BY id',
  [true]
)

console.log(rows)
```

```js [CommonJS]
const { Connection } = require('pg-neo')

async function main() {
  const conn = await Connection.connect({
    connectionString: process.env.DATABASE_URL,
  })
  try {
    const { rows } = await conn.query('SELECT $1::text AS greeting', ['hello'])
    console.log(rows[0].greeting)
  } finally {
    await conn.close()
  }
}

main()
```

:::

### Connection pool and transactions

In HTTP servers and background services, prefer `Pool` from `pg-neo/pool`:

```ts
import { Pool } from 'pg-neo/pool'

await using pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  min: 2,
  idleTimeoutMs: 30_000,
})

const result = await pool.tx(
  async (tx) => {
    const user = await tx.query<{ id: number }>(
      'INSERT INTO users (email) VALUES ($1) RETURNING id',
      ['ada@example.com']
    )
    await tx.savepoint(async (sp) => {
      await sp.query('INSERT INTO profiles (user_id) VALUES ($1)', [user.rows[0]?.id])
    })
    return user.rows[0]
  },
  { isolationLevel: 'serializable', retry: 3 }
)
```

## Subpath imports

`pg-neo` exposes dedicated subpaths so bundlers and runtimes only load what they use:

| Subpath                    | Contents                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pg-neo`                   | `Connection`, `resolveConnectionConfig`, `escapeIdentifier`, `escapeLiteral`, `PreparedStatementCache`, auth & transport utilities                 |
| `pg-neo/pool`              | `Pool`, `PoolClient`, `Transaction`, `ClusterPool`, `classifyQueryRole`, `WaitQueue`                                                               |
| `pg-neo/cursor`            | `Cursor` (`AsyncIterable`, `AsyncDisposable`)                                                                                                      |
| `pg-neo/stream`            | `QueryStream` (Node `Readable` stream + `AsyncDisposable`)                                                                                         |
| `pg-neo/errors`            | `DatabaseError`, `ProtocolError`, `PgNextError`, `ConnectionError`, `AuthenticationError`, `QueryAbortedError`, `BudgetExceededError`, `PoolError` |
| `pg-neo/protocol`          | Re-export of `@pg-neo/protocol`                                                                                                                    |
| `pg-neo/types`             | Re-export of `@pg-neo/types`                                                                                                                       |
| `pg-neo/connection-string` | Re-export of `@pg-neo/connection-string`                                                                                                           |

## Next steps

- Learn how the layers fit together in [Architecture](/docs/introduction/architecture).
- Configure TLS, multi-host failover, and prepared statements in [Connection & configuration](/docs/concepts/connection).
- Migrate an existing `pg` v8 codebase via [@pg-neo/compat](/docs/compat/overview).
