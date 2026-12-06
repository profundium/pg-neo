# Errors API

Entrypoint: `pg-neo/errors` (also re-exported from `pg-neo`)

## Retry Certainty Model (`ErrorOutcome`)

`PgNextError` (driver errors), `DatabaseError`, and `ProtocolError` expose structured outcome metadata:

```ts
export type ErrorOutcome = 'not-sent' | 'unknown' | 'server-error' | 'cancelled'
```

| Field         | Type           | Meaning                                                                                                                                                                             |
| :------------ | :------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`        | `string`       | Machine-readable error code (`CONNECTION_FAILED`, `23505`, etc.)                                                                                                                    |
| `outcome`     | `ErrorOutcome` | Whether the query definitely never reached PostgreSQL (`'not-sent'`), failed inside PostgreSQL (`'server-error'`), was aborted (`'cancelled'`), or stopped mid-flight (`'unknown'`) |
| `safeToRetry` | `boolean`      | `true` when `outcome === 'not-sent'`, or on transient server errors such as SQLSTATE `40001` / `40P01` in `DatabaseError`                                                           |
| `cause`       | `unknown`      | Standard JS `Error` cause chain when wrapping lower-level I/O failures                                                                                                              |

## Class Hierarchy

### `DatabaseError` (extends `Error`, re-exported from `@pg-neo/protocol`)

Wraps PostgreSQL `ErrorResponse` (`'E'`) packets with structured fields (`severity`, `code`, `detail`, `hint`, `position`, `internalPosition`, `internalQuery`, `where`, `schema`, `table`, `column`, `dataType`, `constraint`, `file`, `line`, `routine`) plus helper predicates:

| Helper / Property          | Checks                                                               | Use case                                                                                |
| :------------------------- | :------------------------------------------------------------------- | :-------------------------------------------------------------------------------------- |
| `isSerializationFailure()` | `code === '40001'`                                                   | Retry loop under `SERIALIZABLE` / `REPEATABLE READ`                                     |
| `isDeadlock()`             | `code === '40P01'`                                                   | Retry loop on lock-order contention                                                     |
| `isUniqueViolation()`      | `code === '23505'`                                                   | Idempotent upsert / conflict branch                                                     |
| `isTransient()`            | `40001`, `40P01`, `55P03`, `57P01`, `57P02`, `57P03`, or `08*` codes | Broad transient SQLSTATE check (`pool.tx` retry uses `safeToRetry`: `40001 \|\| 40P01`) |

### `ProtocolError` (extends `Error`, re-exported from `@pg-neo/protocol`)

Wire framing, length-limit, or unsupported backend tag failure carrying `ProtocolErrorCode`.

### `ConnectionError`

Transport, TLS, and endpoint-verification errors (`outcome` defaults to `'unknown'`, or `'not-sent'` when thrown before sending bytes):

| Code                     | Meaning                                                     | Extra Properties  |
| :----------------------- | :---------------------------------------------------------- | :---------------- |
| `CONNECTION_FAILED`      | TCP/Unix connect failure                                    | `host`, `port`    |
| `CONNECTION_CLOSED`      | Socket closed unexpectedly or while draining                | `host`, `port`    |
| `CONNECTION_TIMEOUT`     | Exceeded `connectTimeoutMs` / `connectionTimeoutMillis`     | `host`, `port`    |
| `TLS_REQUIRED`           | Server rejected SSL negotiation when `sslmode` requires TLS | `host`, `port`    |
| `TLS_ERROR`              | TLS certificate or ALPN handshake failure                   | `host`, `port`    |
| `SESSION_ATTRS_MISMATCH` | Host connected but failed `target_session_attrs` check      | `host`, `port`    |
| `ALL_HOSTS_FAILED`       | Exhausted all endpoints in `hosts` / `connectionString`     | `errors: Error[]` |

### `AuthenticationError`

Raised during SASL/MD5/cleartext authentication (`outcome: 'not-sent'`, `safeToRetry: false`):

- `AUTH_FAILED`
- `AUTH_UNSUPPORTED`
- `SCRAM_ERROR`
- `CHANNEL_BINDING_FAILED`

### `QueryAbortedError`

Raised when `AbortSignal` aborts or `queryTimeoutMs` expires:

- `QUERY_ABORTED` (`outcome: 'not-sent'` if aborted before writing to the wire, else `'unknown'` because the query may already have completed on PostgreSQL before `CancelRequest` takes effect; `safeToRetry: false`)
- `QUERY_TIMEOUT` (`outcome: 'not-sent'` if timed out while still queued before sending, else `'unknown'`; `safeToRetry: false`)

### `BudgetExceededError`

Raised when local safety caps trigger (`limit` and `actual` numeric properties attached):

- `MAX_ROWS_EXCEEDED` (`outcome: 'cancelled'`)
- `MAX_RESULT_BYTES_EXCEEDED` (`outcome: 'cancelled'`)
- `MAX_QUEUE_DEPTH_EXCEEDED` (`outcome: 'not-sent'`)

### `PoolError`

Pool lifecycle and saturation errors:

- `POOL_EXHAUSTED` — `WaitQueue` reached `maxWaitingClients`
- `POOL_CLOSED` — `connect()` or `query()` called on a closing or closed pool
- `ACQUIRE_TIMEOUT` — waited longer than `acquireTimeoutMs`
- `NO_AVAILABLE_HOST` — `ClusterPool` had no eligible replica and `fallbackToPrimary: false`
- `CLIENT_RELEASED` — query attempted on a `PoolClient` after `.release()`
