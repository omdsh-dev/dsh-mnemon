import { createHash } from 'node:crypto'
import { setMaxListeners } from 'node:events'
import type {
  ComposableMemoryView,
  MemoryActionOffer,
  MemoryAvailableSource,
  MemoryCapability,
  MemoryCompositionDiagnostic,
  MemoryCompositionEvaluationReport,
  MemoryEvidence,
  MemoryEvidenceItem,
  MemoryJsonValue,
  MemoryMutationReceipt,
  MemoryReadGrant,
  MemorySourceActionManifest,
  MemorySourceFacts,
  MemorySourceManagementCatalog,
  MemorySourceManagementRequest,
  MemorySourceManagementResult,
  MemorySourcePresentation,
  MemorySourceRouteManifest,
  MemorySourceRuntime,
  MemorySourceViewContext,
  MemoryStrategyContribution,
  MemoryStrategyRead,
  MemoryStrategyTurn,
  MemoryViewBudget,
  MemoryViewContribution,
  MemoryViewFragment,
  MemoryViewRequest,
  MemoryViewRoute,
  MemoryViewSourcePresentation,
  MemoryViewSourceSpec,
  MemoryViewSpec,
} from './contracts/index.ts'
import { ANY_MEMORY_SOURCE_ROLE, ANY_MEMORY_STRATEGY, DEFAULT_MEMORY_VIEW_BUDGET } from './contracts/index.ts'
import type { InstalledMemoryPlugin, InstalledMemorySource, InstalledMemoryStrategy, InstalledMemoryStrategyExtension, MemoryContributionSnapshot } from './contributions.ts'
import {
  canonicalMemoryJson,
  deepFreeze,
  defineMemoryPlugin,
  defineMemorySource,
  defineMemoryStrategy,
  defineMemoryStrategyExtension,
  id,
  jsonClone,
  markValidatedFrozenJson,
  positiveInteger,
  requiredText,
  uniqueIds,
  validateCapabilities,
  validatedFrozenSpan,
  validateProvenance,
} from './definitions.ts'
import { readSource, SourceReadFailure } from './source-calls.ts'

const INSTANCE_KEY = /^(?:source|strategy|strategy-extension):[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,299}$/u
const PLUGIN_INSTANCE_KEY = /^plugin:[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,299}$/u

const CAPTURED_SOURCES = new WeakSet<InstalledMemorySource>()
const CAPTURED_STRATEGIES = new WeakSet<InstalledMemoryStrategy>()
const CAPTURED_EXTENSIONS = new WeakSet<InstalledMemoryStrategyExtension>()
const CAPTURED_PLUGINS = new WeakSet<InstalledMemoryPlugin>()
const CAPTURED_SNAPSHOTS = new WeakSet<MemoryContributionSnapshot>()

const EMPTY_CONTRIBUTIONS: readonly MemoryStrategyContribution[] = Object.freeze([])
const ENUM_CANONICAL_CACHE = new WeakMap<readonly MemoryJsonValue[], ReadonlySet<string>>()

interface ViewLookupIndex {
  readonly routesRef: ComposableMemoryView['routes']
  readonly grantsRef: ComposableMemoryView['readGrants']
  readonly offersRef: ComposableMemoryView['actionOffers']
  readonly routesById: ReadonlyMap<string, MemoryViewRoute>
  readonly grantsByKey: ReadonlyMap<string, MemoryReadGrant>
  readonly firstGrantBySource: ReadonlyMap<string, MemoryReadGrant>
  readonly offersById: ReadonlyMap<string, MemoryActionOffer>
}

const VIEW_LOOKUP_INDEX = new WeakMap<ComposableMemoryView, ViewLookupIndex>()

function buildViewLookupIndex(
  routes: ComposableMemoryView['routes'],
  grants: ComposableMemoryView['readGrants'],
  offers: ComposableMemoryView['actionOffers'],
): ViewLookupIndex {
  const routesById = new Map<string, MemoryViewRoute>()
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]!
    if (!routesById.has(route.id)) routesById.set(route.id, route)
  }
  const grantsByKey = new Map<string, MemoryReadGrant>()
  const firstGrantBySource = new Map<string, MemoryReadGrant>()
  for (let i = 0; i < grants.length; i++) {
    const grant = grants[i]!
    const compositeKey = `${grant.sourceInstanceKey}\u0000${grant.id}`
    if (!grantsByKey.has(compositeKey)) grantsByKey.set(compositeKey, grant)
    if (!firstGrantBySource.has(grant.sourceInstanceKey)) firstGrantBySource.set(grant.sourceInstanceKey, grant)
  }
  const offersById = new Map<string, MemoryActionOffer>()
  for (let i = 0; i < offers.length; i++) {
    const offer = offers[i]!
    if (!offersById.has(offer.id)) offersById.set(offer.id, offer)
  }
  return { routesRef: routes, grantsRef: grants, offersRef: offers, routesById, grantsByKey, firstGrantBySource, offersById }
}

function getViewLookupIndex(view: ComposableMemoryView): ViewLookupIndex {
  const cached = VIEW_LOOKUP_INDEX.get(view)
  if (cached !== undefined && cached.routesRef === view.routes && cached.grantsRef === view.readGrants && cached.offersRef === view.actionOffers) {
    return cached
  }
  const built = buildViewLookupIndex(view.routes, view.readGrants, view.actionOffers)
  VIEW_LOOKUP_INDEX.set(view, built)
  return built
}

