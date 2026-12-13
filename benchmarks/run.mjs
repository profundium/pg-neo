import { writeFileSync } from 'node:fs'
import { cpus, platform, release } from 'node:os'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import pg from 'pg'
import postgres from 'postgres'

const DEFAULT_PG_NEO_ENTRY = resolve(import.meta.dirname, '../packages/pg-neo/dist/index.mjs')
const BENCH_SCHEMA = `neo_bench_${process.pid}_${Date.now().toString(36)}`

function parseArgs(argv) {
  const opts = {
    suites: [
      'select1',
      'point',
      'concurrent100',
      'insert',
      'pool',
      'rows10k',
      'rows10k_array',
      'rows10k_wide',
      'wide20',
      'wide40',
      'arrays',
      'bigarrays',
    ],
    drivers: ['clean', 'clean-mux', 'postgres', 'pg'],
    specs: {},
    rounds: 5,
    durationMs: 1200,
    warmupMs: 400,
    poolMax: 10,
    udsDir: '',
    json: false,
    jsonOut: '',
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--suite' && argv[i + 1]) {
      opts.suites = argv[++i].split(',').filter(Boolean)
    } else if (arg === '--drivers' && argv[i + 1]) {
      opts.drivers = []
      for (const raw of argv[++i].split(',').filter(Boolean)) {
        const eqIdx = raw.indexOf('=')
        if (eqIdx === -1) {
          opts.drivers.push(raw)
        } else {
          const name = raw.slice(0, eqIdx)
          opts.drivers.push(name)
          opts.specs[name] = raw.slice(eqIdx + 1)
        }
      }
    } else if (arg === '--rounds' && argv[i + 1]) {
      opts.rounds = Number(argv[++i])
    } else if (arg === '--duration' && argv[i + 1]) {
      opts.durationMs = Number(argv[++i])
    } else if (arg === '--warmup' && argv[i + 1]) {
      opts.warmupMs = Number(argv[++i])
    } else if (arg === '--pool-max' && argv[i + 1]) {
      opts.poolMax = Number(argv[++i])
    } else if (arg === '--uds' && argv[i + 1]) {
      opts.udsDir = argv[++i]
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--json-out' && argv[i + 1]) {
      opts.jsonOut = argv[++i]
    }
  }
  return opts
}

function getPgConfig(opts) {
  const host = opts.udsDir || process.env.PGHOST || '127.0.0.1'
  const port = Number(process.env.PGPORT || 5432)
  const user = process.env.PGUSER || process.env.USER || 'postgres'
  const database = process.env.PGDATABASE || 'bench'
  const password = process.env.PGPASSWORD
  return { host, port, user, database, password }
}

