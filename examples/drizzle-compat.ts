import { Pool } from '@pg-neo/compat'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
})

const db = drizzle(pool)

try {
  const result = await db.execute(sql`SELECT current_database() AS db, now() AS ts`)
  console.log(result.rows)
} finally {
  await pool.end()
}