function instanceKey(value: unknown, kind: 'source' | 'strategy' | 'strategy-extension'): string {
  const normalized = requiredText(value, `${kind} instanceKey`, 300)
  if (!INSTANCE_KEY.test(normalized) || !normalized.startsWith(`${kind}:`)) {
    throw new Error(`${kind} instanceKey must start with ${kind}: and contain only stable identifier characters`)
  }
  return normalized
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function digest(value: unknown): string {
  return sha256Hex(canonicalMemoryJson(value))
}

export function captureInstalledSource(source: InstalledMemorySource): InstalledMemorySource {
  if (CAPTURED_SOURCES.has(source)) return source
  const definition = defineMemorySource(source.definition)
  const key = instanceKey(source.instanceKey, 'source')
  const effectiveDigest = source.effectiveDigest === undefined ? undefined : requiredText(source.effectiveDigest, 'memory Source effective digest', 500)
  const captured: InstalledMemorySource = Object.freeze({
    kind: 'source',
    instanceKey: key,
    provenance: validateProvenance(source.provenance, definition.manifest.packageName),
    definition,
    ...(effectiveDigest === undefined ? {} : { effectiveDigest }),
  })
  CAPTURED_SOURCES.add(captured)
  return captured
}

export function captureInstalledStrategy(strategy: InstalledMemoryStrategy): InstalledMemoryStrategy {
  if (CAPTURED_STRATEGIES.has(strategy)) return strategy
  const definition = defineMemoryStrategy(strategy.definition)
  const captured: InstalledMemoryStrategy = Object.freeze({
    kind: 'strategy',
    instanceKey: instanceKey(strategy.instanceKey, 'strategy'),
    provenance: validateProvenance(strategy.provenance, definition.manifest.packageName),
    definition,
  })
  CAPTURED_STRATEGIES.add(captured)
  return captured
}

export function captureInstalledExtension(extension: InstalledMemoryStrategyExtension): InstalledMemoryStrategyExtension {
  if (CAPTURED_EXTENSIONS.has(extension)) return extension
  const definition = defineMemoryStrategyExtension(extension.definition)
  const captured: InstalledMemoryStrategyExtension = Object.freeze({
    kind: 'strategy-extension',
    instanceKey: instanceKey(extension.instanceKey, 'strategy-extension'),
    provenance: validateProvenance(extension.provenance, definition.manifest.packageName),
    definition,
  })
  CAPTURED_EXTENSIONS.add(captured)
  return captured
}

export function captureInstalledPlugin(plugin: InstalledMemoryPlugin): InstalledMemoryPlugin {
  if (CAPTURED_PLUGINS.has(plugin)) return plugin
  const descriptor = defineMemoryPlugin(plugin.descriptor)
  const key = requiredText(plugin.instanceKey, 'memory plugin instanceKey', 307)
  if (!PLUGIN_INSTANCE_KEY.test(key)) throw new Error('memory plugin instanceKey must start with plugin: and contain only stable identifier characters')
  const captured: InstalledMemoryPlugin = Object.freeze({
    kind: 'plugin',
    instanceKey: key,
    provenance: validateProvenance(plugin.provenance, descriptor.packageName),
    descriptor,
  })
  CAPTURED_PLUGINS.add(captured)
  return captured
}

export function markCapturedSnapshot(snapshot: MemoryContributionSnapshot): MemoryContributionSnapshot {
  CAPTURED_SNAPSHOTS.add(snapshot)
  return snapshot
}

export function validateExtensionSlotOwners(extensions: readonly InstalledMemoryStrategyExtension[]): void {
  if (extensions.length <= 1) return
  const anyBySlot = new Map<string, string>()
  const firstBySlot = new Map<string, string>()
  const specificBySlot = new Map<string, Map<string, string>>()

  for (let i = 0; i < extensions.length; i++) {
    const extension = extensions[i]!
    const { strategyTypeId, slot } = extension.definition.manifest
    const anyOwner = anyBySlot.get(slot)
    if (anyOwner !== undefined) {
      throw new Error(`memory Strategy extension slot conflict: ${strategyTypeId}/${slot} (${anyOwner}, ${extension.instanceKey})`)
    }
    if (strategyTypeId === ANY_MEMORY_STRATEGY) {
      const existingFirst = firstBySlot.get(slot)
      if (existingFirst !== undefined) {
        throw new Error(`memory Strategy extension slot conflict: ${strategyTypeId}/${slot} (${existingFirst}, ${extension.instanceKey})`)
      }
      anyBySlot.set(slot, extension.instanceKey)
      firstBySlot.set(slot, extension.instanceKey)
    } else {
      let slotMap = specificBySlot.get(slot)
      if (slotMap === undefined) {
        slotMap = new Map<string, string>()
        specificBySlot.set(slot, slotMap)
      }
      const existingOwner = slotMap.get(strategyTypeId)
      if (existingOwner !== undefined) {
        throw new Error(`memory Strategy extension slot conflict: ${strategyTypeId}/${slot} (${existingOwner}, ${extension.instanceKey})`)
      }
      slotMap.set(strategyTypeId, extension.instanceKey)
      if (!firstBySlot.has(slot)) firstBySlot.set(slot, extension.instanceKey)
    }
  }
}

export function validatePluginDescriptorOwnership(
  plugin: InstalledMemoryPlugin,
  owned: ReadonlyArray<InstalledMemorySource | InstalledMemoryStrategy | InstalledMemoryStrategyExtension> | undefined,
): void {
  if (owned === undefined || owned.length === 0) {
    throw new Error(`memory plugin descriptor has no contribution: ${plugin.instanceKey}`)
  }
  const declaredRoles = plugin.descriptor.roles
  let checkedSource = false
  let checkedStrategy = false
  let checkedExtension = false
  for (let i = 0; i < owned.length; i++) {
    const contribution = owned[i]!
    if (contribution.provenance.packageName !== plugin.descriptor.packageName) {
      throw new Error(`memory plugin descriptor package does not match an owned contribution: ${plugin.instanceKey}`)
    }
    const role = contribution.kind
    if (role === 'source') {
      if (!checkedSource) {
        checkedSource = true
        if (!declaredRoles.includes('source')) throw new Error(`memory plugin descriptor does not declare active role: source (${plugin.instanceKey})`)
      }
    } else if (role === 'strategy') {
      if (!checkedStrategy) {
        checkedStrategy = true
        if (!declaredRoles.includes('strategy')) throw new Error(`memory plugin descriptor does not declare active role: strategy (${plugin.instanceKey})`)
      }
    } else if (!checkedExtension) {
      checkedExtension = true
      if (!declaredRoles.includes('strategy-extension')) throw new Error(`memory plugin descriptor does not declare active role: strategy-extension (${plugin.instanceKey})`)
    }
  }
}

export function validateMemoryPluginGraph(
  plugins: readonly Pick<InstalledMemoryPlugin, 'instanceKey' | 'descriptor'>[],
  implicitCapabilities: readonly string[] = [],
): void {
  const providers = new Map<string, Array<{ plugin: Pick<InstalledMemoryPlugin, 'instanceKey' | 'descriptor'>; exclusive: boolean }>>()
  for (const capability of implicitCapabilities) providers.set(capability, [])
  for (const plugin of plugins) for (const capability of plugin.descriptor.provides) {
    let values = providers.get(capability.id)
    if (values === undefined) {
      values = []
      providers.set(capability.id, values)
    }
    values.push({ plugin, exclusive: capability.exclusive === true })
  }
  for (const [capability, values] of providers) {
    if (values.length > 1 && values.some(value => value.exclusive)) {
      throw new Error(`memory plugin capability conflict: ${capability} (${values.map(value => value.plugin.descriptor.packageName).join(', ')})`)
    }
  }
  for (const plugin of plugins) for (const requirement of plugin.descriptor.requires ?? []) {
    if (!providers.has(requirement)) throw new Error(`memory plugin dependency unavailable: ${plugin.descriptor.packageName} requires ${requirement}`)
  }
}

export function captureMemoryContributionSnapshot(snapshot: MemoryContributionSnapshot): MemoryContributionSnapshot {
  if (CAPTURED_SNAPSHOTS.has(snapshot)) return snapshot
  if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) throw new Error('memory contribution revision must be a non-negative integer')
  const sources = snapshot.sources.map(captureInstalledSource)
  const strategies = snapshot.strategies.map(captureInstalledStrategy)
  const extensions = (snapshot.strategyExtensions ?? []).map(captureInstalledExtension)
  if (extensions.length > 1) extensions.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey))
  const plugins = (snapshot.plugins ?? []).map(captureInstalledPlugin)
  if (plugins.length > 1) plugins.sort((a, b) => a.instanceKey.localeCompare(b.instanceKey))

  validateExtensionSlotOwners(extensions)

  const keys = new Set<string>()
  const byEntryId = plugins.length === 0
    ? undefined
    : new Map<string, Array<InstalledMemorySource | InstalledMemoryStrategy | InstalledMemoryStrategyExtension>>()

  const registerContribution = (contribution: InstalledMemorySource | InstalledMemoryStrategy | InstalledMemoryStrategyExtension) => {
    if (keys.has(contribution.instanceKey)) throw new Error(`memory contribution instanceKey is duplicated: ${contribution.instanceKey}`)
    keys.add(contribution.instanceKey)
    if (byEntryId !== undefined) {
      let bucket = byEntryId.get(contribution.provenance.entryId)
      if (bucket === undefined) {
        bucket = []
        byEntryId.set(contribution.provenance.entryId, bucket)
      }
      bucket.push(contribution)
    }
  }

  for (let i = 0; i < sources.length; i++) registerContribution(sources[i]!)
  for (let i = 0; i < strategies.length; i++) registerContribution(strategies[i]!)
  for (let i = 0; i < extensions.length; i++) registerContribution(extensions[i]!)

  if (plugins.length > 0) {
    const pluginKeys = new Set<string>()
    for (let i = 0; i < plugins.length; i++) {
      const plugin = plugins[i]!
      if (pluginKeys.has(plugin.instanceKey)) throw new Error(`memory plugin instanceKey is duplicated: ${plugin.instanceKey}`)
      pluginKeys.add(plugin.instanceKey)
      validatePluginDescriptorOwnership(plugin, byEntryId!.get(plugin.provenance.entryId))
    }
  }

  const captured = Object.freeze({
    revision: snapshot.revision,
    sources: Object.freeze(sources) as unknown as InstalledMemorySource[],
    strategies: Object.freeze(strategies) as unknown as InstalledMemoryStrategy[],
    ...(extensions.length === 0 ? {} : { strategyExtensions: Object.freeze(extensions) as unknown as InstalledMemoryStrategyExtension[] }),
    ...(plugins.length === 0 ? {} : { plugins: Object.freeze(plugins) as unknown as InstalledMemoryPlugin[] }),
  })
  CAPTURED_SNAPSHOTS.add(captured)
  return captured
}

export interface CompileMemoryGenerationOptions {
  sourceCapabilities?: (source: InstalledMemorySource) => readonly MemoryCapability[]
  strategyInstanceKey?: string
  strategyTypeId?: string
  strategyFallback?: 'sole-strategy'
  sourceConfiguration?: (source: InstalledMemorySource, strategyTypeId?: string) => Readonly<Record<string, MemoryJsonValue>>
  sourceTimeoutMs?: number
  now?: () => Date
}

interface CachedRouteEntry {
  readonly key: string
  readonly route: MemoryViewRoute
}

interface RuntimeSource {
  readonly installed: InstalledMemorySource
  readonly runtime: MemorySourceRuntime
  readonly allowedCapabilities: ReadonlySet<MemoryCapability>
  readonly routesById: ReadonlyMap<string, MemorySourceRouteManifest>
  readonly actionsById: ReadonlyMap<string, MemorySourceActionManifest>
  readonly actionOffersById: ReadonlyMap<string, MemoryActionOffer>
  readonly routeCache: Map<string, CachedRouteEntry>
  readonly permissionSet: ReadonlySet<MemoryCapability> | undefined
}

function selectStrategy(strategies: readonly InstalledMemoryStrategy[], options: CompileMemoryGenerationOptions): InstalledMemoryStrategy {
  if (options.strategyInstanceKey !== undefined) {
    const key = instanceKey(options.strategyInstanceKey, 'strategy')
    const selected = strategies.find(strategy => strategy.instanceKey === key)
    if (selected === undefined) throw new Error(`selected memory Strategy instance is unavailable: ${key}`)
    return selected
  }
  if (options.strategyTypeId !== undefined) {
    const type = id(options.strategyTypeId, 'selected memory Strategy typeId')
    const matches = strategies.filter(strategy => strategy.definition.manifest.typeId === type)
    if (matches.length === 0 && options.strategyFallback === 'sole-strategy' && strategies.length === 1) return strategies[0]!
    if (matches.length === 0) throw new Error(`selected memory Strategy type is unavailable: ${type}`)
    if (matches.length > 1) throw new Error(`selected memory Strategy type is ambiguous: ${type}`)
    return matches[0]!
  }
  if (strategies.length !== 1) throw new Error(`exactly one memory Strategy must be selected; found ${strategies.length}`)
  return strategies[0]!
}

function normalizeBudget(value: MemoryViewBudget): MemoryViewBudget {
  if (validatedFrozenSpan(value) !== undefined) {
    if (
      Number.isInteger(value.maxProjectionCharacters) && value.maxProjectionCharacters >= 1 && value.maxProjectionCharacters <= 10_000_000
      && Number.isInteger(value.maxRoutes) && value.maxRoutes >= 1 && value.maxRoutes <= 10_000
      && Number.isInteger(value.maxActions) && value.maxActions >= 1 && value.maxActions <= 10_000
      && Number.isInteger(value.maxEvidenceResults) && value.maxEvidenceResults >= 1 && value.maxEvidenceResults <= 10_000
      && Number.isInteger(value.maxEvidenceCharacters) && value.maxEvidenceCharacters >= 1 && value.maxEvidenceCharacters <= 10_000_000
    ) {
      return value
    }
  }
  return markValidatedFrozenJson({
    maxProjectionCharacters: positiveInteger(value.maxProjectionCharacters, 'memory View maxProjectionCharacters', 10_000_000),
    maxRoutes: positiveInteger(value.maxRoutes, 'memory View maxRoutes', 10_000),
    maxActions: positiveInteger(value.maxActions, 'memory View maxActions', 10_000),
    maxEvidenceResults: positiveInteger(value.maxEvidenceResults, 'memory View maxEvidenceResults', 10_000),
    maxEvidenceCharacters: positiveInteger(value.maxEvidenceCharacters, 'memory View maxEvidenceCharacters', 10_000_000),
  }, 1)
}