async function setupSchema(pgCfg, schema) {
  const sql = postgres({
    host: pgCfg.host,
    port: pgCfg.port,
    user: pgCfg.user,
    database: pgCfg.database,
    password: pgCfg.password,
    max: 1,
    onnotice: () => {},
  })

  try {
    await sql.unsafe(`
      CREATE SCHEMA ${schema};

      CREATE TABLE ${schema}.bench_items (
        id int4 PRIMARY KEY,
        name text NOT NULL,
        score float8 NOT NULL,
        active boolean NOT NULL,
        created_at timestamptz NOT NULL
      );

      INSERT INTO ${schema}.bench_items (id, name, score, active, created_at)
      SELECT
        g,
        'item-' || g || '-payload',
        (g % 997) * 0.25,
        (g % 2) = 0,
        TIMESTAMPTZ '2025-01-01 00:00:00+00' + (g || ' seconds')::interval
      FROM generate_series(1, 10000) AS g;

      CREATE TABLE ${schema}.bench_wide20 (
        id int4 PRIMARY KEY,
        c2 int4 NOT NULL, c3 text NOT NULL, c4 float8 NOT NULL, c5 boolean NOT NULL,
        c6 timestamptz NOT NULL, c7 date NOT NULL, c8 uuid NOT NULL, c9 int8 NOT NULL, c10 text NOT NULL,
        c11 int4 NOT NULL, c12 text NOT NULL, c13 float8 NOT NULL, c14 boolean NOT NULL, c15 text NOT NULL,
        c16 int4 NOT NULL, c17 numeric NOT NULL, c18 jsonb NOT NULL, c19 text NOT NULL, c20 int4 NOT NULL
      );

      INSERT INTO ${schema}.bench_wide20
      SELECT
        g,
        g + 1, 's-' || g, g * 1.5, (g % 2) = 0,
        TIMESTAMPTZ '2025-01-01 00:00:00+00' + (g || ' seconds')::interval,
        DATE '2025-01-01' + (g % 365),
        ('00000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
        g::int8 * 1000000, 'tag-' || (g % 50),
        g % 100, 'col12-' || g, g * 0.125, (g % 3) = 0, 'col15-' || (g % 10),
        g * 2, (g * 1.01)::numeric, jsonb_build_object('k', g, 'ok', true), 'end-' || g, g + 20
      FROM generate_series(1, 10000) AS g;

      CREATE TABLE ${schema}.bench_wide40 (
        id int4 PRIMARY KEY,
        c02 int4, c03 text, c04 float8, c05 boolean, c06 int4, c07 text, c08 float8, c09 boolean, c10 text,
        c11 int4, c12 text, c13 float8, c14 boolean, c15 text, c16 int4, c17 text, c18 float8, c19 boolean, c20 text,
        c21 int4, c22 text, c23 float8, c24 boolean, c25 text, c26 int4, c27 text, c28 float8, c29 boolean, c30 text,
        c31 int4, c32 text, c33 float8, c34 boolean, c35 text, c36 int4, c37 text, c38 float8, c39 boolean, c40 text
      );

      INSERT INTO ${schema}.bench_wide40
      SELECT
        g,
        g, 'a' || g, g * 0.5, g % 2 = 0, g + 1, 'b' || g, g * 0.25, g % 3 = 0, 'c' || g,
        g + 2, 'd' || g, g * 0.75, g % 4 = 0, 'e' || g, g + 3, 'f' || g, g * 1.25, g % 5 = 0, 'g' || g,
        g + 4, 'h' || g, g * 1.5, g % 6 = 0, 'i' || g, g + 5, 'j' || g, g * 1.75, g % 7 = 0, 'k' || g,
        g + 6, 'l' || g, g * 2.5, g % 8 = 0, 'm' || g, g + 7, 'n' || g, g * 2.75, g % 9 = 0, 'o' || g
      FROM generate_series(1, 1000) AS g;

      CREATE TABLE ${schema}.bench_arrays (
        id int4 PRIMARY KEY,
        nums int4[] NOT NULL,
        tags text[] NOT NULL
      );

      INSERT INTO ${schema}.bench_arrays
      SELECT
        g,
        ARRAY[g, g + 1, g + 2, g + 3, g + 4],
        ARRAY['alpha', 'beta', 'item-' || g]
      FROM generate_series(1, 1000) AS g;

      CREATE TABLE ${schema}.bench_bigarrays (
        id int4 PRIMARY KEY,
        vec int4[] NOT NULL
      );

      INSERT INTO ${schema}.bench_bigarrays
      SELECT
        g,
        (SELECT array_agg(i) FROM generate_series(1, 500) AS i)
      FROM generate_series(1, 100) AS g;

      CREATE TABLE ${schema}.bench_write (
        id serial PRIMARY KEY,
        label text NOT NULL,
        score float8 NOT NULL,
        payload text NOT NULL
      );

      ANALYZE ${schema}.bench_items, ${schema}.bench_wide20, ${schema}.bench_wide40, ${schema}.bench_arrays, ${schema}.bench_bigarrays;
    `)
    const [ver] = await sql`SELECT version() AS v`
    return ver.v
  } finally {
    await sql.end()
  }
}

async function cleanupSchema(pgCfg, schema) {
  const sql = postgres({
    host: pgCfg.host,
    port: pgCfg.port,
    user: pgCfg.user,
    database: pgCfg.database,
    password: pgCfg.password,
    max: 1,
    onnotice: () => {},
  })
  try {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    await sql.end()
  }
}

