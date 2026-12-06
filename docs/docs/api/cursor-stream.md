# Cursor & QueryStream API

Entrypoints: `pg-neo/cursor`, `pg-neo/stream` (both re-exported from `pg-neo`)

## `Cursor<T>`

Protocol-level portal cursor running `Parse` + `Describe('S')` + `Flush` on open, then `Bind` + `Execute(maxRows)` + `Flush` on the first `read()`, without closing the statement or portal with `Sync` between batches.

### Options (`CursorOptions`)

```ts
export interface CursorOptions {
  rowMode?: 'object' | 'array'
  types?: TypeRegistry
  signal?: AbortSignal
  binaryMode?: boolean
  prepare?: boolean
  name?: string
  batchSize?: number // default: 100
}
```

### Properties & Methods

| Member                   | Signature / Type                             | Description                                                                                                      |
| :----------------------- | :------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| `fields`                 | `readonly FieldDescription[] \| undefined`   | Column metadata populated after `Parse`/`Describe('S')`                                                          |
| `exhausted`              | `boolean`                                    | `true` once `CommandComplete` has been received from PostgreSQL                                                  |
| `closed`                 | `boolean`                                    | `true` once `Close('P')` + `Sync` has completed or portal closed                                                 |
| `read`                   | `read(maxRows?: number): Promise<T[]>`       | Fetches up to `maxRows` (defaults to `options.batchSize` = `100`); returns `[]` when exhausted                   |
| `close`                  | `close(): Promise<void>`                     | Sends `Close('P')` + `Sync` and awaits `ReadyForQuery` when suspended (no-op if never started or already closed) |
| `[Symbol.asyncIterator]` | `[Symbol.asyncIterator](): AsyncIterator<T>` | Yields individual rows while fetching internally in chunks of `batchSize`, calling `close()` in `finally`        |
| `[Symbol.asyncDispose]`  | `[Symbol.asyncDispose](): Promise<void>`     | Calls `close()` when exiting `await using cursor = conn.cursor(...)`                                             |

### Example

```ts
await using cursor = conn.cursor<{ id: number; email: string }>(
  'SELECT id, email FROM users WHERE active = $1 ORDER BY id',
  [true],
  { batchSize: 250 }
)

for await (const row of cursor) {
  processUser(row)
}
```

## `QueryStream<T>`

Node.js `Readable` stream (`objectMode: true`) backed by a `Cursor<T>` so downstream consumer speed applies backpressure directly to PostgreSQL `Execute(maxRows)` portal pulls.

### Options (`QueryStreamOptions`)

Extends `CursorOptions`:

| Option                                                        | Type      | Default                            | Description                              |
| :------------------------------------------------------------ | :-------- | :--------------------------------- | :--------------------------------------- |
| `highWaterMark`                                               | `number`  | `batchSize` (or `100`)             | Node.js `Readable` object buffer size    |
| `batchSize`                                                   | `number`  | `options.highWaterMark` (or `100`) | Rows requested per `cursor.read()` batch |
| `rowMode`, `types`, `signal`, `binaryMode`, `prepare`, `name` | Inherited | —                                  | Forwarded directly to `Cursor<T>`        |

### Members

- `cursor: Cursor<T>` — underlying protocol cursor instance
- `fields` — column metadata getter exposed once server replies
- `[Symbol.asyncDispose](): Promise<void>` — destroys the stream and closes its portal cleanly

### Example

```ts
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'

const stream = conn.stream('SELECT id, payload FROM audit_log ORDER BY id', [], {
  batchSize: 500,
  highWaterMark: 500,
})

await pipeline(
  stream,
  new Transform({
    objectMode: true,
    transform(row, _enc, cb) {
      cb(null, `${row.id}:${JSON.stringify(row.payload)}\n`)
    },
  }),
  process.stdout
)
```
