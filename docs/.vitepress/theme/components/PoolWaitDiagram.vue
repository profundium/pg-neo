<template>
  <figure class="pgn-diagram-card">
    <div class="pgn-diagram-head">
      <span class="pgn-diagram-title">Pool Acquisition, WaitQueue &amp; Dirty Transaction Cleanup</span>
      <span class="pgn-diagram-meta">Illustrative limit: <code>max = 2</code>, <code>dirtyTransactionPolicy = &apos;rollback&apos;</code></span>
    </div>

    <div class="pgn-diagram-scroll">
      <svg
        class="pgn-mech-svg"
        viewBox="0 0 920 316"
        fill="none"
        role="img"
        aria-label="Pool acquisition diagram showing req-42 entering O(1) FIFO WaitQueue when slots 1 and 2 are busy, slot-1 returning with txStatus dirty, triggering automatic ROLLBACK before direct handoff to req-42, or rejecting if acquireTimeoutMs elapses"
      >
        <defs>
          <marker id="pgnPoolCyan" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-brand" />
          </marker>
          <marker id="pgnPoolWarn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-warn" />
          </marker>
          <marker id="pgnPoolOk" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 1 1 L 9 5 L 1 9 z" class="pgn-fill-ok" />
          </marker>
        </defs>

        <!-- Caller -->
        <rect x="20" y="96" width="152" height="62" rx="8" class="pgn-box" />
        <text x="96" y="121" text-anchor="middle" class="pgn-box-title">pool.connect(signal)</text>
        <text x="96" y="140" text-anchor="middle" class="pgn-box-sub">Incoming caller req-42</text>

        <!-- Gate check -->
        <rect x="218" y="88" width="174" height="78" rx="8" class="pgn-box" />
        <text x="305" y="112" text-anchor="middle" class="pgn-box-title">Pool Slot Check</text>
        <text x="305" y="130" text-anchor="middle" class="pgn-box-sub">slot-1: BUSY | slot-2: BUSY</text>
        <text x="305" y="148" text-anchor="middle" class="pgn-box-sub">total (2) == max (2)</text>

        <line x1="172" y1="127" x2="212" y2="127" class="pgn-line-brand" marker-end="url(#pgnPoolCyan)" />

        <!-- WaitQueue -->
        <rect x="444" y="24" width="212" height="90" rx="8" class="pgn-box" />
        <text x="550" y="47" text-anchor="middle" class="pgn-box-title">WaitQueue&lt;PoolClient&gt;</text>
        <text x="550" y="65" text-anchor="middle" class="pgn-box-sub">Doubly-linked O(1) FIFO, max 1024</text>
        <rect x="462" y="77" width="176" height="24" rx="4" class="pgn-badge-brand" />
        <text x="550" y="93" text-anchor="middle" class="pgn-badge-text-brand">[ queued: req-40, req-42 ]</text>

        <path d="M 392 108 C 414 108, 418 70, 438 70" class="pgn-line-brand" marker-end="url(#pgnPoolCyan)" />
        <text x="415" y="62" text-anchor="middle" class="pgn-label-sm">ENQUEUE</text>

        <!-- Release & dirty tx check -->
        <rect x="444" y="158" width="212" height="98" rx="8" class="pgn-box" />
        <text x="550" y="180" text-anchor="middle" class="pgn-box-title">slot-1.release() Guard</text>
        <text x="550" y="198" text-anchor="middle" class="pgn-box-sub">Checks txStatus !== &apos;I&apos;</text>
        <rect x="462" y="212" width="176" height="28" rx="4" class="pgn-badge-warn" />
        <text x="550" y="230" text-anchor="middle" class="pgn-badge-text-warn">dirty: issues ROLLBACK</text>

        <!-- Direct handoff -->
        <rect x="708" y="42" width="192" height="82" rx="8" class="pgn-box pgn-box-ok" />
        <text x="804" y="68" text-anchor="middle" class="pgn-box-title">Direct Handoff</text>
        <text x="804" y="87" text-anchor="middle" class="pgn-box-sub">req-40 receives clean slot-1</text>
        <text x="804" y="105" text-anchor="middle" class="pgn-box-sub">0ms extra acquire round-trip</text>

        <path d="M 656 196 C 684 196, 682 88, 702 88" class="pgn-line-ok" marker-end="url(#pgnPoolOk)" />
        <text x="720" y="152" class="pgn-label-sm">CLEAN HANDOFF</text>

        <!-- Rejection path -->
        <rect x="708" y="166" width="192" height="82" rx="8" class="pgn-box pgn-box-warn" />
        <text x="804" y="191" text-anchor="middle" class="pgn-box-title">Abort / Budget Reject</text>
        <text x="804" y="209" text-anchor="middle" class="pgn-box-sub">PoolError(ACQUIRE_TIMEOUT)</text>
        <text x="804" y="227" text-anchor="middle" class="pgn-box-sub">or POOL_EXHAUSTED (queue full)</text>

        <path d="M 656 96 C 686 96, 678 206, 702 206" class="pgn-line-warn" marker-end="url(#pgnPoolWarn)" />
        <text x="734" y="264" text-anchor="middle" class="pgn-label-sm">TIMEOUT / SIGNAL / FULL</text>

        <!-- Legend -->
        <line x1="24" y1="292" x2="54" y2="292" class="pgn-line-brand" />
        <text x="62" y="296" class="pgn-legend">Solid cyan: enqueue request</text>

        <line x1="274" y1="292" x2="304" y2="292" class="pgn-line-ok" />
        <text x="312" y="296" class="pgn-legend">Solid green: clean/rolled-back handoff</text>

        <line x1="590" y1="292" x2="620" y2="292" class="pgn-line-warn" />
        <text x="628" y="296" class="pgn-legend">Dashed amber: timeout, abort, or dirty drop</text>
      </svg>
    </div>

    <figcaption class="pgn-diagram-caption">
      Under saturation, <code>WaitQueue</code> stores waiters in an intrusive doubly-linked FIFO queue capped by <code>maxWaitingClients</code> (default <code>1024</code>) so abort/timeout removal stays O(1) and bursts reject instead of hanging. On <code>release()</code>, any connection left inside an open or aborted transaction triggers <code>ROLLBACK</code> (or closes when <code>dirtyTransactionPolicy</code> is <code>&apos;destroy&apos;</code>) before direct waiter handoff.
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
