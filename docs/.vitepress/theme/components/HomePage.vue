<script setup lang="ts">
import { withBase } from 'vitepress'
import { ref } from 'vue'
import CodeShowcase from './CodeShowcase.vue'
import WireFlowDiagram from './WireFlowDiagram.vue'

const installCopied = ref(false)
const installCmd = 'pnpm add pg-neo'

async function copyInstall() {
  try {
    await navigator.clipboard.writeText(installCmd)
    installCopied.value = true
    window.setTimeout(() => {
      installCopied.value = false
    }, 1600)
  } catch {
    installCopied.value = false
  }
}

const packages = [
  {
    name: 'pg-neo',
    role: 'Primary TypeScript driver with Connection, Pool, ClusterPool, tx(), Cursor, and QueryStream',
    exports: '.  ./pool  ./cursor  ./stream  ./errors  ./protocol  ./types  ./connection-string',
    href: '/docs/api/connection',
  },
  {
    name: '@pg-neo/compat',
    role: 'pg v8 compatibility layer (Client, Pool, Query, Cursor, QueryStream, TypeOverrides, defaults)',
    exports: '.  ./pool  ./cursor  ./stream  ./types',
    href: '/docs/compat/overview',
  },
  {
    name: '@pg-neo/protocol',
    role: 'Single-chunk zero-copy DataRow reader (FrameReader, BorrowedDataRow), MessageEncoder, v3.0 & v3.2 framing',
    exports: '.',
    href: '/docs/api/subpackages',
  },
  {
    name: '@pg-neo/types',
    role: 'Immutable TypeRegistry, pg8 & modern presets, DataView binary codecs & array parsers',
    exports: '.',
    href: '/docs/api/subpackages',
  },
  {
    name: '@pg-neo/connection-string',
    role: 'Strict libpq multi-host URI, IPv6, Unix socket, and sslmode parser',
    exports: '.',
    href: '/docs/api/subpackages',
  },
]
</script>

