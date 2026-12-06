<script setup lang="ts">
import { useData, withBase } from 'vitepress'
import { computed, ref } from 'vue'

const { page, theme } = useData()
const copied = ref(false)

interface SidebarGroup {
  text?: string
  items?: Array<{ text: string; link: string }>
}

const crumbs = computed(() => {
  const rel = `/${page.value.relativePath.replace(/\.md$/, '').replace(/\/index$/, '')}`
  const groups = (theme.value.sidebar ?? []) as SidebarGroup[]
  for (const group of groups) {
    for (const item of group.items ?? []) {
      if (item.link === rel) {
        return {
          section: group.text ?? 'Docs',
          title: item.text,
        }
      }
    }
  }
  return {
    section: 'Docs',
    title: page.value.title || 'Overview',
  }
})

async function copyPageContent() {
  const docEl = document.querySelector('.vp-doc')
  const heading = crumbs.value.title
  const url = window.location.href
  const body = docEl ? (docEl as HTMLElement).innerText.trim() : ''
  const payload = `# ${heading}\nSource: ${url}\n\n${body}`

  try {
    await navigator.clipboard.writeText(payload)
    copied.value = true
    window.setTimeout(() => {
      copied.value = false
    }, 1800)
  } catch {
    copied.value = false
  }
}
</script>

<template>
  <div class="pgn-doc-topbar" aria-label="Document context">
    <nav class="pgn-breadcrumbs" aria-label="Breadcrumb">
      <a :href="withBase('/docs/introduction/getting-started')" class="pgn-crumb-link">Docs</a>
      <span class="pgn-crumb-sep" aria-hidden="true">›</span>
      <span class="pgn-crumb-section">{{ crumbs.section }}</span>
      <span class="pgn-crumb-sep" aria-hidden="true">›</span>
      <span class="pgn-crumb-current">{{ crumbs.title }}</span>
    </nav>

    <button
      type="button"
      class="pgn-copy-page-btn"
      :aria-label="copied ? 'Copied page text' : 'Copy page content'"
      @click="copyPageContent"
    >
      <svg
        v-if="!copied"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <rect x="5" y="5" width="8.5" height="9" rx="1.5" stroke="currentColor" stroke-width="1.35" />
        <path
          d="M3.5 11H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6.5A1.5 1.5 0 0 1 11 3v.5"
          stroke="currentColor"
          stroke-width="1.35"
          stroke-linecap="round"
        />
      </svg>
      <svg
        v-else
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M3.2 8.4L6.4 11.5L12.8 4.5"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span>{{ copied ? 'Copied' : 'Copy page' }}</span>
    </button>
  </div>
</template>

<style scoped>
.pgn-doc-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.pgn-breadcrumbs {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--vp-c-text-3);
  flex-wrap: wrap;
}

.pgn-crumb-link {
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 150ms ease;
}

.pgn-crumb-link:hover {
  color: var(--vp-c-brand-1);
}

.pgn-crumb-sep {
  color: var(--vp-c-text-3);
  opacity: 0.7;
}

.pgn-crumb-section {
  color: var(--vp-c-text-2);
}

.pgn-crumb-current {
  color: var(--vp-c-text-1);
  font-weight: 500;
}

.pgn-copy-page-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-border);
  background-color: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 150ms ease, color 150ms ease, background-color 150ms ease;
}

.pgn-copy-page-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}
</style>
