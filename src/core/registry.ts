import type {
  InstalledMemoryPlugin,
  InstalledMemorySource,
  InstalledMemoryStrategy,
  InstalledMemoryStrategyExtension,
  MemoryContributionSnapshot,
} from './contributions.ts'
import {
  captureInstalledExtension,
  captureInstalledPlugin,
  captureInstalledSource,
  captureInstalledStrategy,
  markCapturedSnapshot,
  validateExtensionSlotOwners,
  validatePluginDescriptorOwnership,
} from './composition.ts'

export interface MemoryContributionInstall {
  plugins?: readonly InstalledMemoryPlugin[]
  sources?: readonly InstalledMemorySource[]
  strategies?: readonly InstalledMemoryStrategy[]
  strategyExtensions?: readonly InstalledMemoryStrategyExtension[]
}

export type MemoryContributionListener = (snapshot: MemoryContributionSnapshot) => void

type InstalledContribution = InstalledMemorySource | InstalledMemoryStrategy | InstalledMemoryStrategyExtension

function insertSortedByInstanceKey<T extends { readonly instanceKey: string }>(list: T[], item: T): void {
  const length = list.length
  if (length === 0 || list[length - 1]!.instanceKey.localeCompare(item.instanceKey) <= 0) {
    list.push(item)
    return
  }
  let low = 0
  let high = length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (list[mid]!.instanceKey.localeCompare(item.instanceKey) <= 0) low = mid + 1
    else high = mid
  }
  list.splice(low, 0, item)
}

function removeExact<T>(list: T[], item: T): void {
  const last = list.length - 1
  if (last < 0) return
  if (list[last] === item) {
    list.pop()
    return
  }
  const idx = list.indexOf(item)
  if (idx >= 0) list.splice(idx, 1)
}

export class MemoryContributionRegistry {
  private readonly sources = new Map<string, InstalledMemorySource>()
  private readonly strategies = new Map<string, InstalledMemoryStrategy>()
  private readonly extensions = new Map<string, InstalledMemoryStrategyExtension>()
  private readonly plugins = new Map<string, InstalledMemoryPlugin>()
  private sortedExtensions: InstalledMemoryStrategyExtension[] = []
  private readonly sortedPlugins: InstalledMemoryPlugin[] = []
  private readonly contributionsByEntry = new Map<string, Set<InstalledContribution>>()
  private readonly pluginsByEntry = new Map<string, Set<InstalledMemoryPlugin>>()
  private readonly listeners = new Set<MemoryContributionListener>()
  private cachedSnapshot: MemoryContributionSnapshot | undefined
  private revision = 0

  currentRevision(): number {
    return this.revision
  }

