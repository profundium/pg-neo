import { ClusterPool } from 'pg-neo/pool'

await using cluster = new ClusterPool({
  primary: {
    connectionString: process.env.PRIMARY_DATABASE_URL,
    max: 15,
  },
  replicas: [
    { connectionString: process.env.REPLICA_1_URL, max: 20 },
    { connectionString: process.env.REPLICA_2_URL, max: 20 },
  ],
  replicaStrategy: 'least-busy',
  fallbackToPrimary: true,
  replicaRetryDelayMs: 5_000,
  maxReplicaRetryDelayMs: 60_000,
})

// Explicit write -> primary
await cluster.write('UPDATE accounts SET last_seen = now() WHERE id = $1', [42])

// Explicit read -> healthy replica selected by 'least-busy'
const catalog = await cluster.read<{ id: number; sku: string }>(
  'SELECT id, sku FROM products WHERE in_stock = $1',
  [true]
)
console.log(catalog.rows)

// Opt-in SQL classification: SELECT routes to a replica; mutations route to primary
const recent = await cluster.query('SELECT id FROM orders WHERE account_id = $1 LIMIT 10', [42], {
  role: 'auto',
})
console.log(recent.rows)

// Read-only analytical transaction preferring replicas
const summary = await cluster.tx(
  async (tx) => {
    const res = await tx.query<{ total: string }>('SELECT count(*) AS total FROM orders')
    return res.rows[0]
  },
  { readOnly: true }
)
console.log(summary)
