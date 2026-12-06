<template>
  <figure class="pgn-diagram-card">
    <div class="pgn-diagram-head">
      <span class="pgn-diagram-title">ClusterPool Read/Write Routing &amp; Cooldown Failover</span>
      <span class="pgn-diagram-meta">Cooldown backoff: <code>5_000 ms -&gt; 60_000 ms</code>, <code>fallbackToPrimary = true</code></span>
    </div>

    <div class="pgn-diagram-scroll">
      <svg
        class="pgn-mech-svg"
        viewBox="0 0 920 318"
        fill="none"
        role="img"
        aria-label="ClusterPool query classifier sending writes to primary and reads via least-busy to db-ro-1, moving db-ro-1 into exponential cooldown on connection error and failing over to db-ro-2 or primary"
      >
        <defs>
          <marker id="pgnClusCyan" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-brand" />
          </marker>
          <marker id="pgnClusWarn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-warn" />
          </marker>
          <marker id="pgnClusOk" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-ok" />
          </marker>
        </defs>

        <!-- Classifier -->
        <rect x="20" y="96" width="218" height="84" rx="8" class="pgn-box" />
        <text x="129" y="121" text-anchor="middle" class="pgn-box-title">classifyQueryRole(sql)</text>
        <text x="129" y="140" text-anchor="middle" class="pgn-box-sub">INSERT / FOR UPDATE / tx() -&gt; write</text>
        <text x="129" y="158" text-anchor="middle" class="pgn-box-sub">Plain SELECT / EXPLAIN -&gt; read</text>

        <!-- Write / Primary box -->
        <rect x="336" y="24" width="224" height="72" rx="8" class="pgn-box pgn-box-brand" />
        <text x="448" y="48" text-anchor="middle" class="pgn-box-title">primary Pool</text>
        <text x="448" y="66" text-anchor="middle" class="pgn-box-sub">Writes, tx(), fallbackToPrimary</text>
        <text x="448" y="83" text-anchor="middle" class="pgn-box-sub">INSERT INTO events ... (role: write)</text>

        <path d="M 238 118 C 282 118, 286 60, 330 60" class="pgn-line-brand" marker-end="url(#pgnClusCyan)" />
        <text x="282" y="76" text-anchor="middle" class="pgn-label-sm">WRITE</text>

        <!-- Replica Selector -->
        <rect x="336" y="146" width="224" height="90" rx="8" class="pgn-box" />
        <text x="448" y="170" text-anchor="middle" class="pgn-box-title">Replica Selector</text>
        <text x="448" y="189" text-anchor="middle" class="pgn-box-sub">least-busy / round-robin / random</text>
        <text x="448" y="208" text-anchor="middle" class="pgn-box-sub">SELECT * FROM users WHERE id = $1</text>

        <path d="M 238 158 C 284 158, 284 191, 330 191" class="pgn-line-ok" marker-end="url(#pgnClusOk)" />
        <text x="282" y="190" text-anchor="middle" class="pgn-label-sm">READ</text>

        <!-- db-ro-1 (cooldown) -->
        <rect x="650" y="96" width="246" height="72" rx="8" class="pgn-box pgn-box-warn" />
        <text x="773" y="120" text-anchor="middle" class="pgn-box-title">db-ro-1 [COOLDOWN]</text>
        <text x="773" y="138" text-anchor="middle" class="pgn-box-sub">ECONNREFUSED -&gt; skip for 5s..60s</text>
        <text x="773" y="155" text-anchor="middle" class="pgn-box-sub">Exponential backoff on failures</text>

        <!-- db-ro-2 (active) -->
        <rect x="650" y="190" width="246" height="72" rx="8" class="pgn-box pgn-box-ok" />
        <text x="773" y="214" text-anchor="middle" class="pgn-box-title">db-ro-2 [HEALTHY]</text>
        <text x="773" y="232" text-anchor="middle" class="pgn-box-sub">Serves read while db-ro-1 cools</text>
        <text x="773" y="249" text-anchor="middle" class="pgn-box-sub">Resets cooldown on healthy result</text>

        <!-- Edges from Replica Selector -->
        <path d="M 560 176 C 600 176, 606 132, 644 132" class="pgn-line-warn" marker-end="url(#pgnClusWarn)" />
        <path d="M 560 206 C 600 206, 606 226, 644 226" class="pgn-line-ok" marker-end="url(#pgnClusOk)" />

        <!-- Fallback edge back up to primary -->
        <path d="M 448 146 L 448 102" class="pgn-line-warn" marker-end="url(#pgnClusWarn)" />
        <rect x="462" y="112" width="174" height="22" rx="4" class="pgn-badge-warn" />
        <text x="549" y="127" text-anchor="middle" class="pgn-badge-text-warn">all replicas down: fallbackToPrimary</text>

        <!-- Legend -->
        <line x1="24" y1="292" x2="54" y2="292" class="pgn-line-brand" />
        <text x="62" y="296" class="pgn-legend">Solid cyan: explicit / inferred write</text>

        <line x1="296" y1="292" x2="326" y2="292" class="pgn-line-ok" />
        <text x="334" y="296" class="pgn-legend">Solid green: healthy replica read</text>

        <line x1="566" y1="292" x2="596" y2="292" class="pgn-line-warn" />
        <text x="604" y="296" class="pgn-legend">Dashed amber: cooldown skip / primary fallback</text>
      </svg>
    </div>

    <figcaption class="pgn-diagram-caption">
      <code>ClusterPool.query()</code> parses the leading SQL clause with <code>classifyQueryRole(sql)</code> and treats CTEs with DML, locking clauses (<code>FOR UPDATE</code>), <code>cluster.tx()</code>, and write-tagged pipelines as <code>&apos;write&apos;</code>. Read-your-own-writes immediately after a commit still requires passing <code>{ role: &apos;write&apos; }</code> because replication lag happens downstream on PostgreSQL.
    </figcaption>
  </figure>
