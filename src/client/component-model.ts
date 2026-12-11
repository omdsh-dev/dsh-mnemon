import type { MemoryPluginEntryView, MemoryViewDashboard } from '../host/view-protocol.ts'

const SHIPPED_SOURCE_PREFIX = 'dsh-mnemon-source-'
const ANY_STRATEGY = '*'

export interface MemoryComponentModel {
  mains: MemoryPluginEntryView[]
  enhancements: MemoryPluginEntryView[]
  selected: MemoryPluginEntryView | undefined
  composing: MemoryPluginEntryView | undefined
  idle: MemoryPluginEntryView[]
  contenders: MemoryPluginEntryView[]
}

export type SwitchPlan =
  | { changes: SwitchChange[]; blocked?: undefined }
  | { changes?: undefined; blocked: 'last-source' }

export interface SwitchChange {
  entry: MemoryPluginEntryView
  enabled: boolean
  reason?: 'needed' | 'conflict' | 'dependent'
}

export interface ComponentRelations {
  needs: Array<{ requirement: string; providers: MemoryPluginEntryView[]; met: boolean }>
  neededBy: MemoryPluginEntryView[]
  conflictsWith: MemoryPluginEntryView[]
}

export interface UnmetRequirement {
  requirement: string
  providers: MemoryPluginEntryView[]
}

interface EntryMeta {
  entryId: string
  packageName: string
  typeId: string | undefined
  isStrategy: boolean
  isSource: boolean
  isExtension: boolean
  layerId: string | undefined
  slot: string | undefined
  strategyTarget: string
  provides: MemoryPluginEntryView['provides']
  uniqueCapabilities: readonly string[]
  requires: readonly string[]
  uniqueRequires: readonly string[]
  enabled: boolean
  active: boolean
  writable: boolean
}

interface SlotExtensionBucket {
  all: MemoryPluginEntryView[]
  wildcards: MemoryPluginEntryView[]
  byStrategy: Map<string, MemoryPluginEntryView[]>
}

interface DashboardIndex {
  model: MemoryComponentModel
  byId: Map<string, MemoryPluginEntryView>
  byPackage: Map<string, MemoryPluginEntryView>
  strategyByType: Map<string, MemoryPluginEntryView>
  sourceByTypeId: Map<string, MemoryPluginEntryView>
  sourceByLayerId: Map<string, MemoryPluginEntryView>
  orderByEntry: Map<MemoryPluginEntryView, number>
  metaByEntry: Map<MemoryPluginEntryView, EntryMeta>
  implicit: ReadonlySet<string>
  providersByCapability: Map<string, MemoryPluginEntryView[]>
  enabledProvidersByCapability: Map<string, MemoryPluginEntryView[]>
  disabledProvidersByCapability: Map<string, MemoryPluginEntryView[]>
  exclusiveProvidersByCapability: Map<string, MemoryPluginEntryView[]>
  initialEnabledCapabilityCounts: Map<string, number>
  dependentsByCapability: Map<string, MemoryPluginEntryView[]>
  extensionsBySlot: Map<string, SlotExtensionBucket>
  conflictsCache: Map<MemoryPluginEntryView, MemoryPluginEntryView[]>
  relationsCache: Map<MemoryPluginEntryView, ComponentRelations>
  unmetCache: Map<MemoryPluginEntryView, UnmetRequirement[]>
  switchOnCache: Map<MemoryPluginEntryView, SwitchPlan>
  switchOffCache: Map<MemoryPluginEntryView, SwitchPlan>
}

const byIdCache = new WeakMap<MemoryViewDashboard, Map<string, MemoryPluginEntryView>>()
const dashboardIndexCache = new WeakMap<MemoryViewDashboard, DashboardIndex>()

function pushMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else list.push(value)
}