function unavailableReason(hints: MemoryJsonValue | undefined): string | undefined {
  if (typeof hints !== 'object' || hints === null || Array.isArray(hints)) return undefined
  const value = hints.reason
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function unavailableManagementError(
  prefix: string,
  sourceInstanceKey: string,
  scope: MemoryViewRequest['scope'],
  facts: MemorySourceFacts,
  diagnostics: readonly MemoryCompositionDiagnostic[],
  failure?: SourceReadFailure,
): Error {
  if (diagnostics.length > 0) {
    return new Error(`${prefix}: ${sourceInstanceKey}; ${diagnostics[0]!.message}`, failure === undefined ? undefined : { cause: failure })
  }
  const reason = unavailableReason(facts.hints)
  if (reason === 'workspace-unavailable' && typeof scope.workspaceId === 'string' && scope.workspaceId.trim() !== '') {
    return new Error(`${prefix}: ${sourceInstanceKey} (workspace-unavailable: ${scope.workspaceId})`)
  }
  return new Error(reason === undefined ? `${prefix}: ${sourceInstanceKey}` : `${prefix}: ${sourceInstanceKey} (${reason})`)
}

function normalizeFacts(source: RuntimeSource, facts: MemorySourceFacts): MemorySourceFacts {
  const installed = source.installed
  const manifest = installed.definition.manifest
  if (facts.sourceInstanceKey !== installed.instanceKey) throw new Error(`memory Source facts instance mismatch: ${facts.sourceInstanceKey} != ${installed.instanceKey}`)
  if (facts.sourceTypeId !== manifest.typeId) throw new Error(`memory Source facts type mismatch: ${facts.sourceTypeId} != ${manifest.typeId}`)
  if (facts.role !== manifest.role) throw new Error(`memory Source facts role mismatch: ${facts.role} != ${manifest.role}`)
  if (facts.availability !== 'ready' && facts.availability !== 'degraded' && facts.availability !== 'unavailable') {
    throw new Error(`unsupported memory Source availability: ${String(facts.availability)}`)
  }
  const capabilities = markValidatedFrozenJson(
    validateCapabilities(facts.capabilities, `memory Source facts capability for ${installed.instanceKey}`),
    capabilitiesSpan(facts.capabilities.length),
  )
  for (let i = 0; i < capabilities.length; i++) {
    const capability = capabilities[i]!
    if (!source.allowedCapabilities.has(capability)) throw new Error(`memory Source facts expand manifest capability: ${installed.instanceKey}/${capability}`)
  }
  const rawRouteIds = uniqueIds(facts.routeIds, `memory Source facts route id for ${installed.instanceKey}`)
  for (let i = 0; i < rawRouteIds.length; i++) {
    const routeId = rawRouteIds[i]!
    if (!source.routesById.has(routeId)) throw new Error(`memory Source facts expose undeclared route: ${installed.instanceKey}/${routeId}`)
  }
  const routeIds = markValidatedFrozenJson(rawRouteIds, capabilitiesSpan(rawRouteIds.length))

  const rawActionIds = uniqueIds(facts.actionIds, `memory Source facts action id for ${installed.instanceKey}`)
  for (let i = 0; i < rawActionIds.length; i++) {
    const actionId = rawActionIds[i]!
    if (!source.actionsById.has(actionId)) throw new Error(`memory Source facts expose undeclared action: ${installed.instanceKey}/${actionId}`)
  }
  const actionIds = markValidatedFrozenJson(rawActionIds, capabilitiesSpan(rawActionIds.length))

  const revision = requiredText(facts.revision, `memory Source facts revision for ${installed.instanceKey}`, 500)
  const hints = facts.hints === undefined ? undefined : jsonClone(facts.hints, `memory Source facts for ${installed.instanceKey}`)
  const maxChildSpan = Math.max(
    capabilities.length > 0 ? 1 : 0,
    routeIds.length > 0 ? 1 : 0,
    actionIds.length > 0 ? 1 : 0,
    hints === undefined ? 0 : (validatedFrozenSpan(hints) ?? 0),
  )
  return markValidatedFrozenJson({
    sourceInstanceKey: installed.instanceKey,
    sourceTypeId: manifest.typeId,
    role: manifest.role,
    availability: facts.availability,
    revision,
    capabilities,
    routeIds,
    actionIds,
    ...(hints === undefined ? {} : { hints }),
  }, 1 + maxChildSpan)
}

function capabilitiesSpan(length: number): number {
  return length === 0 ? 0 : 1
}

interface AvailableSourceRecord {
  readonly descriptor: MemoryAvailableSource
  readonly routeIdSet: ReadonlySet<string>
  readonly actionIdSet: ReadonlySet<string>
  readonly canProject: boolean
}

function normalizeViewSpec(
  value: MemoryViewSpec,
  strategy: InstalledMemoryStrategy,
  supportsAnyRole: boolean,
  supportedRoleSet: ReadonlySet<string>,
  availableByKey: ReadonlyMap<string, AvailableSourceRecord>,
  budget: MemoryViewBudget,
): MemoryViewSpec {
  if (value.strategyTypeId !== strategy.definition.manifest.typeId) throw new Error('memory ViewSpec strategyTypeId does not match the selected Strategy')
  const maxSources = Math.min(strategy.definition.manifest.maxSources, availableByKey.size)
  if (!Array.isArray(value.sources) || value.sources.length > maxSources) throw new Error(`memory Strategy selected too many Sources (max ${maxSources})`)
  const seen = new Set<string>()
  let routes = 0
  let actions = 0
  const normalizedSources: MemoryViewSourceSpec[] = []
  for (let i = 0; i < value.sources.length; i++) {
    const source = value.sources[i]!
    const key = instanceKey(source.sourceInstanceKey, 'source')
    if (seen.has(key)) throw new Error(`memory Strategy selected Source twice: ${key}`)
    seen.add(key)
    const record = availableByKey.get(key)
    if (record === undefined) throw new Error(`memory Strategy selected unavailable Source: ${key}`)
    const sourceFacts = record.descriptor
    if (!supportsAnyRole && !supportedRoleSet.has(sourceFacts.role)) {
      throw new Error(`memory Strategy selected an unsupported Source role: ${sourceFacts.role}`)
    }
    if (source.required !== undefined && typeof source.required !== 'boolean') throw new Error(`memory Source requirement must be boolean: ${key}`)
    if (sourceFacts.availability === 'unavailable') {
      if (source.required === false) continue
      throw new Error(`memory Strategy selected unavailable required Source runtime: ${key}`)
    }
    const routeIds = uniqueIds(source.routeIds ?? [], `memory ViewSpec route id for ${key}`)
    for (let r = 0; r < routeIds.length; r++) {
      const routeId = routeIds[r]!
      if (!record.routeIdSet.has(routeId)) throw new Error(`memory Strategy selected unavailable route: ${key}/${routeId}`)
    }
    const actionIds = uniqueIds(source.actionIds ?? [], `memory ViewSpec action id for ${key}`)
    for (let a = 0; a < actionIds.length; a++) {
      const actionId = actionIds[a]!
      if (!record.actionIdSet.has(actionId)) throw new Error(`memory Strategy selected unavailable action: ${key}/${actionId}`)
    }
    routes += routeIds.length
    actions += actionIds.length
    if (source.projection !== undefined && !record.canProject) throw new Error(`memory Strategy selected unavailable projection: ${key}`)
    let projection: MemoryViewSourceSpec['projection']
    if (source.projection !== undefined) {
      const mode = source.projection.mode
      if (mode !== 'eager' && mode !== 'routed') throw new Error(`unsupported memory projection mode: ${String(mode)}`)
      projection = markValidatedFrozenJson({
        mode,
        maxCharacters: Math.min(positiveInteger(source.projection.maxCharacters, `memory projection budget for ${key}`, 10_000_000), budget.maxProjectionCharacters),
      }, 1)
    }
    markValidatedFrozenJson(routeIds, capabilitiesSpan(routeIds.length))
    markValidatedFrozenJson(actionIds, capabilitiesSpan(actionIds.length))
    normalizedSources.push(markValidatedFrozenJson({
      sourceInstanceKey: key,
      required: source.required !== false,
      ...(projection === undefined ? {} : { projection }),
      routeIds,
      actionIds,
    }, 2))
  }
  if (routes > Math.min(strategy.definition.manifest.maxRoutes, budget.maxRoutes)) throw new Error('memory Strategy selected too many Routes')
  if (actions > Math.min(strategy.definition.manifest.maxActions, budget.maxActions)) throw new Error('memory Strategy selected too many ActionOffers')

  let guidance: MemoryViewSpec['guidance']
  if (value.guidance !== undefined) {
    const input = jsonClone(value.guidance, 'Strategy guidance')
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Strategy guidance must be an object')
    const builtGuidance: NonNullable<MemoryViewSpec['guidance']> = {}
    for (const key of ['system', 'routing'] as const) {
      if (input[key] !== undefined) builtGuidance[key] = requiredText(input[key], 'Strategy guidance ' + key, 16_384)
    }
    let span = 1
    if (input.reminders !== undefined) {
      if (input.reminders === null || typeof input.reminders !== 'object' || Array.isArray(input.reminders)) throw new Error('Strategy guidance reminders must be an object')
      const reminders: NonNullable<NonNullable<MemoryViewSpec['guidance']>['reminders']> = {}
      for (const key of ['read', 'write', 'both'] as const) {
        if (input.reminders[key] !== undefined) reminders[key] = requiredText(input.reminders[key], 'Strategy reminder ' + key, 16_384)
      }
      builtGuidance.reminders = markValidatedFrozenJson(reminders, 1)
      span = 2
    }
    guidance = markValidatedFrozenJson(builtGuidance, span)
  }
  const diagnostics = value.diagnostics === undefined ? undefined : normalizeSpecDiagnostics(value.diagnostics)
  Object.freeze(normalizedSources)
  return Object.freeze({
    strategyTypeId: value.strategyTypeId,
    sources: normalizedSources,
    explanation: requiredText(value.explanation, 'memory ViewSpec explanation', 4_000),
    ...(guidance === undefined ? {} : { guidance }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  })
}

const MAX_SPEC_DIAGNOSTICS = 32

function normalizeSpecDiagnostics(value: unknown): MemoryCompositionDiagnostic[] {
  if (!Array.isArray(value)) throw new Error('memory ViewSpec diagnostics must be an array')
  if (value.length > MAX_SPEC_DIAGNOSTICS) throw new Error(`memory ViewSpec diagnostics must be at most ${MAX_SPEC_DIAGNOSTICS} entries`)
  const out = value.map(diagnostic => {
    const input = jsonClone(diagnostic, 'memory ViewSpec diagnostic')
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('memory ViewSpec diagnostic must be an object')
    const entry = input as Record<string, unknown>
    const contributionInstanceKey = entry.contributionInstanceKey === undefined ? undefined : requiredText(entry.contributionInstanceKey, 'memory ViewSpec diagnostic contributionInstanceKey', 300)
    return markValidatedFrozenJson({
      code: id(entry.code, 'memory ViewSpec diagnostic code'),
      message: requiredText(entry.message, 'memory ViewSpec diagnostic message', 1_000),
      ...(contributionInstanceKey === undefined ? {} : { contributionInstanceKey }),
    }, 1)
  })
  return markValidatedFrozenJson(out, out.length === 0 ? 0 : 2)
}

function normalizeContribution(source: RuntimeSource, spec: MemoryViewSourceSpec, facts: MemorySourceFacts, value: MemoryViewContribution): MemoryViewContribution {
  const fragments = value.fragments.map((fragment, index) => {
    if (fragment.sourceInstanceKey !== source.installed.instanceKey) throw new Error(`memory View fragment Source mismatch: ${fragment.sourceInstanceKey}`)
    if (spec.projection === undefined) throw new Error(`memory Source returned projection without a Strategy request: ${source.installed.instanceKey}`)
    if (fragment.mode !== spec.projection.mode) throw new Error(`memory View fragment mode mismatch: ${source.installed.instanceKey}`)
    const text = typeof fragment.text === 'string' ? fragment.text : ''
    if (text.length > spec.projection.maxCharacters) throw new Error(`memory View fragment exceeds Source projection budget: ${source.installed.instanceKey}`)
    return jsonClone({
      ...fragment,
      id: requiredText(fragment.id, `memory View fragment id ${index}`, 300),
      text,
      revision: requiredText(fragment.revision, 'memory View fragment revision', 500),
    }, `memory View fragment for ${source.installed.instanceKey}`)
  })
  let readGrant: MemoryReadGrant | undefined
  if (value.readGrant !== undefined) {
    const grant = value.readGrant
    if (grant.sourceInstanceKey !== source.installed.instanceKey) throw new Error(`memory ReadGrant Source mismatch: ${grant.sourceInstanceKey}`)
    if (grant.consistency !== source.installed.definition.manifest.consistency) throw new Error(`memory ReadGrant consistency expands Source manifest: ${source.installed.instanceKey}`)
    readGrant = jsonClone({
      ...grant,
      id: requiredText(grant.id, 'memory ReadGrant id', 300),
      schema: requiredText(grant.schema, 'memory ReadGrant schema', 300),
      revision: requiredText(grant.revision, 'memory ReadGrant revision', 500),
    }, `memory ReadGrant for ${source.installed.instanceKey}`)
  }
  if ((spec.routeIds?.length ?? 0) > 0 && readGrant === undefined) throw new Error(`memory Source did not return a ReadGrant for selected Routes: ${source.installed.instanceKey}`)
  let presentation: MemorySourcePresentation | undefined
  if (value.presentation !== undefined) {
    const label = `memory Source presentation for ${source.installed.instanceKey}`
    const visibleItems = value.presentation.visibleItems
    const totalItems = value.presentation.totalItems
    if (!Number.isSafeInteger(visibleItems) || visibleItems < 0 || visibleItems > 1_000_000_000) {
      throw new Error(`${label} visibleItems must be a non-negative safe integer`)
    }
    if (totalItems !== undefined && (!Number.isSafeInteger(totalItems) || totalItems < visibleItems || totalItems > 1_000_000_000)) {
      throw new Error(`${label} totalItems must be a safe integer no smaller than visibleItems`)
    }
    const sourceItems = value.presentation.items ?? []
    if (!Array.isArray(sourceItems) || sourceItems.length > 24 || sourceItems.length > visibleItems) {
      throw new Error(`${label} items must be a preview of at most 24 visible items`)
    }
    const seen = new Set<string>()
    const items = sourceItems.map((item, index) => {
      const itemId = requiredText(item.id, `${label} item id ${index}`, 300)
      if (seen.has(itemId)) throw new Error(`${label} item id is duplicated: ${itemId}`)
      seen.add(itemId)
      return markValidatedFrozenJson({
        id: itemId,
        title: requiredText(item.title, `${label} item title ${index}`, 160),
        ...(item.excerpt === undefined ? {} : { excerpt: requiredText(item.excerpt, `${label} item excerpt ${index}`, 600) }),
      }, 1)
    })
    if (items.length > 0) markValidatedFrozenJson(items, 2)
    presentation = markValidatedFrozenJson({
      visibleItems,
      ...(totalItems === undefined ? {} : { totalItems }),
      ...(items.length === 0 ? {} : { items }),
    }, items.length === 0 ? 1 : 3)
  }
  if (facts.availability === 'unavailable' && (fragments.length > 0 || readGrant !== undefined || presentation !== undefined)) throw new Error(`unavailable memory Source returned a View contribution: ${source.installed.instanceKey}`)
  Object.freeze(fragments)
  return Object.freeze({ fragments, ...(readGrant === undefined ? {} : { readGrant }), ...(presentation === undefined ? {} : { presentation }) })
}

function routeFor(source: RuntimeSource, routeId: string, grant: MemoryReadGrant, budget: MemoryViewBudget): MemoryViewRoute {
  const manifest = source.routesById.get(routeId)
  if (manifest === undefined) throw new Error(`memory Source Route manifest disappeared: ${source.installed.instanceKey}/${routeId}`)
  const maxResults = Math.min(manifest.maxResults ?? budget.maxEvidenceResults, budget.maxEvidenceResults)
  const maxCharacters = Math.min(manifest.maxCharacters ?? budget.maxEvidenceCharacters, budget.maxEvidenceCharacters)
  const cacheKey = `${grant.id}\u0000${maxResults}\u0000${maxCharacters}`
  const cached = source.routeCache.get(routeId)
  if (cached !== undefined && cached.key === cacheKey) return cached.route

  const schemaSpan = validatedFrozenSpan(manifest.inputSchema) ?? 0
  const route = markValidatedFrozenJson({
    id: `${source.installed.instanceKey}/${routeId}`,
    sourceInstanceKey: source.installed.instanceKey,
    sourceRouteId: routeId,
    description: manifest.description,
    capability: manifest.capability,
    inputSchema: manifest.inputSchema,
    readGrantId: grant.id,
    maxCalls: manifest.maxCalls,
    maxResults,
    maxCharacters,
  }, 1 + schemaSpan)
  source.routeCache.set(routeId, { key: cacheKey, route })
  return route
}

function actionFor(source: RuntimeSource, actionId: string): MemoryActionOffer {
  const offer = source.actionOffersById.get(actionId)
  if (offer === undefined) throw new Error(`memory Source Action manifest disappeared: ${source.installed.instanceKey}/${actionId}`)
  return offer
}

function enumCanonicalSet(candidates: readonly MemoryJsonValue[]): ReadonlySet<string> {
  if (Object.isFrozen(candidates)) {
    const cached = ENUM_CANONICAL_CACHE.get(candidates)
    if (cached !== undefined) return cached
    const built = new Set<string>()
    for (let i = 0; i < candidates.length; i++) built.add(canonicalMemoryJson(candidates[i]))
    ENUM_CANONICAL_CACHE.set(candidates, built)
    return built
  }
  const built = new Set<string>()
  for (let i = 0; i < candidates.length; i++) built.add(canonicalMemoryJson(candidates[i]))
  return built
}

function assertInputSchema(schemaValue: MemoryJsonValue, value: MemoryJsonValue, label: string): void {
  if (typeof schemaValue !== 'object' || schemaValue === null || Array.isArray(schemaValue)) return
  const schema = schemaValue as Record<string, MemoryJsonValue>
  const expected = schema.type
  if (expected === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
    const record = value as Record<string, MemoryJsonValue>
    if (Array.isArray(schema.required)) {
      for (let i = 0; i < schema.required.length; i++) {
        const key = schema.required[i]
        if (typeof key === 'string' && !(key in record)) throw new Error(`${label} is missing required property: ${key}`)
      }
    }
    const properties = typeof schema.properties === 'object' && schema.properties !== null && !Array.isArray(schema.properties)
      ? schema.properties as Record<string, MemoryJsonValue>
      : {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) if (!(key in properties)) throw new Error(`${label} contains unsupported property: ${key}`)
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in record) assertInputSchema(propertySchema, record[key]!, `${label}.${key}`)
    }
  } else if (expected === 'string' && typeof value !== 'string') {
    throw new Error(`${label} must be a string`)
  } else if ((expected === 'number' || expected === 'integer') && (typeof value !== 'number' || !Number.isFinite(value) || (expected === 'integer' && !Number.isInteger(value)))) {
    throw new Error(`${label} must be ${expected}`)
  } else if (expected === 'boolean' && typeof value !== 'boolean') {
    throw new Error(`${label} must be a boolean`)
  } else if (expected === 'array') {
    if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index++) {
        assertInputSchema(schema.items, value[index]!, `${label}[${index}]`)
      }
    }
  }
  if (Array.isArray(schema.enum)) {
    const candidateSet = enumCanonicalSet(schema.enum)
    if (!candidateSet.has(canonicalMemoryJson(value))) {
      throw new Error(`${label} is not an allowed value`)
    }
  }
}

