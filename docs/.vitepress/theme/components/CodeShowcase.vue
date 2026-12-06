<script setup lang="ts">
import { computed, ref } from 'vue'

interface CodeTab {
  id: string
  label: string
  filename: string
  code: string
}

const tabs: CodeTab[] = [
  {
    id: 'binary',
    label: 'Connection & Binary',
    filename: 'connection-binary.ts',
    code: `import { Connection } from 'pg-neo'

await using conn = await Connection.connect({
  connectionString: process.env.DATABASE_URL,
  protocolVersion: '3.2',
  binaryMode: true,
  types: 'modern',
  prepare: { max: 256 },
})

const { rows } = await conn.query<{ id: bigint; total: string }>(
  'SELECT id, total FROM invoices WHERE tenant_id = $1',
  [42],
)`,
  },
  {
    id: 'pipeline',
    label: 'Pipelining',
    filename: 'pipeline.ts',
    code: `import { Pool } from 'pg-neo/pool'

await using pool = new Pool({ connectionString: process.env.DATABASE_URL })

const [user, settings, stats] = await pool.pipeline([
  { text: 'SELECT id, email FROM users WHERE id = $1', values: [1] },
  { text: 'SELECT theme, locale FROM user_settings WHERE user_id = $1', values: [1] },
  { text: 'SELECT count(*) AS total FROM audit_events WHERE user_id = $1', values: [1] },
])`,
  },
  {
    id: 'tx',
    label: 'Transactions & Retry',
    filename: 'transactions.ts',
    code: `import { Pool } from 'pg-neo/pool'

const pool = new Pool({ max: 20 })

const transfer = await pool.tx(
  async (tx) => {
    await tx.query('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [100, 1])
    await tx.savepoint(async (sp) => {
      await sp.query('INSERT INTO ledger (account_id, delta) VALUES ($1, $2)', [1, -100])
    })
    return { ok: true }
  },
  { isolationLevel: 'serializable', retry: 3 },
)`,
  },
  {
    id: 'cluster',
    label: 'ClusterPool',
    filename: 'cluster.ts',
    code: `import { ClusterPool } from 'pg-neo/pool'

await using cluster = new ClusterPool({
  primary: { host: 'pg-primary.internal', database: 'app' },
  replicas: [
    { host: 'pg-read-1.internal', database: 'app' },
    { host: 'pg-read-2.internal', database: 'app' },
  ],
  replicaStrategy: 'least-busy',
})

// Route read queries to replicas with role: 'auto' (or role: 'read')
const orders = await cluster.query(
  'SELECT id, status FROM orders WHERE user_id = $1',
  [7],
  { role: 'auto' },
)`,
  },
  {
    id: 'compat',
    label: 'pg v8 Compat',
    filename: 'compat-cursor.ts',
    code: `// Swap 'pg' imports to '@pg-neo/compat'
import pg from '@pg-neo/compat'
import Cursor from '@pg-neo/compat/cursor'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const client = await pool.connect()

try {
  const cursor = client.query(new Cursor('SELECT id, payload FROM events ORDER BY id'))
  const batch = await cursor.read(100)
  await cursor.close()
} finally {
  client.release()
}`,
  },
]

const activeId = ref(tabs[0]!.id)
const copied = ref(false)

const activeTab = computed(() => tabs.find((t) => t.id === activeId.value) ?? tabs[0]!)

async function copySnippet() {
  try {
    await navigator.clipboard.writeText(activeTab.value.code)
    copied.value = true
    window.setTimeout(() => {
      copied.value = false
    }, 1600)
  } catch {
    copied.value = false
  }
}
</script>

<template>
  <div class="pgn-showcase">
    <div class="pgn-showcase-bar">
      <div class="pgn-showcase-tabs" role="tablist" aria-label="pg-neo code examples">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="activeId === tab.id"
          class="pgn-showcase-tab"
          :class="{ 'is-active': activeId === tab.id }"
          @click="activeId = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>

      <div class="pgn-showcase-meta">
        <span class="pgn-showcase-file">{{ activeTab.filename }}</span>
        <button type="button" class="pgn-showcase-copy" @click="copySnippet">
          {{ copied ? 'Copied' : 'Copy' }}
        </button>
      </div>
    </div>

    <pre class="pgn-showcase-pre"><code>{{ activeTab.code }}</code></pre>
  </div>
</template>

<style scoped>
.pgn-showcase {
  border: 1px solid var(--vp-c-border);
  border-radius: 14px;
  background-color: var(--pgn-surface-code);
  overflow: hidden;
}

.pgn-showcase-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--vp-c-divider);
  background-color: var(--vp-c-bg-soft);
  flex-wrap: wrap;
}

.pgn-showcase-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.pgn-showcase-tab {
  padding: 5px 11px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: color 140ms ease, background-color 140ms ease, border-color 140ms ease;
}

.pgn-showcase-tab:hover {
  color: var(--vp-c-text-1);
}

.pgn-showcase-tab.is-active {
  color: var(--vp-c-text-1);
  background-color: var(--vp-c-bg);
  border-color: var(--vp-c-border);
}

.pgn-showcase-meta {
  display: flex;
  align-items: center;
  gap: 10px;
}

.pgn-showcase-file {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.pgn-showcase-copy {
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, color 140ms ease;
}

.pgn-showcase-copy:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}

.pgn-showcase-pre {
  margin: 0;
  padding: 20px 22px;
  overflow-x: auto;
  font-family: var(--vp-font-family-mono);
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--vp-c-text-1);
  background: transparent;
}
</style>
