import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import { h } from 'vue'
import ClusterFailoverDiagram from './components/ClusterFailoverDiagram.vue'
import CodeShowcase from './components/CodeShowcase.vue'
import DocTopBar from './components/DocTopBar.vue'
import HomePage from './components/HomePage.vue'
import PoolWaitDiagram from './components/PoolWaitDiagram.vue'
import QueryWireDiagram from './components/QueryWireDiagram.vue'
import WireFlowDiagram from './components/WireFlowDiagram.vue'
import './custom.css'

const theme: Theme = {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'doc-before': () => h(DocTopBar),
    })
  },
  enhanceApp({ app }) {
    app.component('HomePage', HomePage)
    app.component('WireFlowDiagram', WireFlowDiagram)
    app.component('CodeShowcase', CodeShowcase)
    app.component('QueryWireDiagram', QueryWireDiagram)
    app.component('PoolWaitDiagram', PoolWaitDiagram)
    app.component('ClusterFailoverDiagram', ClusterFailoverDiagram)
  },
}

export default theme