async function createDriver(name, opts, pgCfg, schema) {
  if (name === 'pg') {
    const connOpts = {
      host: pgCfg.host,
      port: pgCfg.port,
      user: pgCfg.user,
      database: pgCfg.database,
      password: pgCfg.password,
    }
    const pool = new pg.Pool({ ...connOpts, max: opts.poolMax })
    const client = new pg.Client(connOpts)
    await client.connect()
    return {
      name,
      select1: () => client.query('SELECT 1 AS n'),
      point: (id) =>
        client.query(
          `SELECT id, name, score, active, created_at FROM ${schema}.bench_items WHERE id = $1`,
          [id]
        ),
      concurrent100: (ids) =>
        Promise.all(
          ids.map((id) =>
            pool.query(`SELECT id, name, score, active FROM ${schema}.bench_items WHERE id = $1`, [
              id,
            ])
          )
        ),
      insert: (i) =>
        client.query(
          `INSERT INTO ${schema}.bench_write (label, score, payload) VALUES ($1, $2, $3) RETURNING id`,
          [`lbl-${i}`, i * 0.5, 'payload-text-0123456789']
        ),
      poolLookup: (id) =>
        pool.query(`SELECT id, name, score, active FROM ${schema}.bench_items WHERE id = $1`, [id]),
      rows10k: () =>
        client.query(
          `SELECT id, name, score, active, created_at FROM ${schema}.bench_items ORDER BY id`
        ),
      rows10kArray: () =>
        client.query({
          text: `SELECT id, name, score, active, created_at FROM ${schema}.bench_items ORDER BY id`,
          rowMode: 'array',
        }),
      rows10kWide: () => client.query(`SELECT * FROM ${schema}.bench_wide20 ORDER BY id`),
      wide20: () =>
        client.query(`SELECT * FROM ${schema}.bench_wide20 WHERE id <= 1000 ORDER BY id`),
      wide40: () => client.query(`SELECT * FROM ${schema}.bench_wide40 ORDER BY id`),
      arrays: () => client.query(`SELECT id, nums, tags FROM ${schema}.bench_arrays ORDER BY id`),
      bigarrays: () => client.query(`SELECT id, vec FROM ${schema}.bench_bigarrays ORDER BY id`),
      close: async () => {
        await Promise.all([client.end(), pool.end()])
      },
    }
  }

  if (name === 'postgres') {
    const sql = postgres({
      host: pgCfg.host,
      port: pgCfg.port,
      user: pgCfg.user,
      database: pgCfg.database,
      password: pgCfg.password,
      max: opts.poolMax,
    })
    const items = sql(`${schema}.bench_items`)
    const wide20 = sql(`${schema}.bench_wide20`)
    const wide40 = sql(`${schema}.bench_wide40`)
    const arrays = sql(`${schema}.bench_arrays`)
    const bigarrays = sql(`${schema}.bench_bigarrays`)
    const writeTbl = sql(`${schema}.bench_write`)
    return {
      name,
      select1: () => sql`SELECT 1 AS n`,
      point: (id) => sql`SELECT id, name, score, active, created_at FROM ${items} WHERE id = ${id}`,
      concurrent100: (ids) =>
        Promise.all(
          ids.map((id) => sql`SELECT id, name, score, active FROM ${items} WHERE id = ${id}`)
        ),
      insert: (i) =>
        sql`INSERT INTO ${writeTbl} (label, score, payload) VALUES (${`lbl-${i}`}, ${i * 0.5}, ${'payload-text-0123456789'}) RETURNING id`,
      poolLookup: (id) => sql`SELECT id, name, score, active FROM ${items} WHERE id = ${id}`,
      rows10k: () => sql`SELECT id, name, score, active, created_at FROM ${items} ORDER BY id`,
      rows10kArray: () =>
        sql`SELECT id, name, score, active, created_at FROM ${items} ORDER BY id`.values(),
      rows10kWide: () => sql`SELECT * FROM ${wide20} ORDER BY id`,
      wide20: () => sql`SELECT * FROM ${wide20} WHERE id <= 1000 ORDER BY id`,
      wide40: () => sql`SELECT * FROM ${wide40} ORDER BY id`,
      arrays: () => sql`SELECT id, nums, tags FROM ${arrays} ORDER BY id`,
      bigarrays: () => sql`SELECT id, vec FROM ${bigarrays} ORDER BY id`,
      close: () => sql.end(),
    }
  }

  // Any pg-neo variant (`clean`, `clean-mux`, `master`, `speedups`, custom alias=path)
  const modulePath = opts.specs[name] ? resolve(opts.specs[name]) : DEFAULT_PG_NEO_ENTRY
  const mod = await import(modulePath)
  const multiplex = name.includes('mux')
  const connCfg = {
    host: pgCfg.host,
    port: pgCfg.port,
    user: pgCfg.user,
    database: pgCfg.database,
    password: pgCfg.password,
    sslmode: 'disable',
  }
  const pool = new mod.Pool({
    ...connCfg,
    max: opts.poolMax,
    ...(name !== 'master' ? { multiplexQueries: multiplex } : {}),
  })
  const conn = await mod.Connection.connect(connCfg)

  return {
    name,
    select1: () => conn.query('SELECT 1 AS n'),
    point: (id) =>
      conn.query(
        `SELECT id, name, score, active, created_at FROM ${schema}.bench_items WHERE id = $1`,
        [id]
      ),
    concurrent100: (ids) =>
      Promise.all(
        ids.map((id) =>
          pool.query(`SELECT id, name, score, active FROM ${schema}.bench_items WHERE id = $1`, [
            id,
          ])
        )
      ),
    insert: (i) =>
      conn.query(
        `INSERT INTO ${schema}.bench_write (label, score, payload) VALUES ($1, $2, $3) RETURNING id`,
        [`lbl-${i}`, i * 0.5, 'payload-text-0123456789']
      ),
    poolLookup: (id) =>
      pool.query(`SELECT id, name, score, active FROM ${schema}.bench_items WHERE id = $1`, [id]),
    rows10k: () =>
      conn.query(
        `SELECT id, name, score, active, created_at FROM ${schema}.bench_items ORDER BY id`
      ),
    rows10kArray: () =>
      conn.query({
        text: `SELECT id, name, score, active, created_at FROM ${schema}.bench_items ORDER BY id`,
        rowMode: 'array',
      }),
    rows10kWide: () => conn.query(`SELECT * FROM ${schema}.bench_wide20 ORDER BY id`),
    wide20: () => conn.query(`SELECT * FROM ${schema}.bench_wide20 WHERE id <= 1000 ORDER BY id`),
    wide40: () => conn.query(`SELECT * FROM ${schema}.bench_wide40 ORDER BY id`),
    arrays: () => conn.query(`SELECT id, nums, tags FROM ${schema}.bench_arrays ORDER BY id`),
    bigarrays: () => conn.query(`SELECT id, vec FROM ${schema}.bench_bigarrays ORDER BY id`),
    close: async () => {
      await conn.close()
      await pool.end()
    },
  }
}

