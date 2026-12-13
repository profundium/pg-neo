# Connection & Config API

Entrypoint: `pg-neo`

## `Connection`

`Connection` manages a single PostgreSQL TCP/TLS or Unix socket session, SCRAM/MD5/cleartext authentication, statement preparation cache, pipelining queue, and out-of-band query cancellation.

### Creation & Lifecycle

| Member                  | Signature / Type                                                                                                          | Description                                                                                 |
| :---------------------- | :------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------ |
| `constructor`           | `new Connection(config?: ConnectionConfig \| string, hooks?: ConnectionHooks)`                                            | Creates an idle connection instance with resolved configuration                             |
| `Connection.connect`    | `static connect(config?: ConnectionConfig \| string, hooks?: ConnectionHooks, signal?: AbortSignal): Promise<Connection>` | Instantiates and performs TCP/TLS handshake, startup, and auth                              |
| `connect`               | `connect(signal?: AbortSignal): Promise<void>`                                                                            | Connects an existing instance                                                               |
| `close`                 | `close(): Promise<void>`                                                                                                  | Sends `Terminate` (`'X'`) when connected and tears down the socket                          |
| `[Symbol.asyncDispose]` | `[Symbol.asyncDispose](): Promise<void>`                                                                                  | Delegates to `close()` for `await using` blocks                                             |
| `ref` / `unref`         | `ref(): void` / `unref(): void`                                                                                           | Forwards to underlying socket `ref()` / `unref()` so idle sockets do not pin the event loop |

### Querying & Streaming

| Member     | Signature                                                                                                                                                                  | Description                                                                                                                                                                                                                                     |
| :--------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`    | `query<T = Record<string, unknown>>(sqlOrRequest: string \| QueryRequest<T>, values?: readonly unknown[]): Promise<QueryResult<T>>`                                        | Executes via Extended Query (`Parse`/`Bind`/`Execute`) or Simple Query when no `values`/`name`/`binary` and `prepare: false` or multi-statement                                                                                                 |
| `pipeline` | `pipeline<T = Record<string, unknown>>(requests: ReadonlyArray<string \| QueryRequest<T>>, options?: PipelineOptions): Promise<Array<QueryResult<T> & { error?: Error }>>` | Writes queued batches (`continueOnError` uses per-step `Sync`; `binaryMode: true` pre-prepares uncached statements first)                                                                                                                       |
| `cursor`   | `cursor<T = Record<string, unknown>>(sql: string, values?: readonly unknown[], options?: CursorOptions): Cursor<T>`                                                        | Creates a portal-level `Cursor<T>` bound to this connection                                                                                                                                                                                     |
| `stream`   | `stream<T = Record<string, unknown>>(sql: string, values?: readonly unknown[], options?: QueryStreamOptions): QueryStream<T>`                                              | Creates a `Readable` (`objectMode`) `QueryStream<T>` backed by `Cursor<T>`                                                                                                                                                                      |
| `cancel`   | `cancel(): Promise<void>`                                                                                                                                                  | Opens a sideband TCP/Unix connection and sends `CancelRequest` using `processId` and `secretKey` (v3.0 4-byte or v3.2 up to 256-byte cancel keys); throws `ConnectionError` (`CONNECTION_FAILED`) if implicitly pipelined queries are in flight |

### State Getters

| Getter                   | Type                                | Description                                                                                           |
| :----------------------- | :---------------------------------- | :---------------------------------------------------------------------------------------------------- |
| `config`                 | `ResolvedConnectionConfig`          | Resolved host endpoints, TLS mode, timeouts, and budget defaults                                      |
| `hooks`                  | `ConnectionHooks`                   | Lifecycle hook bag attached to this connection                                                        |
| `state`                  | `ConnectionState`                   | `'new' \| 'connecting' \| 'authenticating' \| 'ready' \| 'busy' \| 'closing' \| 'closed' \| 'broken'` |
| `txStatus`               | `'I' \| 'T' \| 'E'`                 | Server transaction status reported in `ReadyForQuery` (idle, in transaction, failed transaction)      |
| `processId`              | `number \| undefined`               | Backend PID from `BackendKeyData`                                                                     |
| `secretKey`              | `Uint8Array \| undefined`           | Variable-length secret key bytes from `BackendKeyData`                                                |
| `activeEndpoint`         | `ResolvedHostEndpoint \| undefined` | Endpoint currently connected or last matched                                                          |
| `negotiatedMinorVersion` | `number`                            | Wire protocol minor version accepted (`0` for v3.0, `2` for v3.2)                                     |
| `parameters`             | `ReadonlyMap<string, string>`       | Server `ParameterStatus` key-value pairs                                                              |
| `preparedStatementCount` | `number`                            | Active entry count in `PreparedStatementCache`                                                        |
| `isAutoPrepareDisabled`  | `boolean`                           | `true` after PgBouncer transaction-pooling fallback (`26000` / `42P05`)                               |

## `QueryRequest<T>` & `QueryResult<T>`

```ts
export type RowMode = 'object' | 'array'

export interface QueryRequest<T = Record<string, unknown>> {
  text?: string
  values?: ReadonlyArray<unknown>
  name?: string
  types?: ReadonlyArray<number>
  typeRegistry?: TypeRegistry
  binary?: boolean
  prepare?: boolean
  rowMode?: RowMode
  signal?: AbortSignal
  timeoutMs?: number
  maxRows?: number
  maxResultBytes?: number
  onRow?: (row: T) => void
  onSimpleResult?: (result: QueryResult<T>) => void
}

export interface PipelineOptions {
  continueOnError?: boolean
  signal?: AbortSignal
}

