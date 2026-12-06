# Cursors & streaming

When reading large result sets that exceed safe memory budgets (`maxRows` / `maxResultBytes`), avoid buffering the entire result into one array. Use [`Cursor`](/docs/api/cursor-stream) (`pg-neo/cursor`) for pull-based server-side portals, or [`QueryStream`](/docs/api/cursor-stream) (`pg-neo/stream`) for Node.js `Readable` stream pipelines.

## Native `Cursor` (`pg-neo/cursor`)

`Cursor` runs `Parse + Describe('S') + Flush` when preparing the statement, then sends `Bind + Execute(portal, maxRows) + Flush` on the first `read()` and subsequent `Execute` batches on demand. Memory stays proportional to `batchSize` regardless of total table size.

`Cursor` implements both `AsyncIterable<T>` and `AsyncDisposable`:

```ts
import { Connection } from 'pg-neo'
import { Cursor } from 'pg-neo/cursor'

await using conn = await Connection.connect(process.env.DATABASE_URL)

// Shortcut via conn.cursor(...) or new Cursor(conn, sql, values, options)
await using cursor = conn.cursor<{ id: number; payload: string }>(
  'SELECT id, payload FROM audit_log WHERE created_at >= $1 ORDER BY id',
  [new Date('2026-01-01T00:00:00Z')],
  { batchSize: 250, binaryMode: true }
)

for await (const row of cursor) {
  await processAuditEntry(row)
}
// Leaving the block calls [Symbol.asyncDispose]() and sends Close('P') + Sync cleanly
```

You can also pull manual pages with `cursor.read(maxRows?)`:

```ts
const page1 = await cursor.read(100) // T[]
const page2 = await cursor.read(100)
await cursor.close()
```

### Checking out a cursor from a `Pool`

Because a portal is bound to a single backend connection, acquire a `PoolClient` when using cursors or streams on a pool:

```ts
import { Pool } from 'pg-neo/pool'

const pool = new Pool(process.env.DATABASE_URL)
await using client = await pool.connect()
await using cursor = client.cursor('SELECT id FROM large_table ORDER BY id', [], {
  batchSize: 500,
})

while (!cursor.exhausted) {
  const rows = await cursor.read(500)
  if (rows.length === 0) break
  await handleBatch(rows)
}
```

## `QueryStream` (`pg-neo/stream`)

`QueryStream` wraps a `Cursor` inside a standard Node.js `stream.Readable` in object mode (`highWaterMark` defaults to `batchSize`, default `100`). Downstream backpressure (`stream.pause()`, `pipeline(...)` to HTTP responses or file writers) stops `Execute` fetches automatically until the consumer is ready for more rows:

```ts
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { createWriteStream } from 'node:fs'
import { Pool } from 'pg-neo/pool'

const pool = new Pool(process.env.DATABASE_URL)
await using client = await pool.connect()
await using stream = client.stream<{ id: number; email: string }>(
  'SELECT id, email FROM users ORDER BY id',
  [],
  { batchSize: 500, highWaterMark: 500 }
)

const toNdjson = new Transform({
  objectMode: true,
  transform(row, _enc, cb) {
    cb(null, `${JSON.stringify(row)}\n`)
  },
})

await pipeline(stream, toNdjson, createWriteStream('users.ndjson'))
```

::: tip Clean disposal
Destroying a `QueryStream` early (`stream.destroy()`), aborting its `AbortSignal`, or exiting `await using stream` automatically closes the underlying portal and sends `Sync` so the connection returns cleanly to `ready` state.
:::
