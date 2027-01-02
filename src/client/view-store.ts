import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { MemoryPluginEntryView, MemoryPluginPreference, MemoryViewDashboard } from '../host/view-protocol.ts'
import type { MnemonClient } from './api.ts'
import { entriesById } from './component-model.ts'
import { message } from './page-kit.tsx'
import { ExternalStore } from './shared/store.ts'

export interface MnemonViewChange {
  seq: number
  origin: 'own' | 'external'
  key?: string
  before: MemoryViewDashboard
  after: MemoryViewDashboard
}

export interface MnemonViewState {
  status: 'loading' | 'ready' | 'unavailable'
  dashboard: MemoryViewDashboard | null
  working: { key: string; before: MemoryViewDashboard; after: MemoryViewDashboard } | null
  failure: { seq: number; key: string; kind: 'apply' | 'refresh' } | null
  change: MnemonViewChange | null
}

interface ViewRequest {
  key: string
  strategyTypeId: string | undefined
  entries: Record<string, MemoryPluginPreference>
  configured: readonly string[]
}

const STALE_REVISION_PATTERN = /configuration changed/u
const OWN_WRITE_ECHO_WINDOW_MS = 5000

export function configEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!configEqual(left[index], right[index])) return false
    }
    return true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const keys = Object.keys(leftRecord)
  if (keys.length !== Object.keys(rightRecord).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(rightRecord, key) || !configEqual(leftRecord[key], rightRecord[key])) return false
  }
  return true
}

function rebase(request: ViewRequest, dashboard: MemoryViewDashboard): Record<string, MemoryPluginPreference> {
  const currentById = entriesById(dashboard)
  const configured = new Set(request.configured)
  return Object.fromEntries(Object.entries(request.entries).map(([entryId, preference]) => {
    const current = currentById.get(entryId)
    const config = configured.has(entryId) ? preference.config : current?.config ?? preference.config
    return [entryId, { enabled: preference.enabled, config: structuredClone(config) }]
  }))
}

export function switchedEntries(before: MemoryViewDashboard, after: MemoryViewDashboard): MemoryPluginEntryView[] {
  if (before === after) return []
  const previousById = entriesById(before)
  return after.entries.filter(entry => {
    const previous = previousById.get(entry.entryId)
    return previous !== undefined && previous.enabled !== entry.enabled
  })
}

export function reconfiguredEntries(before: MemoryViewDashboard, after: MemoryViewDashboard): MemoryPluginEntryView[] {
  if (before === after) return []
  const previousById = entriesById(before)
  return after.entries.filter(entry => {
    const previous = previousById.get(entry.entryId)
    return previous !== undefined && !configEqual(previous.config, entry.config)
  })
}

function moved(before: MemoryViewDashboard, after: MemoryViewDashboard): boolean {
  return before.strategyTypeId !== after.strategyTypeId || switchedEntries(before, after).length > 0 || reconfiguredEntries(before, after).length > 0
}

export class MnemonViewStore extends ExternalStore<MnemonViewState> {
  private ticket = 0
  private seq = 0
  private last: ViewRequest | undefined
  private own: { at: number; request: ViewRequest } | undefined
  private refreshingAfterApply = false
  private pendingReload = false

  constructor(private readonly client: MnemonClient | undefined) {
    super({ status: client === undefined ? 'unavailable' : 'loading', dashboard: null, working: null, failure: null, change: null })
  }

  cancelRead(): void {
    if (this.snapshot.working === null) this.ticket += 1
  }

  async load(): Promise<void> {
    if (this.client === undefined) return
    if (this.snapshot.working !== null) {
      if (this.refreshingAfterApply) this.pendingReload = true
      return
    }
    this.pendingReload = false
    const ticket = ++this.ticket
    const previous = this.snapshot.status === 'ready' ? this.snapshot.dashboard : null
    if (this.snapshot.status !== 'ready') this.setSnapshot({ ...this.snapshot, status: 'loading' })
    try {
      const dashboard = await this.client.viewDashboard()
      if (ticket !== this.ticket) return
      const external = previous !== null && moved(previous, dashboard) && !this.echoes(previous, dashboard)
      if (!external && previous !== null && this.snapshot.status === 'ready' && this.snapshot.failure === null && configEqual(previous, dashboard)) return
      this.setSnapshot({
        ...this.snapshot, status: 'ready', dashboard, failure: null,
        change: external ? { seq: ++this.seq, origin: 'external', before: previous, after: dashboard } : this.snapshot.change,
      })
    } catch {
      if (ticket === this.ticket) this.setSnapshot({ ...this.snapshot, status: 'unavailable', dashboard: null })
    }
  }

  private async runPostApplyRefresh(ticket: number, task: () => Promise<void>): Promise<void> {
    this.refreshingAfterApply = true
    try {
      await task()
    } finally {
      this.refreshingAfterApply = false
      if (ticket === this.ticket && this.pendingReload) {
        this.pendingReload = false
        void this.load()
      }
    }
  }

