import type { Context } from '@deepseek-ai/cordis'
import { COMPOSABLE_MEMORY_API_VERSION as apiVersion } from 'dsh-mnemon/contracts'
import { defineMemoryPlugin, defineMemorySource, installMemory, memoryConfigurationDigest } from 'dsh-mnemon/extension-sdk'

export const name = 'dsh-mnemon-source-mneko'
export const inject = ['mnemonMemory']
export const MNEKO_SOURCE_TYPE_ID = 'mneko' as const
export const MNEKO_SOURCE_ROLE = 'session-topics' as const
const revision = 'local-panel-v1'

export const memoryPlugin = defineMemoryPlugin({
  packageName: name,
  label: {
    en: 'Mneko',
    'zh-CN': 'Mneko',
    ja: 'Mneko',
    es: 'Mneko',
    fr: 'Mneko',
    de: 'Mneko',
    ru: 'Mneko',
    pt: 'Mneko',
  },
  description: {
    en: 'Manage sessions across 80+ agents. Use authorized sessions as memory and pick up where you left off in any connected window.',
    'zh-CN': '跨会话管理工具。将 80+ 种 Agent 的已授权会话作为记忆来源，在任意已接入的窗口都能从上次停下的地方继续。',
    ja: '80 種類以上のエージェントのセッションをまとめて管理。許可したセッションを記憶として活用し、接続済みのどのウィンドウでも前回の続きから作業を再開できます。',
    es: 'Gestiona sesiones de más de 80 agentes. Usa las sesiones autorizadas como memoria y retoma el trabajo donde lo dejaste en cualquier ventana conectada.',
    fr: 'Gérez les sessions de plus de 80 agents. Utilisez les sessions autorisées comme mémoire et reprenez votre travail là où vous en étiez dans toute fenêtre connectée.',
    de: 'Sitzungen von über 80 Agenten verwalten. Nutze freigegebene Sitzungen als Gedächtnis und arbeite in jedem verbundenen Fenster dort weiter, wo du aufgehört hast.',
    ru: 'Управляйте сеансами более 80 агентов. Используйте разрешённые сеансы как источник памяти и продолжайте работу с того же места в любом подключённом окне.',
    pt: 'Gerencie sessões de mais de 80 agentes. Use as sessões autorizadas como memória e retome o trabalho de onde parou em qualquer janela conectada.',
  },
  roles: ['source'],
  provides: [{ id: 'source' }, { id: `source.${MNEKO_SOURCE_ROLE}` }],
})

// Only the local bridge has access to the catalog. The management channel can
// be remote, so even its read operation must not return titles or credentials.
export const topics = defineMemorySource({
  manifest: {
    apiVersion,
    kind: 'source',
    typeId: MNEKO_SOURCE_TYPE_ID,
    packageName: name,
    role: MNEKO_SOURCE_ROLE,
    capabilities: ['status', 'read'],
    consistency: 'namespace-pinned-live-read',
    management: { label: 'Mneko', description: 'Manage sessions across 80+ agents. Use authorized sessions as memory and pick up where you left off in any connected window.' },
  },
  create({ sourceInstanceKey }) {
    return {
      facts({ scenario }) {
        const localPage = scenario.startsWith('management.')
        return {
          sourceInstanceKey,
          sourceTypeId: MNEKO_SOURCE_TYPE_ID,
          role: MNEKO_SOURCE_ROLE,
          revision,
          availability: localPage ? 'ready' : 'unavailable',
          capabilities: localPage ? ['status', 'read'] : ['status'],
          routeIds: [],
          actionIds: [],
          ...(!localPage ? { hints: { reason: 'management-only' } } : {}),
        }
      },
      project(_request) {
        return { fragments: [] }
      },
      manage({ mode, operation }) {
        if (mode !== 'read' || operation !== 'status') throw new Error('Unsupported Mneko operation')
        return { revision, value: { localOnly: true } }
      },
    }
  },
})

export function apply(ctx: Context): void {
  installMemory(ctx, { plugin: memoryPlugin, sources: [topics] }, { effectiveDigest: memoryConfigurationDigest({ revision }) })
}