function normalizeEvidence(value: MemoryEvidence, view: ComposableMemoryView, route: MemoryViewRoute, budget: MemoryViewBudget, now: () => Date): MemoryEvidence {
  if (value.viewId !== view.id || value.routeId !== route.id || value.sourceInstanceKey !== route.sourceInstanceKey) {
    throw new Error('memory Evidence is not bound to the requested View Route')
  }
  const resultLimit = Math.min(route.maxResults ?? budget.maxEvidenceResults, budget.maxEvidenceResults)
  const characterLimit = Math.min(route.maxCharacters ?? budget.maxEvidenceCharacters, budget.maxEvidenceCharacters)
  const items: MemoryEvidenceItem[] = []
  let characters = 0
  let truncated = value.truncated || value.items.length > resultLimit
  for (const item of value.items) {
    if (items.length >= resultLimit) break
    if (typeof item.text !== 'string') throw new Error('memory Evidence item text must be a string')
    if (item.score !== undefined && !Number.isFinite(item.score)) throw new Error('memory Evidence score must be finite')
    const text = item.text
    if (characters + text.length > characterLimit) {
      truncated = true
      continue
    }
    items.push(jsonClone({ ...item, id: requiredText(item.id, 'memory Evidence item id', 500), text }, 'memory Evidence item'))
    characters += text.length
  }
  return jsonClone({
    ...value,
    id: requiredText(value.id, 'memory Evidence id', 500),
    observedAt: typeof value.observedAt === 'string' && value.observedAt.trim() !== '' ? value.observedAt : now().toISOString(),
    items,
    truncated,
    ...(value.unavailable === undefined ? {} : { unavailable: requiredText(value.unavailable, 'memory Evidence unavailable reason', 2_000) }),
  }, 'memory Evidence')
}