const CONCURRENT_IDS = Array.from({ length: 100 }, (_, i) => (i % 1000) + 1)

async function runOp(driver, suite, iter) {
  switch (suite) {
    case 'select1':
      return driver.select1()
    case 'point':
      return driver.point((iter % 10000) + 1)
    case 'concurrent100':
      return driver.concurrent100(CONCURRENT_IDS)
    case 'insert':
      return driver.insert(iter)
    case 'pool': {
      const batch = Array.from({ length: 32 }, (_, k) =>
        driver.poolLookup(((iter * 32 + k) % 10000) + 1)
      )
      return Promise.all(batch)
    }
    case 'rows10k':
      return driver.rows10k()
    case 'rows10k_array':
      return driver.rows10kArray()
    case 'rows10k_wide':
      return driver.rows10kWide()
    case 'wide20':
      return driver.wide20()
    case 'wide40':
      return driver.wide40()
    case 'arrays':
      return driver.arrays()
    case 'bigarrays':
      return driver.bigarrays()
    default:
      throw new Error(`Unknown suite: ${suite}`)
  }
}

async function measureRound(driver, suite, durationMs) {
  let ops = 0
  const start = performance.now()
  const deadline = start + durationMs
  while (performance.now() < deadline) {
    await runOp(driver, suite, ops)
    ops++
  }
  const elapsedSec = (performance.now() - start) / 1000
  return ops / elapsedSec
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function logBinomProb(n, k, prob = 0.5) {
  // Exact sum in standard IEEE-754 floats for n <= 200
  let comb = 1
  for (let i = 1; i <= k; i++) {
    comb = (comb * (n - k + i)) / i
  }
  return comb * prob ** k * (1 - prob) ** (n - k)
}

function exactSignTestPValue(wins, total) {
  if (total <= 0) return 1
  const kMax = Math.min(wins, total - wins)
  let tail = 0
  for (let k = 0; k <= kMax; k++) {
    tail += logBinomProb(total, k)
  }
  return Math.min(1, 2 * tail)
}

function bootstrapMedianRatioCI(ratios, resamples = 2000) {
  if (ratios.length === 0) return [1, 1]
  if (ratios.length === 1) return [ratios[0], ratios[0]]
  let state = 0x9e3779b9
  const nextInt = (max) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % max
  }
  const medians = new Array(resamples)
  const buf = new Array(ratios.length)
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < ratios.length; i++) {
      buf[i] = ratios[nextInt(ratios.length)]
    }
    buf.sort((a, b) => a - b)
    medians[r] = median(buf)
  }
  medians.sort((a, b) => a - b)
  return [
    Math.round(medians[Math.floor(resamples * 0.025)] * 1000) / 1000,
    Math.round(medians[Math.floor(resamples * 0.975)] * 1000) / 1000,
  ]
}