function extractMeta(entry: MemoryPluginEntryView): EntryMeta {
  const { entryId, packageName, typeId, roles, slot, strategyTypeId, provides, requires, enabled, active, writable } = entry
  let isStrategy = false
  let isSource = false
  let isExtension = false
  for (const role of roles) {
    if (role === 'strategy') isStrategy = true
    else if (role === 'source') isSource = true
    else if (role === 'strategy-extension') isExtension = true
  }
  const layerId = !isSource
    ? undefined
    : typeId ?? (packageName.startsWith(SHIPPED_SOURCE_PREFIX) ? packageName.slice(SHIPPED_SOURCE_PREFIX.length) : undefined)
  const capabilitySet = new Set<string>()
  for (const capability of provides) capabilitySet.add(capability.id)
  const requireSet = new Set<string>(requires)
  return {
    entryId,
    packageName,
    typeId,
    isStrategy,
    isSource,
    isExtension,
    layerId,
    slot,
    strategyTarget: strategyTypeId ?? ANY_STRATEGY,
    provides,
    uniqueCapabilities: [...capabilitySet],
    requires,
    uniqueRequires: [...requireSet],
    enabled,
    active,
    writable,
  }
}

function buildDashboardIndex(dashboard: MemoryViewDashboard): DashboardIndex {
  const byId = byIdCache.get(dashboard) ?? new Map<string, MemoryPluginEntryView>()
  const populateById = byId.size === 0
  const byPackage = new Map<string, MemoryPluginEntryView>()
  const strategyByType = new Map<string, MemoryPluginEntryView>()
  const sourceByTypeId = new Map<string, MemoryPluginEntryView>()
  const sourceByLayerId = new Map<string, MemoryPluginEntryView>()
  const orderByEntry = new Map<MemoryPluginEntryView, number>()
  const metaByEntry = new Map<MemoryPluginEntryView, EntryMeta>()
  const managedPackages = new Set<string>()
  const providersByCapability = new Map<string, MemoryPluginEntryView[]>()
  const enabledProvidersByCapability = new Map<string, MemoryPluginEntryView[]>()
  const disabledProvidersByCapability = new Map<string, MemoryPluginEntryView[]>()
  const exclusiveProvidersByCapability = new Map<string, MemoryPluginEntryView[]>()
  const initialEnabledCapabilityCounts = new Map<string, number>()
  const dependentsByCapability = new Map<string, MemoryPluginEntryView[]>()
  const extensionsBySlot = new Map<string, SlotExtensionBucket>()

  const mains: MemoryPluginEntryView[] = []
  const enhancements: MemoryPluginEntryView[] = []
  let selected: MemoryPluginEntryView | undefined

  const entries = dashboard.entries ?? []
  const { strategyTypeId } = dashboard
  for (let order = 0; order < entries.length; order += 1) {
    const entry = entries[order]!
    const meta = extractMeta(entry)
    orderByEntry.set(entry, order)
    metaByEntry.set(entry, meta)
    if (populateById) byId.set(meta.entryId, entry)
    if (!byPackage.has(meta.packageName)) byPackage.set(meta.packageName, entry)
    managedPackages.add(meta.packageName)

    if (meta.isStrategy && meta.typeId !== undefined) {
      mains.push(entry)
      if (!strategyByType.has(meta.typeId)) strategyByType.set(meta.typeId, entry)
      if (selected === undefined && meta.typeId === strategyTypeId) selected = entry
    }
    if (meta.isExtension) {
      enhancements.push(entry)
      if (meta.slot !== undefined) {
        let bucket = extensionsBySlot.get(meta.slot)
        if (bucket === undefined) {
          bucket = { all: [], wildcards: [], byStrategy: new Map() }
          extensionsBySlot.set(meta.slot, bucket)
        }
        bucket.all.push(entry)
        if (meta.strategyTarget === ANY_STRATEGY) bucket.wildcards.push(entry)
        else pushMapList(bucket.byStrategy, meta.strategyTarget, entry)
      }
    }
    if (meta.isSource) {
      if (meta.typeId !== undefined && !sourceByTypeId.has(meta.typeId)) sourceByTypeId.set(meta.typeId, entry)
      if (meta.layerId !== undefined && !sourceByLayerId.has(meta.layerId)) sourceByLayerId.set(meta.layerId, entry)
    }

    const exclusiveCaps = new Set<string>()
    for (const capability of meta.provides) {
      if (capability.exclusive) exclusiveCaps.add(capability.id)
    }
    for (const capabilityId of meta.uniqueCapabilities) {
      pushMapList(providersByCapability, capabilityId, entry)
      if (meta.enabled) {
        pushMapList(enabledProvidersByCapability, capabilityId, entry)
        initialEnabledCapabilityCounts.set(capabilityId, (initialEnabledCapabilityCounts.get(capabilityId) ?? 0) + 1)
      } else {
        pushMapList(disabledProvidersByCapability, capabilityId, entry)
      }
      if (exclusiveCaps.has(capabilityId)) pushMapList(exclusiveProvidersByCapability, capabilityId, entry)
    }
    for (const requirement of meta.uniqueRequires) {
      pushMapList(dependentsByCapability, requirement, entry)
    }
  }

  const others: MemoryPluginEntryView[] = []
  for (const main of mains) {
    if (main === selected) continue
    const meta = metaByEntry.get(main)!
    if (meta.enabled && meta.active) others.push(main)
  }
  const selectedMeta = selected === undefined ? undefined : metaByEntry.get(selected)!
  const selectedRunning = selected !== undefined && selectedMeta!.enabled && selectedMeta!.active
  const composing = selectedRunning ? selected : others.length === 1 ? others[0] : undefined
  const model: MemoryComponentModel = {
    mains,
    enhancements,
    selected,
    composing,
    idle: composing === selected ? others : [],
    contenders: composing === undefined && others.length > 1 ? others : [],
  }

  const implicit = new Set<string>()
  for (const source of dashboard.sources ?? []) {
    if (!managedPackages.has(source.packageName)) {
      implicit.add('source')
      implicit.add('source.' + source.role)
    }
  }

  if (populateById) byIdCache.set(dashboard, byId)

  return {
    model,
    byId,
    byPackage,
    strategyByType,
    sourceByTypeId,
    sourceByLayerId,
    orderByEntry,
    metaByEntry,
    implicit,
    providersByCapability,
    enabledProvidersByCapability,
    disabledProvidersByCapability,
    exclusiveProvidersByCapability,
    initialEnabledCapabilityCounts,
    dependentsByCapability,
    extensionsBySlot,
    conflictsCache: new Map(),
    relationsCache: new Map(),
    unmetCache: new Map(),
    switchOnCache: new Map(),
    switchOffCache: new Map(),
  }
}

