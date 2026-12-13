# Performance & benchmarks

`pg-neo` removes per-row allocation and promise-serialization bottlenecks in the wire, decoding, and pooling paths while preserving strict bounds and protocol error recovery.

## Wire and decoding hot path

- **Encoder fast paths (`@pg-neo/protocol`, `@pg-neo/types`, `pg-neo`)**: `MessageEncoder` reserves worst-case `str.length * 3 + 1` bytes for short strings (`<= 1024` UTF-16 code units) so it can skip `Buffer.byteLength()` and write UTF-8 directly into the slab, `TypeRegistry` skips custom-codec map lookups when no custom encoders are registered, `encodeQueryParams` omits the `paramFormats` array when all parameters use text format, and zero-parameter cached statements reuse pre-serialized `Bind + Execute + Sync` payloads.
- **Contiguous framing & single-pass `DataRow` (`FrameReader` `onDataRowRaw`)**: When the socket buffer has no trailing partial frame, `FrameReader.push()` decodes complete frames directly from the incoming chunk, parses short ASCII `CommandComplete` tags in JS, and passes `DataRow` spans (`(buf, payloadOffset, payloadByteLength, fieldCount)`) to `RowDecoder.decodeRaw()`, which validates column bounds and decodes cells in one pass without intermediate `BorrowedDataRow` objects.
- **Per-result `RowDecoder` & buffer-direct `CellDecoder`s**: Once `RowDescription` arrives, `RowDecoder` resolves column names and specialized `CellDecoder` functions once for the entire result set (and seeds V8 property shapes for 20–31 column rows). Short ASCII strings (`<= 24` bytes), text integers/booleans/floats/`date`/`timestamptz`, 1D `int4[]`/`text[]` text arrays, 1D binary arrays, and fixed-width binary values decode directly from buffer offsets into plain `{}` objects or positional tuples, without `new Function` code generation.
- **Flat single-query & pool dispatch**: `Pool.query()` dispatches directly onto idle sockets without an extra `async` wrapper, while `Connection` avoids intermediate async closures in `startSingleQuery`/`dispatchSingleQuery` and defers caller `Error` stack capture to rejection.
- **Implicit extended-query pipelining**: Parallel extended-mode `conn.query(...)` calls without `AbortSignal`, positive timeouts, or `COPY` pipeline immediately behind an in-flight batch. Selective `sock.cork()` / `process.nextTick` uncorking runs only when pipelining queued writes, avoiding extra event-loop latency on sequential single queries.
- **Opt-in `Pool` multiplexing (`multiplexQueries`)**: When enabled (`multiplexQueries: true`) and `queryTimeoutMs` is not `> 0`, eligible autocommit `pool.query()` bursts share established busy connections up to `maxQueueDepth` per lane instead of queuing for exclusive checkout.

## Local PostgreSQL 16 benchmark results

