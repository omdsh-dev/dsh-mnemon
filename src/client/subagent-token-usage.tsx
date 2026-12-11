import { createElement, type ComponentType, type ReactElement } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import type { MnemonClientContext, MnemonSessionListState, MnemonSessionSummary } from "./dsh-context.ts"
import { isRecord } from './is-record.ts'

const MNEMON_SUBAGENT_TOKEN_USAGE_KEY = 'mnemonSubagentTokenUsage'
const SUBAGENT_LINEAGE_SLOT = 'conversation.session.header.lineage'
const SUBAGENT_LOCALE = 'subagent'
const MNEMON_SHADOW_PRIORITY = -100

interface MnemonTokenUsageProjection {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

type ProjectionRecord = Readonly<Record<string, unknown>>
type LineageProps = Record<string, unknown> & {
  useSessions: SnapshotSelectorHook<MnemonSessionListState>
}
type LineageComponent = ComponentType<LineageProps>

const scopedSnapshots = new WeakMap<MnemonSessionListState, MnemonSessionListState>()
const scopedByIds = new WeakMap<MnemonSessionListState['byId'], MnemonSessionListState['byId']>()
const scopedSummaries = new WeakMap<MnemonSessionSummary, MnemonSessionSummary>()
const scopedHooks = new WeakMap<SnapshotSelectorHook<MnemonSessionListState>, SnapshotSelectorHook<MnemonSessionListState>>()

function isTokenUsage(value: unknown): value is MnemonTokenUsageProjection {
  if (!isRecord(value)) return false
  const usage = value as Record<keyof MnemonTokenUsageProjection, unknown>
  return ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
    .every((key) => {
      const count = usage[key as keyof MnemonTokenUsageProjection]
      return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    })
}

function scopeSummary(summary: MnemonSessionSummary): MnemonSessionSummary {
  const cached = scopedSummaries.get(summary)
  if (cached !== undefined) return cached
  if (summary.origin !== 'subagent') {
    scopedSummaries.set(summary, summary)
    return summary
  }
  const projections = summary.projectionValues as ProjectionRecord | undefined
  const scopedUsage = projections?.[MNEMON_SUBAGENT_TOKEN_USAGE_KEY]
  if (!isTokenUsage(scopedUsage)) {
    scopedSummaries.set(summary, summary)
    return summary
  }
  const next: MnemonSessionSummary = {
    ...summary,
    projectionValues: {
      ...projections,
      tokenUsage: scopedUsage,
    } as NonNullable<MnemonSessionSummary['projectionValues']>,
  }
  scopedSummaries.set(summary, next)
  return next
}

function scopeById(source: MnemonSessionListState['byId']): MnemonSessionListState['byId'] {
  const cached = scopedByIds.get(source)
  if (cached !== undefined) return cached
  const record = source as Readonly<Record<string, MnemonSessionSummary | undefined>>
  let mutated: Record<string, MnemonSessionSummary> | undefined
  for (const id in record) {
    if (!Object.hasOwn(record, id)) continue
    const summary = record[id]
    if (summary === undefined) continue
    const next = scopeSummary(summary)
    if (next !== summary) {
      mutated ??= { ...(source as Record<string, MnemonSessionSummary>) }
      mutated[id] = next
    }
  }
  const resolved = (mutated ?? source) as MnemonSessionListState['byId']
  scopedByIds.set(source, resolved)
  return resolved
}

export function scopeSubagentTokenUsage(state: MnemonSessionListState): MnemonSessionListState {
  const cached = scopedSnapshots.get(state)
  if (cached !== undefined) return cached
  const byId = scopeById(state.byId)
  const scoped = byId === state.byId ? state : { ...state, byId }
  scopedSnapshots.set(state, scoped)
  return scoped
}

export function createScopedUseSessions(
  useSessions: SnapshotSelectorHook<MnemonSessionListState>,
): SnapshotSelectorHook<MnemonSessionListState> {
  const cached = scopedHooks.get(useSessions)
  if (cached !== undefined) return cached
  const hook: SnapshotSelectorHook<MnemonSessionListState> = <Selected,>(
    selector: (state: MnemonSessionListState) => Selected,
    equal?: (left: Selected, right: Selected) => boolean,
  ): Selected => useSessions(state => selector(scopeSubagentTokenUsage(state)), equal)
  scopedHooks.set(useSessions, hook)
  return hook
}

function lineageShadow(official: LineageComponent): LineageComponent {
  return function MnemonSubagentHeaderLineage(props: LineageProps): ReactElement {
    return createElement(official, {
      ...props,
      useSessions: createScopedUseSessions(props.useSessions),
    })
  }
}

interface ErasedSlots {
  entries(key: string): readonly StoredEntry[]
  subscribe(key: string, listener: () => void): () => void
  register(options: Record<string, unknown>, component: LineageComponent): () => void
}

function officialLineage(entries: readonly StoredEntry[]): StoredEntry | undefined {
  return entries.find(entry => (entry.options.priority ?? 0) === 0
    && entry.locale === SUBAGENT_LOCALE
    && typeof entry.component === 'function'
    && typeof entry.inject === 'function')
}

export function mountSubagentTokenUsageOverride(ctx: MnemonClientContext): () => void {
  const slots = ctx.slots as unknown as ErasedSlots
  let official: StoredEntry | undefined
  let disposeShadow: (() => void) | undefined
  const reconcile = (): void => {
    const entries = slots.entries(SUBAGENT_LINEAGE_SLOT)
    if (official !== undefined && entries.includes(official)) return
    const disposePreviousShadow = disposeShadow
    disposeShadow = undefined
    official = undefined
    disposePreviousShadow?.()
    official = officialLineage(entries)
    if (official === undefined) return
    disposeShadow = slots.register({
      name: SUBAGENT_LINEAGE_SLOT,
      priority: MNEMON_SHADOW_PRIORITY,
      locale: official.locale,
      inject: official.inject,
      registrant: 'dsh-mnemon/subagent-token-usage',
    }, lineageShadow(official.component as LineageComponent))
  }
  const unsubscribe = slots.subscribe(SUBAGENT_LINEAGE_SLOT, reconcile)
  reconcile()
  return () => {
    unsubscribe()
    disposeShadow?.()
  }
}