function indexOf(dashboard: MemoryViewDashboard): DashboardIndex {
  let index = dashboardIndexCache.get(dashboard)
  if (index === undefined) {
    index = buildDashboardIndex(dashboard)
    dashboardIndexCache.set(dashboard, index)
  }
  return index
}

function metaOf(index: DashboardIndex, entry: MemoryPluginEntryView): EntryMeta {
  return index.metaByEntry.get(entry) ?? extractMeta(entry)
}

function conflictsForEntry(index: DashboardIndex, entry: MemoryPluginEntryView, meta: EntryMeta): MemoryPluginEntryView[] {
  const known = index.orderByEntry.has(entry)
  if (known) {
    const cached = index.conflictsCache.get(entry)
    if (cached !== undefined) return cached
  }
  const lists: Array<readonly MemoryPluginEntryView[]> = []
  for (const capability of meta.provides) {
    const bucket = capability.exclusive
      ? index.providersByCapability.get(capability.id)
      : index.exclusiveProvidersByCapability.get(capability.id)
    if (bucket !== undefined && bucket.length > 0) lists.push(bucket)
  }
  if (meta.isExtension && meta.slot !== undefined) {
    const slotBucket = index.extensionsBySlot.get(meta.slot)
    if (slotBucket !== undefined) {
      if (meta.strategyTarget === ANY_STRATEGY) {
        if (slotBucket.all.length > 0) lists.push(slotBucket.all)
      } else {
        if (slotBucket.wildcards.length > 0) lists.push(slotBucket.wildcards)
        const matching = slotBucket.byStrategy.get(meta.strategyTarget)
        if (matching !== undefined && matching.length > 0) lists.push(matching)
      }
    }
  }
  let result: MemoryPluginEntryView[]
  if (lists.length === 0) {
    result = []
  } else if (lists.length === 1) {
    result = lists[0]!.filter(candidate => candidate !== entry)
  } else {
    const unique = new Set<MemoryPluginEntryView>()
    for (const list of lists) {
      for (const candidate of list) {
        if (candidate !== entry) unique.add(candidate)
      }
    }
    result = [...unique].sort((left, right) => index.orderByEntry.get(left)! - index.orderByEntry.get(right)!)
  }
  if (known) index.conflictsCache.set(entry, result)
  return result
}