Measured with [`benchmarks/run.mjs`](https://github.com/profundium/pg-neo/blob/master/benchmarks/run.mjs) under `node --disallow-code-generation-from-strings` against a local PostgreSQL 16.16 instance across 15 interleaved rounds per workload (rotation offset advances each round; median throughput in operations/second). `vs best external` reports the **median of paired per-round ratios** against `max(pg, postgres)` (which can differ slightly from dividing the two overall medians directly), alongside a deterministic 95% percentile bootstrap CI (2,000 resamples) and exact two-sided paired sign-test `p`-values.

Environment: `Node v26.13.1, darwin 27.2.0, Apple M3 Max, PostgreSQL 16.16 (Homebrew) on aarch64-apple-darwin27.2.0, compiled by Apple clang version 21.0.0 (clang-2100.4.1.1), 64-bit, pool.max=10, rounds=15 (800ms/round, 300ms warmup)`.

### TCP (`127.0.0.1`)

| Suite           | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |      `pg` |     vs best external (`pg-neo`) |  `wins` (p-value) |
| :-------------- | -----------------: | ----------------------------: | ---------: | --------: | ------------------------------: | ----------------: |
| `select1`       |          37304.1/s |                     36680.8/s |  28988.9/s | 31481.5/s |             1.17x [1.16x–1.20x] | `15/15` (6.10e-5) |
| `point`         |          31271.8/s |                     30893.0/s |  25236.6/s | 20942.8/s |             1.25x [1.23x–1.26x] | `15/15` (6.10e-5) |
| `concurrent100` |            768.4/s |                      1996.8/s |    237.8/s |   611.9/s | 1.25x [1.23x–1.26x] (mux 3.26x) | `15/15` (6.10e-5) |
| `insert`        |          19338.8/s |                     19416.8/s |   7616.9/s | 14942.9/s |             1.30x [1.28x–1.32x] | `15/15` (6.10e-5) |
| `pool`          |           2445.1/s |                      3648.5/s |    425.7/s |  1896.4/s | 1.28x [1.27x–1.29x] (mux 1.93x) | `15/15` (6.10e-5) |
| `rows10k`       |            295.2/s |                       297.6/s |    144.8/s |    99.3/s |             2.06x [1.90x–2.08x] | `15/15` (6.10e-5) |
| `rows10k_array` |            276.5/s |                       274.7/s |    154.9/s |   110.3/s |             1.78x [1.77x–1.79x] | `15/15` (6.10e-5) |
| `rows10k_wide`  |             78.8/s |                        78.5/s |     41.0/s |    37.4/s |             1.92x [1.90x–1.94x] | `15/15` (6.10e-5) |
| `wide20`        |            737.2/s |                       735.8/s |    391.9/s |   372.7/s |             1.88x [1.87x–1.97x] | `15/15` (6.10e-5) |
| `wide40`        |            667.4/s |                       669.0/s |    228.9/s |   273.5/s |             2.44x [2.43x–2.47x] | `15/15` (6.10e-5) |
| `arrays`        |           1736.7/s |                      1740.0/s |   1015.9/s |   737.4/s |             1.71x [1.70x–1.72x] | `15/15` (6.10e-5) |
| `bigarrays`     |            615.3/s |                       615.4/s |    434.9/s |   213.9/s |             1.42x [1.39x–1.45x] | `15/15` (6.10e-5) |

Note: `concurrent100` reports batches of 100 queries/s and `pool` reports batches of 32 queries/s. `clean-mux` also won `15/15` (`p = 6.10e-5`) across all 12 TCP suites.

### Unix domain socket (7-suite subset)

Measured on the same host over a local Unix socket (`--suite select1,point,concurrent100,insert,pool,rows10k,wide40`, `15 rounds × 800ms`, `300ms warmup`, `pool.max=10`):

| Suite           | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |      `pg` |     vs best external (`pg-neo`) |  `wins` (p-value) |
| :-------------- | -----------------: | ----------------------------: | ---------: | --------: | ------------------------------: | ----------------: |
| `select1`       |          93259.5/s |                     93961.8/s |  66108.3/s | 69670.8/s |             1.34x [1.29x–1.37x] | `15/15` (6.10e-5) |
| `point`         |          64549.1/s |                     65272.0/s |  47347.4/s | 30554.8/s |             1.39x [1.35x–1.44x] | `15/15` (6.10e-5) |
| `concurrent100` |           1836.2/s |                      4103.1/s |    256.3/s |  1194.8/s | 1.55x [1.51x–1.56x] (mux 3.43x) | `15/15` (6.10e-5) |
| `insert`        |          26290.9/s |                     27143.1/s |   8397.8/s | 18339.5/s |             1.41x [1.27x–1.47x] | `15/15` (6.10e-5) |
| `pool`          |           5134.5/s |                      6720.9/s |    424.7/s |  2960.6/s | 1.52x [1.48x–1.70x] (mux 2.27x) | `15/15` (6.10e-5) |
| `rows10k`       |            319.2/s |                       321.7/s |    136.4/s |    95.2/s |             2.35x [2.32x–2.41x] | `15/15` (6.10e-5) |
| `wide40`        |            423.5/s |                       427.4/s |    159.4/s |   176.0/s |             2.56x [2.41x–2.69x] | `15/15` (6.10e-5) |

On UDS, default `clean` won `15/15` (`p = 6.10e-5`) on all 7 suites; `clean-mux` won `15/15` (`p = 6.10e-5`) on 6 of 7 suites and `14/15` (`p = 0.0010`, `1.43x`) on `insert`.

### PostgreSQL 17, 18, and 19 verification

Verified against live Docker containers on the same host:

- **PostgreSQL 17.12**: Verified `sslnegotiation: 'direct'` (TLSv1.3, ALPN `'postgresql'`, `SCRAM-SHA-256-PLUS`) and `'postgres'` fallback.
- **PostgreSQL 18.7 & PostgreSQL 19.0**: Verified wire `protocolVersion: '3.2'` (`negotiatedMinorVersion: 2`), 32-byte `secretKey`, live `conn.cancel()` returning SQLSTATE `57014`, and `Pool` with `multiplexQueries: true`.

7-suite Docker bridge matrix (`--suite select1,point,concurrent100,pool,rows10k,wide20,arrays --rounds 5 --duration 500 --warmup 200 --pool-max 10`):

| PG Version | Suite           | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |     `pg` |
| :--------- | :-------------- | -----------------: | ----------------------------: | ---------: | -------: |
| 17.12      | `select1`       |           7635.3/s |                      7706.0/s |   7146.2/s | 7091.5/s |
| 17.12      | `point`         |           7152.9/s |                      7140.4/s |   6542.2/s | 6176.1/s |
| 17.12      | `concurrent100` |            322.8/s |                       843.4/s |    441.7/s |  283.7/s |
| 17.12      | `pool`          |            929.9/s |                      1596.5/s |    795.8/s |  854.5/s |
| 17.12      | `rows10k`       |            235.9/s |                       234.0/s |    137.2/s |  112.2/s |
| 17.12      | `wide20`        |            543.8/s |                       579.3/s |    319.4/s |  322.7/s |
| 17.12      | `arrays`        |           1392.4/s |                      1396.5/s |    894.8/s |  606.3/s |
| 18.7       | `select1`       |           7570.7/s |                      7414.7/s |   7064.5/s | 7062.5/s |
| 18.7       | `point`         |           6403.0/s |                      6529.9/s |   6111.6/s | 5681.4/s |
| 18.7       | `concurrent100` |            294.4/s |                       746.4/s |    387.6/s |  271.3/s |
| 18.7       | `pool`          |            869.9/s |                      1455.9/s |    776.3/s |  799.6/s |
| 18.7       | `rows10k`       |            234.8/s |                       231.4/s |    137.0/s |  112.4/s |
| 18.7       | `wide20`        |            627.8/s |                       620.4/s |    317.7/s |  328.8/s |
| 18.7       | `arrays`        |           1286.7/s |                      1287.5/s |    880.9/s |  605.9/s |
| 19.0       | `select1`       |           7491.2/s |                      7441.4/s |   7764.3/s | 6989.0/s |
| 19.0       | `point`         |           6486.5/s |                      6582.5/s |   6345.6/s | 5673.0/s |
| 19.0       | `concurrent100` |            307.8/s |                       827.0/s |    413.0/s |  281.5/s |
| 19.0       | `pool`          |            885.6/s |                      1459.3/s |    769.0/s |  805.9/s |
| 19.0       | `rows10k`       |            232.7/s |                       232.9/s |    135.9/s |  112.4/s |
| 19.0       | `wide20`        |            613.1/s |                       537.8/s |    334.4/s |  327.6/s |
| 19.0       | `arrays`        |           1293.6/s |                      1303.2/s |    878.2/s |  596.7/s |

Over the Docker Desktop TCP bridge, single-query RTT (~130 us) dominates `select1` and `point` (with PG 19.0 `select1` within noise: `postgres` 7764.3/s vs `pg-neo` 7491.2/s), non-multiplexed `concurrent100` trails `postgres` while `multiplexQueries: true` leads `1.91x–2.00x`, and row/array decoding (`rows10k`, `wide20`, `arrays`) leads `1.46x–1.91x`.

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
