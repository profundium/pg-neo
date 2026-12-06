<template>
  <figure class="pgn-diagram-card">
    <div class="pgn-diagram-head">
      <span class="pgn-diagram-title">Wire Execution: Auto-Prepare LRU &amp; Single-Flush Pipeline</span>
      <span class="pgn-diagram-meta">Illustrative trace: <code>prepare.max = 256</code></span>
    </div>

    <div class="pgn-diagram-scroll">
      <svg
        class="pgn-mech-svg"
        viewBox="0 0 920 330"
        fill="none"
        role="img"
        aria-label="Sequence showing req-1 hitting auto-prepare statement pgn_1, req-2 missing cache and emitting Parse for pgn_2, coalesced into one socket flush and Sync, then decoded via FrameReader and BorrowedDataRow"
      >
        <defs>
          <marker id="pgnArrCyan" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-brand" />
          </marker>
          <marker id="pgnArrAmber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-warn" />
          </marker>
          <marker id="pgnArrGreen" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-ok" />
          </marker>
        </defs>

        <!-- Actor boxes -->
        <rect x="24" y="18" width="176" height="44" rx="8" class="pgn-box" />
        <text x="112" y="37" text-anchor="middle" class="pgn-box-title">Caller / pipeline()</text>
        <text x="112" y="53" text-anchor="middle" class="pgn-box-sub">req-1, req-2</text>

        <rect x="256" y="18" width="192" height="44" rx="8" class="pgn-box" />
        <text x="352" y="37" text-anchor="middle" class="pgn-box-title">PreparedStatementCache</text>
        <text x="352" y="53" text-anchor="middle" class="pgn-box-sub">LRU capacity 256</text>

        <rect x="504" y="18" width="184" height="44" rx="8" class="pgn-box" />
        <text x="596" y="37" text-anchor="middle" class="pgn-box-title">MessageEncoder</text>
        <text x="596" y="53" text-anchor="middle" class="pgn-box-sub">Single corked buffer</text>

        <rect x="744" y="18" width="152" height="44" rx="8" class="pgn-box" />
        <text x="820" y="37" text-anchor="middle" class="pgn-box-title">PostgreSQL</text>
        <text x="820" y="53" text-anchor="middle" class="pgn-box-sub">Server &amp; FrameReader</text>

        <!-- Lifelines -->
        <line x1="112" y1="62" x2="112" y2="288" class="pgn-lifeline" />
        <line x1="352" y1="62" x2="352" y2="288" class="pgn-lifeline" />
        <line x1="596" y1="62" x2="596" y2="288" class="pgn-lifeline" />
        <line x1="820" y1="62" x2="820" y2="288" class="pgn-lifeline" />

        <!-- Step 1: req-1 HIT -->
        <line x1="112" y1="100" x2="346" y2="100" class="pgn-line-brand" marker-end="url(#pgnArrCyan)" />
        <text x="229" y="92" text-anchor="middle" class="pgn-label">req-1: SELECT id, email FROM users WHERE id = $1</text>

        <line x1="352" y1="126" x2="590" y2="126" class="pgn-line-brand" marker-end="url(#pgnArrCyan)" />
        <rect x="405" y="109" width="132" height="18" rx="4" class="pgn-badge-brand" />
        <text x="471" y="121" text-anchor="middle" class="pgn-badge-text-brand">HIT pgn_1: Bind+Exec</text>

        <!-- Step 2: req-2 MISS -->
        <line x1="112" y1="164" x2="346" y2="164" class="pgn-line-warn" marker-end="url(#pgnArrAmber)" />
        <text x="229" y="156" text-anchor="middle" class="pgn-label">req-2: UPDATE accounts SET balance = balance - $1</text>

        <line x1="352" y1="190" x2="590" y2="190" class="pgn-line-warn" marker-end="url(#pgnArrAmber)" />
        <rect x="394" y="173" width="154" height="18" rx="4" class="pgn-badge-warn" />
        <text x="471" y="185" text-anchor="middle" class="pgn-badge-text-warn">MISS: Parse(pgn_2)+Bind+Exec</text>

        <!-- Optional eviction note -->
        <rect x="266" y="202" width="172" height="22" rx="4" class="pgn-note-box" />
        <text x="352" y="216" text-anchor="middle" class="pgn-note-text">if full: Close(&apos;S&apos;) on LRU tail</text>

        <!-- Step 3: Coalesced flush -->
        <line x1="596" y1="226" x2="814" y2="226" class="pgn-line-brand" marker-end="url(#pgnArrCyan)" />
        <text x="705" y="218" text-anchor="middle" class="pgn-label">[1 socket.write] batch + Sync</text>

        <!-- Step 4: Zero-copy return -->
        <line x1="820" y1="264" x2="118" y2="264" class="pgn-line-ok" marker-end="url(#pgnArrGreen)" />
        <rect x="336" y="247" width="276" height="20" rx="4" class="pgn-badge-ok" />
        <text x="474" y="261" text-anchor="middle" class="pgn-badge-text-ok">FrameReader -&gt; BorrowedDataRow (zero-copy slice) -&gt; ReadyForQuery</text>

        <!-- Legend -->
        <line x1="28" y1="308" x2="58" y2="308" class="pgn-line-brand" />
        <text x="66" y="312" class="pgn-legend">Solid cyan: cache HIT / wire flush</text>

        <line x1="296" y1="308" x2="326" y2="308" class="pgn-line-warn" />
        <text x="334" y="312" class="pgn-legend">Dashed amber: cache MISS (Parse + LRU insert)</text>

        <line x1="646" y1="308" x2="676" y2="308" class="pgn-line-ok" />
        <text x="684" y="312" class="pgn-legend">Dashed green: server response frames</text>
      </svg>
    </div>

    <figcaption class="pgn-diagram-caption">
      Auto-prepare skips repeat <code>Parse</code> and <code>Describe</code> round-trips once a statement enters the per-connection LRU, while <code>pipeline()</code> appends both frames and one trailing <code>Sync</code> into one socket write. When PgBouncer rejects a prepared name (<code>26000</code> / <code>42P05</code>), the connection marks auto-prepare disabled and retries text-based execution.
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

.pgn-lifeline {
  stroke: var(--vp-c-divider);
  stroke-width: 1.2;
  stroke-dasharray: 4 4;
}

.pgn-line-brand {
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.8;
}

.pgn-line-warn {
  stroke: #d97706;
  stroke-width: 1.8;
  stroke-dasharray: 6 4;
}

.pgn-line-ok {
  stroke: var(--pgn-emerald);
  stroke-width: 1.8;
  stroke-dasharray: 6 3;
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

.pgn-label {
  fill: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
}

.pgn-badge-brand {
  fill: var(--vp-c-brand-soft);
  stroke: var(--vp-c-brand-1);
  stroke-width: 1;
}

.pgn-badge-text-brand {
  fill: var(--vp-c-brand-1);
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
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
  font-size: 10px;
  font-weight: 600;
}

html.dark .pgn-badge-text-warn {
  fill: #fbbf24;
}

.pgn-badge-ok {
  fill: rgba(5, 150, 105, 0.14);
  stroke: var(--pgn-emerald);
  stroke-width: 1;
}

.pgn-badge-text-ok {
  fill: var(--pgn-emerald);
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 600;
}

.pgn-note-box {
  fill: var(--vp-c-bg-alt);
  stroke: var(--vp-c-border);
  stroke-width: 1;
}

.pgn-note-text {
  fill: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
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