</template>

<style scoped>
.pgn-diagram-card {
  margin: 24px 0;
  border: 1px solid var(--vp-c-border);
  border-radius: 12px;
  background-color: var(--pgn-surface-card);
  overflow: hidden;
}

.pgn-diagram-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--vp-c-divider);
  background-color: var(--vp-c-bg-alt);
  flex-wrap: wrap;
}

.pgn-diagram-title {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.pgn-diagram-meta {
  font-size: 0.78rem;
  color: var(--vp-c-text-2);
}

.pgn-diagram-scroll {
  overflow-x: auto;
  padding: 12px 12px 4px;
}

.pgn-mech-svg {
  width: 100%;
  min-width: 720px;
  height: auto;
  display: block;
}

.pgn-box {
  fill: var(--vp-c-bg-elv);
  stroke: var(--vp-c-border);
  stroke-width: 1.4;
}

.pgn-box-brand {
  stroke: var(--vp-c-brand-1);
}

.pgn-box-ok {
  stroke: var(--pgn-emerald);
}

.pgn-box-warn {
  stroke: #d97706;
}

html.dark .pgn-box-warn {
  stroke: #fbbf24;
}

.pgn-box-title {
  fill: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 600;
}

.pgn-box-sub {
  fill: var(--vp-c-text-2);
  font-family: var(--vp-font-family-base);
  font-size: 10.5px;
}

.pgn-line-brand {
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.8;
}

.pgn-line-ok {
  stroke: var(--pgn-emerald);
  stroke-width: 1.8;
}

.pgn-line-warn {
  stroke: #d97706;
  stroke-width: 1.8;
  stroke-dasharray: 6 4;
}

html.dark .pgn-line-warn {
  stroke: #fbbf24;
}

.pgn-fill-brand {
  fill: var(--vp-c-brand-1);
}

.pgn-fill-warn {
  fill: #d97706;
}

html.dark .pgn-fill-warn {
  fill: #fbbf24;
}

.pgn-fill-ok {
  fill: var(--pgn-emerald);
}

.pgn-label-sm {
  fill: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  font-weight: 600;
}

.pgn-badge-warn {
  fill: rgba(217, 119, 6, 0.14);
  stroke: #d97706;
  stroke-width: 1;
}

html.dark .pgn-badge-warn {
  fill: rgba(251, 191, 36, 0.14);
  stroke: #fbbf24;
}

.pgn-badge-text-warn {
  fill: #b45309;
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  font-weight: 600;
}

html.dark .pgn-badge-text-warn {
  fill: #fbbf24;
}

.pgn-legend {
  fill: var(--vp-c-text-2);
  font-family: var(--vp-font-family-base);
  font-size: 10.5px;
}

.pgn-diagram-caption {
  padding: 10px 16px 14px;
  border-top: 1px solid var(--vp-c-divider);
  font-size: 0.84rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}
</style>
