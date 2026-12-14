import { defineConfig } from 'vitepress'

function normalizeBase(raw?: string): string {
  if (!raw || raw === '/') return '/'
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`
}

const base = normalizeBase(process.env.DOCS_BASE)

export default defineConfig({
  base,
  title: 'pg-neo',
  description:
    'TypeScript PostgreSQL driver built on protocol v3.2, binary codecs, LRU prepared statements, pipelining, and pg v8 compatibility.',
  appearance: 'dark',
  cleanUrls: true,
  lastUpdated: false,

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo.svg` }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'pg-neo' }],
    [
      'meta',
      { property: 'og:title', content: 'pg-neo — TypeScript PostgreSQL Driver for Node.js' },
    ],
    [
      'meta',
      {
        property: 'og:description',
        content:
          'Wire protocol v3.0 & v3.2, ALPN direct TLS, SCRAM-SHA-256-PLUS, zero-codegen binary codecs, pipelining, ClusterPool, and drop-in @pg-neo/compat.',
      },
    ],
    ['meta', { property: 'og:url', content: 'https://profundium.github.io/pg-neo/' }],
    ['meta', { property: 'og:image', content: 'https://profundium.github.io/pg-neo/og-image.png' }],
    ['meta', { property: 'og:image:width', content: '1200' }],
    ['meta', { property: 'og:image:height', content: '630' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    [
      'meta',
      { name: 'twitter:title', content: 'pg-neo — TypeScript PostgreSQL Driver for Node.js' },
    ],
    [
      'meta',
      {
        name: 'twitter:description',
        content:
          'Wire protocol v3.0 & v3.2, ALPN direct TLS, SCRAM-SHA-256-PLUS, zero-codegen binary codecs, pipelining, ClusterPool, and drop-in @pg-neo/compat.',
      },
    ],
    [
      'meta',
      { name: 'twitter:image', content: 'https://profundium.github.io/pg-neo/og-image.png' },
    ],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    [
      'link',
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap',
      },
    ],
  ],

  markdown: {
    theme: {
      dark: 'github-dark-default',
      light: 'github-light-default',
    },
  },

  themeConfig: {
    logo: '/logo.svg',
    siteTitle: 'pg-neo',

    search: {
      provider: 'local',
      options: {
        detailedView: true,
      },
    },

    nav: [
      {
        text: 'Docs',
        link: '/docs/introduction/getting-started',
        activeMatch: '^/docs/(introduction|concepts)/',
      },
      {
        text: 'API',
        link: '/docs/api/connection',
        activeMatch: '^/docs/api/',
      },
      {
        text: 'Compat',
        link: '/docs/compat/overview',
        activeMatch: '^/docs/compat/',
      },
      {
        text: 'Migration',
        link: '/docs/migration/from-pg',
        activeMatch: '^/docs/migration/',
      },
    ],

    sidebar: [
      {
        text: 'Introduction',
        collapsed: false,
        items: [
          { text: 'Getting started', link: '/docs/introduction/getting-started' },
          { text: 'Architecture', link: '/docs/introduction/architecture' },
          { text: 'Why pg-neo?', link: '/docs/introduction/why-pg-neo' },
        ],
      },
      {
        text: 'Core concepts',
        collapsed: false,
        items: [
          { text: 'Connection & configuration', link: '/docs/concepts/connection' },
          { text: 'Querying & pipelining', link: '/docs/concepts/querying' },
          { text: 'Types & binary codecs', link: '/docs/concepts/types' },
          { text: 'Pooling & transactions', link: '/docs/concepts/pooling' },
          { text: 'Performance & benchmarks', link: '/docs/concepts/performance' },
          { text: 'ClusterPool', link: '/docs/concepts/cluster-pool' },
          { text: 'Cursors & streaming', link: '/docs/concepts/cursors-and-streams' },
          { text: 'Cancellation & budgets', link: '/docs/concepts/cancellation-and-budgets' },
        ],
      },
      {
        text: 'Compatibility & migration',
        collapsed: false,
        items: [
          { text: '@pg-neo/compat overview', link: '/docs/compat/overview' },
          { text: 'Migrating from pg v8', link: '/docs/migration/from-pg' },
        ],
      },
      {
        text: 'API reference',
        collapsed: false,
        items: [
          { text: 'Connection & Config', link: '/docs/api/connection' },
          { text: 'Pool, Tx & ClusterPool', link: '/docs/api/pool' },
          { text: 'Cursor & QueryStream', link: '/docs/api/cursor-stream' },
          { text: 'Errors', link: '/docs/api/errors' },
          { text: 'Subpackages', link: '/docs/api/subpackages' },
        ],
      },
    ],

    outline: {
      level: [2, 3],
      label: 'On This Page',
    },

    socialLinks: [{ icon: 'github', link: 'https://github.com/profundium/pg-neo' }],
  },
})