export class MemoryCompositionGeneration {
  readonly id: string
  readonly report: MemoryCompositionEvaluationReport
  readonly strategy: InstalledMemoryStrategy
  private readonly extensions: readonly InstalledMemoryStrategyExtension[]
  private readonly supportsAnyRole: boolean
  private readonly supportedRoleSet: ReadonlySet<string>
  private readonly sources: ReadonlyMap<string, RuntimeSource>
  private readonly sourceList: readonly RuntimeSource[]
  private readonly permissions = new Map<string, readonly MemoryCapability[]>()
  private readonly now: () => Date
  private routeCalls = new WeakMap<object, Map<string, number>>()
  private strategyTurns = new WeakMap<object, MemoryStrategyTurn>()
  private sourceContexts = new WeakMap<object, Map<string, MemorySourceViewContext>>()
  private readonly sourceTimeoutMs: number
  private disposed = false

  constructor(snapshotValue: MemoryContributionSnapshot, options: CompileMemoryGenerationOptions = {}) {
    const snapshot = captureMemoryContributionSnapshot(snapshotValue)
    if (snapshot.sources.length === 0) throw new Error('memory composition requires at least one Source')
    if (snapshot.strategies.length === 0) throw new Error('memory composition requires a Strategy')
    validateMemoryPluginGraph(snapshot.plugins ?? [], [
      ...(snapshot.sources.length === 0 ? [] : ['source']),
      ...snapshot.sources.map(source => `source.${source.definition.manifest.role}`),
      ...(snapshot.strategies.length === 0 ? [] : ['strategy']),
    ])
    this.strategy = selectStrategy(snapshot.strategies, options)
    const strategyManifest = this.strategy.definition.manifest
    this.supportsAnyRole = strategyManifest.supportedSourceRoles.includes(ANY_MEMORY_SOURCE_ROLE)
    this.supportedRoleSet = new Set(strategyManifest.supportedSourceRoles)
    const extensionSlotSet = new Set(strategyManifest.extensionSlots ?? [])
    this.extensions = (snapshot.strategyExtensions ?? []).filter(extension => extension.definition.manifest.strategyTypeId === strategyManifest.typeId
      || (extension.definition.manifest.strategyTypeId === ANY_MEMORY_STRATEGY && extensionSlotSet.has(extension.definition.manifest.slot)))
    for (const extension of this.extensions) {
      const slot = extension.definition.manifest.slot
      if (!extensionSlotSet.has(slot)) {
        throw new Error(`memory Strategy does not support extension slot: ${slot} (${extension.instanceKey})`)
      }
    }
    const activeExtensionSet = new Set(this.extensions)
    this.now = options.now ?? (() => new Date())
    this.sourceTimeoutMs = positiveInteger(options.sourceTimeoutMs ?? 10_000, 'memory Source timeoutMs', 300_000)
    const configurations = new Map<string, Readonly<Record<string, MemoryJsonValue>>>()
    const created = new Map<string, RuntimeSource>()
    try {
      for (const installed of snapshot.sources) {
        const configuration = jsonClone(options.sourceConfiguration?.(installed, strategyManifest.typeId) ?? {}, 'Source configuration')
        configurations.set(installed.instanceKey, configuration)
        const capabilities = options.sourceCapabilities?.(installed)
        let permissionSet: ReadonlySet<MemoryCapability> | undefined
        if (capabilities !== undefined) {
          const frozenPermissions = markValidatedFrozenJson([...capabilities], capabilitiesSpan(capabilities.length))
          this.permissions.set(installed.instanceKey, frozenPermissions)
          permissionSet = new Set(frozenPermissions)
        }
        const runtime = installed.definition.create({
          sourceInstanceKey: installed.instanceKey,
          provenance: installed.provenance,
          configuration,
        })
        if (typeof runtime !== 'object' || runtime === null || typeof runtime.facts !== 'function' || typeof runtime.project !== 'function') {
          throw new Error(`memory Source factory returned an invalid runtime: ${installed.instanceKey}`)
        }
        const manifest = installed.definition.manifest
        const routesById = new Map<string, MemorySourceRouteManifest>()
        for (const route of manifest.routes ?? []) routesById.set(route.id, route)
        const actionsById = new Map<string, MemorySourceActionManifest>()
        const actionOffersById = new Map<string, MemoryActionOffer>()
        for (const action of manifest.actions ?? []) {
          actionsById.set(action.id, action)
          const schemaSpan = validatedFrozenSpan(action.inputSchema) ?? 0
          actionOffersById.set(action.id, markValidatedFrozenJson({
            id: `${installed.instanceKey}/${action.id}`,
            sourceInstanceKey: installed.instanceKey,
            sourceActionId: action.id,
            description: action.description,
            capability: action.capability,
            inputSchema: action.inputSchema,
            ...(action.authority === undefined ? {} : { authority: action.authority }),
          }, 1 + schemaSpan))
        }
        created.set(installed.instanceKey, {
          installed,
          runtime,
          allowedCapabilities: new Set(manifest.capabilities),
          routesById,
          actionsById,
          actionOffersById,
          routeCache: new Map(),
          permissionSet,
        })
      }
    } catch (error) {
      for (const source of [...created.values()].reverse()) void source.runtime.dispose?.()
      throw error
    }
    this.sources = created
    this.sourceList = [...created.values()]
    const generationInput = {
      contributionRevision: snapshot.revision,
      sourceTimeoutMs: this.sourceTimeoutMs,
      strategy: {
        instanceKey: this.strategy.instanceKey,
        manifest: this.strategy.definition.manifest,
        provenance: this.strategy.provenance,
      },
      ...(this.extensions.length === 0 ? {} : { strategyExtensions: this.extensions.map(extension => ({
        instanceKey: extension.instanceKey, manifest: extension.definition.manifest, provenance: extension.provenance,
      })) }),
      sources: snapshot.sources.map(source => ({
        instanceKey: source.instanceKey,
        manifest: source.definition.manifest,
        provenance: source.provenance,
        effectiveDigest: source.effectiveDigest ?? null,
        configuration: configurations.get(source.instanceKey),
        permissions: this.permissions.get(source.instanceKey) ?? null,
      })),
    }
    this.id = `generation:${digest(generationInput)}`
    this.report = deepFreeze({
      state: 'ready',
      contributionRevision: snapshot.revision,
      generationId: this.id,
      strategyInstanceKey: this.strategy.instanceKey,
      ...(this.extensions.length === 0 ? {} : { strategyExtensionInstanceKeys: this.extensions.map(extension => extension.instanceKey) }),
      sourceInstanceKeys: [...this.sources.keys()],
      diagnostics: [...(options.strategyTypeId === undefined || strategyManifest.typeId === options.strategyTypeId ? [] : [{
        code: 'strategy-fallback', contributionInstanceKey: this.strategy.instanceKey,
        message: `Selected Strategy ${options.strategyTypeId} is unavailable; composing with the only installed Strategy ${strategyManifest.typeId}.`,
      }]), ...(snapshot.strategyExtensions ?? []).filter(extension => !activeExtensionSet.has(extension)).map(extension => ({
        code: 'strategy-extension-inactive', contributionInstanceKey: extension.instanceKey,
        message: extension.definition.manifest.strategyTypeId === ANY_MEMORY_STRATEGY
          ? `Selected Strategy ${strategyManifest.typeId} does not accept the ${extension.definition.manifest.slot} slot.`
          : `Strategy extension targets ${extension.definition.manifest.strategyTypeId}; selected Strategy is ${strategyManifest.typeId}.`,
      }))],
    })
  }

  async compose(requestValue: MemoryViewRequest, signal?: AbortSignal): Promise<ComposableMemoryView> {
    signal?.throwIfAborted()
    const controller = new AbortController()
    setMaxListeners(0, controller.signal)
    const abort = () => controller.abort(signal!.reason)
    signal?.addEventListener('abort', abort, { once: true })
    try { return await this.composeView(requestValue, controller.signal) }
    finally {
      controller.abort()
      signal?.removeEventListener('abort', abort)
    }
  }

  private async sourceFacts(
    source: RuntimeSource,
    request: MemoryViewRequest,
    diagnostics: MemoryCompositionDiagnostic[],
    signal?: AbortSignal,
    failures?: SourceReadFailure[],
  ): Promise<MemorySourceFacts> {
    let value: MemorySourceFacts
    try {
      value = await readSource(source.installed.instanceKey, 'facts', this.sourceTimeoutMs,
        abort => source.runtime.facts(request, abort), signal)
    } catch (error) {
      if (!(error instanceof SourceReadFailure)) throw error
      diagnostics.push(error.diagnostic)
      failures?.push(error)
      return markValidatedFrozenJson({
        sourceInstanceKey: source.installed.instanceKey,
        sourceTypeId: source.installed.definition.manifest.typeId,
        role: source.installed.definition.manifest.role,
        availability: 'unavailable',
        revision: 'unavailable',
        capabilities: markValidatedFrozenJson([], 0),
        routeIds: markValidatedFrozenJson([], 0),
        actionIds: markValidatedFrozenJson([], 0),
      }, 1)
    }
    return normalizeFacts(source, value)
  }

