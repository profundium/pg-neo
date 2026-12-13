# Subpackages API

Every foundational layer is published independently for custom drivers, edge/proxy transports, and protocol tooling.

## `@pg-neo/protocol` (also `pg-neo/protocol`)

Handles framing, single-chunk `DataRow` slicing, and message encoding without touching sockets or JS type conversion.

### Core Classes & Helpers

| Symbol                                            | Purpose                                                                                                                                               |
| :------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FrameReader`                                     | Chunked incremental parser accumulating `Uint8Array` chunks cleanly across arbitrary TCP splits; validates `maxMessageSize`                           |
| `FrameReaderOptions`                              | Options for `FrameReader`, including `onDataRowRaw` (zero-copy `DataRow` span callback) and `validateRawDataRow` (deferred validation opt-out)        |
| `validateDataRowPayload`                          | Single-pass validator verifying column lengths and payload bounds for raw `DataRow` spans                                                             |
| `BorrowedDataRow`                                 | Lightweight cursor over a single backend `'D'` frame exposing column count, null check, and `Uint8Array` column slices without extra Buffer copies    |
| `MessageEncoder`                                  | Resizable `Uint8Array` writer building startup, SSL/Cancel, `Parse`, `Bind`, `Describe`, `Execute`, `Flush`, `Sync`, `Close`, and `Terminate` packets |
| `encodeParseBindDescribeExecuteSync`              | Single-shot helper coalescing a non-prepared extended query + `Sync`                                                                                  |
| `DatabaseError` / `ProtocolError`                 | Structured wire error classes and `DatabaseErrorFields` / `ProtocolErrorCode`                                                                         |
| `PROTOCOL_VERSION_3_0` / `PROTOCOL_VERSION_3_2`   | 32-bit wire protocol constants (`0x00030000`, `0x00030002`) plus `SSL_REQUEST_CODE`, `CANCEL_REQUEST_CODE`, `GSSENC_REQUEST_CODE`                     |
| `decodeProtocolVersion` / `encodeProtocolVersion` | Converts major/minor integers to/from startup packet headers                                                                                          |
| `BackendTag` / `FrontendTag`                      | Single-byte message tag lookup objects                                                                                                                |

## `@pg-neo/types` (also `pg-neo/types`)

Immutable OID-indexed registry of text and `DataView` binary encoders/decoders.

### `TypeRegistry` & Presets

```ts
import { createTypeRegistry, OID } from '@pg-neo/types'

const customRegistry = createTypeRegistry({
  preset: 'modern', // or 'pg8'
  codecs: [
    {
      oid: OID.INT8,
      decodeText: (text) => BigInt(text),
      decodeBinary: (bytes) =>
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigInt64(0),
    },
  ],
})
```

| Symbol                                                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| :------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeRegistry`                                                | Immutable class with `.withCodecs(additional)` and `.cellDecoder(oid, format)` returning a cached buffer-direct `CellDecoder` instead of mutating globals                                                                                                                                                                                                                                                                                                                                                                                       |
| `CellDecoder`                                                 | Function `(buf: Uint8Array, offset: number, length: number) => unknown` decoding a column directly from a `DataRow` span without intermediate slicing                                                                                                                                                                                                                                                                                                                                                                                           |
| `createTypeRegistry(options?)`                                | Factory accepting `{ preset, utcTimestamps, parsers, codecs, legacyParsers }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `wrapLegacyTypeParsers`                                       | Adapts `pg-types`-style `getTypeParser(oid, format)` objects into `TypeRegistry` codecs                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OID`, `ARRAY_ELEMENT_OID`, `ELEMENT_ARRAY_OID`               | Built-in PostgreSQL OID constants and array<->element mapping tables                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `decodeBinaryArray` / `decodeTextArray` / `encodeBinaryArray` | Generic array codecs in both binary wire format and text literal format                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Binary codecs                                                 | `decodeBoolBinary`, `decodeInt2Binary`, `decodeInt4Binary`, `decodeInt8Binary`, `decodeInt8StringBinary`, `decodeFloat4Binary`, `decodeFloat8Binary`, `decodeNumericBinary`, `decodeDateBinary`, `decodeTimestampBinary`, `decodeUuidBinary`, `decodeJsonBinary`, `decodeJsonbBinary`, `decodeByteaBinary`, `decodeInetBinary`, `decodeMacaddrBinary`, `decodeOidBinary`, `decodeTextBinary`; encoders for `Bool`, `Int2`, `Int4`, `Int8`, `Oid`, `Float4`, `Float8`, `Numeric`, `Date`, `Timestamp`, `Uuid`, `Json`, `Jsonb` (`encode*Binary`) |
| Text codecs                                                   | `decodeBoolText`, `decodeIntText`, `decodeBigIntText`, `decodeFloatText`, `decodeJsonText`, `decodeByteaText`, `decodeStringText`, `formatByteaText`, `formatDateText`, `formatPgArrayText`, `parseDateText`, `parseTimestampText`                                                                                                                                                                                                                                                                                                              |

## `@pg-neo/connection-string` (also `pg-neo/connection-string`)

Strict libpq URI and multi-host parser avoiding partial regex bugs.

| Symbol                                                                                                                              | Signature / Purpose                                                                                                                                                                                                                                                  |
| :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse(connectionString, options?)`                                                                                                 | Parses `postgres://` and `postgresql://` URIs into `ParsedConnectionString` including `hosts`, `user`, `password`, `database`, `ssl`, `sslmode`, `sslnegotiation`, `channel_binding`, `target_session_attrs`, `load_balance_hosts`, timeouts, and startup parameters |
| `parseEndpoints(authority)`                                                                                                         | Splits comma-separated host lists, IPv6 brackets (`[::1]:5433`), and Unix socket directories (`/var/run/postgresql`) cleanly                                                                                                                                         |
| `resolveSslConfig(options)`                                                                                                         | Maps `ssl` + `sslmode` (`disable` through `verify-full`) + certificate paths into a `ResolvedSslConfig`                                                                                                                                                              |
| `validateSslMode` / `validateSslNegotiation` / `validateChannelBinding` / `validateTargetSessionAttrs` / `validateLoadBalanceHosts` | Input validators throwing explicit errors on unrecognized libpq values                                                                                                                                                                                               |