<template>
  <div class="pgn-home">
    <section class="pgn-hero">
      <div class="pgn-hero-ambient" aria-hidden="true" />
      <div class="pgn-container pgn-hero-inner">
        <h1 class="pgn-hero-title">
          <span class="pgn-hero-title-primary">pg-neo</span>
          <span class="pgn-hero-title-secondary">TypeScript PostgreSQL driver</span>
        </h1>

        <p class="pgn-hero-subtitle">
          Protocol v3.2 framing with borrowed DataRow slicing, <code>DataView</code> binary codecs, bounded LRU prepared statements,
          single-flush pipelining, and an opt-in <code>pg</code> v8 compatibility layer.
        </p>

        <div class="pgn-hero-actions">
          <a :href="withBase('/docs/introduction/getting-started')" class="pgn-btn-primary">
            Get Started
          </a>
          <a :href="withBase('/docs/migration/from-pg')" class="pgn-btn-secondary">
            Migrate from pg
          </a>
          <button
            type="button"
            class="pgn-install-pill"
            aria-label="Copy install command pnpm add pg-neo"
            @click="copyInstall"
          >
            <span class="pgn-install-prompt" aria-hidden="true">$</span>
            <code>{{ installCmd }}</code>
            <span class="pgn-install-state">{{ installCopied ? 'Copied' : 'Copy' }}</span>
          </button>
        </div>

        <div class="pgn-hero-diagram">
          <WireFlowDiagram />
        </div>
      </div>
    </section>

    <section class="pgn-section">
      <div class="pgn-container">
        <div class="pgn-section-head">
          <h2>Explicit primitives, bounded defaults</h2>
          <p>
            Connections, pools, replica routers, and <code>pg</code> v8 shims live behind explicit entrypoints without global parser mutation or unbounded caches.
          </p>
        </div>
        <CodeShowcase />
      </div>
    </section>

    <section class="pgn-section">
      <div class="pgn-container">
        <div class="pgn-section-head">
          <h2>Design mechanisms and trade-offs</h2>
          <p>
            What changes on the wire and in memory compared to <code>pg</code> v8, and why strict resource limits default to finite budgets.
          </p>
        </div>

        <div class="pgn-bento">
          <article class="pgn-card">
            <div class="pgn-card-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <path d="M4 7h16M4 12h10M4 17h16" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
                <circle cx="18" cy="12" r="2.2" stroke="currentColor" stroke-width="1.6" />
              </svg>
            </div>
            <h3>Protocol v3.2 &amp; ALPN TLS</h3>
            <p>
              Negotiates PostgreSQL 17+ direct SSL (<code>sslnegotiation: 'direct'</code>), SCRAM-SHA-256-PLUS channel binding, and single-chunk <code>BorrowedDataRow</code> slicing.
            </p>
          </article>

          <article class="pgn-card">
            <div class="pgn-card-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <rect x="4" y="4" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.6" />
                <rect x="13" y="4" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.6" />
                <rect x="4" y="13" width="16" height="7" rx="1.5" stroke="currentColor" stroke-width="1.6" />
              </svg>
            </div>
            <h3>Immutable TypeRegistry &amp; Binary</h3>
            <p>
              First-class <code>DataView</code> binary encoders/decoders, scoped per connection or query, with <code>'pg8'</code> and <code>'modern'</code> presets (no global mutation).
            </p>
          </article>

          <article class="pgn-card">
            <div class="pgn-card-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <path d="M5 17l5-5 4 3 5-7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                <path d="M16 8h3v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </div>
            <h3>Auto-Prepare LRU &amp; Pipelining</h3>
            <p>
              Bounded prepared statement cache with <code>Close('S')</code> eviction, PgBouncer <code>26000</code>/<code>42P05</code> fallback, and single-flush <code>pipeline()</code> batching.
            </p>
          </article>

          <article class="pgn-card">
            <div class="pgn-card-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="5.5" r="2.5" stroke="currentColor" stroke-width="1.6" />
                <circle cx="6" cy="18.5" r="2.5" stroke="currentColor" stroke-width="1.6" />
                <circle cx="18" cy="18.5" r="2.5" stroke="currentColor" stroke-width="1.6" />
                <path d="M10.8 7.8L7.2 16.2M13.2 7.8l3.6 8.4" stroke="currentColor" stroke-width="1.5" />
              </svg>
            </div>
            <h3>Pool, tx() &amp; ClusterPool</h3>
            <p>
              O(1) wait queue, direct handoff, <code>savepoint()</code> and serializable retry in <code>tx()</code>, plus primary/replica routing with cooldown failover.
            </p>
          </article>

          <article class="pgn-card">
            <div class="pgn-card-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6" />
                <path d="M9 9l6 6M15 9l-6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
              </svg>
            </div>
            <h3>AbortSignal &amp; Safety Budgets</h3>
            <p>
              Cancel in-flight queries with <code>AbortSignal</code> and out-of-band <code>CancelRequest</code>, and bound memory via <code>maxRows</code>, <code>maxResultBytes</code>, and <code>maxQueueDepth</code>.
            </p>
          </article>

          <article class="pgn-card">
            <div class="pgn-card-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <path d="M8 7l-4 5 4 5M16 7l4 5-4 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                <path d="M13 5l-2 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
            </div>
            <h3>@pg-neo/compat layer</h3>
            <p>
              Dedicated <code>pg</code> v8 compatibility layer supporting <code>Client</code>, <code>Pool</code>, <code>Cursor</code>, <code>QueryStream</code>, <code>Submittable</code>, and Drizzle/Kysely/Knex.
            </p>
          </article>
        </div>
      </div>
    </section>

    <section class="pgn-section">
      <div class="pgn-container">
        <div class="pgn-section-head">
          <h2>Modular workspace packages</h2>
          <p>
            Every core primitive is published cleanly with dual ESM and CJS builds and strict TypeScript declarations.
          </p>
        </div>

        <div class="pgn-pkg-table-wrap">
          <table class="pgn-pkg-table">
            <thead>
              <tr>
                <th>Package</th>
                <th>Purpose</th>
                <th>Entrypoints</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="pkg in packages" :key="pkg.name">
                <td>
                  <a :href="withBase(pkg.href)" class="pgn-pkg-link"><code>{{ pkg.name }}</code></a>
                </td>
                <td>{{ pkg.role }}</td>
                <td><code>{{ pkg.exports }}</code></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <footer class="pgn-footer">
      <div class="pgn-container pgn-footer-inner">
        <div class="pgn-footer-left">
          <div class="pgn-footer-brand">
            <img :src="withBase('/logo.svg')" alt="" width="20" height="20" />
            <span>pg-neo</span>
          </div>
          <p class="pgn-footer-meta">Released under the MIT License. Requires Node.js &ge; 20.19.0.</p>
        </div>

        <nav class="pgn-footer-links" aria-label="Footer navigation">
          <a :href="withBase('/docs/introduction/getting-started')">Docs</a>
          <a :href="withBase('/docs/api/connection')">API</a>
          <a :href="withBase('/docs/compat/overview')">Compat</a>
          <a :href="withBase('/docs/migration/from-pg')">Migration</a>
        </nav>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.pgn-home {
  width: 100%;
  overflow-x: hidden;
}

.pgn-container {
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 24px;
}

.pgn-hero {
  position: relative;
  padding: 64px 0 40px;
  border-bottom: 1px solid var(--vp-c-divider);
}

.pgn-hero-ambient {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(64% 58% at 50% 10%, var(--pgn-glow-1), transparent 72%),
    radial-gradient(40% 44% at 62% 54%, var(--pgn-glow-2), transparent 76%);
}