export function entriesById(dashboard: MemoryViewDashboard): ReadonlyMap<string, MemoryPluginEntryView> {
  let byId = byIdCache.get(dashboard)
  if (byId === undefined) {
    byId = new Map()
    for (const entry of dashboard.entries ?? []) byId.set(entry.entryId, entry)
    byIdCache.set(dashboard, byId)
  }
  return byId
}

export function entryByPackage(dashboard: MemoryViewDashboard, packageName: string): MemoryPluginEntryView | undefined {
  return indexOf(dashboard).byPackage.get(packageName)
}

export function strategyOf(dashboard: MemoryViewDashboard, typeId: string): MemoryPluginEntryView | undefined {
  return indexOf(dashboard).strategyByType.get(typeId)
}

export function componentModel(dashboard: MemoryViewDashboard): MemoryComponentModel {
  return indexOf(dashboard).model
}

export function layerOf(entry: MemoryPluginEntryView): string | undefined {
  if (!entry.roles.includes('source')) return undefined
  if (entry.typeId !== undefined) return entry.typeId
  return entry.packageName.startsWith(SHIPPED_SOURCE_PREFIX) ? entry.packageName.slice(SHIPPED_SOURCE_PREFIX.length) : undefined
}

export function indexedLayerOf(dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView): string | undefined {
  return metaOf(indexOf(dashboard), entry).layerId
}

export function sourceOf(dashboard: MemoryViewDashboard, layerId: string): MemoryPluginEntryView | undefined {
  const index = indexOf(dashboard)
  return index.sourceByTypeId.get(layerId) ?? index.sourceByLayerId.get(layerId)
}

export function conflicts(left: MemoryPluginEntryView, right: MemoryPluginEntryView): boolean {
  if (left === right) return false
  const claimed = left.provides.some(capability => right.provides.some(other => other.id === capability.id && (capability.exclusive || other.exclusive)))
  if (claimed) return true
  if (left.slot === undefined || left.slot !== right.slot || !left.roles.includes('strategy-extension') || !right.roles.includes('strategy-extension')) return false
  const [one, two] = [left.strategyTypeId ?? ANY_STRATEGY, right.strategyTypeId ?? ANY_STRATEGY]
  return one === two || one === ANY_STRATEGY || two === ANY_STRATEGY
}

