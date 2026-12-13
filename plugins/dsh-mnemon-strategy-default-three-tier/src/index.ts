import type { Context } from '@deepseek-ai/cordis'
import * as sdk from 'dsh-mnemon/extension-sdk'
import { defineMemoryPlugin, installMemory, defineMemoryStrategyConfiguration } from 'dsh-mnemon/extension-sdk'
import { DEFAULT_THREE_TIER_VIEW_STRATEGY, layeredStrategy } from './strategy.ts'

export const name = 'dsh-mnemon-strategy-default-three-tier'
export const inject = ['mnemonMemory']

export const memoryPlugin = defineMemoryPlugin({
  packageName: name,
  label: { en: 'Layered strategy', 'zh-CN': '分层策略', ja: '階層戦略', es: 'Estrategia por capas', fr: 'Stratégie en couches', de: 'Schichtstrategie', ru: 'Многоуровневая стратегия', pt: 'Estratégia em camadas' },
  description: { en: 'Resident runtime memory, on-demand documents and durable memory.', 'zh-CN': '运行时记忆常驻，档案与长期记忆按需读取。', ja: 'ランタイムメモリを常駐させ、ドキュメントと長期メモリをオンデマンドで読み込みます。', es: 'Memoria de ejecución residente, documentos bajo demanda y memoria duradera.', fr: 'Mémoire d\'exécution résidente, documents à la demande et mémoire durable.', de: 'Dauerhafter Laufzeitspeicher sowie bedarfsgesteuerte Dokumente und Langzeitspeicher.', ru: 'Постоянная память выполнения, документы и долгосрочная память по запросу.', pt: 'Memória de execução residente, documentos sob demanda e memória durável.' },
  roles: ['strategy'],
  provides: [{ id: 'strategy' }, { id: 'strategy.default-three-tier' }],
  requires: ['source'],
})

export const memoryStrategyConfiguration = defineMemoryStrategyConfiguration({
  kind: 'strategy', typeId: 'default-three-tier',
  label: memoryPlugin.label,
  description: { en: 'Compose runtime context, documents and durable memory.', 'zh-CN': '组合运行时、档案与长期记忆。', ja: 'ランタイムコンテキスト、ドキュメント、長期メモリを組み合わせて構成します。', es: 'Compone contexto de ejecución, documentos y memoria duradera.', fr: 'Compose le contexte d\'exécution, les documents et la mémoire durable.', de: 'Kombiniert Laufzeitkontext, Dokumente und Langzeitspeicher.', ru: 'Объединяет контекст выполнения, документы и долгосрочную память.', pt: 'Compõe contexto de execução, documentos e memória durável.' },
  fields: [{
    key: 'routedSourceKeys', input: 'source-list',
    label: { en: 'Additional read-only Sources', 'zh-CN': '额外只读源', ja: '追加の読み取り専用ソース', es: 'Fuentes adicionales de solo lectura', fr: 'Sources supplémentaires en lecture seule', de: 'Zusätzliche schreibgeschützte Quellen', ru: 'Дополнительные источники только для чтения', pt: 'Fontes adicionais somente para leitura' },
    description: { en: 'Optional. Only read routes from custom roles are eligible. The three standard layers are unchanged.', 'zh-CN': '可选。只开放自定义角色的 read 路由，原有三层保持不变。', ja: '任意。カスタムロールの read ルートのみを追加します。標準の 3 層は変わりません。', es: 'Opcional. Solo rutas read de roles personalizados. Las tres capas estándar no cambian.', fr: 'Facultatif. Seules les routes read des rôles personnalisés sont ajoutées. Les trois couches standard restent inchangées.', de: 'Optional. Nur read-Routen eigener Rollen werden ergänzt. Die drei Standardebenen bleiben unverändert.', ru: 'Необязательно. Добавляются только маршруты read для пользовательских ролей. Три стандартных уровня не меняются.', pt: 'Opcional. Somente rotas read de funções personalizadas. As três camadas padrão permanecem inalteradas.' },
  }],
  create: config => ({ plugin: memoryPlugin, strategies: [layeredStrategy(config.routedSourceKeys)] }),
})

export function apply(ctx: Context, config: { routedSourceKeys?: string[] } = {}): void {
  const keys = config.routedSourceKeys
  const options = keys?.length && typeof sdk.memoryConfigurationDigest === 'function'
    ? { effectiveDigest: sdk.memoryConfigurationDigest({ routedSourceKeys: keys }) }
    : undefined
  installMemory(ctx, memoryStrategyConfiguration.create(keys === undefined ? {} : { routedSourceKeys: keys }), options)
}

export { DEFAULT_THREE_TIER_VIEW_STRATEGY }