.pgn-hero-inner {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.pgn-hero-title {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: clamp(2.15rem, 4.4vw, 3.35rem);
  line-height: 1.08;
  font-weight: 700;
  letter-spacing: -0.035em;
  max-width: 760px;
}

.pgn-hero-title-primary {
  color: var(--vp-c-text-1);
}

.pgn-hero-title-secondary {
  color: var(--pgn-hero-sub);
  font-weight: 600;
}

.pgn-hero-subtitle {
  margin: 18px 0 0;
  max-width: 60ch;
  font-size: 16.5px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.pgn-hero-subtitle code {
  font-size: 0.9em;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--vp-c-bg-soft);
}

.pgn-hero-actions {
  margin-top: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  flex-wrap: wrap;
}

.pgn-btn-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 40px;
  padding: 0 18px;
  border-radius: 9px;
  background-color: var(--vp-c-brand-1);
  color: #06101b;
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  transition: background-color 150ms ease;
}

.pgn-btn-primary:hover {
  background-color: var(--vp-c-brand-2);
}

html:not(.dark) .pgn-btn-primary {
  color: #ffffff;
}

.pgn-btn-secondary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 40px;
  padding: 0 18px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--pgn-surface-card);
  color: var(--vp-c-text-1);
  font-size: 14px;
  font-weight: 500;
  text-decoration: none;
  transition: border-color 150ms ease;
}

.pgn-btn-secondary:hover {
  border-color: var(--vp-c-brand-1);
}

.pgn-install-pill {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  height: 40px;
  padding: 0 14px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  cursor: pointer;
  transition: border-color 150ms ease;
}

.pgn-install-pill:hover {
  border-color: var(--vp-c-brand-1);
}

.pgn-install-prompt {
  color: var(--vp-c-brand-1);
}

.pgn-install-state {
  font-family: var(--vp-font-family-base);
  font-size: 12px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  padding-left: 6px;
  border-left: 1px solid var(--vp-c-divider);
}

.pgn-hero-diagram {
  width: 100%;
  margin-top: 34px;
}

.pgn-section {
  padding: 72px 0 0;
}

.pgn-section-head {
  margin-bottom: 24px;
}

.pgn-section-head h2 {
  margin: 0;
  font-size: clamp(1.5rem, 2.6vw, 2rem);
  font-weight: 600;
  letter-spacing: -0.025em;
  color: var(--vp-c-text-1);
}

.pgn-section-head p {
  margin: 8px 0 0;
  max-width: 65ch;
  font-size: 15.5px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.pgn-bento {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.pgn-card {
  padding: 22px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--pgn-surface-card);
  transition: border-color 160ms ease;
}

.pgn-card:hover {
  border-color: rgba(56, 189, 248, 0.35);
}

.pgn-card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--vp-c-bg-soft);
  color: var(--vp-c-brand-1);
  margin-bottom: 14px;
}

.pgn-card h3 {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--vp-c-text-1);
}

.pgn-card p {
  margin: 0;
  font-size: 14px;
  line-height: 1.62;
  color: var(--vp-c-text-2);
}

.pgn-card code {
  font-size: 0.88em;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--vp-c-bg-soft);
}

.pgn-pkg-table-wrap {
  border: 1px solid var(--vp-c-border);
  border-radius: 12px;
  overflow-x: auto;
  background-color: var(--pgn-surface-card);
}

.pgn-pkg-table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
  font-variant-numeric: tabular-nums;
}

.pgn-pkg-table th {
  padding: 12px 16px;
  background-color: var(--pgn-table-head);
  border-bottom: 1px solid var(--vp-c-border);
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.pgn-pkg-table td {
  padding: 13px 16px;
  border-bottom: 1px solid var(--vp-c-divider);
  font-size: 14px;
  color: var(--vp-c-text-2);
  vertical-align: top;
}

.pgn-pkg-table tr:last-child td {
  border-bottom: none;
}

.pgn-pkg-link {
  color: var(--vp-c-brand-1);
  text-decoration: none;
  font-weight: 600;
}

.pgn-pkg-link:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.pgn-pkg-table code {
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
}

.pgn-footer {
  margin-top: 84px;
  border-top: 1px solid var(--vp-c-divider);
  padding: 28px 0 36px;
}

.pgn-footer-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  flex-wrap: wrap;
}

.pgn-footer-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 14.5px;
  color: var(--vp-c-text-1);
}

.pgn-footer-meta {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--vp-c-text-3);
}

.pgn-footer-links {
  display: flex;
  align-items: center;
  gap: 18px;
}

.pgn-footer-links a {
  font-size: 13.5px;
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 140ms ease;
}

.pgn-footer-links a:hover {
  color: var(--vp-c-text-1);
}

@media (max-width: 900px) {
  .pgn-bento {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .pgn-container {
    padding: 0 16px;
  }

  .pgn-hero {
    padding: 44px 0 28px;
  }

  .pgn-bento {
    grid-template-columns: 1fr;
  }

  .pgn-section {
    padding-top: 52px;
  }
}
</style>