  private async composeView(requestValue: MemoryViewRequest, signal: AbortSignal): Promise<ComposableMemoryView> {
    this.assertOpen()
    const request = jsonClone({
      ...requestValue,
      scenario: requiredText(requestValue.scenario, 'memory View scenario', 300),
      budget: normalizeBudget(requestValue.budget),
    }, 'memory View request')
    const diagnostics: MemoryCompositionDiagnostic[] = []
    const failures: SourceReadFailure[] = []

    const availableRecords = await Promise.all(this.sourceList.map(async source => {
      const base = await this.sourceFacts(source, request, diagnostics, signal, failures)
      let capabilities = base.capabilities
      let availability = base.availability
      const permissionSet = source.permissionSet
      if (permissionSet !== undefined) {
        const filtered = capabilities.filter(capability => permissionSet.has(capability))
        capabilities = markValidatedFrozenJson(filtered, capabilitiesSpan(filtered.length))
        if (capabilities.length === 0) availability = 'unavailable'
      }
      let routes: MemorySourceRouteManifest[]
      let actions: MemorySourceActionManifest[]
      let routeIds: string[]
      let actionIds: string[]
      let routeIdSet: ReadonlySet<string>
      let actionIdSet: ReadonlySet<string>
      let canProject = false

      if (availability === 'unavailable') {
        routes = markValidatedFrozenJson([], 0)
        actions = markValidatedFrozenJson([], 0)
        routeIds = markValidatedFrozenJson([], 0)
        actionIds = markValidatedFrozenJson([], 0)
        routeIdSet = new Set()
        actionIdSet = new Set()
      } else {
        const capabilitySet = new Set<MemoryCapability>(capabilities)
        canProject = capabilitySet.has('project')
        const rawRouteSet = new Set<string>(base.routeIds)
        const rawActionSet = new Set<string>(base.actionIds)
        const manifest = source.installed.definition.manifest
        routes = []
        routeIds = []
        let maxRouteSpan = -1
        for (const route of manifest.routes ?? []) {
          if (rawRouteSet.has(route.id) && capabilitySet.has(route.capability)) {
            routes.push(route)
            routeIds.push(route.id)
            const sp = validatedFrozenSpan(route) ?? 1
            if (sp > maxRouteSpan) maxRouteSpan = sp
          }
        }
        markValidatedFrozenJson(routes, maxRouteSpan < 0 ? 0 : 1 + maxRouteSpan)
        markValidatedFrozenJson(routeIds, capabilitiesSpan(routeIds.length))
        routeIdSet = new Set(routeIds)

        actions = []
        actionIds = []
        let maxActionSpan = -1
        for (const action of manifest.actions ?? []) {
          if (rawActionSet.has(action.id) && capabilitySet.has(action.capability)) {
            actions.push(action)
            actionIds.push(action.id)
            const sp = validatedFrozenSpan(action) ?? 1
            if (sp > maxActionSpan) maxActionSpan = sp
          }
        }
        markValidatedFrozenJson(actions, maxActionSpan < 0 ? 0 : 1 + maxActionSpan)
        markValidatedFrozenJson(actionIds, capabilitiesSpan(actionIds.length))
        actionIdSet = new Set(actionIds)
      }

      const descriptorSpan = 1 + Math.max(
        validatedFrozenSpan(capabilities) ?? 0,
        validatedFrozenSpan(routes) ?? 0,
        validatedFrozenSpan(actions) ?? 0,
        validatedFrozenSpan(routeIds) ?? 0,
        validatedFrozenSpan(actionIds) ?? 0,
        base.hints === undefined ? 0 : (validatedFrozenSpan(base.hints) ?? 0),
      )
      const descriptor: MemoryAvailableSource = markValidatedFrozenJson({
        sourceInstanceKey: base.sourceInstanceKey,
        sourceTypeId: base.sourceTypeId,
        role: base.role,
        availability,
        revision: base.revision,
        capabilities,
        ...(base.hints === undefined ? {} : { hints: base.hints }),
        routes,
        actions,
        routeIds,
        actionIds,
      }, descriptorSpan)

      return [source.installed.instanceKey, { descriptor, routeIdSet, actionIdSet, canProject }] as const
    }))
    signal.throwIfAborted()

    const availableByKey = new Map<string, AvailableSourceRecord>(availableRecords)
    const factsList: MemoryAvailableSource[] = new Array(availableRecords.length)
    for (let i = 0; i < availableRecords.length; i++) factsList[i] = availableRecords[i]![1].descriptor
    Object.freeze(factsList)

    let contributions: readonly MemoryStrategyContribution[] = EMPTY_CONTRIBUTIONS
    let replayedContributions: readonly MemoryStrategyContribution[] = EMPTY_CONTRIBUTIONS
    let contributionCanonicals: string[] | undefined
    if (this.extensions.length > 0) {
      const eligible = this.supportsAnyRole
        ? factsList
        : Object.freeze(factsList.filter(source => this.supportedRoleSet.has(source.role)))
      const firstPass = this.evaluateExtensions(request, eligible)
      const secondPass = this.evaluateExtensions(request, eligible)
      for (let i = 0; i < firstPass.canonicals.length; i++) {
        if (firstPass.canonicals[i] !== secondPass.canonicals[i]) {
          throw new Error(`memory Strategy extensions are not deterministic: ${this.extensions.map(extension => extension.instanceKey).join(', ')}`)
        }
      }
      contributions = firstPass.contributions
      replayedContributions = secondPass.contributions
      contributionCanonicals = firstPass.canonicals
    }

    const proposed = this.strategy.definition.compose(request, factsList, contributions)
    const replayed = this.strategy.definition.compose(request, factsList, replayedContributions)
    if (canonicalMemoryJson(proposed, 'memory ViewSpec') !== canonicalMemoryJson(replayed, 'replayed memory ViewSpec')) {
      throw new Error(`memory Strategy is not deterministic: ${this.strategy.instanceKey}`)
    }
    let spec: MemoryViewSpec
    try {
      spec = normalizeViewSpec(proposed, this.strategy, this.supportsAnyRole, this.supportedRoleSet, availableByKey, request.budget)
    } catch (error) {
      if (diagnostics.length === 0) throw error
      throw new Error(
        `${error instanceof Error ? error.message : 'Memory View rejected'}; ${diagnostics.map(item => item.message).sort().join('; ')}`,
        failures.length === 0 ? undefined : { cause: failures[0] },
      )
    }

    const projection: MemoryViewFragment[] = []
    const grants: MemoryReadGrant[] = []
    const grantIds = new Set<string>()
    const routes: MemoryViewRoute[] = []
    const actions: MemoryActionOffer[] = []
    const sourcePresentations: MemoryViewSourcePresentation[] = []
    let projectionCharacters = 0

    const projected = await Promise.all(spec.sources.map(async sourceSpec => {
      const source = this.sources.get(sourceSpec.sourceInstanceKey)!
      const sourceFacts = availableByKey.get(sourceSpec.sourceInstanceKey)!.descriptor
      let value: MemoryViewContribution
      try {
        value = await readSource(source.installed.instanceKey, 'project', this.sourceTimeoutMs, abort => source.runtime.project({
          scope: request.scope,
          sourceInstanceKey: source.installed.instanceKey,
          expectedRevision: sourceFacts.revision,
          includeProjection: sourceSpec.projection !== undefined,
          mode: sourceSpec.projection?.mode ?? 'routed',
          maxCharacters: sourceSpec.projection?.maxCharacters ?? 1,
        }, abort), signal)
      } catch (error) {
        if (!(error instanceof SourceReadFailure) || sourceSpec.required !== false) throw error
        diagnostics.push(error.diagnostic)
        return null
      }
      return { source, sourceSpec, contribution: normalizeContribution(source, sourceSpec, sourceFacts, value) }
    }))
    signal.throwIfAborted()

    let singleConsistencyMode: 'exact-snapshot' | 'namespace-pinned-live-read' | undefined
    let mixedConsistency = false
    let successfulCount = 0

    for (let i = 0; i < projected.length; i++) {
      const entry = projected[i]
      if (entry === null || entry === undefined) continue
      successfulCount += 1
      const { source, sourceSpec, contribution } = entry
      const mode = source.installed.definition.manifest.consistency
      if (singleConsistencyMode === undefined) singleConsistencyMode = mode
      else if (singleConsistencyMode !== mode) mixedConsistency = true

      for (let f = 0; f < contribution.fragments.length; f++) {
        const fragment = contribution.fragments[f]!
        projectionCharacters += fragment.text.length
        if (projectionCharacters > request.budget.maxProjectionCharacters) throw new Error('memory View projection exceeds the root-turn budget')
        projection.push(fragment)
      }
      if (contribution.readGrant !== undefined) {
        const grant = contribution.readGrant
        if (grantIds.has(grant.id)) throw new Error(`memory ReadGrant id is duplicated: ${grant.id}`)
        grantIds.add(grant.id)
        grants.push(grant)
        const specRoutes = sourceSpec.routeIds
        if (specRoutes !== undefined) {
          for (let r = 0; r < specRoutes.length; r++) {
            routes.push(routeFor(source, specRoutes[r]!, grant, request.budget))
          }
        }
      }
      if (contribution.presentation !== undefined) {
        const presSpan = validatedFrozenSpan(contribution.presentation) ?? 1
        sourcePresentations.push(markValidatedFrozenJson({
          sourceInstanceKey: source.installed.instanceKey,
          mode: sourceSpec.projection?.mode ?? 'routed',
          ...contribution.presentation,
        }, presSpan))
      }
      const specActions = sourceSpec.actionIds
      if (specActions !== undefined) {
        for (let a = 0; a < specActions.length; a++) {
          actions.push(actionFor(source, specActions[a]!))
        }
      }
    }

    const sourceRevisions: Record<string, string> = {}
    for (let i = 0; i < availableRecords.length; i++) {
      const [key, record] = availableRecords[i]!
      sourceRevisions[key] = record.descriptor.revision
    }
    markValidatedFrozenJson(sourceRevisions, availableRecords.length === 0 ? 0 : 1)

    const consistency = markValidatedFrozenJson({
      mode: successfulCount === 1 || (!mixedConsistency && singleConsistencyMode !== undefined)
        ? singleConsistencyMode!
        : 'mixed' as const,
      sourceRevisions,
    }, 2)

    Object.freeze(projection)
    Object.freeze(grants)
    Object.freeze(routes)
    Object.freeze(actions)
    if (sourcePresentations.length > 0) Object.freeze(sourcePresentations)

    let strategyExtensions: ComposableMemoryView['strategyExtensions']
    if (contributions.length > 0 && contributionCanonicals !== undefined) {
      const extEntries = contributions.map((item, idx) => markValidatedFrozenJson({
        instanceKey: item.instanceKey,
        typeId: item.typeId,
        slot: item.slot,
        digest: sha256Hex(contributionCanonicals[idx]!),
      }, 1))
      strategyExtensions = markValidatedFrozenJson(extEntries, 2)
    }

    const specDiagnostics = spec.diagnostics
    let sortedDiagnostics: MemoryCompositionDiagnostic[] | undefined
    if (diagnostics.length > 0 || (specDiagnostics !== undefined && specDiagnostics.length > 0)) {
      const combined = [
        ...diagnostics.map(item => validatedFrozenSpan(item) !== undefined ? item : markValidatedFrozenJson({ ...item }, 1)),
        ...(specDiagnostics ?? []),
      ]
      combined.sort((a, b) => (a.contributionInstanceKey ?? '').localeCompare(b.contributionInstanceKey ?? '') || a.code.localeCompare(b.code))
      sortedDiagnostics = markValidatedFrozenJson(combined, 2)
    }

    const body = {
      runtimeGeneration: this.id,
      strategyInstanceKey: this.strategy.instanceKey,
      strategyTypeId: this.strategy.definition.manifest.typeId,
      ...(strategyExtensions === undefined ? {} : { strategyExtensions }),
      scope: request.scope,
      projection,
      ...(sourcePresentations.length === 0 ? {} : { sourcePresentations }),
      routes,
      readGrants: grants,
      actionOffers: actions,
      consistency,
      explanation: spec.explanation,
      ...(spec.guidance === undefined ? {} : { guidance: spec.guidance }),
      ...(sortedDiagnostics === undefined ? {} : { diagnostics: sortedDiagnostics }),
    }
    const viewDigest = digest(body)
    const view: ComposableMemoryView = Object.freeze({
      id: `view:${viewDigest}`,
      digest: viewDigest,
      createdAt: this.now().toISOString(),
      ...body,
    })
    VIEW_LOOKUP_INDEX.set(view, buildViewLookupIndex(routes, grants, actions))
    return view
  }

