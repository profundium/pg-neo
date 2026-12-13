# Performance & benchmarks

`pg-neo` removes per-row allocation and promise-serialization bottlenecks in the wire, decoding, and pooling paths while preserving strict bounds and protocol error recovery.

## Wire and decoding hot path

- **Encoder fast paths (`@pg-neo/protocol`)**: `MessageEncoder` pre-sizes short UTF-8 C-strings in JS before copying into the slab and uses fast unnamed `Execute`/`Sync` encoding without redundant header work.
- **Raw `DataRow` streaming (`FrameReader` `onDataRowRaw`)**: `Connection.query()` decodes row cells directly from the active transport `Buffer` slice `(payloadOffset, payloadByteLength, fieldCount)` instead of constructing an intermediate `BorrowedDataRow` per row.
- **Per-result `RowDecoder` & buffer-direct `CellDecoder`s**: Once `RowDescription` arrives, `RowDecoder` resolves column names and specialized `CellDecoder` functions once for the entire result set. Short ASCII strings (`<= 16` bytes), text integers/booleans/floats/UTC timestamps, 1D binary arrays, and fixed-width binary values decode directly from buffer offsets into plain `{}` objects or positional tuples, without `new Function` code generation.
- **Implicit extended-query pipelining**: Parallel extended-mode `conn.query(...)` calls without `AbortSignal`, positive timeouts, or `COPY` pipeline immediately behind an in-flight batch. Selective `sock.cork()` / `process.nextTick` uncorking runs only when pipelining queued writes, avoiding extra event-loop latency on sequential single queries.
- **Opt-in `Pool` multiplexing (`multiplexQueries`)**: When enabled (`multiplexQueries: true`) and `queryTimeoutMs` is not `> 0`, eligible autocommit `pool.query()` bursts share established busy connections up to `maxQueueDepth` per lane instead of queuing for exclusive checkout.

## Local PostgreSQL benchmark results

Measured with [`benchmarks/run.mjs`](https://github.com/profundium/pg-neo/blob/master/benchmarks/run.mjs) against a local PostgreSQL 16.16 instance across 5 interleaved rounds per workload (rotation offset advances each round; median throughput in operations/second).

Environment: `Node v26.13.1, darwin 27.2.0, Apple M3 Max, PostgreSQL 16.16 (Homebrew) on aarch64-apple-darwin27.2.0, compiled by Apple clang version 21.0.0 (clang-2100.4.1.1), 64-bit, pool.max=10`.

### TCP (`127.0.0.1`, 600ms/round, 250ms warmup)

| Suite           | `pg-neo` (baseline `master`) | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |      `pg` |
| :-------------- | ---------------------------: | -----------------: | ----------------------------: | ---------: | --------: |
| `select1`       |                    31747.1/s |          32649.4/s |                     33377.0/s |  31687.9/s | 32977.6/s |
| `point`         |                    23846.1/s |          25476.8/s |                     25721.8/s |  24467.7/s | 20266.2/s |
| `concurrent100` |                      653.3/s |            674.3/s |                      1412.9/s |    433.2/s |   637.4/s |
| `insert`        |                    15845.6/s |          16307.6/s |                     16257.5/s |   9716.5/s | 13849.1/s |
| `pool`          |                     1875.4/s |           1992.4/s |                      2884.5/s |    788.9/s |  1943.4/s |
| `rows10k`       |                       77.6/s |            279.8/s |                       282.0/s |    141.5/s |    94.9/s |
| `rows10k_array` |                       81.8/s |            293.5/s |                       290.8/s |    145.8/s |   100.2/s |
| `rows10k_wide`  |                       24.8/s |             65.9/s |                        63.9/s |     40.0/s |    34.7/s |
| `wide20`        |                      239.9/s |            617.7/s |                       604.6/s |    351.0/s |   336.0/s |
| `wide40`        |                      164.6/s |            570.3/s |                       564.6/s |    226.9/s |   252.5/s |
| `arrays`        |                      972.1/s |           1504.9/s |                      1507.1/s |   1013.8/s |   686.0/s |
| `bigarrays`     |                      447.6/s |            593.7/s |                       593.8/s |    444.0/s |   199.1/s |

### Unix domain socket (400ms/round, 200ms warmup)

| Suite           | `pg-neo` (baseline `master`) | `pg-neo` (default) | `pg-neo` (`multiplexQueries`) | `postgres` |      `pg` |
| :-------------- | ---------------------------: | -----------------: | ----------------------------: | ---------: | --------: |
| `select1`       |                    61866.3/s |          63169.9/s |                     62567.2/s |  61983.1/s | 67868.8/s |
| `point`         |                    45553.6/s |          52326.9/s |                     50709.0/s |  48813.7/s | 30030.7/s |
| `concurrent100` |                      996.3/s |           1114.6/s |                      2046.2/s |    547.3/s |  1081.7/s |
| `rows10k`       |                       81.9/s |            265.3/s |                       266.8/s |    132.3/s |    95.6/s |

### Reproducing locally

```bash
pnpm build
npm --prefix benchmarks install --no-package-lock
PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGDATABASE=bench node benchmarks/run.mjs
```

## Trade-offs

- **Loopback vs WAN latency**: Microsecond gains from buffer-direct decoding matter most on high-row-count scans (`rows10k`, `wide20`, `wide40`) and local sockets; network RTT dominates single-row queries over remote links unless pipelining (`pipeline()` or `multiplexQueries: true`) amortizes round-trips.
- **`multiplexQueries` isolation**: Opt-in because concurrent callers share a physical session while busy; leave it disabled when `pool.query()` mutates session variables, temporary tables, or advisory locks, or when `queryTimeoutMs` must remain active.
- **No `new Function` or busy-polling**: `pg-neo` rejects runtime `eval`/`new Function` row builders (preserving CSP compatibility and avoiding hidden-class deoptimizations on dynamic queries) and uses pure event-driven socket reads with zero polling timers.
