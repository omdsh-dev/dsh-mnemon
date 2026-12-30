import type { HostContextShape, HostUserMessage } from './dsh.ts'

interface LoaderFiber {
  uid?: number | null
  isDisposed?: boolean
  config?: unknown
}

interface LoaderEntryCandidate {
  disabled?: unknown
  options?: {
    id?: string
    name?: string
    group?: unknown
    disabled?: unknown
    config?: unknown
  }
  fiber?: LoaderFiber & { ctx?: { fiber?: LoaderFiber } }
  parent?: {
    ctx?: { fiber?: { entry?: LoaderEntryCandidate } }
  }
}

export const MNEKO_CONTEXT_OWNED_MESSAGE = 'Session memory context for this profile is currently managed by Mneko (dsh-mneko). Use mneko_zoom or mneko_recall instead.'
export const MNEKO_RUNTIME_STATE_SYMBOL = Symbol.for('dsh-mneko.runtime-state')

export function isMnekoPluginMessageSource(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false
  const { kind, plugin } = source as { kind?: unknown; plugin?: unknown }
  return kind === 'dsh-mneko'
    || kind === 'plugin:dsh-mneko'
    || (kind === 'plugin' && plugin === 'dsh-mneko')
}

export function hasMnekoWakeMessage(messages: readonly Pick<HostUserMessage, 'role' | 'source'>[]): boolean {
  return messages.some(msg => msg.role === 'user' && isMnekoPluginMessageSource(msg.source))
}

/**
 * Detect whether an enabled `dsh-mneko` Loader entry with `injectMemory !== false`
 * is active alongside `dsh-mnemon` in the current DSH profile.
 */
export function isActiveMnekoMemoryInjector(ctx: Pick<HostContextShape, 'get'> | undefined): boolean {
  if (ctx === undefined || typeof ctx.get !== 'function') return false
  const loader = ctx.get('loader') as { entries?: () => Iterable<LoaderEntryCandidate> } | undefined
  if (typeof loader?.entries !== 'function') return false
  for (const entry of loader.entries()) {
    if (!entry?.options || entry.options.group) continue
    if (entry.options.name !== 'dsh-mneko') continue
    const selfDisabled = entry.disabled !== undefined ? Boolean(entry.disabled) : entry.options.disabled === true
    if (selfDisabled) continue
    let ancestor = entry.parent?.ctx?.fiber?.entry
    let ancestorDisabled = false
    while (ancestor) {
      const parentDisabled = ancestor.disabled !== undefined ? Boolean(ancestor.disabled) : ancestor.options?.disabled === true
      if (parentDisabled) {
        ancestorDisabled = true
        break
      }
      ancestor = ancestor.parent?.ctx?.fiber?.entry
    }
    if (ancestorDisabled) continue
    const fiber = entry.fiber?.ctx?.fiber ?? entry.fiber
    if (fiber?.isDisposed || fiber?.uid === null) continue
    const runtimeState = (entry as unknown as Record<PropertyKey, unknown>)[MNEKO_RUNTIME_STATE_SYMBOL]
      ?? (fiber as unknown as Record<PropertyKey, unknown> | undefined)?.[MNEKO_RUNTIME_STATE_SYMBOL]
    if (runtimeState !== undefined && typeof runtimeState === 'object' && runtimeState !== null) {
      if ((runtimeState as { effectiveEnabled?: unknown }).effectiveEnabled === false) continue
    }
    const rawConfig = (fiber?.config ?? entry.options.config) as Record<string, unknown> | undefined
    if (rawConfig !== undefined && typeof rawConfig === 'object' && rawConfig !== null) {
      if (rawConfig.enabled === false || rawConfig.injectMemory === false) continue
    }
    return true
  }
  return false
}