  private evaluateExtensions(
    request: MemoryViewRequest,
    eligible: readonly MemoryAvailableSource[],
  ): { contributions: readonly MemoryStrategyContribution[]; canonicals: string[] } {
    const contributions: MemoryStrategyContribution[] = new Array(this.extensions.length)
    const canonicals: string[] = new Array(this.extensions.length)
    for (let i = 0; i < this.extensions.length; i++) {
      const extension = this.extensions[i]!
      const label = `memory Strategy extension ${extension.instanceKey}`
      const value = jsonClone(extension.definition.contribute(request, eligible), label)
      const canonical = canonicalMemoryJson(value, label)
      if (canonical.length > 64_000) throw new Error(`${label} exceeds 64000 characters`)
      canonicals[i] = canonical
      contributions[i] = Object.freeze({
        instanceKey: extension.instanceKey,
        typeId: extension.definition.manifest.typeId,
        slot: extension.definition.manifest.slot,
        value,
      })
    }
    return { contributions: Object.freeze(contributions), canonicals }
  }

  sourceInstances(): ReadonlyArray<{ sourceInstanceKey: string; sourceTypeId: string }> {
    this.assertOpen()
    return this.sourceList.map(source => ({ sourceInstanceKey: source.installed.instanceKey, sourceTypeId: source.installed.definition.manifest.typeId }))
  }

  async managementRevision(sourceInstanceKey: string, scope: MemoryViewRequest['scope'], signal?: AbortSignal): Promise<string> {
    this.assertOpen()
    const source = this.sources.get(instanceKey(sourceInstanceKey, 'source'))
    if (source?.runtime.manage === undefined) throw new Error('Source does not expose management: ' + sourceInstanceKey)
    const diagnostics: MemoryCompositionDiagnostic[] = []
    const failures: SourceReadFailure[] = []
    const facts = await this.sourceFacts(source, jsonClone({ scope, scenario: 'management.revision', budget: DEFAULT_MEMORY_VIEW_BUDGET }, 'management revision request'), diagnostics, signal, failures)
    if (facts.availability === 'unavailable') throw unavailableManagementError('Source is unavailable in the requested management scope', sourceInstanceKey, scope, facts, diagnostics, failures[0])
    return facts.revision
  }

  async managementCatalog(scope: MemoryViewRequest['scope']): Promise<MemorySourceManagementCatalog> {
    this.assertOpen()
    const request = jsonClone({
      scope,
      scenario: 'management.catalog',
      budget: DEFAULT_MEMORY_VIEW_BUDGET,
    }, 'memory management catalog request')
    const diagnostics: MemoryCompositionDiagnostic[] = []
    const sources = await Promise.all(this.sourceList.map(async source => {
      const descriptor = source.installed.definition.manifest.management
      if (descriptor === undefined) return null
      const facts = await this.sourceFacts(source, request, diagnostics)
      return {
        sourceInstanceKey: source.installed.instanceKey,
        sourceTypeId: source.installed.definition.manifest.typeId,
        packageName: source.installed.definition.manifest.packageName,
        role: source.installed.definition.manifest.role,
        availability: facts.availability,
        revision: facts.revision,
        capabilities: facts.capabilities,
        management: descriptor,
        ...(facts.hints === undefined ? {} : { hints: facts.hints }),
      }
    }))
    return jsonClone({ generationId: this.id, sources: sources.filter(source => source !== null),
      ...(diagnostics.length === 0 ? {} : { diagnostics: diagnostics.sort((a, b) => (a.contributionInstanceKey ?? '').localeCompare(b.contributionInstanceKey ?? '')) }),
    }, 'memory Source management catalog')
  }

  async executeManagement(requestValue: MemorySourceManagementRequest): Promise<MemorySourceManagementResult> {
    this.assertOpen()
    const sourceInstanceKey = instanceKey(requestValue.sourceInstanceKey, 'source')
    const operation = id(requestValue.operation, 'memory Source management operation')
    if (requestValue.mode !== 'read' && requestValue.mode !== 'mutate') throw new Error(`unsupported memory Source management mode: ${String(requestValue.mode)}`)
    if (requestValue.mode === 'mutate') {
      if (requestValue.confirmed !== true) throw new Error('memory Source management mutation requires explicit confirmation')
      requiredText(requestValue.expectedRevision, 'memory Source management expectedRevision', 500)
    }
    const source = this.sources.get(sourceInstanceKey)
    if (source?.runtime.manage === undefined || source.installed.definition.manifest.management === undefined) {
      throw new Error(`memory Source does not expose management operations: ${sourceInstanceKey}`)
    }
    const diagnostics: MemoryCompositionDiagnostic[] = []
    const failures: SourceReadFailure[] = []
    const facts = await this.sourceFacts(source, jsonClone({
      scope: requestValue.scope,
      scenario: `management.${requestValue.mode}`,
      budget: DEFAULT_MEMORY_VIEW_BUDGET,
    }, 'memory Source management facts request'), diagnostics, requestValue.signal, failures)
    if (facts.availability === 'unavailable') {
      throw unavailableManagementError('memory Source is unavailable in the requested management scope', sourceInstanceKey, requestValue.scope, facts, diagnostics, failures[0])
    }
    if (requestValue.mode === 'mutate' && requestValue.expectedRevision !== facts.revision) {
      throw new Error(`memory Source management revision conflict: expected ${requestValue.expectedRevision}, current ${facts.revision}`)
    }
    const request: MemorySourceManagementRequest = {
      scope: jsonClone(requestValue.scope, 'memory Source management scope'),
      sourceInstanceKey,
      mode: requestValue.mode,
      operation,
      input: jsonClone(requestValue.input, 'memory Source management input'),
      ...(requestValue.expectedRevision === undefined ? {} : { expectedRevision: requiredText(requestValue.expectedRevision, 'memory Source management expectedRevision', 500) }),
      confirmed: requestValue.confirmed === true,
      ...(requestValue.signal === undefined ? {} : { signal: requestValue.signal }),
    }
    const result = await source.runtime.manage(request)
    return jsonClone({
      revision: requiredText(result.revision, 'memory Source management result revision', 500),
      value: result.value,
    }, 'memory Source management result')
  }