export function planSwitches(dashboard: MemoryViewDashboard, asked: ReadonlyArray<{ entry: MemoryPluginEntryView; enabled: boolean }>): SwitchPlan {
  const index = indexOf(dashboard)
  const { implicit } = index
  const stateOverrides = new Map<string, boolean>()
  const countDeltas = new Map<string, number>()
  const reasons = new Map<string, SwitchChange['reason']>()
  const wanted = new Map<string, boolean>()
  const touchedIds = new Set<string>()

  const askedMeta = asked.map(({ entry, enabled }) => {
    const meta = metaOf(index, entry)
    wanted.set(meta.entryId, enabled)
    return { entry, meta, enabled }
  })

  const onById = (entryId: string, canonicalMeta: EntryMeta | undefined): boolean =>
    stateOverrides.has(entryId) ? stateOverrides.get(entryId)! : (canonicalMeta?.enabled === true)

  const onEntry = (candidate: MemoryPluginEntryView): boolean => {
    const meta = metaOf(index, candidate)
    return onById(meta.entryId, index.metaByEntry.get(candidate) ?? (index.byId.has(meta.entryId) ? index.metaByEntry.get(index.byId.get(meta.entryId)!) : undefined))
  }

  const activeCount = (capabilityId: string): number =>
    (index.initialEnabledCapabilityCounts.get(capabilityId) ?? 0) + (countDeltas.get(capabilityId) ?? 0)

  const set = (meta: EntryMeta, enabled: boolean, reason?: SwitchChange['reason']): readonly string[] => {
    const canonical = index.byId.get(meta.entryId)
    const canonicalMeta = canonical === undefined ? undefined : index.metaByEntry.get(canonical)!
    const prevEnabled = onById(meta.entryId, canonicalMeta)
    stateOverrides.set(meta.entryId, enabled)
    touchedIds.add(meta.entryId)
    if (reason !== undefined && !wanted.has(meta.entryId)) reasons.set(meta.entryId, reason)
    if (canonicalMeta === undefined || prevEnabled === enabled) return []
    const delta = enabled ? 1 : -1
    const newlyLost: string[] = []
    for (const capabilityId of canonicalMeta.uniqueCapabilities) {
      const nextDelta = (countDeltas.get(capabilityId) ?? 0) + delta
      countDeltas.set(capabilityId, nextDelta)
      if (delta === -1 && !implicit.has(capabilityId)) {
        const initialCount = index.initialEnabledCapabilityCounts.get(capabilityId) ?? 0
        if (initialCount > 0 && initialCount + nextDelta === 0) newlyLost.push(capabilityId)
      }
    }
    return newlyLost
  }

  const turnedOn: Array<{ entry: MemoryPluginEntryView; meta: EntryMeta }> = []
  for (const item of askedMeta) {
    set(item.meta, item.enabled)
    if (item.enabled) turnedOn.push({ entry: item.entry, meta: item.meta })
  }

  for (let position = 0; position < turnedOn.length; position += 1) {
    const current = turnedOn[position]!
    for (const other of conflictsForEntry(index, current.entry, current.meta)) {
      const otherMeta = index.metaByEntry.get(other)!
      if (onById(otherMeta.entryId, otherMeta) && wanted.get(otherMeta.entryId) !== true) {
        set(otherMeta, false, 'conflict')
      }
    }
    for (const requirement of current.meta.requires) {
      if (implicit.has(requirement) || activeCount(requirement) > 0) continue
      const candidates = index.providersByCapability.get(requirement)
      if (candidates === undefined) continue
      const provider = candidates.find(candidate => {
        const candidateMeta = index.metaByEntry.get(candidate)!
        if (onById(candidateMeta.entryId, candidateMeta) || !candidateMeta.writable || wanted.get(candidateMeta.entryId) === false) return false
        return !conflictsForEntry(index, candidate, candidateMeta).some(other => onEntry(other))
      })
      if (provider === undefined) continue
      const providerMeta = index.metaByEntry.get(provider)!
      set(providerMeta, true, 'needed')
      turnedOn.push({ entry: provider, meta: providerMeta })
    }
  }

  const lostQueue: string[] = []
  for (const [capabilityId, delta] of countDeltas) {
    if (delta >= 0 || implicit.has(capabilityId)) continue
    const initialCount = index.initialEnabledCapabilityCounts.get(capabilityId) ?? 0
    if (initialCount > 0 && initialCount + delta === 0) lostQueue.push(capabilityId)
  }

  while (lostQueue.length > 0) {
    const lostCapability = lostQueue.pop()!
    if (activeCount(lostCapability) > 0) continue
    const dependents = index.dependentsByCapability.get(lostCapability)
    if (dependents === undefined) continue
    for (const dependent of dependents) {
      const dependentMeta = index.metaByEntry.get(dependent)!
      if (!dependentMeta.enabled || !onById(dependentMeta.entryId, dependentMeta)) continue
      if (dependentMeta.isStrategy) return { blocked: 'last-source' }
      const cascaded = set(dependentMeta, false, 'dependent')
      for (const capabilityId of cascaded) lostQueue.push(capabilityId)
    }
  }

  const touchedEntries: MemoryPluginEntryView[] = []
  for (const entryId of touchedIds) {
    const canonical = index.byId.get(entryId)
    if (canonical !== undefined) touchedEntries.push(canonical)
  }
  if (touchedEntries.length > 1) {
    touchedEntries.sort((left, right) => index.orderByEntry.get(left)! - index.orderByEntry.get(right)!)
  }

  const changes: SwitchChange[] = []
  for (const entry of touchedEntries) {
    const meta = index.metaByEntry.get(entry)!
    const enabled = onById(meta.entryId, meta)
    if (enabled === meta.enabled && !wanted.has(meta.entryId)) continue
    const reason = reasons.get(meta.entryId)
    changes.push({ entry, enabled, ...(reason === undefined ? {} : { reason }) })
  }
  return { changes }
}

