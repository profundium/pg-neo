import { Pool } from 'pg-neo/pool'

// Under PgBouncer transaction pooling, auto-prepare falls back automatically when
// SQLSTATE 26000 (invalid_sql_statement_name) or 42P05 (duplicate_prepared_statement)
// occurs, or you can disable prepared statements explicitly with `prepare: false`.
await using pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  prepare: { max: 256 },
  maxRows: 10_000,
  maxResultBytes: 16 * 1024 * 1024,
  dirtyTransactionPolicy: 'rollback',
})

const created = await pool.tx(
  async (tx) => {
    const order = await tx.query<{ id: number }>(
      'INSERT INTO orders (account_id) VALUES ($1) RETURNING id',
      [42]
    )

    await tx.savepoint(async (sp) => {
      await sp.query('INSERT INTO audit_events (order_id) VALUES ($1)', [order.rows[0]?.id])
    })

    return order.rows[0]
  },
  {
    isolationLevel: 'serializable',
    retry: 3,
    signal: AbortSignal.timeout(5_000),
  }
)

console.log(created)