  async executeRoute(view: ComposableMemoryView, routeId: string, input: MemoryJsonValue, signal?: AbortSignal, budget: MemoryViewBudget = DEFAULT_MEMORY_VIEW_BUDGET, execution: object = view): Promise<MemoryEvidence> {
    this.assertOpen()
    if (view.runtimeGeneration !== this.id) throw new Error('memory View belongs to a different runtime generation')
    const index = getViewLookupIndex(view)
    const route = index.routesById.get(routeId)
    if (route === undefined) throw new Error(`memory View Route is unavailable: ${routeId}`)
    const grant = index.grantsByKey.get(`${route.sourceInstanceKey}\u0000${route.readGrantId}`)
    if (grant === undefined) throw new Error(`memory View Route has no valid ReadGrant: ${routeId}`)
    assertInputSchema(route.inputSchema, input, 'memory Route input')
    const executionBudget = normalizeBudget(budget)
    const maxCharacters = Math.min(route.maxCharacters ?? executionBudget.maxEvidenceCharacters, executionBudget.maxEvidenceCharacters)
    const maxResults = Math.min(route.maxResults ?? executionBudget.maxEvidenceResults, executionBudget.maxEvidenceResults)
    const boundedRoute = maxCharacters === route.maxCharacters && maxResults === route.maxResults && Object.isFrozen(route)
      ? route
      : Object.freeze({ ...route, maxCharacters, maxResults })
    signal?.throwIfAborted()
    const source = this.sources.get(route.sourceInstanceKey)
    if (source?.runtime.query === undefined) throw new Error(`memory Source cannot execute Route: ${route.sourceInstanceKey}`)
    let active = true
    const read: MemoryStrategyRead = async (selectedInput, limits = {}) => {
      if (!active) throw new Error('memory Strategy read continuation is no longer active')
      this.assertOpen()
      signal?.throwIfAborted()
      assertInputSchema(route.inputSchema, selectedInput, 'memory Route input')
      const effResults = Math.min(maxResults, limits.maxResults === undefined ? maxResults : positiveInteger(limits.maxResults, 'Strategy maxResults', 10_000))
      const effCharacters = Math.min(maxCharacters, limits.maxCharacters === undefined ? maxCharacters : positiveInteger(limits.maxCharacters, 'Strategy maxCharacters', 10_000_000))
      const selectedRoute = effResults === boundedRoute.maxResults && effCharacters === boundedRoute.maxCharacters
        ? boundedRoute
        : Object.freeze({ ...boundedRoute, maxResults: effResults, maxCharacters: effCharacters })
      let ledger = this.routeCalls.get(execution)
      if (ledger === undefined) { ledger = new Map(); this.routeCalls.set(execution, ledger) }
      const counter = `${view.id}\u0000${route.id}`
      const calls = ledger.get(counter) ?? 0
      if (calls >= route.maxCalls) throw new Error(`memory View Route call budget is exhausted: ${route.id}`)
      ledger.set(counter, calls + 1)
      const value = await source.runtime.query!({
        view: this.sourceView(view, route.sourceInstanceKey, execution), route: selectedRoute, grant,
        input: jsonClone(selectedInput, 'memory Route input'), ...(signal === undefined ? {} : { signal }),
      })
      return normalizeEvidence(value, view, selectedRoute, executionBudget, this.now)
    }
    try {
      let policy = this.strategyTurns.get(execution)
      if (policy === undefined && this.strategy.definition.createTurn !== undefined) {
        policy = this.strategy.definition.createTurn(view)
        if (typeof policy?.query !== 'function') throw new Error('memory Strategy returned an invalid turn policy')
        this.strategyTurns.set(execution, policy)
      }
      const value = policy === undefined ? await read(input) : await policy.query({
        route: boundedRoute, input: jsonClone(input, 'memory Strategy input'), ...(signal === undefined ? {} : { signal }),
      }, read)
      signal?.throwIfAborted()
      return normalizeEvidence(value, view, boundedRoute, executionBudget, this.now)
    } finally { active = false }
  }

  private sourceView(view: ComposableMemoryView, sourceInstanceKey: string, execution: object): MemorySourceViewContext {
    let contexts = this.sourceContexts.get(execution)
    if (contexts === undefined) { contexts = new Map(); this.sourceContexts.set(execution, contexts) }
    const key = `${view.id}\u0000${sourceInstanceKey}`
    let context = contexts.get(key)
    if (context === undefined) {
      context = Object.freeze({ id: view.id, scope: deepFreeze(view.scope) })
      contexts.set(key, context)
    }
    return context
  }

  async executeAction(view: ComposableMemoryView, offerId: string, input: MemoryJsonValue, authorize: (offer: MemoryActionOffer) => boolean | Promise<boolean>, signal?: AbortSignal, execution: object = view): Promise<MemoryMutationReceipt> {
    this.assertOpen()
    if (view.runtimeGeneration !== this.id) throw new Error('memory View belongs to a different runtime generation')
    const index = getViewLookupIndex(view)
    const offer = index.offersById.get(offerId)
    if (offer === undefined) throw new Error(`memory ActionOffer is unavailable: ${offerId}`)
    assertInputSchema(offer.inputSchema, input, 'memory Action input')
    if (!await authorize(offer)) throw new Error(`memory ActionOffer is not currently authorized: ${offer.id}`)
    const source = this.sources.get(offer.sourceInstanceKey)
    if (source?.runtime.mutate === undefined) throw new Error(`memory Source cannot execute ActionOffer: ${offer.sourceInstanceKey}`)
    signal?.throwIfAborted()
    const grant = index.firstGrantBySource.get(offer.sourceInstanceKey)
    const receipt = await source.runtime.mutate({
      view: this.sourceView(view, offer.sourceInstanceKey, execution), offer,
      ...(grant === undefined ? {} : { grant }),
      input: jsonClone(input, 'memory Action input'), ...(signal === undefined ? {} : { signal }),
    })
    if (receipt.viewId !== view.id || receipt.offerId !== offer.id || receipt.sourceInstanceKey !== offer.sourceInstanceKey) {
      throw new Error('memory mutation Receipt is not bound to the requested ActionOffer')
    }
    if (!['succeeded', 'partial', 'failed', 'cancelled'].includes(receipt.status)) throw new Error('memory mutation Receipt has an invalid status')
    if (!['accepted', 'candidate', 'committed', 'partial', 'failed', 'unknown'].includes(receipt.completion)) throw new Error('memory mutation Receipt has an invalid completion')
    if (receipt.completion === 'committed') {
      if (receipt.status !== 'succeeded' || typeof receipt.committedAt !== 'string' || !Number.isFinite(Date.parse(receipt.committedAt))) throw new Error('committed memory Receipt requires successful status and an explicit commit timestamp')
    } else if (receipt.committedAt !== undefined) throw new Error('uncommitted memory Receipt cannot claim a commit timestamp')
    if (receipt.completion === 'failed' && receipt.status === 'succeeded') throw new Error('failed memory completion cannot have successful status')
    return jsonClone({
      ...receipt,
      id: requiredText(receipt.id, 'memory mutation Receipt id', 500),
    }, 'memory mutation Receipt')
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.routeCalls = new WeakMap()
    this.strategyTurns = new WeakMap()
    this.sourceContexts = new WeakMap()
    const failures: unknown[] = []
    for (let i = this.sourceList.length - 1; i >= 0; i--) {
      try {
        await this.sourceList[i]!.runtime.dispose?.()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, `memory generation disposal failed: ${this.id}`)
  }

  sourceRuntime<T extends MemorySourceRuntime = MemorySourceRuntime>(sourceInstanceKey: string): T | undefined {
    return this.sources.get(sourceInstanceKey)?.runtime as T | undefined
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error(`memory runtime generation is disposed: ${this.id}`)
  }
}

export interface MemoryCompositionEvaluationInput {
  contributions: MemoryContributionSnapshot
  request?: MemoryViewRequest
  strategyInstanceKey?: string
  strategyTypeId?: string
}

export interface MemoryCompositionEvaluationResult {
  report: MemoryCompositionEvaluationReport
  generation?: MemoryCompositionGeneration
  view?: ComposableMemoryView
}

export function validateMemoryGraphComposition(
  snapshotValue: MemoryContributionSnapshot,
  options: CompileMemoryGenerationOptions = {},
): void {
  const snapshot = captureMemoryContributionSnapshot(snapshotValue)
  positiveInteger(options.sourceTimeoutMs ?? 10_000, 'memory Source timeoutMs', 300_000)
  const strategy = snapshot.sources.length === 0 || snapshot.strategies.length === 0
    ? undefined : selectStrategy(snapshot.strategies, options)
  for (const installed of snapshot.sources) {
    jsonClone(options.sourceConfiguration?.(installed, strategy?.definition.manifest.typeId) ?? {}, 'Source configuration')
    options.sourceCapabilities?.(installed)
  }
  if (strategy === undefined) return
  validateMemoryPluginGraph(snapshot.plugins ?? [], [
    'source',
    ...snapshot.sources.map(source => `source.${source.definition.manifest.role}`),
    'strategy',
  ])
  const strategyManifest = strategy.definition.manifest
  const slotSet = new Set(strategyManifest.extensionSlots ?? [])
  const extensions = (snapshot.strategyExtensions ?? []).filter(extension => extension.definition.manifest.strategyTypeId === strategyManifest.typeId
    || (extension.definition.manifest.strategyTypeId === ANY_MEMORY_STRATEGY && slotSet.has(extension.definition.manifest.slot)))
  for (const extension of extensions) {
    const slot = extension.definition.manifest.slot
    if (!slotSet.has(slot)) {
      throw new Error(`memory Strategy does not support extension slot: ${slot} (${extension.instanceKey})`)
    }
  }
}

export async function evaluateMemoryComposition(input: MemoryCompositionEvaluationInput): Promise<MemoryCompositionEvaluationResult> {
  let snapshot: MemoryContributionSnapshot
  try {
    snapshot = captureMemoryContributionSnapshot(input.contributions)
  } catch (error) {
    return { report: rejectedReport(input.contributions.revision, error) }
  }
  if (snapshot.sources.length === 0 || snapshot.strategies.length === 0) {
    const diagnostics: MemoryCompositionDiagnostic[] = []
    if (snapshot.sources.length === 0) diagnostics.push({ code: 'missing-source', message: 'No Memory Source contribution is installed.' })
    if (snapshot.strategies.length === 0) diagnostics.push({ code: 'missing-strategy', message: 'No Memory Strategy contribution is installed.' })
    return {
      report: deepFreeze({
        state: 'incomplete',
        contributionRevision: snapshot.revision,
        sourceInstanceKeys: snapshot.sources.map(source => source.instanceKey),
        diagnostics,
      }),
    }
  }
  let generation: MemoryCompositionGeneration | undefined
  try {
    generation = new MemoryCompositionGeneration(snapshot, {
      ...(input.strategyInstanceKey === undefined ? {} : { strategyInstanceKey: input.strategyInstanceKey }),
      ...(input.strategyTypeId === undefined ? {} : { strategyTypeId: input.strategyTypeId }),
    })
    if (input.request === undefined) return { report: generation.report, generation }
    const view = await generation.compose(input.request)
    return { report: generation.report, generation, view }
  } catch (error) {
    await generation?.dispose().catch(() => {})
    return { report: rejectedReport(snapshot.revision, error, snapshot.sources.map(source => source.instanceKey)) }
  }
}

function rejectedReport(revision: number, error: unknown, sources: string[] = []): MemoryCompositionEvaluationReport {
  return deepFreeze({
    state: 'rejected',
    contributionRevision: Number.isInteger(revision) && revision >= 0 ? revision : 0,
    sourceInstanceKeys: sources,
    diagnostics: [{ code: 'composition-rejected', message: error instanceof Error ? error.message : String(error) }],
  })
}
