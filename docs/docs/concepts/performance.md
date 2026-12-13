# Performance & benchmarks

`pg-neo` removes per-row allocation and promise-serialization bottlenecks in the wire, decoding, and pooling paths while preserving strict bounds and protocol error recovery.

## Wire and decoding hot path

- **Encoder fast paths (`@pg-neo/protocol`, `@pg-neo/types`, `pg-neo`)**: `MessageEncoder` pre-sizes short UTF-8 C-strings in JS before copying into the slab, `TypeRegistry` skips custom-codec map lookups when no custom encoders are registered, `encodeQueryParams` omits the `paramFormats` array when all parameters use text format, and zero-parameter cached statements reuse pre-serialized `Bind + Execute` payloads.
- **Contiguous framing & single-pass `DataRow` (`FrameReader` `onDataRowRaw`)**: When the socket buffer has no trailing partial frame, `FrameReader.push()` decodes complete frames directly from the incoming chunk, parses short ASCII `CommandComplete` tags in JS, and passes `DataRow` spans (`(buf, payloadOffset, payloadByteLength, fieldCount)`) to `RowDecoder.decodeRaw()`, which validates column bounds and decodes cells in one pass without intermediate `BorrowedDataRow` objects.
- **Per-result `RowDecoder` & buffer-direct `CellDecoder`s**: Once `RowDescription` arrives, `RowDecoder` resolves column names and specialized `CellDecoder` functions once for the entire result set (and seeds V8 property shapes for 20–31 column rows). Short ASCII strings (`<= 24` bytes), text integers/booleans/floats/`date`/`timestamptz`, 1D `int4[]`/`text[]` text arrays, 1D binary arrays, and fixed-width binary values decode directly from buffer offsets into plain `{}` objects or positional tuples, without `new Function` code generation.
- **Flat single-query & pool dispatch**: `Connection.query()` and `Pool.query()` dispatch directly onto idle sockets without intermediate async closure wrappers or per-query `Error` stack capture, reserving lazy error construction for failures.
- **Implicit extended-query pipelining**: Parallel extended-mode `conn.query(...)` calls without `AbortSignal`, positive timeouts, or `COPY` pipeline immediately behind an in-flight batch. Selective `sock.cork()` / `process.nextTick` uncorking runs only when pipelining queued writes, avoiding extra event-loop latency on sequential single queries.
- **Opt-in `Pool` multiplexing (`multiplexQueries`)**: When enabled (`multiplexQueries: true`) and `queryTimeoutMs` is not `> 0`, eligible autocommit `pool.query()` bursts share established busy connections up to `maxQueueDepth` per lane instead of queuing for exclusive checkout.

## Local PostgreSQL 16 benchmark results