export function switchPlan(dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView, enabled: boolean): SwitchPlan {
  const index = indexOf(dashboard)
  if (index.orderByEntry.has(entry)) {
    const cache = enabled ? index.switchOnCache : index.switchOffCache
    const cached = cache.get(entry)
    if (cached !== undefined) return cached
    const computed = planSwitches(dashboard, [{ entry, enabled }])
    cache.set(entry, computed)
    return computed
  }
  return planSwitches(dashboard, [{ entry, enabled }])
}

export function mainPlan(dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView): SwitchPlan {
  const index = indexOf(dashboard)
  const targetMeta = metaOf(index, entry)
  const others = index.model.mains.filter(other => {
    if (other === entry) return false
    const otherMeta = index.metaByEntry.get(other)!
    return otherMeta.entryId !== targetMeta.entryId && otherMeta.enabled
  })
  return planSwitches(dashboard, [{ entry, enabled: true }, ...others.map(other => ({ entry: other, enabled: false }))])
}

export function relationsOf(dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView): ComponentRelations {
  const index = indexOf(dashboard)
  const known = index.orderByEntry.has(entry)
  if (known) {
    const cached = index.relationsCache.get(entry)
    if (cached !== undefined) return cached
  }
  const meta = metaOf(index, entry)
  const { implicit } = index
  const needs = meta.requires.map(requirement => {
    const allProviders = index.providersByCapability.get(requirement)
    const providers = allProviders === undefined ? [] : allProviders.filter(candidate => candidate !== entry)
    const met = implicit.has(requirement) || providers.some(candidate => index.metaByEntry.get(candidate)!.enabled)
    return { requirement, providers, met }
  })

  let neededBy: MemoryPluginEntryView[] = []
  if (meta.enabled) {
    const soleCapabilities: string[] = []
    for (const capabilityId of meta.uniqueCapabilities) {
      if (implicit.has(capabilityId)) continue
      const enabledProviders = index.enabledProvidersByCapability.get(capabilityId)
      const hasOtherEnabled = enabledProviders !== undefined && enabledProviders.some(other => other !== entry)
      if (!hasOtherEnabled) soleCapabilities.push(capabilityId)
    }
    if (soleCapabilities.length === 1) {
      const dependents = index.dependentsByCapability.get(soleCapabilities[0]!)
      if (dependents !== undefined) {
        neededBy = dependents.filter(candidate => candidate !== entry && index.metaByEntry.get(candidate)!.enabled)
      }
    } else if (soleCapabilities.length > 1) {
      const uniqueDependents = new Set<MemoryPluginEntryView>()
      for (const capabilityId of soleCapabilities) {
        const dependents = index.dependentsByCapability.get(capabilityId)
        if (dependents === undefined) continue
        for (const candidate of dependents) {
          if (candidate !== entry && index.metaByEntry.get(candidate)!.enabled) uniqueDependents.add(candidate)
        }
      }
      neededBy = [...uniqueDependents].sort((left, right) => index.orderByEntry.get(left)! - index.orderByEntry.get(right)!)
    }
  }

  const relations: ComponentRelations = {
    needs,
    neededBy,
    conflictsWith: conflictsForEntry(index, entry, meta),
  }
  if (known) index.relationsCache.set(entry, relations)
  return relations
}

export function unmetRequirements(dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView): UnmetRequirement[] {
  const index = indexOf(dashboard)
  const known = index.orderByEntry.has(entry)
  if (known) {
    const cached = index.unmetCache.get(entry)
    if (cached !== undefined) return cached
  }
  const meta = metaOf(index, entry)
  const { implicit } = index
  const unmet: UnmetRequirement[] = []
  for (const requirement of meta.requires) {
    if (implicit.has(requirement) || (index.initialEnabledCapabilityCounts.get(requirement) ?? 0) > 0) continue
    unmet.push({ requirement, providers: index.disabledProvidersByCapability.get(requirement) ?? [] })
  }
  if (known) index.unmetCache.set(entry, unmet)
  return unmet
}

export function enhancementApplies(entry: MemoryPluginEntryView, composing: MemoryPluginEntryView | undefined): boolean {
  return composing !== undefined && (entry.strategyTypeId === undefined || entry.strategyTypeId === ANY_STRATEGY || entry.strategyTypeId === composing.typeId)
}
