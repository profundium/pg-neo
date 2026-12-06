<script setup lang="ts">
const leftNodes = [
  { label: 'Wire Protocol v3.2', y: 46, d: 'M 210 46 C 325 46, 360 156, 466 156', delay: '0s' },
  { label: 'Binary Codecs', y: 90, d: 'M 210 90 C 318 90, 365 162, 466 162', delay: '0.55s' },
  { label: 'Auto-Prepare LRU', y: 134, d: 'M 210 134 C 310 134, 370 168, 466 168', delay: '1.1s' },
  { label: 'Pipelining', y: 178, d: 'M 210 178 C 310 178, 370 174, 466 174', delay: '1.65s' },
  { label: 'ClusterPool RW', y: 222, d: 'M 210 222 C 318 222, 365 180, 466 180', delay: '2.2s' },
  { label: 'AbortSignal & Budgets', y: 266, d: 'M 210 266 C 325 266, 360 186, 466 186', delay: '2.75s' },
]
</script>

<template>
  <div class="pgn-flow-shell" aria-label="pg-neo architecture convergence flow">
    <svg
      class="pgn-flow-svg"
      viewBox="0 0 980 312"
      fill="none"
      role="img"
      aria-label="pg-neo routes protocol v3.2, binary codecs, auto-prepare LRU, pipelining, ClusterPool, and AbortSignal into pg-neo native core and @pg-neo/compat compatibility layer"
    >
      <defs>
        <linearGradient id="pgnRailLeft" x1="210" y1="0" x2="466" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.16" />
          <stop offset="60%" stop-color="#38BDF8" stop-opacity="0.45" />
          <stop offset="100%" stop-color="#3B82F6" stop-opacity="0.65" />
        </linearGradient>
        <linearGradient id="pgnRailRight" x1="534" y1="0" x2="770" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.65" />
          <stop offset="100%" stop-color="#34D399" stop-opacity="0.32" />
        </linearGradient>
      </defs>

      <!-- Subtle guide crosshairs matching engine schematic -->
      <line x1="460" y1="22" x2="540" y2="22" class="pgn-guide-line" />
      <line x1="460" y1="290" x2="540" y2="290" class="pgn-guide-line" />

      <!-- Left convergence rails -->
      <g v-for="node in leftNodes" :key="node.label">
        <path :d="node.d" stroke="url(#pgnRailLeft)" stroke-width="1.4" />
        <path
          :d="node.d"
          class="pgn-pulse-path"
          :style="{ animationDelay: node.delay }"
          stroke="#7DD3FC"
          stroke-width="2"
          stroke-linecap="round"
        />

        <!-- Left pill node -->
        <rect
          x="16"
          :y="node.y - 16"
          width="194"
          height="32"
          rx="8"
          class="pgn-node-box"
        />
        <circle cx="32" :cy="node.y" r="3" fill="#38BDF8" />
        <text x="44" :y="node.y + 4" class="pgn-node-label">{{ node.label }}</text>
      </g>

      <!-- Right output rails -->
      <path d="M 534 156 C 625 156, 668 108, 770 108" stroke="url(#pgnRailRight)" stroke-width="1.5" />
      <path
        d="M 534 156 C 625 156, 668 108, 770 108"
        class="pgn-pulse-path-out"
        stroke="#38BDF8"
        stroke-width="2.2"
        stroke-linecap="round"
      />

      <path d="M 534 176 C 625 176, 668 204, 770 204" stroke="url(#pgnRailRight)" stroke-width="1.5" />
      <path
        d="M 534 176 C 625 176, 668 204, 770 204"
        class="pgn-pulse-path-out"
        style="animation-delay: 1.3s"
        stroke="#34D399"
        stroke-width="2.2"
        stroke-linecap="round"
      />

      <!-- Center hub chip -->
      <rect x="454" y="124" width="92" height="84" rx="16" class="pgn-core-frame" />
      <rect x="464" y="134" width="72" height="64" rx="11" class="pgn-core-inner" />
      <path
        d="M500 144L514 152V168L500 176L486 168V152L500 144Z"
        stroke="#38BDF8"
        stroke-width="1.6"
        stroke-linejoin="round"
      />
      <circle cx="500" cy="160" r="3.2" fill="#EDF2F9" stroke="#38BDF8" stroke-width="1.5" />
      <text x="500" y="191" text-anchor="middle" class="pgn-core-tag">pg-neo</text>

      <!-- Right output cards -->
      <rect x="770" y="76" width="194" height="64" rx="10" class="pgn-out-box-primary" />
      <circle cx="788" cy="99" r="3.5" fill="#38BDF8" />
      <text x="800" y="103" class="pgn-out-title">pg-neo</text>
      <text x="786" y="124" class="pgn-out-sub">Native async &amp; Pool API</text>

      <rect x="770" y="172" width="194" height="64" rx="10" class="pgn-out-box-compat" />
      <circle cx="788" cy="195" r="3.5" fill="#34D399" />
      <text x="800" y="199" class="pgn-out-title">@pg-neo/compat</text>
      <text x="786" y="220" class="pgn-out-sub">pg v8 compatibility layer</text>
    </svg>
  </div>
</template>

<style scoped>
.pgn-flow-shell {
  width: 100%;
  max-width: 980px;
  margin: 0 auto;
  overflow: hidden;
}

.pgn-flow-svg {
  width: 100%;
  height: auto;
  display: block;
}

.pgn-guide-line {
  stroke: var(--vp-c-divider);
  stroke-width: 1;
  stroke-dasharray: 3 4;
}

.pgn-node-box {
  fill: var(--pgn-surface-card);
  stroke: var(--vp-c-border);
  stroke-width: 1.2;
}

.pgn-node-label {
  fill: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 500;
}

.pgn-core-frame {
  fill: var(--vp-c-bg-alt);
  stroke: rgba(56, 189, 248, 0.42);
  stroke-width: 1.4;
}

.pgn-core-inner {
  fill: var(--vp-c-bg);
  stroke: var(--vp-c-border);
  stroke-width: 1;
}

.pgn-core-tag {
  fill: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 600;
}

.pgn-out-box-primary {
  fill: var(--pgn-surface-card);
  stroke: rgba(56, 189, 248, 0.36);
  stroke-width: 1.3;
}

.pgn-out-box-compat {
  fill: var(--pgn-surface-card);
  stroke: rgba(52, 211, 153, 0.34);
  stroke-width: 1.3;
}

.pgn-out-title {
  fill: var(--vp-c-text-1);
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  font-weight: 600;
}

.pgn-out-sub {
  fill: var(--vp-c-text-2);
  font-family: var(--vp-font-family-base);
  font-size: 11.5px;
}

.pgn-pulse-path {
  stroke-dasharray: 28 240;
  stroke-dashoffset: 268;
  animation: pgnTravel 3.2s linear infinite;
}

.pgn-pulse-path-out {
  stroke-dasharray: 32 240;
  stroke-dashoffset: 272;
  animation: pgnTravel 2.8s linear infinite;
}

@keyframes pgnTravel {
  to {
    stroke-dashoffset: -28;
  }
}

@media (prefers-reduced-motion: reduce) {
  .pgn-pulse-path,
  .pgn-pulse-path-out {
    animation: none;
    opacity: 0;
  }
}
</style>