Measured with [`benchmarks/run.mjs`](https://github.com/profundium/pg-neo/blob/master/benchmarks/run.mjs) under `node --disallow-code-generation-from-strings` against a local PostgreSQL 16.16 instance across 15 interleaved rounds per workload (rotation offset advances each round; median throughput in operations/second; `wins/15`, 95% bootstrap CI, and exact two-sided paired sign-test `p` vs each round's `max(pg, postgres)`).

Environment: `Node v26.13.1, darwin 27.2.0, Apple M3 Max, PostgreSQL 16.16 (Homebrew) on aarch64-apple-darwin27.2.0, compiled by Apple clang version 21.0.0 (clang-2100.4.1.1), 64-bit, pool.max=10, rounds=15 (800ms/round, 300ms warmup)`.

### TCP (`127.0.0.1`)

| Suite           | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |      `pg` | vs best external (`pg-neo`) |  `wins` (p-value) |
| :-------------- | -----------------: | ----------------------------: | ---------: | --------: | --------------------------: | ----------------: |
| `select1`       |          37304.1/s |                     36680.8/s |  28988.9/s | 31481.5/s |         1.17x [1.16x–1.20x] | `15/15` (6.10e-5) |
| `point`         |          31271.8/s |                     30893.0/s |  25236.6/s | 20942.8/s |         1.25x [1.23x–1.26x] | `15/15` (6.10e-5) |
| `concurrent100` |            768.4/s |                      1996.8/s |    237.8/s |   611.9/s |           1.25x (mux 3.26x) | `15/15` (6.10e-5) |
| `insert`        |          19338.8/s |                     19416.8/s |   7616.9/s | 14942.9/s |         1.30x [1.28x–1.32x] | `15/15` (6.10e-5) |
| `pool`          |           2445.1/s |                      3648.5/s |    425.7/s |  1896.4/s |           1.28x (mux 1.93x) | `15/15` (6.10e-5) |
| `rows10k`       |            295.2/s |                       297.6/s |    144.8/s |    99.3/s |         2.06x [1.90x–2.08x] | `15/15` (6.10e-5) |
| `rows10k_array` |            276.5/s |                       274.7/s |    154.9/s |   110.3/s |         1.78x [1.77x–1.79x] | `15/15` (6.10e-5) |
| `rows10k_wide`  |             78.8/s |                        78.5/s |     41.0/s |    37.4/s |         1.92x [1.90x–1.94x] | `15/15` (6.10e-5) |
| `wide20`        |            737.2/s |                       735.8/s |    391.9/s |   372.7/s |         1.88x [1.87x–1.97x] | `15/15` (6.10e-5) |
| `wide40`        |            667.4/s |                       669.0/s |    228.9/s |   273.5/s |         2.44x [2.43x–2.47x] | `15/15` (6.10e-5) |
| `arrays`        |           1736.7/s |                      1740.0/s |   1015.9/s |   737.4/s |         1.71x [1.70x–1.72x] | `15/15` (6.10e-5) |
| `bigarrays`     |            615.3/s |                       615.4/s |    434.9/s |   213.9/s |         1.42x [1.39x–1.45x] | `15/15` (6.10e-5) |

Note: `concurrent100` reports batches of 100 queries/s and `pool` reports batches of 32 queries/s. On both concurrent suites, `clean-mux` also scored `15/15` (`p = 6.10e-5`).

### Unix domain socket

| Suite           | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |      `pg` | vs best external (`pg-neo`) |  `wins` (p-value) |
| :-------------- | -----------------: | ----------------------------: | ---------: | --------: | --------------------------: | ----------------: |
| `select1`       |          93259.5/s |                     93961.8/s |  66108.3/s | 69670.8/s |         1.34x [1.29x–1.37x] | `15/15` (6.10e-5) |
| `point`         |          64549.1/s |                     65272.0/s |  47347.4/s | 30554.8/s |         1.39x [1.35x–1.44x] | `15/15` (6.10e-5) |
| `concurrent100` |           1836.2/s |                      4103.1/s |    256.3/s |  1194.8/s |           1.55x (mux 3.43x) | `15/15` (6.10e-5) |
| `insert`        |          26290.9/s |                     27143.1/s |   8397.8/s | 18339.5/s |         1.41x [1.27x–1.47x] | `15/15` (6.10e-5) |
| `pool`          |           5134.5/s |                      6720.9/s |    424.7/s |  2960.6/s |           1.52x (mux 2.27x) | `15/15` (6.10e-5) |
| `rows10k`       |            319.2/s |                       321.7/s |    136.4/s |    95.2/s |         2.35x [2.32x–2.41x] | `15/15` (6.10e-5) |
| `wide40`        |            423.5/s |                       427.4/s |    159.4/s |   176.0/s |         2.56x [2.41x–2.69x] | `15/15` (6.10e-5) |

### PostgreSQL 17, 18, and 19 verification

Verified against live Docker images on the same host (7-suite matrix, 5 rounds × 500ms/round):

- **PostgreSQL 17.12**: Verified `sslnegotiation: 'direct'` (TLSv1.3, ALPN `'postgresql'`, `SCRAM-SHA-256-PLUS`) and `'postgres'`; `pg-neo` led all 7 suites (`select1` 7,635/s vs `postgres` 7,146/s and `pg` 7,092/s; `concurrent100` mux 843/s vs 442/284; `rows10k` 236/s vs 137/112; `arrays` 1,392/s vs 895/606).
- **PostgreSQL 18.7 & PostgreSQL 19.0**: Verified wire `protocolVersion: '3.2'` (`negotiatedMinorVersion: 2`), 32-byte `secretKey`, live `conn.cancel()` returning SQLSTATE `57014`, and `multiplexQueries: true` pools (`rows10k` 235/s and 233/s vs 136–137/112; `wide20` 628/s and 613/s vs 318–334/328–329; `pool` mux 1,456/s and 1,459/s vs 769–776/800–806).

### Reproducing locally

```bash
pnpm build
npm --prefix benchmarks install --no-package-lock
PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGDATABASE=bench \
  node --disallow-code-generation-from-strings benchmarks/run.mjs \
  --rounds 15 --duration 800 --warmup 300 --drivers clean,clean-mux,postgres,pg
```

## Trade-offs

- **Loopback vs WAN latency**: Microsecond gains from buffer-direct decoding matter most on high-row-count scans (`rows10k`, `wide20`, `wide40`) and local sockets; network RTT dominates single-row queries over remote links unless pipelining (`pipeline()` or `multiplexQueries: true`) amortizes round-trips.
- **`multiplexQueries` isolation**: Opt-in because concurrent callers share a physical session while busy; leave it disabled when `pool.query()` mutates session variables, temporary tables, or advisory locks, or when `queryTimeoutMs` must remain active.
- **No `new Function` or busy-polling**: `pg-neo` avoids runtime `eval`/`new Function` row builders (verified under `node --disallow-code-generation-from-strings`) and uses pure event-driven socket reads with zero polling timers.
