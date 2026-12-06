# Types & binary codecs

Type handling lives in [`@pg-neo/types`](/docs/api/subpackages) (also re-exported at `pg-neo/types`). Rather than mutating a global singleton dictionary, `pg-neo` models decoders and encoders as immutable `TypeRegistry` objects that can be configured globally per pool/connection or overridden for a single query.

## `pg8` vs `modern` presets

Pass `types` in `ConnectionConfig` or `QueryRequest`:

| Type / PostgreSQL OID          | `'pg8'` preset (default)                                     | `'modern'` preset                         |
| ------------------------------ | ------------------------------------------------------------ | ----------------------------------------- |
| `bool`                         | `boolean`                                                    | `boolean`                                 |
| `int2` / `int4` / `oid`        | `number`                                                     | `number`                                  |
| `int8` (`bigint`)              | `string` (preserves 64-bit values safely for legacy callers) | `bigint` (exact JavaScript `BigInt`)      |
| `numeric`                      | `string` (never loses arbitrary decimal precision)           | `string` (preserves exact decimal digits) |
| `float4` / `float8`            | `number`                                                     | `number`                                  |
| `bytea`                        | `Buffer` / `Uint8Array`                                      | `Buffer` / `Uint8Array`                   |
| `json` / `jsonb`               | Parsed JS value                                              | Parsed JS value                           |
| `timestamp` (without tz)       | `Date` (local timezone interpretation)                       | `Date` (`utcTimestamps: true`)            |
| `timestamptz`                  | `Date`                                                       | `Date` (UTC)                              |
| `date`                         | `Date`                                                       | `Date`                                    |
| Arrays (`_int4`, `_text`, ...) | JS arrays (`T[]`)                                            | JS arrays (`T[]`)                         |

```ts
import { Connection } from 'pg-neo'

// Explicit 'modern' preset: int8 -> bigint, UTC timestamps
const conn = await Connection.connect({
  connectionString: process.env.DATABASE_URL,
  types: 'modern',
  binaryMode: true,
})
```

## Binary wire format

When `binaryMode: true` is set on `ConnectionConfig` (or `binary: true` on an individual `QueryRequest`), `pg-neo`:

1. Checks `Describe('S')` column field descriptions so it knows exact result column OIDs before `Bind`.
2. Requests binary wire format (`1`) for every column whose OID has a binary codec in the active `TypeRegistry` (`registry.hasBinaryCodec(oid)`), keeping text format (`0`) for unknown or custom text-only types.
3. Decodes binary numeric/temporal/UUID cells directly via `DataView` codecs (`decodeInt8Binary`, `decodeTimestampBinary`, `decodeUuidBinary`, `decodeNumericBinary`, `decodeBinaryArray`, etc.) without UTF-8 string decoding (`decodeJsonBinary`, `decodeJsonbBinary`, and text types still decode UTF-8).

Binary parameter encoding works symmetrically via `encodeParameter(value, ctx)` for primitives, `Date`, `Uint8Array`/`Buffer`, `bigint`, plain objects/arrays (`jsonb` / PostgreSQL arrays), and custom encoders.

### Trade-off: when `binaryMode: true` breaks even

Binary format eliminates UTF-8 text parsing for `int8`, `float8`, `numeric`, `timestamp`, `uuid`, `bytea`, and dense multi-dimensional arrays, at one fixed cost: PostgreSQL must reply to `Describe('S')` with column OIDs before `Bind` can request binary output on uncached statements. For prepared queries reused across a pool, `Describe('S')` happens once at prepare time; for uncached one-shot `SELECT $1::text` calls on transient connections, default text mode avoids the extra preflight `Parse`/`Describe`/`Sync` round-trip.

## Scoped custom codecs

Create immutable custom registries via `createTypeRegistry` or derive a variant via `withCodecs`, scoped strictly to a pool, connection, or query:

```ts
import { Connection } from 'pg-neo'
import { createTypeRegistry, decodeNumericBinary, OID } from 'pg-neo/types'

const customRegistry = createTypeRegistry({
  preset: 'modern',
  parsers: {
    // Parse numeric (OID 1700) to Number in reporting queries only
    [OID.NUMERIC]: (val: string) => Number(val),
  },
})

const conn = await Connection.connect({
  connectionString: process.env.DATABASE_URL,
  types: customRegistry,
})

// Or override on a single query
const row = await conn.query({
  text: 'SELECT amount FROM ledger WHERE id = $1',
  values: [1],
  typeRegistry: customRegistry,
})
```

You can also derive a registry using full `TypeCodec` definitions (separate `decodeText`, `decodeBinary`, and optional `encode`):

```ts
const derived = customRegistry.withCodecs([
  {
    oid: 1700,
    decodeText: (text) => text,
    decodeBinary: (bytes) => decodeNumericBinary(bytes),
  },
])
```