export interface QueryResult<T = Record<string, unknown>> {
  command: string
  rowCount: number | null
  oid?: number | null
  fields: ReadonlyArray<FieldDescription>
  rows: T[]
}
```

## `ConnectionConfig`

`resolveConnectionConfig(input?: ConnectionConfig | string)` merges environment variables (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGAPPNAME`, `PGSSLMODE`, `PGSSLNEGOTIATION`, `PGCHANNELBINDING`, `PGTARGETSESSIONATTRS`, `PGLOADBALANCEHOSTS`, `PGCONNECT_TIMEOUT`, `PGOPTIONS`), connection URI parameters, and explicit object properties.

### Network & Auth

| Property               | Type                                                                                 | Default / Behavior                                                              |
| :--------------------- | :----------------------------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| `connectionString`     | `string`                                                                             | libpq URI supporting comma-separated hosts, IPv6 `[::1]:port`, and Unix sockets |
| `host` / `port`        | `string` / `number`                                                                  | `'localhost'` / `5432`                                                          |
| `hosts`                | `ReadonlyArray<{ host: string; port?: number }>`                                     | Explicit multi-host endpoint list                                               |
| `database` / `user`    | `string`                                                                             | Defaults via `PGDATABASE` / `PGUSER` / OS username                              |
| `password`             | `string \| (() => string \| Promise<string>)`                                        | Static string or async secret-rotation callback                                 |
| `target_session_attrs` | `'any' \| 'read-write' \| 'read-only' \| 'primary' \| 'standby' \| 'prefer-standby'` | Endpoint verification policy                                                    |
| `load_balance_hosts`   | `'disable' \| 'random'`                                                              | Host iteration order                                                            |

### TLS & Protocol

| Property                                             | Type                                                                            | Default                                                                                                                           |
| :--------------------------------------------------- | :------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------- |
| `ssl`                                                | `boolean \| TlsConnectionOptions`                                               | `false`                                                                                                                           |
| `sslmode`                                            | `'disable' \| 'allow' \| 'prefer' \| 'require' \| 'verify-ca' \| 'verify-full'` | libpq TLS mode                                                                                                                    |
| `sslnegotiation`                                     | `'postgres' \| 'direct'`                                                        | `'postgres'` (`'direct'` opens TLS ALPN `postgresql` directly; requires `sslmode` `'require'`, `'verify-ca'`, or `'verify-full'`) |
| `sslcert` / `sslkey` / `sslrootcert` / `sslpassword` | `string`                                                                        | PEM file paths or values for mTLS / CA checks                                                                                     |
| `channel_binding`                                    | `'disable' \| 'prefer' \| 'require'`                                            | `'prefer'` (SCRAM-SHA-256-PLUS when TLS peer cert hash is available)                                                              |
| `protocolVersion`                                    | `'3.0' \| '3.2'`                                                                | `'3.0'` (`'3.2'` negotiates protocol v3.2 / variable-length cancel keys on PostgreSQL 18+)                                        |

### Execution, Timeouts & Budgets

| Property                                           | Type                                                                                  | Default                                                             |
| :------------------------------------------------- | :------------------------------------------------------------------------------------ | :------------------------------------------------------------------ |
| `application_name` / `options` / `client_encoding` | `string`                                                                              | Startup params (`UTF8` encoding; non-UTF8 values are rejected)      |
| `connectTimeoutMs` / `connectionTimeoutMillis`     | `number`                                                                              | `10_000` (`0` disables connect timeout)                             |
| `queryTimeoutMs` / `query_timeout`                 | `number`                                                                              | `0` (disabled unless set; triggers `AbortSignal` + `CancelRequest`) |
| `statementTimeoutMs` / `statement_timeout`         | `number`                                                                              | Passed in startup `options` when configured                         |
| `idleInTransactionSessionTimeoutMs`                | `number`                                                                              | Also accepts `idle_in_transaction_session_timeout`                  |
| `types`                                            | `'pg8' \| 'modern' \| TypeRegistry \| CreateTypeRegistryOptions \| LegacyTypeParsers` | Built-in codec preset or custom immutable `TypeRegistry`            |
| `binaryMode`                                       | `boolean`                                                                             | `false` (or `true` when requesting binary `DataRow` format)         |
| `prepare`                                          | `boolean \| { max?: number }`                                                         | `{ max: 256 }` (bounds `PreparedStatementCache` LRU)                |
| `maxMessageSize`                                   | `number`                                                                              | `67_108_864` (64 MiB frame cap)                                     |
| `maxRows`                                          | `number`                                                                              | Unlimited unless configured; throws `BudgetExceededError`           |
| `maxResultBytes`                                   | `number`                                                                              | Unlimited unless configured; throws `BudgetExceededError`           |
| `maxQueueDepth`                                    | `number`                                                                              | `1024` queued requests per connection                               |
| `keepAlive` / `keepAliveInitialDelayMillis`        | `boolean` / `number`                                                                  | `true` / `10_000` ms                                                |
| `socketFactory`                                    | `(endpoint: SocketFactoryEndpoint) => Duplex`                                         | Custom transport injector for testing or proxies                    |

## Utilities

- `escapeIdentifier(value: string): string` — wraps PostgreSQL identifiers in double quotes and doubles embedded `"` characters.
- `escapeLiteral(value: string): string` — wraps SQL string literals cleanly with `E'...'` prefix only when backslashes appear.
- `PreparedStatementCache` — exported LRU cache tracking `{ name, sql, paramOids }` and returning evicted statement names so `Connection` can emit `Close('S')`.
