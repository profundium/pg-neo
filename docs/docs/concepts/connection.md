# Connection & configuration

Single connections are represented by [`Connection`](/docs/api/connection). You can open one directly with `Connection.connect(config, hooks?, signal?)`, or pass the same `ConnectionConfig` properties to `new Pool(...)` and `ClusterPool`.

## Connecting with URIs or structured config

`pg-neo` accepts a PostgreSQL connection URI, a configuration object, or both (`connectionString` plus overrides):

```ts
import { Connection } from 'pg-neo'

// Via connection string
const a = await Connection.connect(
  'postgres://app:secret@db.internal:5432/prod?sslmode=verify-full'
)

// Via config object with dynamic credentials
const b = await Connection.connect({
  host: 'db.internal',
  port: 5432,
  database: 'prod',
  user: 'iam_user',
  password: async () => await fetchShortLivedIamToken(),
  application_name: 'billing-worker',
  connectTimeoutMs: 5_000,
})
```

All `ConnectionConfig` fields can also be pre-validated with `resolveConnectionConfig(input)`.

## TLS, ALPN direct SSL, and SCRAM-SHA-256-PLUS

`@pg-neo/connection-string` enforces strict `libpq` `sslmode` semantics rather than silently downgrading verification:

| `sslmode`       | Encryption                    | Certificate check                  | Hostname verification |
| --------------- | ----------------------------- | ---------------------------------- | --------------------- |
| `'disable'`     | Never                         | No                                 | No                    |
| `'allow'`       | Plaintext first, SSL fallback | No                                 | No                    |
| `'prefer'`      | SSL first, plaintext fallback | No                                 | No                    |
| `'require'`     | Mandatory SSL                 | No (unless CA provided)            | No                    |
| `'verify-ca'`   | Mandatory SSL                 | Against `sslrootcert` / system CAs | No                    |
| `'verify-full'` | Mandatory SSL                 | Against `sslrootcert` / system CAs | Yes                   |

For PostgreSQL 17+ servers, set `sslnegotiation: 'direct'` (or `?sslnegotiation=direct` in the URI) to open TLS immediately with the `postgresql` ALPN protocol (verified during TLS handshake) and save an `SSLRequest` round-trip. Matching `libpq`, `sslnegotiation: 'direct'` requires `sslmode` `'require'`, `'verify-ca'`, or `'verify-full'`.

When connecting over TLS with SCRAM credentials, `pg-neo` negotiates `SCRAM-SHA-256-PLUS` using RFC 5929 `tls-server-end-point` channel binding whenever `channel_binding` is `'prefer'` or `'require'`.

## Multi-host endpoints and target session attributes

You can configure multiple hosts in the URI (`postgres://pg-1:5432,pg-2:5432/app`), via `hosts: [{ host, port }]`, or via array `host` / `port` options:

```ts
await using conn = await Connection.connect({
  connectionString: 'postgres://db-a:5432,db-b:5432/app?target_session_attrs=read-write',
  load_balance_hosts: 'random',
})
```

Supported `target_session_attrs` values:

- `'any'` (default)
- `'read-write'`
- `'read-only'`
- `'primary'`
- `'standby'`
- `'prefer-standby'`

If no endpoint satisfies the session attribute check, `Connection.connect` throws `ConnectionError` with code `'SESSION_ATTRS_MISMATCH'` or `'ALL_HOSTS_FAILED'`.

## Wire protocol version and virtual sockets

- **`protocolVersion`**: `'3.0'` (default) or `'3.2'` (negotiates protocol v3.2 and variable-length cancel keys on PostgreSQL 18+). Inspect `conn.negotiatedMinorVersion` after connecting to see the negotiated minor version.
- **`socketFactory`**: Provide a custom `(endpoint: SocketFactoryEndpoint) => Duplex` to route connections over SSH tunnels, Cloud SQL connectors, WebSockets, or in-memory test harnesses without touching Node `net.Socket`.

## Connection lifecycle and hooks

Every `Connection` exposes:

- `conn.state`: `'new' | 'connecting' | 'authenticating' | 'ready' | 'busy' | 'closing' | 'closed' | 'broken'`
- `conn.txStatus`: `'I'` (idle), `'T'` (in transaction block), `'E'` (failed transaction block)
- `conn.ref()` / `conn.unref()`: control whether the underlying socket keeps the Node.js event loop alive
- `conn.close()` and `[Symbol.asyncDispose]()`: graceful `Terminate` packet flush and socket cleanup

Pass `ConnectionHooks` as the second argument to observe out-of-band server events without `EventEmitter` overhead on the hot path:

```ts
const conn = await Connection.connect(config, {
  onNotice(notice) {
    console.warn('PG notice:', notice.message)
  },
  onNotification(msg) {
    console.log('LISTEN/NOTIFY:', msg.channel, msg.payload)
  },
  onParameterStatus(name, value) {
    console.debug('Server param updated:', name, value)
  },
  onError(err) {
    console.error('Connection transport error:', err)
  },
  onEnd() {
    console.info('Connection closed')
  },
})
```
