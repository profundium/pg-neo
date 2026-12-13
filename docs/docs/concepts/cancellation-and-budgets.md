# Cancellation & safety budgets

Long-running SQL statements, orphaned HTTP requests, and unbounded `SELECT` responses are leading causes of database saturation and Node.js OOM crashes. `pg-neo` provides built-in `AbortSignal` cancellation, out-of-band `CancelRequest`, configurable timeouts, and hard per-query/per-connection budgets.

## `AbortSignal` and `CancelRequest`

Pass an `AbortSignal` into `Connection.connect`, `query`, `pipeline`, `cursor`, `pool.connect`, or `pool.tx`:

```ts
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(new Error('HTTP client disconnected')), 2_500)

try {
  const result = await pool.query({
    text: 'SELECT * FROM heavy_report($1)',
    values: [orgId],
    signal: controller.signal,
  })
  return result.rows
} finally {
  clearTimeout(timer)
}
```

### How cancellation works at each phase

1. **Pre-send (`outcome: 'not-sent'`, `safeToRetry: true`)**: If the signal is already aborted before the query writes to the socket (or while waiting in `Pool.connect()`'s `WaitQueue`), the request is rejected immediately with `QueryAbortedError` (`'QUERY_ABORTED'`) without consuming database work.
2. **In-flight (`CancelRequest`)**: Once the query is executing on PostgreSQL, aborting the `AbortSignal` (or hitting `queryTimeoutMs`) opens a short-lived out-of-band connection carrying PostgreSQL's `CancelRequest(processId, secretKey)` packet to terminate the backend query immediately, and transitions the connection cleanly back or marks errors accurately. Calling `conn.cancel()` manually while implicitly pipelined queries are in flight throws `ConnectionError` (`'CONNECTION_FAILED'`) so an unrelated query in the pipeline is not cancelled.

## Timeout hierarchy

| Setting                                        | Scope                            | Behavior                                                                    |
| ---------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------- |
| `connectTimeoutMs` / `connectionTimeoutMillis` | TCP + TLS + auth handshake       | Aborts connect attempt (`CONNECTION_TIMEOUT`)                               |
| `acquireTimeoutMs`                             | `Pool.connect()` wait queue      | Rejects with `PoolError` (`'ACQUIRE_TIMEOUT'`)                              |
| `queryTimeoutMs` / `query_timeout`             | Client-side per-query timer      | Triggers `CancelRequest` and throws `QueryAbortedError` (`'QUERY_TIMEOUT'`) |
| `statementTimeoutMs` / `statement_timeout`     | PostgreSQL session startup param | Server cancels queries exceeding threshold (SQLSTATE `57014`)               |
| `idleInTransactionSessionTimeoutMs`            | PostgreSQL session startup param | Server terminates idle-in-tx sessions                                       |

You can override `queryTimeoutMs` per request with `timeoutMs`:

```ts
await conn.query({
  text: 'SELECT pg_sleep(10)',
  timeoutMs: 500,
})
```

## Safety budgets (`BudgetExceededError` & `ProtocolError`)

To prevent accidental unbounded allocations in production services, configure guardrails on `ConnectionConfig` or per `QueryRequest`:

```ts
const conn = await Connection.connect({
  connectionString: process.env.DATABASE_URL,
  maxRows: 50_000,
  maxResultBytes: 64 * 1024 * 1024, // 64 MiB per query result
  maxQueueDepth: 1024, // max queued requests per single Connection
  maxMessageSize: 64 * 1024 * 1024, // FrameReader max single wire packet
})
```

When a threshold is crossed:

- **`MAX_ROWS_EXCEEDED`**: Query aborted with [`BudgetExceededError`](/docs/api/errors) before buffering unbounded rows.
- **`MAX_RESULT_BYTES_EXCEEDED`**: Query aborted with [`BudgetExceededError`](/docs/api/errors) before allocating excessive heap memory.
- **`MAX_QUEUE_DEPTH_EXCEEDED`**: `Connection` queue rejected immediately with [`BudgetExceededError`](/docs/api/errors) before overflowing memory.
- **`MESSAGE_TOO_LARGE`**: `FrameReader` aborts incoming packets exceeding `maxMessageSize` with `ProtocolError`.

Every `BudgetExceededError` includes `.limit` and `.actual` populated for diagnostics.
