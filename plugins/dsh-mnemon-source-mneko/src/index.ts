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
    en: 'Browse local conversation topics and tasks with the Mneko panel.',
    'zh-CN': '在本机 Mneko 面板查看对话主题和相关任务。',
    ja: 'ローカルの Mneko パネルで会話トピックと関連タスクを閲覧します。',
    es: 'Explora temas de conversación y tareas locales en el panel de Mneko.',
    fr: 'Parcourez les sujets de conversation et les tâches locales dans le panneau Mneko.',
    de: 'Lokale Gesprächsthemen und Aufgaben im Mneko-Bereich durchsuchen.',
    ru: 'Просматривайте темы диалогов и локальные задачи на панели Mneko.',
    pt: 'Navegue pelos tópicos de conversa e tarefas locais no painel do Mneko.',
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
    management: { label: 'Mneko', description: 'Session topics on this device' },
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
