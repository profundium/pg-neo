import { Pool } from '@pg-neo/compat'
import { Kysely, PostgresDialect, sql } from 'kysely'

interface UsersTable {
  id: number
  email: string
  active: boolean
}

interface Database {
  users: UsersTable
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
})

const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool }),
})

try {
  const { rows } = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(db)
  console.log(rows)
} finally {
  await db.destroy()
}