  async apply(key: string, strategyTypeId: string | undefined, entries: Record<string, MemoryPluginPreference>, configured: readonly string[] = []): Promise<boolean> {
    const client = this.client
    const previous = this.snapshot.dashboard
    if (client === undefined || previous === null || this.snapshot.working !== null) return false
    const ticket = ++this.ticket
    this.pendingReload = false
    const request: ViewRequest = { key, strategyTypeId, entries, configured }
    this.last = request
    this.own = { at: Date.now(), request }
    const configuredSet = new Set(configured)
    const optimistic: MemoryViewDashboard = { ...previous, strategyTypeId: strategyTypeId ?? previous.strategyTypeId, entries: previous.entries.map(entry => entries[entry.entryId] === undefined
      ? entry
      : { ...entry, enabled: entries[entry.entryId]!.enabled, active: entries[entry.entryId]!.enabled, ...configuredSet.has(entry.entryId) ? { config: entries[entry.entryId]!.config } : {} }) }
    this.setSnapshot({ ...this.snapshot, working: { key, before: previous, after: optimistic }, failure: null, dashboard: optimistic })
    let base = previous
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await client.applyView({ expectedRevision: base.revision, strategyTypeId: strategyTypeId ?? base.strategyTypeId, entries: rebase(request, base) })
          break
        } catch (reason) {
          const latest = attempt === 0 && STALE_REVISION_PATTERN.test(message(reason)) ? await client.viewDashboard().catch(() => undefined) : undefined
          if (latest === undefined || ticket !== this.ticket) throw reason
          base = latest
        }
      }
    } catch {
      if (ticket !== this.ticket) return false
      await this.runPostApplyRefresh(ticket, async () => {
        const current = await client.viewDashboard().catch(() => previous)
        if (ticket === this.ticket) this.setSnapshot({ ...this.snapshot, dashboard: current, working: null, failure: { seq: ++this.seq, key, kind: 'apply' } })
      })
      return false
    }
    await this.runPostApplyRefresh(ticket, async () => {
      try {
        const next = await client.viewDashboard()
        if (ticket === this.ticket) this.setSnapshot({ ...this.snapshot, status: 'ready', dashboard: next, working: null, change: { seq: ++this.seq, origin: 'own', key, before: base, after: next } })
      } catch {
        if (ticket === this.ticket) this.setSnapshot({ ...this.snapshot, dashboard: this.snapshot.dashboard === null ? null : { ...this.snapshot.dashboard, writable: false }, working: null, failure: { seq: ++this.seq, key, kind: 'refresh' } })
      }
    })
    return true
  }

  setEnabled(key: string, changes: ReadonlyArray<{ entry: MemoryPluginEntryView; enabled: boolean }>): Promise<boolean> {
    return this.apply(key, undefined, Object.fromEntries(changes.map(({ entry, enabled }) => [entry.entryId, { enabled, config: structuredClone(entry.config) }])))
  }

  configure(key: string, entry: MemoryPluginEntryView, config: Record<string, MemoryPluginPreference['config'][string]>): Promise<boolean> {
    return this.apply(key, undefined, { [entry.entryId]: { enabled: entry.enabled, config: structuredClone(config) } }, [entry.entryId])
  }

  revert(change: MnemonViewChange): Promise<boolean> {
    const beforeById = entriesById(change.before)
    const reconfigured = reconfiguredEntries(change.before, change.after).map(entry => entry.entryId)
    const touched = new Set([...switchedEntries(change.before, change.after).map(entry => entry.entryId), ...reconfigured])
    const entries = Object.fromEntries([...touched].flatMap(entryId => {
      const before = beforeById.get(entryId)
      return before === undefined ? [] : [[entryId, { enabled: before.enabled, config: structuredClone(before.config) }]]
    }))
    return this.apply('revert:' + String(change.seq), change.before.strategyTypeId, entries, reconfigured)
  }

  retry(): Promise<boolean> {
    const last = this.last
    return last === undefined ? Promise.resolve(false) : this.apply(last.key, last.strategyTypeId, last.entries, last.configured)
  }

  private echoes(before: MemoryViewDashboard, after: MemoryViewDashboard): boolean {
    const own = this.own
    if (own === undefined || Date.now() - own.at > OWN_WRITE_ECHO_WINDOW_MS) return false
    if (before.strategyTypeId !== after.strategyTypeId && after.strategyTypeId !== own.request.strategyTypeId) return false
    const configured = new Set(own.request.configured)
    return switchedEntries(before, after).every(entry => own.request.entries[entry.entryId]?.enabled === entry.enabled)
      && reconfiguredEntries(before, after).every(entry => configured.has(entry.entryId) && configEqual(own.request.entries[entry.entryId]?.config, entry.config))
  }
}

export function useViewStoreSelector<T>(
  store: MnemonViewStore,
  selector: (state: MnemonViewState) => T,
  isEqual: (left: T, right: T) => boolean = Object.is,
): T {
  const fnsRef = useRef({ selector, isEqual })
  fnsRef.current = { selector, isEqual }
  const cache = useRef<{ store: MnemonViewStore; state: MnemonViewState; value: T } | undefined>(undefined)
  const getSelection = useCallback((): T => {
    const state = store.getSnapshot()
    const prior = cache.current
    if (prior?.store === store) {
      if (Object.is(prior.state, state)) return prior.value
      const next = fnsRef.current.selector(state)
      const value = fnsRef.current.isEqual(prior.value, next) ? prior.value : next
      cache.current = { store, state, value }
      return value
    }
    const value = fnsRef.current.selector(state)
    cache.current = { store, state, value }
    return value
  }, [store])
  return useSyncExternalStore(store.subscribe, getSelection, getSelection)
}

export function useViewStore(client: MnemonClient | undefined, refreshKey: number): { store: MnemonViewStore; state: MnemonViewState } {
  const store = useMemo(() => new MnemonViewStore(client), [client])
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  useEffect(() => {
    void store.load()
    return () => { store.cancelRead() }
  }, [store, refreshKey])
  return useMemo(() => ({ store, state }), [store, state])
}