  install(value: MemoryContributionInstall): () => void {
    const incomingSources = value.sources ?? []
    const incomingStrategies = value.strategies ?? []
    const incomingExtensions = value.strategyExtensions ?? []
    const incomingPlugins = value.plugins ?? []
    if (incomingSources.length + incomingStrategies.length + incomingExtensions.length === 0) {
      throw new Error('installMemory requires one Source, Strategy or Strategy extension contribution')
    }
    for (let i = 0; i < incomingSources.length; i++) {
      const key = incomingSources[i]!.instanceKey
      if (this.sources.has(key)) throw new Error(`memory Source instance is already installed: ${key}`)
    }
    for (let i = 0; i < incomingStrategies.length; i++) {
      const key = incomingStrategies[i]!.instanceKey
      if (this.strategies.has(key)) throw new Error(`memory Strategy instance is already installed: ${key}`)
    }
    for (let i = 0; i < incomingExtensions.length; i++) {
      const key = incomingExtensions[i]!.instanceKey
      if (this.extensions.has(key)) throw new Error(`memory Strategy extension instance is already installed: ${key}`)
    }
    for (let i = 0; i < incomingPlugins.length; i++) {
      const key = incomingPlugins[i]!.instanceKey
      if (this.plugins.has(key)) throw new Error(`memory plugin instance is already installed: ${key}`)
    }

    const capturedSources = incomingSources.map(captureInstalledSource)
    const capturedStrategies = incomingStrategies.map(captureInstalledStrategy)
    const capturedExtensions = incomingExtensions.map(captureInstalledExtension)
    const capturedPlugins = incomingPlugins.map(captureInstalledPlugin)
    if (capturedPlugins.length > 1) capturedPlugins.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey))

    const batchKeys = new Set<string>()
    for (let i = 0; i < capturedSources.length; i++) {
      const key = capturedSources[i]!.instanceKey
      if (this.sources.has(key)) throw new Error(`memory Source instance is already installed: ${key}`)
      if (batchKeys.has(key)) throw new Error(`memory contribution instanceKey is duplicated: ${key}`)
      batchKeys.add(key)
    }
    for (let i = 0; i < capturedStrategies.length; i++) {
      const key = capturedStrategies[i]!.instanceKey
      if (this.strategies.has(key)) throw new Error(`memory Strategy instance is already installed: ${key}`)
      if (batchKeys.has(key)) throw new Error(`memory contribution instanceKey is duplicated: ${key}`)
      batchKeys.add(key)
    }
    for (let i = 0; i < capturedExtensions.length; i++) {
      const key = capturedExtensions[i]!.instanceKey
      if (this.extensions.has(key)) throw new Error(`memory Strategy extension instance is already installed: ${key}`)
      if (batchKeys.has(key)) throw new Error(`memory contribution instanceKey is duplicated: ${key}`)
      batchKeys.add(key)
    }
    if (capturedPlugins.length > 0) {
      const batchPluginKeys = new Set<string>()
      for (let i = 0; i < capturedPlugins.length; i++) {
        const key = capturedPlugins[i]!.instanceKey
        if (this.plugins.has(key)) throw new Error(`memory plugin instance is already installed: ${key}`)
        if (batchPluginKeys.has(key)) throw new Error(`memory plugin instanceKey is duplicated: ${key}`)
        batchPluginKeys.add(key)
      }
    }

    let nextSortedExtensions = this.sortedExtensions
    if (capturedExtensions.length > 0) {
      nextSortedExtensions = [...this.sortedExtensions, ...capturedExtensions]
      if (nextSortedExtensions.length > 1) nextSortedExtensions.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey))
      validateExtensionSlotOwners(nextSortedExtensions)
    }

    if (capturedPlugins.length > 0 || this.plugins.size > 0) {
      const incomingByEntry = new Map<string, InstalledContribution[]>()
      const addIncoming = (item: InstalledContribution) => {
        let list = incomingByEntry.get(item.provenance.entryId)
        if (list === undefined) {
          list = []
          incomingByEntry.set(item.provenance.entryId, list)
        }
        list.push(item)
      }
      for (let i = 0; i < capturedSources.length; i++) addIncoming(capturedSources[i]!)
      for (let i = 0; i < capturedStrategies.length; i++) addIncoming(capturedStrategies[i]!)
      for (let i = 0; i < capturedExtensions.length; i++) addIncoming(capturedExtensions[i]!)

      for (const [entryId, added] of incomingByEntry) {
        const existingPlugins = this.pluginsByEntry.get(entryId)
        if (existingPlugins !== undefined && existingPlugins.size > 0) {
          const combined = [...(this.contributionsByEntry.get(entryId) ?? []), ...added]
          for (const plugin of existingPlugins) validatePluginDescriptorOwnership(plugin, combined)
        }
      }
      for (let i = 0; i < capturedPlugins.length; i++) {
        const plugin = capturedPlugins[i]!
        const entryId = plugin.provenance.entryId
        const existingOwned = this.contributionsByEntry.get(entryId)
        const addedOwned = incomingByEntry.get(entryId)
        const combined = existingOwned === undefined
          ? addedOwned
          : addedOwned === undefined
            ? [...existingOwned]
            : [...existingOwned, ...addedOwned]
        validatePluginDescriptorOwnership(plugin, combined)
      }
    }

    const recordContribution = (item: InstalledContribution) => {
      let set = this.contributionsByEntry.get(item.provenance.entryId)
      if (set === undefined) {
        set = new Set()
        this.contributionsByEntry.set(item.provenance.entryId, set)
      }
      set.add(item)
    }

    for (let i = 0; i < capturedSources.length; i++) {
      const source = capturedSources[i]!
      this.sources.set(source.instanceKey, source)
      recordContribution(source)
    }
    for (let i = 0; i < capturedStrategies.length; i++) {
      const strategy = capturedStrategies[i]!
      this.strategies.set(strategy.instanceKey, strategy)
      recordContribution(strategy)
    }
    if (capturedExtensions.length > 0) {
      for (let i = 0; i < capturedExtensions.length; i++) {
        const extension = capturedExtensions[i]!
        this.extensions.set(extension.instanceKey, extension)
        recordContribution(extension)
      }
      this.sortedExtensions = nextSortedExtensions
    }
    for (let i = 0; i < capturedPlugins.length; i++) {
      const plugin = capturedPlugins[i]!
      this.plugins.set(plugin.instanceKey, plugin)
      insertSortedByInstanceKey(this.sortedPlugins, plugin)
      let set = this.pluginsByEntry.get(plugin.provenance.entryId)
      if (set === undefined) {
        set = new Set()
        this.pluginsByEntry.set(plugin.provenance.entryId, set)
      }
      set.add(plugin)
    }

    this.revision += 1
    this.cachedSnapshot = undefined
    if (this.listeners.size > 0) this.notify(this.snapshot())

    let active = true
    return () => {
      if (!active) return
      active = false
      let changed = false
      const unregisterContribution = (item: InstalledContribution) => {
        const set = this.contributionsByEntry.get(item.provenance.entryId)
        if (set !== undefined) {
          set.delete(item)
          if (set.size === 0) this.contributionsByEntry.delete(item.provenance.entryId)
        }
      }
      for (let i = 0; i < capturedSources.length; i++) {
        const source = capturedSources[i]!
        if (this.sources.get(source.instanceKey) !== source) continue
        this.sources.delete(source.instanceKey)
        unregisterContribution(source)
        changed = true
      }
      for (let i = 0; i < capturedStrategies.length; i++) {
        const strategy = capturedStrategies[i]!
        if (this.strategies.get(strategy.instanceKey) !== strategy) continue
        this.strategies.delete(strategy.instanceKey)
        unregisterContribution(strategy)
        changed = true
      }
      for (let i = 0; i < capturedExtensions.length; i++) {
        const extension = capturedExtensions[i]!
        if (this.extensions.get(extension.instanceKey) !== extension) continue
        this.extensions.delete(extension.instanceKey)
        removeExact(this.sortedExtensions, extension)
        unregisterContribution(extension)
        changed = true
      }
      for (let i = 0; i < capturedPlugins.length; i++) {
        const plugin = capturedPlugins[i]!
        if (this.plugins.get(plugin.instanceKey) !== plugin) continue
        this.plugins.delete(plugin.instanceKey)
        removeExact(this.sortedPlugins, plugin)
        const set = this.pluginsByEntry.get(plugin.provenance.entryId)
        if (set !== undefined) {
          set.delete(plugin)
          if (set.size === 0) this.pluginsByEntry.delete(plugin.provenance.entryId)
        }
        changed = true
      }
      if (!changed) return
      this.revision += 1
      this.cachedSnapshot = undefined
      if (this.listeners.size > 0) this.notify(this.snapshot())
    }
  }

  snapshot(): MemoryContributionSnapshot {
    if (this.cachedSnapshot !== undefined) return this.cachedSnapshot
    if (this.sortedPlugins.length > 0) {
      for (let i = 0; i < this.sortedPlugins.length; i++) {
        const plugin = this.sortedPlugins[i]!
        const owned = this.contributionsByEntry.get(plugin.provenance.entryId)
        if (owned === undefined || owned.size === 0) {
          throw new Error(`memory plugin descriptor has no contribution: ${plugin.instanceKey}`)
        }
      }
    }
    const sources = Object.freeze([...this.sources.values()]) as unknown as InstalledMemorySource[]
    const strategies = Object.freeze([...this.strategies.values()]) as unknown as InstalledMemoryStrategy[]
    const extensions = this.sortedExtensions.length === 0
      ? undefined
      : Object.freeze([...this.sortedExtensions]) as unknown as InstalledMemoryStrategyExtension[]
    const plugins = this.sortedPlugins.length === 0
      ? undefined
      : Object.freeze([...this.sortedPlugins]) as unknown as InstalledMemoryPlugin[]
    const built = markCapturedSnapshot(Object.freeze({
      revision: this.revision,
      sources,
      strategies,
      ...(extensions === undefined ? {} : { strategyExtensions: extensions }),
      ...(plugins === undefined ? {} : { plugins }),
    }))
    this.cachedSnapshot = built
    return built
  }

  subscribe(listener: MemoryContributionListener): () => void {
    this.listeners.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
    }
  }

  private notify(snapshot: MemoryContributionSnapshot): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch {
      }
    }
  }
}
