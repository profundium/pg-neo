# Benchmarks

Reproducible PostgreSQL benchmark harness for `pg-neo` against `postgres` and `pg`.

## Setup

```bash
pnpm build
npm --prefix benchmarks install --no-package-lock
```

## Running

Set standard PostgreSQL connection environment variables (`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, and optionally `PGPASSWORD`) pointing at a disposable or dedicated database with permission to create and drop schemas. Each run creates a unique temporary schema (`neo_bench_<pid>_<timestamp>`) and drops it on exit without touching existing schemas or tables.

```bash
node --disallow-code-generation-from-strings benchmarks/run.mjs
```

### Common options

- `--drivers clean,clean-mux,postgres,pg`: comma-separated drivers to compare; pass custom `pg-neo` builds via `alias=/path/to/packages/pg-neo/dist/index.mjs` (for example `master=/tmp/pg-neo-master/packages/pg-neo/dist/index.mjs`)
- `--suite select1,point,concurrent100,insert,pool,rows10k,rows10k_array,rows10k_wide,wide20,wide40,arrays,bigarrays`: subset of workloads to execute
- `--rounds 5`: interleaved measurement rounds per workload (rotation offset advances each round)
- `--duration 1200`: measurement window per round in milliseconds
- `--warmup 400`: warmup window before timed rounds
- `--pool-max 10`: pool size for concurrent workloads
- `--uds /path/to/socket_dir`: connect over Unix domain socket instead of TCP
- `--json`: print machine-readable environment metadata, per-round `samples`, and paired significance statistics
- `--json-out /path/to/results.json`: write the full JSON report to disk while still printing markdown tables to stdout

For `--drivers clean,...` runs against `pg` and/or `postgres`, the harness also prints a paired significance table comparing `clean` (and `clean-mux`) against each round's best external competitor (`max(pg, postgres)`), reporting the median of paired per-round speedup ratios (which can differ slightly from dividing overall driver medians), deterministic 95% bootstrap CI (`2,000` resamples), `wins/rounds`, and exact two-sided paired sign-test `p`-values.

## Workloads

- `select1`: sequential `SELECT 1 AS n` queries
- `point`: sequential single-row parameterized lookup across 10,000 rows (`id`, `name`, `score`, `active`, `created_at`)
- `concurrent100`: batches of 100 concurrent point lookups over `Pool` (reported as batches/s)
- `insert`: sequential parameterized `INSERT ... RETURNING id`
- `pool`: batches of 32 concurrent `pool.query` point lookups over `Pool` (reported as batches/s)
- `rows10k`: full scan of 10,000 5-column rows as objects
- `rows10k_array`: full scan of 10,000 5-column rows with `rowMode: 'array'` (and `.values()` on `postgres`)
- `rows10k_wide`: full scan of 10,000 20-column mixed-type rows
- `wide20`: 1,000 20-column mixed-type rows
- `wide40`: 1,000 40-column mixed-type rows
- `arrays`: 1,000 rows containing `int4[]` and `text[]` arrays
- `bigarrays`: 100 rows containing 500-element `int4[]` arrays