function comparePaired(aSamples, bSamples) {
  const rounds = Math.min(aSamples.length, bSamples.length)
  const ratios = []
  let wins = 0
  let nonTied = 0
  for (let i = 0; i < rounds; i++) {
    const a = aSamples[i]
    const b = bSamples[i]
    if (b > 0) ratios.push(a / b)
    if (a !== b) {
      nonTied++
      if (a > b) wins++
    }
  }
  const sortedRatios = [...ratios].sort((x, y) => x - y)
  const pValue = exactSignTestPValue(wins, nonTied)
  return {
    wins,
    nonTied,
    rounds,
    medianRatio: Math.round(median(sortedRatios) * 1000) / 1000,
    ci95: bootstrapMedianRatioCI(ratios),
    pValue,
  }
}

function formatPValue(p) {
  if (p < 0.0001) return p.toExponential(2)
  return p.toFixed(4)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const pgCfg = getPgConfig(opts)
  const pgVersion = await setupSchema(pgCfg, BENCH_SCHEMA)

  const drivers = []
  const results = {}
  const stats = {}
  try {
    for (const name of opts.drivers) {
      drivers.push(await createDriver(name, opts, pgCfg, BENCH_SCHEMA))
    }

    for (const suite of opts.suites) {
      for (const driver of drivers) {
        await measureRound(driver, suite, opts.warmupMs)
      }

      const samples = new Map(drivers.map((d) => [d.name, []]))
      for (let round = 0; round < opts.rounds; round++) {
        for (let offset = 0; offset < drivers.length; offset++) {
          const driver = drivers[(round + offset) % drivers.length]
          const opsPerSec = await measureRound(driver, suite, opts.durationMs)
          samples.get(driver.name).push(opsPerSec)
        }
      }

      results[suite] = {}
      for (const d of drivers) {
        const rawSamples = samples.get(d.name)
        const vals = [...rawSamples].sort((a, b) => a - b)
        results[suite][d.name] = {
          medianOps: Math.round(median(vals) * 10) / 10,
          minOps: Math.round(vals[0] * 10) / 10,
          maxOps: Math.round(vals[vals.length - 1] * 10) / 10,
          samples: rawSamples.map((v) => Math.round(v * 10) / 10),
        }
      }

      const cleanSamples = samples.get('clean')
      const muxSamples = samples.get('clean-mux')
      const pgSamples = samples.get('pg')
      const postgresSamples = samples.get('postgres')
      const suiteStats = {}
      if (cleanSamples && pgSamples) {
        suiteStats.cleanVsPg = comparePaired(cleanSamples, pgSamples)
      }
      if (cleanSamples && postgresSamples) {
        suiteStats.cleanVsPostgres = comparePaired(cleanSamples, postgresSamples)
      }
      const bestExtSamples =
        pgSamples && postgresSamples
          ? pgSamples.map((v, i) => Math.max(v, postgresSamples[i]))
          : (pgSamples ?? postgresSamples)
      if (cleanSamples && bestExtSamples) {
        suiteStats.cleanVsBestExternal = comparePaired(cleanSamples, bestExtSamples)
      }
      if (muxSamples && bestExtSamples) {
        suiteStats.cleanMuxVsBestExternal = comparePaired(muxSamples, bestExtSamples)
      }
      if (Object.keys(suiteStats).length > 0) {
        stats[suite] = suiteStats
      }
    }
  } finally {
    for (const d of drivers) {
      await d.close().catch(() => {})
    }
    await cleanupSchema(pgCfg, BENCH_SCHEMA).catch(() => {})
  }

  const env = {
    node: process.version,
    os: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    postgres: pgVersion,
    transport: opts.udsDir ? `unix:${opts.udsDir}` : `tcp:${pgCfg.host}:${pgCfg.port}`,
    poolMax: opts.poolMax,
    rounds: opts.rounds,
    durationMs: opts.durationMs,
  }

  const payload = { env, results, stats }
  if (opts.jsonOut) {
    writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  }

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  console.log(
    `Env: Node ${env.node}, ${env.os}, ${env.cpu}, ${env.postgres}, ${env.transport}, pool.max=${env.poolMax}, rounds=${env.rounds} (${env.durationMs}ms/round)\n`
  )
  const header = ['Suite', ...opts.drivers].join(' | ')
  const sep = ['---', ...opts.drivers.map(() => '---:')].join(' | ')
  console.log(`| ${header} |`)
  console.log(`| ${sep} |`)
  for (const suite of opts.suites) {
    const cols = opts.drivers.map((d) => `${results[suite][d].medianOps.toFixed(1)}/s`)
    console.log(`| ${suite} | ${cols.join(' | ')} |`)
  }

  const hasBestStats = opts.suites.some((s) => stats[s]?.cleanVsBestExternal)
  if (hasBestStats) {
    const hasMux = opts.suites.some((s) => stats[s]?.cleanMuxVsBestExternal)
    console.log('\nPaired significance vs per-round best external driver (`max(pg, postgres)`):\n')
    if (hasMux) {
      console.log(
        '| Suite | clean ratio | 95% CI | clean wins | clean p | clean-mux ratio | mux wins | mux p |'
      )
      console.log('| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |')
    } else {
      console.log('| Suite | clean ratio | 95% CI | clean wins | clean p |')
      console.log('| --- | ---: | --- | ---: | ---: |')
    }
    for (const suite of opts.suites) {
      const c = stats[suite]?.cleanVsBestExternal
      if (!c) continue
      const cCols = [
        `${c.medianRatio.toFixed(2)}x`,
        `[${c.ci95[0].toFixed(2)}x, ${c.ci95[1].toFixed(2)}x]`,
        `${c.wins}/${c.rounds}`,
        formatPValue(c.pValue),
      ]
      if (hasMux) {
        const m = stats[suite]?.cleanMuxVsBestExternal
        const mCols = m
          ? [`${m.medianRatio.toFixed(2)}x`, `${m.wins}/${m.rounds}`, formatPValue(m.pValue)]
          : ['-', '-', '-']
        console.log(`| ${suite} | ${[...cCols, ...mCols].join(' | ')} |`)
      } else {
        console.log(`| ${suite} | ${cCols.join(' | ')} |`)
      }
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
