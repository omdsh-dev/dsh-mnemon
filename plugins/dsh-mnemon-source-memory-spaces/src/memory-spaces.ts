import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { withMemoryStorageLock } from 'dsh-mnemon/extension-sdk'
import type { MnemonRunner, MnemonTextCommand } from './runner.ts'
import {
  EMPTY_MEMORY_PROVIDER_CATALOG,
  type MemoryProviderCatalog,
} from './providers/catalog.ts'
import type {
  CreateMemorySpaceRequest,
  MemorySpace,
  MemorySpaceProvider,
  MemoryPlacementCandidate,
  MemoryPlacementDecision,
  MemoryProviderServiceCatalog,
  MemoryProviderServiceView,
  MemoryProviderConfigField,
  MemoryProviderConnection,
  MemoryProviderId,
  MemorySpaceMetadataUpdate,
  OpenVikingSpaceConnection,
  UpdateMemorySpaceRequest,
} from './contracts.ts'
import type { ProviderMemorySpace } from './providers/adapter.ts'
import {
  isNativeProvider, MEMORY_PROVIDER_REGISTRY_FILE, MEMORY_SPACE_DATABASE_FILE, MEMORY_SPACE_DESCRIPTION_MAX_LENGTH, MEMORY_SPACE_ID_PATTERN, MEMORY_SPACE_NAME_MAX_LENGTH,
  MEMORY_SPACE_REGISTRY_FILE, MEMORY_SPACE_SYNC_BASE_FILE, MEMORY_SPACES_DIRECTORY, MNEMON_ACTIVE_STORE_FILE, NATIVE_PROVIDER_ID,
} from './contracts.ts'

const NATIVE_REGISTRY_VERSION = 1
const PROVIDER_REGISTRY_VERSION = 4
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,127}$/u
const DISCONNECTS_VERSION = 1
const MAX_DISCONNECTED = 1_000
const IDENTITY_INPUTS: ReadonlySet<MemoryProviderConfigField['input']> = new Set(['text', 'url', 'path'])

function storedProviderId(value: unknown): value is MemoryProviderId {
  return typeof value === 'string' && PROVIDER_ID_PATTERN.test(value)
}

interface DisconnectedNamespace {
  externalId?: string
  connection?: MemoryProviderConnection
}

interface DisconnectsFile {
  version: typeof DISCONNECTS_VERSION
  providers: Partial<Record<MemoryProviderId, DisconnectedNamespace[]>>
}

function storedDisconnects(value: unknown): DisconnectedNamespace[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): DisconnectedNamespace[] => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const fields = item as Record<string, unknown>
    const externalId = typeof fields.externalId === 'string' && fields.externalId.trim() !== '' && fields.externalId.trim().length <= 2000 ? fields.externalId.trim() : undefined
    const connection = storedProviderConnection(fields.connection)
    const entry = { ...(externalId === undefined ? {} : { externalId }), ...(Object.keys(connection).length === 0 ? {} : { connection }) }
    return Object.keys(entry).length === 0 ? [] : [entry]
  }).slice(-MAX_DISCONNECTED)
}

interface ReportedNamespace {
  candidate: ProviderMemorySpace
  externalId: string
  connection: MemoryProviderConnection
  identity?: Record<string, string>
  whole?: string
  distinct: boolean
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, unknown>
    return `{${Object.keys(fields).filter(key => fields[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(fields[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function storedProviderConnection(value: unknown): MemoryProviderConnection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string | number | boolean] => {
      const [key, item] = entry
      return /^[a-z][a-zA-Z0-9_-]{0,127}$/u.test(key)
        && (typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item) || typeof item === 'string' && item.length <= 8_000)
    }))
}

interface StoredOpenVikingConnection {
  endpoint: string
  targetUri: string
  apiKey: string
  account: string
  user: string
  actorPeerId: string
}

interface StoredMemorySpace extends Omit<MemorySpace, 'dbPath' | 'provider'> {
  providerId: MemoryProviderId
  externalId?: string
  metadataSource?: 'provider' | 'manual' | 'ai'
  connection?: MemoryProviderConnection
  openViking?: StoredOpenVikingConnection
}

interface StoredNativeMemorySpace extends Omit<StoredMemorySpace, 'providerId' | 'connection' | 'openViking'> {}

interface NativeRegistryFile {
  version: 1
  bodies: StoredNativeMemorySpace[]
}

interface LegacyProviderRegistryFile {
  version: 2
  bodies: StoredMemorySpace[]
}

interface LegacyProviderRegistryFileOnDisk {
  version: 1 | 2
  bodies: StoredMemorySpace[]
}

interface ProviderRegistryFile {
  version: 4
  services: Partial<Record<MemoryProviderId, MemoryProviderConnection>>
  enabled?: Partial<Record<MemoryProviderId, boolean>>
  bodies: StoredMemorySpace[]
}

interface LegacyProviderRegistryFileV3 {
  version: 3
  services: Partial<Record<MemoryProviderId, MemoryProviderConnection>>
  enabled?: Partial<Record<MemoryProviderId, boolean>>
  bodies: StoredMemorySpace[]
}

function requiredText(value: string, label: string, max: number): string {
  const normalized = value.trim()
  if (normalized === '') throw new Error(`${label} is required`)
  if (normalized.length > max) throw new Error(`${label} is too long (max ${max} characters)`)
  return normalized
}

function optionalText(value: string | undefined, label: string, max: number): string {
  const normalized = value?.trim() ?? ''
  if (normalized.length > max) throw new Error(`${label} is too long (max ${max} characters)`)
  return normalized
}

const PROVIDER_METADATA_KEYS = [
  'name', 'title', 'displayName', 'workspace', 'bankId', 'project', 'containerTag',
  'userId', 'user', 'workingDirectory', 'targetUri',
] as const

function compactProviderMetadataValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  if (normalized === '' || normalized === '*') return undefined
  const pathTail = normalized.split(/[/:\\]+/u).filter(Boolean).at(-1)
  return (pathTail ?? normalized).trim() || undefined
}

function providerProjectionMetadata(
  descriptor: ReturnType<MemoryProviderCatalog['descriptor']>,
  externalId: string,
  candidate: ProviderMemorySpace,
): { name: string; description: string } {
  const mappedName = String(candidate.name ?? '').trim()
  let resolvedName = mappedName
  if (resolvedName === '') {
    let nearestName: string | undefined
    for (const key of PROVIDER_METADATA_KEYS) {
      nearestName = compactProviderMetadataValue(candidate.connection[key])
      if (nearestName !== undefined) break
    }
    if (nearestName !== undefined) {
      resolvedName = nearestName
    } else {
      const fallbackId = compactProviderMetadataValue(externalId) ?? externalId
      resolvedName = `${descriptor.label} ${fallbackId}`
    }
  }
  const name = resolvedName.slice(0, MEMORY_SPACE_NAME_MAX_LENGTH)
  const mappedDescription = String(candidate.description ?? '').trim()
  const description = (mappedDescription || `${descriptor.label} memory namespace mapped from ${externalId}.`).slice(0, MEMORY_SPACE_DESCRIPTION_MAX_LENGTH)
  return {
    name: requiredText(name, 'name', MEMORY_SPACE_NAME_MAX_LENGTH),
    description: optionalText(description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH),
  }
}

function providerDisplayLocation(
  descriptor: ReturnType<MemoryProviderCatalog['descriptor']>,
  connection: MemoryProviderConnection,
): string {
  const populated = (field: (typeof descriptor.fields)[number]): boolean =>
    field.input !== 'secret' && String(connection[field.key] ?? '').trim() !== ''
  const field = descriptor.fields.find(candidate => candidate.role === 'global-location' && populated(candidate))
    ?? descriptor.fields.find(candidate => (candidate.input === 'url' || candidate.input === 'path') && populated(candidate))
    ?? descriptor.fields.find(populated)
  return field === undefined ? '' : String(connection[field.key])
}

function legacyOpenVikingConnection(connection: StoredOpenVikingConnection | OpenVikingSpaceConnection): MemoryProviderConnection {
  return Object.fromEntries(Object.entries(connection).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function normalizePlacementDecision(value: unknown, providerId: MemoryProviderId, providerCatalog: MemoryProviderCatalog = EMPTY_MEMORY_PROVIDER_CATALOG): MemoryPlacementDecision | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const placement = value as Partial<MemoryPlacementDecision>
  if (placement.mode !== 'automatic' || placement.providerId !== providerId) return undefined
  if (placement.decidedBy !== 'rules' && placement.decidedBy !== 'llm') return undefined
  if (placement.confidence !== 'high' && placement.confidence !== 'medium' && placement.confidence !== 'low') return undefined
  if (typeof placement.reason !== 'string' || placement.reason.trim() === '' || placement.reason.length > 1000) return undefined
  if (!Array.isArray(placement.candidateProviderIds) || !placement.candidateProviderIds.every(id => providerCatalog.has(id)) || !placement.candidateProviderIds.includes(providerId)) return undefined
  if (!Array.isArray(placement.appliedRules) || !placement.appliedRules.every(rule => typeof rule === 'string' && rule.length <= 500)) return undefined
  if (typeof placement.decidedAt !== 'string' || placement.decidedAt.trim() === '') return undefined
  if (placement.runId !== undefined && typeof placement.runId !== 'string') return undefined
  if (placement.subagentProvider !== undefined && typeof placement.subagentProvider !== 'string') return undefined
  return {
    mode: 'automatic',
    providerId,
    decidedBy: placement.decidedBy,
    reason: placement.reason.trim(),
    confidence: placement.confidence,
    candidateProviderIds: [...new Set(placement.candidateProviderIds)],
    appliedRules: [...placement.appliedRules],
    decidedAt: placement.decidedAt,
    ...(placement.runId === undefined ? {} : { runId: placement.runId }),
    ...(placement.subagentProvider === undefined ? {} : { subagentProvider: placement.subagentProvider }),
  }
}

export function validateMemorySpaceId(value: string): string {
  const normalized = value.trim()
  if (!MEMORY_SPACE_ID_PATTERN.test(normalized)) throw new Error('memoryBodyId must match [a-zA-Z0-9][a-zA-Z0-9_-]*')
  return normalized
}

interface RegistryFileState {
  spaces: StoredMemorySpace[]
  byId?: Map<string, StoredMemorySpace> | undefined
  services: Partial<Record<MemoryProviderId, MemoryProviderConnection>>
  serviceEnabled: Partial<Record<MemoryProviderId, boolean>>
  disconnected: Partial<Record<MemoryProviderId, DisconnectedNamespace[]>>
  diskRevision?: string | undefined
  directoryMtimeMs?: number | undefined
  activeFileMtimeMs?: number | undefined
  pendingStoreDirs?: string[] | undefined
}

function cloneMemorySpaceView(view: MemorySpace): MemorySpace {
  return {
    ...view,
    ...(view.placement === undefined ? {} : {
      placement: {
        ...view.placement,
        candidateProviderIds: [...view.placement.candidateProviderIds],
        appliedRules: [...view.placement.appliedRules],
      },
    }),
    provider: {
      ...view.provider,
      settings: { ...view.provider.settings },
      configuredSecrets: [...view.provider.configuredSecrets],
    },
  }
}

export class MemorySpaceRegistry {
  readonly directory: string
  readonly registryPath: string
  readonly providerRegistryPath: string
  readonly disconnectsPath: string
  private readonly activeStorePath: string
  private refreshing = false
  private refreshPinnedDepth = 0
  private readonly state: RegistryFileState
  private readonly viewCache = new WeakMap<StoredMemorySpace, { serviceRef: MemoryProviderConnection | undefined; view: MemorySpace }>()

  constructor(
    readonly runner: MnemonRunner,
    private readonly persistent = true,
    private readonly now: () => Date = () => new Date(),
    private readonly providerCatalog: MemoryProviderCatalog = EMPTY_MEMORY_PROVIDER_CATALOG,
    sharedState?: RegistryFileState,
  ) {
    this.state = sharedState ?? { spaces: [], services: {}, serviceEnabled: {}, disconnected: {} }
    this.directory = join(runner.effectiveDataDir(), MEMORY_SPACES_DIRECTORY)
    this.activeStorePath = join(runner.effectiveDataDir(), MNEMON_ACTIVE_STORE_FILE)
    this.registryPath = join(this.directory, MEMORY_SPACE_REGISTRY_FILE)
    this.providerRegistryPath = join(runner.effectiveDataDir(), 'state', MEMORY_PROVIDER_REGISTRY_FILE)
    this.disconnectsPath = join(runner.effectiveDataDir(), 'state', 'memory-provider-disconnects.json')
    if (sharedState === undefined) this.reload()
  }

  private get spaces(): StoredMemorySpace[] { return this.state.spaces }
  private set spaces(value: StoredMemorySpace[]) {
    this.state.spaces = value
    this.state.byId = undefined
  }
  private get services(): Partial<Record<MemoryProviderId, MemoryProviderConnection>> { return this.state.services }
  private set services(value: Partial<Record<MemoryProviderId, MemoryProviderConnection>>) { this.state.services = value }
  private get serviceEnabled(): Partial<Record<MemoryProviderId, boolean>> { return this.state.serviceEnabled }
  private set serviceEnabled(value: Partial<Record<MemoryProviderId, boolean>>) { this.state.serviceEnabled = value }
  private get disconnected(): Partial<Record<MemoryProviderId, DisconnectedNamespace[]>> { return this.state.disconnected }
  private set disconnected(value: Partial<Record<MemoryProviderId, DisconnectedNamespace[]>>) { this.state.disconnected = value }

  private invalidateSpacesIndex(): void {
    this.state.byId = undefined
  }

  private spaceMap(): Map<string, StoredMemorySpace> {
    if (this.state.byId !== undefined) return this.state.byId
    const map = new Map<string, StoredMemorySpace>()
    for (const body of this.spaces) {
      if (!map.has(body.id)) map.set(body.id, body)
    }
    this.state.byId = map
    return map
  }

  withPinnedRefresh<T>(callback: () => T): T {
    if (this.refreshPinnedDepth === 0) this.refreshIfChanged()
    this.refreshPinnedDepth += 1
    try {
      return callback()
    } finally {
      this.refreshPinnedDepth -= 1
    }
  }

  withProviderCatalog(providerCatalog: MemoryProviderCatalog): MemorySpaceRegistry {
    return new MemorySpaceRegistry(this.runner, this.persistent, this.now, providerCatalog, this.state)
  }

  private isNative(providerId: MemoryProviderId): boolean {
    return this.providerTypeId(providerId) === NATIVE_PROVIDER_ID
  }

  private providerTypeId(providerId: MemoryProviderId): string {
    const descriptor = this.providerCatalog.descriptor(providerId)
    return descriptor.typeId ?? descriptor.id
  }

  list(): MemorySpace[] {
    this.refreshIfChanged()
    return this.spaces.filter(body => this.providerCatalog.has(body.providerId)).map(body => this.view(body))
  }

  active(): MemorySpace[] {
    return this.list().filter(body => body.active && this.isProviderEnabledCurrent(body.provider.id))
  }

  get(id: string): MemorySpace {
    const normalized = validateMemorySpaceId(id)
    this.refreshIfChanged()
    const body = this.spaceMap().get(normalized)
    if (body === undefined || !this.providerCatalog.has(body.providerId)) throw new Error(`unknown memory space: ${normalized}`)
    return this.view(body)
  }

  providerConnection(id: string, expectedProviderId?: MemoryProviderId): MemoryProviderConnection {
    this.refreshIfChanged()
    const normalized = validateMemorySpaceId(id)
    const body = this.spaceMap().get(normalized)
    if (body === undefined || this.isNative(body.providerId)) throw new Error(`memory space has no external provider connection: ${normalized}`)
    if (expectedProviderId !== undefined && body.providerId !== expectedProviderId) {
      throw new Error(`memory space ${normalized} uses ${body.providerId}, not ${expectedProviderId}`)
    }
    return this.connectionFor(body)
  }

  private connectionFor(body: StoredMemorySpace): MemoryProviderConnection {
    const legacy = this.providerTypeId(body.providerId) === 'openviking' && body.openViking !== undefined
      ? legacyOpenVikingConnection(body.openViking)
      : undefined
    return this.providerCatalog.normalize(body.providerId, {
      ...(this.services[body.providerId] ?? {}),
      ...(legacy ?? {}),
      ...(body.connection ?? {}),
    })
  }

  isProviderConfiguredCurrent(providerId: MemoryProviderId): boolean {
    return this.isNative(providerId) ? this.runner.commandFound : Object.hasOwn(this.services, providerId)
  }

  isProviderEnabledCurrent(providerId: MemoryProviderId): boolean {
    return this.isNative(providerId)
      ? this.runner.commandFound
      : Object.hasOwn(this.services, providerId) && this.serviceEnabled[providerId] === true
  }

  providerServiceConfigured(providerId: MemoryProviderId): boolean {
    this.refreshIfChanged()
    return this.isProviderConfiguredCurrent(providerId)
  }

  providerServiceEnabled(providerId: MemoryProviderId): boolean {
    if (this.isNative(providerId)) return this.runner.commandFound
    this.refreshIfChanged()
    return this.isProviderEnabledCurrent(providerId)
  }

  defaultProviderId(): MemoryProviderId | undefined {
    this.refreshIfChanged()
    const ready = this.providerCatalog.providers.filter(provider => this.isProviderEnabledCurrent(provider.id))
    return (ready.find(provider => this.isNative(provider.id)) ?? ready[0])?.id
  }

  private providerServiceViewUnlocked(providerId: MemoryProviderId, includeSecrets = false): MemoryProviderServiceView {
    const connection = this.services[providerId]
    const publicConnection = this.providerCatalog.publicScoped(providerId, 'service', connection ?? {})
    return {
      providerId,
      enabled: Object.hasOwn(this.services, providerId) && this.serviceEnabled[providerId] === true,
      configured: connection !== undefined,
      ...publicConnection,
      ...(includeSecrets && connection !== undefined
        ? { secretValues: Object.fromEntries(publicConnection.configuredSecrets.map(key => [key, connection[key]!])) }
        : {}),
    }
  }

  providerServices(options: { includeSecrets?: boolean } = {}): MemoryProviderServiceCatalog {
    this.refreshIfChanged()
    const providers = this.providerCatalog.providers.filter(provider => !isNativeProvider(provider))
    const includeSecrets = options.includeSecrets === true
    const items: MemoryProviderServiceView[] = providers.map(provider => this.providerServiceViewUnlocked(provider.id, includeSecrets))
    return { providers: [...providers], items, generatedAt: this.now().toISOString() }
  }

  updateProviderService(providerId: MemoryProviderId, settings: MemoryProviderConnection, clearSecrets: readonly string[] = [], enabled = true): MemoryProviderServiceView {
    this.refreshIfChanged()
    if (this.isNative(providerId)) throw new Error('Mnemon Native service settings are managed by the native configuration')
    const previous = this.services[providerId] ?? {}
    this.services[providerId] = this.providerCatalog.normalizeService(providerId, settings, previous, clearSecrets)
    this.serviceEnabled[providerId] = enabled
    if (!enabled) this.spaces = this.spaces.filter(body => body.providerId !== providerId)
    this.save()
    return this.providerServiceViewUnlocked(providerId)
  }

  resolveProviderService(providerId: MemoryProviderId, settings: MemoryProviderConnection, clearSecrets: readonly string[] = []): MemoryProviderConnection {
    this.refreshIfChanged()
    if (this.isNative(providerId)) throw new Error('Mnemon Native service settings are managed by the native configuration')
    return this.providerCatalog.normalizeService(providerId, settings, this.services[providerId] ?? {}, clearSecrets)
  }

  syncProviderService(providerId: MemoryProviderId, service: MemoryProviderConnection, discovered: readonly ProviderMemorySpace[]): MemoryProviderServiceView {
    this.refreshIfChanged()
    if (this.isNative(providerId)) throw new Error('Mnemon Native Stores are discovered from disk')
    const descriptor = this.providerCatalog.descriptor(providerId)
    let normalizedService = this.providerCatalog.normalizeService(providerId, service)
    const seen = new Set<string>()
    const existingByExternalId = new Map<string | undefined, StoredMemorySpace>()
    const retainedSpaces: StoredMemorySpace[] = []
    const reservedIds = new Set<string>()
    for (const body of this.spaces) {
      if (body.providerId === providerId) {
        if (!existingByExternalId.has(body.externalId)) existingByExternalId.set(body.externalId, body)
      } else {
        retainedSpaces.push(body)
        reservedIds.add(body.id)
      }
    }
    const timestamp = this.now().toISOString()
    const timestampMs = Date.parse(timestamp)
    const projections = discovered.map(candidate => {
      const externalId = requiredText(candidate.externalId, 'provider externalId', 2000)
      if (seen.has(externalId)) throw new Error(`${descriptor.label} returned a duplicate memory namespace: ${externalId}`)
      seen.add(externalId)
      const connection = this.providerCatalog.normalizeMemory(providerId, candidate.connection)
      const previous = existingByExternalId.get(externalId)
      let id = previous?.id ?? validateMemorySpaceId(`${providerId}-${createHash('sha256').update(externalId).digest('hex').slice(0, 24)}`)
      let suffix = 1
      while (reservedIds.has(id)) {
        id = validateMemorySpaceId(`${providerId}-${createHash('sha256').update(`${externalId}:${suffix}`).digest('hex').slice(0, 24)}`)
        suffix += 1
      }
      reservedIds.add(id)
      const metadataSource = previous?.metadataSource ?? (previous === undefined ? 'provider' : 'manual')
      const preserveLocalMetadata = previous !== undefined && metadataSource !== 'provider'
      const metadata = preserveLocalMetadata ? undefined : providerProjectionMetadata(descriptor, externalId, candidate)
      return {
        id,
        externalId,
        name: preserveLocalMetadata ? previous.name : metadata!.name,
        description: preserveLocalMetadata ? previous.description : metadata!.description,
        metadataSource,
        active: previous?.active ?? true,
        providerId,
        connection,
        createdAt: previous?.createdAt ?? timestamp,
        updatedAt: previous === undefined ? timestamp : this.nextTimestamp(previous.updatedAt, timestamp, timestampMs),
      } satisfies StoredMemorySpace
    })
    for (const field of this.providerCatalog.serviceFields(providerId)) {
      if (field.discoveryDefaultFrom === undefined || String(normalizedService[field.key] ?? '').trim() !== '') continue
      const discoveredValue = projections[0]?.connection?.[field.discoveryDefaultFrom]
      if (discoveredValue !== undefined && String(discoveredValue).trim() !== '') {
        normalizedService = this.providerCatalog.normalizeService(providerId, { ...normalizedService, [field.key]: discoveredValue })
      }
    }
    this.services[providerId] = normalizedService
    this.serviceEnabled[providerId] = true
    this.spaces = [...retainedSpaces, ...projections]
    this.save()
    if ((this.disconnected[providerId]?.length ?? 0) > 0) {
      this.forgetDisconnected(providerId, this.reportedNamespaces(providerId, normalizedService, discovered))
    }
    return this.providerServiceViewUnlocked(providerId)
  }

  mountDiscovered(providerId: MemoryProviderId, service: MemoryProviderConnection, discovered: readonly ProviderMemorySpace[]): { added: MemorySpace[]; disconnected: number } {
    this.refreshIfChanged()
    if (this.isNative(providerId)) throw new Error('Mnemon Native Stores are discovered from disk')
    const current = this.services[providerId]
    if (current === undefined || !this.isProviderEnabledCurrent(providerId)
      || canonicalJson(current) !== canonicalJson(this.providerCatalog.normalizeService(providerId, service))) return { added: [], disconnected: 0 }
    const descriptor = this.providerCatalog.descriptor(providerId)
    const held: DisconnectedNamespace[] = this.spaces.filter(body => body.providerId === providerId)
      .map(body => ({ ...(body.externalId === undefined ? {} : { externalId: body.externalId }), ...(body.connection === undefined ? {} : { connection: body.connection }) }))
    const disconnected = this.disconnected[providerId] ?? []
    const reservedIds = new Set(this.spaces.map(body => body.id))
    const timestamp = this.now().toISOString()
    const added: StoredMemorySpace[] = []
    let stillDisconnected = 0
    for (const reported of this.reportedNamespaces(providerId, current, discovered)) {
      if (held.some(body => this.holds(providerId, current, body, reported)) || added.some(body => body.externalId === reported.externalId)) continue
      if (disconnected.some(entry => this.holds(providerId, current, entry, reported))) {
        stillDisconnected += 1
        continue
      }
      const { externalId, connection, candidate } = reported
      let id = validateMemorySpaceId(`${providerId}-${createHash('sha256').update(externalId).digest('hex').slice(0, 24)}`)
      let suffix = 1
      while (reservedIds.has(id)) {
        id = validateMemorySpaceId(`${providerId}-${createHash('sha256').update(`${externalId}:${suffix}`).digest('hex').slice(0, 24)}`)
        suffix += 1
      }
      const metadata = providerProjectionMetadata(descriptor, externalId, candidate)
      added.push({
        id, externalId, name: metadata.name, description: metadata.description, metadataSource: 'provider',
        active: false, providerId, connection, createdAt: timestamp, updatedAt: timestamp,
      })
      reservedIds.add(id)
    }
    if (added.length > 0) {
      this.spaces = [...this.spaces, ...added]
      this.save()
    }
    return { added: added.map(body => this.view(body)), disconnected: stillDisconnected }
  }

  private reportedNamespaces(providerId: MemoryProviderId, service: MemoryProviderConnection, discovered: readonly ProviderMemorySpace[]): ReportedNamespace[] {
    const reported = discovered.flatMap((candidate): ReportedNamespace[] => {
      try {
        const externalId = requiredText(candidate.externalId, 'provider externalId', 2000)
        const connection = this.providerCatalog.normalizeMemory(providerId, candidate.connection)
        this.providerCatalog.normalize(providerId, { ...service, ...connection })
        const identity = this.namespaceIdentity(providerId, connection)
        const whole = identity === undefined ? this.wholeConnection(providerId, service, connection) : undefined
        return [{ candidate, externalId, connection, ...(identity === undefined ? {} : { identity }), ...(whole === undefined ? {} : { whole }), distinct: false }]
      } catch {
        return []
      }
    })
    const signature = (namespace: ReportedNamespace): string | undefined => namespace.identity !== undefined
      ? `identity:${canonicalJson(namespace.identity)}`
      : namespace.whole === undefined ? undefined : `connection:${namespace.whole}`
    const counts = new Map<string, number>()
    for (const namespace of reported) {
      const key = signature(namespace)
      if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const namespace of reported) {
      const key = signature(namespace)
      namespace.distinct = key !== undefined && counts.get(key) === 1
    }
    return reported
  }

  private namespaceIdentity(providerId: MemoryProviderId, connection: MemoryProviderConnection | undefined): Record<string, string> | undefined {
    if (connection === undefined) return undefined
    const identity: Record<string, string> = {}
    for (const field of this.providerCatalog.memoryFields(providerId)) {
      if (!IDENTITY_INPUTS.has(field.input)) continue
      const value = connection[field.key]
      if (typeof value !== 'string') continue
      const text = value.trim()
      if (text === '' || text === '*') continue
      identity[field.key] = text
    }
    return Object.keys(identity).length === 0 ? undefined : identity
  }

  private wholeConnection(providerId: MemoryProviderId, service: MemoryProviderConnection, memory: MemoryProviderConnection | undefined): string | undefined {
    if (memory === undefined || Object.keys(memory).length === 0) return undefined
    try {
      return canonicalJson(this.providerCatalog.normalize(providerId, { ...service, ...memory }))
    } catch {
      return undefined
    }
  }

  private holds(providerId: MemoryProviderId, service: MemoryProviderConnection, held: DisconnectedNamespace, reported: ReportedNamespace): boolean {
    if (held.externalId !== undefined && held.externalId === reported.externalId) return true
    if (!reported.distinct || held.connection === undefined) return false
    if (reported.identity !== undefined) {
      const connection = held.connection
      return Object.entries(reported.identity).every(([key, value]) => {
        const setting = connection[key]
        return typeof setting === 'string' && (setting.trim() === value || setting.trim() === '*')
      })
    }
    return reported.whole !== undefined && this.wholeConnection(providerId, service, held.connection) === reported.whole
  }

  private rememberDisconnected(providerId: MemoryProviderId, body: StoredMemorySpace): void {
    const connection = body.connection === undefined ? {} : this.providerCatalog.publicScoped(providerId, 'memory', body.connection).settings
    const entry: DisconnectedNamespace = { ...(body.externalId === undefined ? {} : { externalId: body.externalId }), ...(Object.keys(connection).length === 0 ? {} : { connection }) }
    if (Object.keys(entry).length === 0) return
    const key = canonicalJson(entry)
    this.disconnected[providerId] = [...(this.disconnected[providerId] ?? []).filter(item => canonicalJson(item) !== key), entry].slice(-MAX_DISCONNECTED)
    this.saveDisconnects()
  }

  private forgetDisconnected(providerId: MemoryProviderId, reported: readonly ReportedNamespace[]): void {
    const remembered = this.disconnected[providerId]
    if (remembered === undefined) return
    const service = this.services[providerId] ?? {}
    const remaining = remembered.filter(entry => !reported.some(namespace => this.holds(providerId, service, entry, namespace)))
    if (remaining.length === remembered.length) return
    if (remaining.length === 0) delete this.disconnected[providerId]
    else this.disconnected[providerId] = remaining
    this.saveDisconnects()
  }

  placementCandidates(request: Pick<CreateMemorySpaceRequest, 'connection' | 'providerConnections' | 'openViking'>): MemoryPlacementCandidate[] {
    this.refreshIfChanged()
    return this.providerCatalog.providers.map(descriptor => {
      const providerTypeId = descriptor.typeId ?? descriptor.id
      const requestConnection = request.providerConnections?.[descriptor.id]
        ?? (providerTypeId === 'openviking' && request.connection === undefined && request.openViking !== undefined
        ? request.openViking as unknown as MemoryProviderConnection
        : request.connection)
      let configured = providerTypeId === NATIVE_PROVIDER_ID ? this.runner.commandFound : false
      if (providerTypeId !== NATIVE_PROVIDER_ID && (requestConnection !== undefined || this.isProviderConfiguredCurrent(descriptor.id))) {
        try {
          const split = this.providerCatalog.split(descriptor.id, requestConnection)
          this.providerCatalog.normalize(descriptor.id, { ...(this.services[descriptor.id] ?? {}), ...split.service, ...split.memory })
          configured = Object.keys(split.service).length > 0 || this.isProviderEnabledCurrent(descriptor.id)
        } catch { configured = false }
      }
      return {
        id: descriptor.id,
        label: descriptor.label,
        kind: descriptor.kind,
        configured,
        summary: descriptor.summary,
        capabilities: descriptor.capabilities,
      }
    })
  }

  async create(request: CreateMemorySpaceRequest, signal?: AbortSignal, placement?: MemoryPlacementDecision): Promise<MemorySpace> {
    const name = requiredText(request.name, 'name', MEMORY_SPACE_NAME_MAX_LENGTH)
    const description = requiredText(request.description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH)
    if (request.placement !== undefined && placement === undefined) throw new Error('automatic provider placement must be resolved before creating a Memory Space')
    if (placement !== undefined && request.providerId !== undefined && request.providerId !== placement.providerId) throw new Error('resolved provider placement conflicts with providerId')
    const providerId = placement?.providerId ?? request.providerId ?? this.defaultProviderId()
    if (providerId === undefined) throw new Error('No memory provider is ready: install the Mnemon CLI to use Mnemon Native, or connect another provider on the DSH Mnemon page under Plugins')
    if (!this.providerCatalog.has(providerId)) throw new Error(`unsupported memory provider: ${String(providerId)}`)
    const normalizedPlacement = placement === undefined ? undefined : normalizePlacementDecision(placement, providerId, this.providerCatalog)
    if (placement !== undefined && normalizedPlacement === undefined) throw new Error('resolved provider placement is invalid')
    const reservedIds = new Set(this.list().map(body => body.id))
    const nativeStoreIds = this.nativeStoreIds()
    const nativeProvider = this.isNative(providerId)
    let id = nativeProvider && nativeStoreIds.length === 0 && !reservedIds.has('default')
      ? 'default'
      : validateMemorySpaceId(nativeProvider ? randomUUID() : `${providerId}-${randomUUID()}`)
    while (reservedIds.has(id) || nativeStoreIds.includes(id)) id = validateMemorySpaceId(randomUUID())
    const connectionInput = request.providerConnections?.[providerId]
      ?? (this.providerTypeId(providerId) === 'openviking' && request.connection === undefined && request.openViking !== undefined
      ? request.openViking as unknown as MemoryProviderConnection
      : request.connection)
    let connection: MemoryProviderConnection | undefined
    if (!nativeProvider) {
      const split = this.providerCatalog.split(providerId, connectionInput)
      if (Object.keys(split.service).length > 0) {
        this.services[providerId] = this.providerCatalog.normalizeService(providerId, split.service, this.services[providerId] ?? {})
        this.serviceEnabled[providerId] = true
      }
      if (!this.providerServiceEnabled(providerId)) throw new Error(`${this.providerCatalog.descriptor(providerId).label} service is not enabled; enable it on the DSH Mnemon page under Plugins first`)
      connection = this.providerCatalog.normalizeMemory(providerId, split.memory)
      this.providerCatalog.normalize(providerId, { ...this.services[providerId], ...connection })
    }
    if (nativeProvider) await this.runner.runText(['store', 'create', id], { ...(signal === undefined ? {} : { signal }), store: id })
    const timestamp = this.now().toISOString()
    const body: StoredMemorySpace = {
      id,
      name,
      description,
      active: request.active ?? false,
      providerId,
      ...(nativeProvider ? {} : { metadataSource: 'manual' as const }),
      ...(normalizedPlacement === undefined ? {} : { placement: normalizedPlacement }),
      ...(connection === undefined ? {} : { connection }),
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const commit = () => {
      if (nativeProvider) this.refreshIfChanged()
      const existing = this.spaces.findIndex(entry => entry.id === id)
      if (existing >= 0) this.spaces[existing] = body
      else this.spaces.push(body)
      this.invalidateSpacesIndex()
      this.save()
      return this.view(body)
    }
    return nativeProvider && this.persistent
      ? await withMemoryStorageLock(this.runner.effectiveDataDir(), async () => commit())
      : commit()
  }

  update(id: string, request: UpdateMemorySpaceRequest): MemorySpace {
    this.refreshIfChanged()
    const normalized = validateMemorySpaceId(id)
    const index = this.spaces.findIndex(body => body.id === normalized)
    if (index < 0) throw new Error(`unknown memory space: ${normalized}`)
    const current = this.spaces[index]!
    if (request.openViking !== undefined && this.providerTypeId(current.providerId) !== 'openviking') throw new Error('OpenViking connection settings only apply to OpenViking memory spaces')
    const nativeProvider = this.isNative(current.providerId)
    if ((request.connection !== undefined || request.clearSecrets !== undefined) && nativeProvider) {
      throw new Error('Mnemon Native memory spaces do not have provider connection settings')
    }
    const legacyPatch = request.openViking === undefined ? undefined : {
      ...request.openViking,
      ...(request.openViking.clearApiKey === true ? { apiKey: '' } : {}),
    } as unknown as MemoryProviderConnection
    const previousConnection = nativeProvider ? {} : current.connection ?? {}
    const connectionPatch = request.connection ?? legacyPatch
    let connection: MemoryProviderConnection | undefined
    if (!nativeProvider) {
      const split = this.providerCatalog.split(current.providerId, connectionPatch)
      const clearSecrets = [...(request.clearSecrets ?? []), ...(request.openViking?.clearApiKey === true ? ['apiKey'] : [])]
      if (Object.keys(split.service).length > 0 || clearSecrets.length > 0) {
        this.services[current.providerId] = this.providerCatalog.normalizeService(current.providerId, split.service, this.services[current.providerId] ?? {}, clearSecrets)
        this.serviceEnabled[current.providerId] = true
      }
      if (!this.providerServiceEnabled(current.providerId)) throw new Error(`${this.providerCatalog.descriptor(current.providerId).label} service is not enabled; enable it on the DSH Mnemon page under Plugins first`)
      connection = this.providerCatalog.normalizeMemory(current.providerId, split.memory, previousConnection)
      this.providerCatalog.normalize(current.providerId, { ...this.services[current.providerId], ...connection })
    }
    const { openViking: _legacyOpenViking, ...currentBody } = current
    const body: StoredMemorySpace = {
      ...currentBody,
      ...(request.name === undefined ? {} : { name: requiredText(request.name, 'name', MEMORY_SPACE_NAME_MAX_LENGTH) }),
      ...(request.description === undefined ? {} : { description: optionalText(request.description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH) }),
      ...(request.active === undefined ? {} : { active: request.active }),
      ...(nativeProvider || (request.name === undefined && request.description === undefined) ? {} : { metadataSource: 'manual' as const }),
      ...(connection === undefined ? {} : { connection }),
      updatedAt: this.nextTimestamp(current.updatedAt),
    }
    this.spaces[index] = body
    this.invalidateSpacesIndex()
    this.save()
    return this.view(body)
  }

  updateMetadata(updates: readonly MemorySpaceMetadataUpdate[]): MemorySpace[] {
    this.refreshIfChanged()
    if (updates.length === 0 || updates.length > 20) throw new Error('metadata maintenance requires 1 through 20 Memory Spaces')
    const seen = new Set<string>()
    const replacements = updates.map(update => {
      const id = validateMemorySpaceId(update.memoryBodyId)
      if (seen.has(id)) throw new Error(`duplicate metadata update: ${id}`)
      seen.add(id)
      const index = this.spaces.findIndex(body => body.id === id)
      if (index < 0) throw new Error(`unknown memory space: ${id}`)
      return {
        index,
        body: {
          ...this.spaces[index]!,
          name: requiredText(update.title, 'title', 48),
          description: requiredText(update.description, 'description', 200),
          metadataSource: 'ai',
          updatedAt: this.nextTimestamp(this.spaces[index]!.updatedAt),
        } satisfies StoredMemorySpace,
      }
    })
    for (const replacement of replacements) this.spaces[replacement.index] = replacement.body
    this.invalidateSpacesIndex()
    this.save()
    return replacements.map(replacement => this.view(replacement.body))
  }

  async remove(id: string, signal?: AbortSignal): Promise<MemorySpace> {
    const body = this.get(id)
    if (!this.isNative(body.provider.id)) {
      const stored = this.spaces.find(entry => entry.id === body.id)
      this.spaces = this.spaces.filter(entry => entry.id !== body.id)
      this.save()
      if (stored !== undefined) this.rememberDisconnected(body.provider.id, stored)
      return body
    }
    const nativeStoreIds = this.nativeStoreIds()
    if (nativeStoreIds.includes(body.id) && nativeStoreIds.length === 1) {
      throw new Error(`cannot delete the last Mnemon Store "${body.id}"; disable it for DSH or create another Memory Space first`)
    }
    const persistedStore = this.runner.persistedStore()
    const commands: MnemonTextCommand[] = []
    let commandStore = persistedStore
    if (persistedStore === body.id) {
      const nativeIds = new Set(nativeStoreIds)
      const replacement = this.list()
        .filter(candidate => candidate.id !== body.id && nativeIds.has(candidate.id))
        .sort((left, right) => Number(right.active) - Number(left.active) || left.id.localeCompare(right.id))[0]?.id
        ?? nativeStoreIds.filter(candidate => candidate !== body.id).sort()[0]
      if (replacement === undefined) throw new Error(`cannot switch away from Mnemon Store "${body.id}" before deleting it`)
      commandStore = replacement
      commands.push({
        args: ['store', 'set', replacement],
        options: { ...(signal === undefined ? {} : { signal }), store: replacement },
      })
    }
    commands.push({
      args: ['store', 'remove', body.id],
      options: { ...(signal === undefined ? {} : { signal }), store: commandStore },
    })
    await this.runner.runTextBatch(commands)
    const commit = () => {
      this.refreshIfChanged()
      this.spaces = this.spaces.filter(entry => entry.id !== body.id)
      this.save()
    }
    if (this.persistent) await withMemoryStorageLock(this.runner.effectiveDataDir(), async () => commit())
    else commit()
    return body
  }

  setActive(id: string, active: boolean): MemorySpace {
    return this.update(id, { active })
  }

  setActiveMany(ids: readonly string[], active: boolean): MemorySpace[] {
    this.refreshIfChanged()
    const normalizedIds = [...new Set(ids.map(validateMemorySpaceId))]
    if (normalizedIds.length === 0) return []
    const indices = normalizedIds.map(id => {
      const index = this.spaces.findIndex(body => body.id === id)
      if (index < 0) throw new Error(`unknown memory space: ${id}`)
      return index
    })
    let changed = false
    const updated: StoredMemorySpace[] = []
    for (const index of indices) {
      const current = this.spaces[index]!
      if (current.active === active) {
        updated.push(current)
        continue
      }
      const next: StoredMemorySpace = {
        ...current,
        active,
        updatedAt: this.nextTimestamp(current.updatedAt),
      }
      this.spaces[index] = next
      updated.push(next)
      changed = true
    }
    if (changed) {
      this.invalidateSpacesIndex()
      this.save()
    }
    return updated.map(body => this.view(body))
  }

  touch(id: string): MemorySpace {
    const normalized = validateMemorySpaceId(id)
    const index = this.spaces.findIndex(body => body.id === normalized)
    if (index < 0) throw new Error(`unknown memory space: ${normalized}`)
    const body = { ...this.spaces[index]!, updatedAt: this.nextTimestamp(this.spaces[index]!.updatedAt) }
    this.spaces[index] = body
    this.invalidateSpacesIndex()
    this.save()
    return this.view(body)
  }

  reload(): void {
    this.refreshing = true
    try {
      this.spaces = []
      this.services = {}
      this.serviceEnabled = {}
      this.disconnected = {}
      this.loadAndReconcile()
      this.state.diskRevision = this.diskRevision()
    } finally { this.refreshing = false }
  }

  private diskRevision(): string {
    if (!this.persistent) return 'ephemeral'
    const paths = [
      this.registryPath,
      this.providerRegistryPath,
      this.disconnectsPath,
      this.directory,
      this.activeStorePath,
      ...(this.state.pendingStoreDirs ?? []),
    ]
    const stamps = paths.map(path => {
      try {
        const stat = statSync(path, { bigint: true })
        return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.nlink}`
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
        throw error
      }
    })
    stamps.push(process.env.MNEMON_STORE?.trim() ?? '')
    return stamps.join('/')
  }

  private refreshIfChanged(): void {
    if (!this.refreshing && this.refreshPinnedDepth === 0 && this.persistent && this.state.diskRevision !== this.diskRevision()) this.reload()
  }

  private loadAndReconcile(): void {
    let loadedNativeRegistry = false
    let migratedSyntheticDefault = false
    let migratedProviderRegistry = false
    if (this.persistent && existsSync(this.registryPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.registryPath, 'utf8')) as NativeRegistryFile | LegacyProviderRegistryFile
        if ((parsed.version === NATIVE_REGISTRY_VERSION || parsed.version === 2) && Array.isArray(parsed.bodies)) {
          migratedProviderRegistry = parsed.version === 2
          this.spaces = parsed.bodies.filter(body => MEMORY_SPACE_ID_PATTERN.test(body.id)).map(body => {
            const syntheticDefault = body.id === 'default'
              && body.name === '默认记忆体'
              && body.description === '从现有 Mnemon Store 自动接入。'
            migratedSyntheticDefault ||= syntheticDefault
            const providerId: MemoryProviderId = 'providerId' in body && storedProviderId(body.providerId) ? body.providerId : NATIVE_PROVIDER_ID
            const providerKnown = this.providerCatalog.has(providerId)
            if (!providerKnown) {
              return {
                id: body.id,
                name: requiredText(body.name || body.id, 'name', MEMORY_SPACE_NAME_MAX_LENGTH),
                description: optionalText(body.description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH),
                active: body.active === true,
                providerId,
                connection: storedProviderConnection('connection' in body ? body.connection : undefined),
                createdAt: body.createdAt,
                updatedAt: body.updatedAt,
              }
            }
            const placement = 'placement' in body ? normalizePlacementDecision(body.placement, providerId, this.providerCatalog) : undefined
            const rawConnection = 'connection' in body && body.connection != null
              ? body.connection as MemoryProviderConnection
              : this.providerTypeId(providerId) === 'openviking' && 'openViking' in body && body.openViking != null
                ? body.openViking as unknown as MemoryProviderConnection
                : undefined
            const split = this.isNative(providerId) ? undefined : this.providerCatalog.split(providerId, rawConnection)
            if (split !== undefined && this.services[providerId] === undefined) {
              this.services[providerId] = this.providerCatalog.normalizeService(providerId, split.service)
              this.serviceEnabled[providerId] = true
            }
            const connection = split === undefined ? undefined : this.providerCatalog.normalizeMemory(providerId, split.memory)
            if (connection !== undefined) this.providerCatalog.normalize(providerId, { ...this.services[providerId], ...connection })
            return {
              id: body.id,
              name: requiredText(syntheticDefault ? body.id : body.name || body.id, 'name', MEMORY_SPACE_NAME_MAX_LENGTH),
              description: optionalText(syntheticDefault ? 'Existing Mnemon Store discovered on disk.' : body.description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH),
              active: body.active === true,
              providerId,
              ...(placement === undefined ? {} : { placement }),
              ...(connection === undefined ? {} : { connection }),
              createdAt: body.createdAt,
              updatedAt: body.updatedAt,
            }
          })
          loadedNativeRegistry = this.spaces.length === parsed.bodies.length
        }
      } catch {
        this.spaces = []
      }
    }
    if (this.persistent && !loadedNativeRegistry) rmSync(join(this.directory, MEMORY_SPACE_SYNC_BASE_FILE), { force: true })
    if (this.persistent && existsSync(this.providerRegistryPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.providerRegistryPath, 'utf8')) as ProviderRegistryFile | LegacyProviderRegistryFileV3 | LegacyProviderRegistryFileOnDisk
        if ((parsed.version === 3 || parsed.version === PROVIDER_REGISTRY_VERSION) && typeof parsed.services === 'object' && parsed.services !== null) {
          for (const [providerId, settings] of Object.entries(parsed.services)) {
            if (!storedProviderId(providerId) || typeof settings !== 'object' || settings === null) continue
            if (this.providerCatalog.has(providerId) && this.isNative(providerId)) continue
            this.services[providerId] = this.providerCatalog.has(providerId)
              ? this.providerCatalog.normalizeService(providerId, settings)
              : storedProviderConnection(settings)
            this.serviceEnabled[providerId] = parsed.enabled === undefined ? true : parsed.enabled[providerId] === true
          }
        }
        if ((parsed.version === 1 || parsed.version === 2 || parsed.version === 3 || parsed.version === PROVIDER_REGISTRY_VERSION) && Array.isArray(parsed.bodies)) {
          migratedProviderRegistry ||= parsed.version !== PROVIDER_REGISTRY_VERSION
          const existingIds = new Set(this.spaces.map(body => body.id))
          this.spaces.push(...parsed.bodies
            .filter(body => storedProviderId(body.providerId)
              && (!this.providerCatalog.has(body.providerId) || !this.isNative(body.providerId))
              && MEMORY_SPACE_ID_PATTERN.test(body.id) && !existingIds.has(body.id))
            .map(body => {
              const providerId = body.providerId
              if (!this.providerCatalog.has(providerId)) {
                return {
                  id: body.id,
                  name: requiredText(body.name || body.id, 'name', MEMORY_SPACE_NAME_MAX_LENGTH),
                  description: optionalText(body.description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH),
                  active: body.active === true,
                  providerId,
                  ...(typeof body.externalId !== 'string' || body.externalId.trim() === '' ? {} : { externalId: body.externalId.trim() }),
                  ...(body.metadataSource === 'provider' || body.metadataSource === 'manual' || body.metadataSource === 'ai' ? { metadataSource: body.metadataSource } : {}),
                  connection: storedProviderConnection(body.connection ?? body.openViking),
                  createdAt: body.createdAt,
                  updatedAt: body.updatedAt,
                } satisfies StoredMemorySpace
              }
              const placement = normalizePlacementDecision(body.placement, providerId, this.providerCatalog)
              const rawConnection = body.connection ?? (this.providerTypeId(providerId) === 'openviking' && body.openViking !== undefined
                ? body.openViking as unknown as MemoryProviderConnection
                : undefined)
              const split = parsed.version === 3 || parsed.version === PROVIDER_REGISTRY_VERSION
                ? { service: {}, memory: rawConnection ?? {} }
                : this.providerCatalog.split(providerId, rawConnection)
              if (parsed.version !== 3 && parsed.version !== PROVIDER_REGISTRY_VERSION && this.services[providerId] === undefined) {
                this.services[providerId] = this.providerCatalog.normalizeService(providerId, split.service)
                this.serviceEnabled[providerId] = true
              }
              const connection = this.providerCatalog.normalizeMemory(providerId, split.memory)
              this.providerCatalog.normalize(providerId, { ...this.services[providerId], ...connection })
              return {
                id: body.id,
                name: requiredText(body.name || body.id, 'name', MEMORY_SPACE_NAME_MAX_LENGTH),
                description: optionalText(body.description, 'description', MEMORY_SPACE_DESCRIPTION_MAX_LENGTH),
                active: body.active === true,
                providerId,
                ...(typeof body.externalId !== 'string' || body.externalId.trim() === '' ? {} : { externalId: body.externalId.trim() }),
                ...(body.metadataSource === 'provider' || body.metadataSource === 'manual' || body.metadataSource === 'ai' ? { metadataSource: body.metadataSource } : {}),
                ...(placement === undefined ? {} : { placement }),
                connection,
                createdAt: body.createdAt,
                updatedAt: body.updatedAt,
              }
            }))
          this.invalidateSpacesIndex()
        }
      } catch {
      }
    }
    if (this.persistent && existsSync(this.disconnectsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.disconnectsPath, 'utf8')) as Partial<DisconnectsFile>
        if (parsed.version === DISCONNECTS_VERSION && typeof parsed.providers === 'object' && parsed.providers !== null) {
          for (const [providerId, entries] of Object.entries(parsed.providers)) {
            const remembered = storedDisconnects(entries)
            if (storedProviderId(providerId) && remembered.length > 0) this.disconnected[providerId] = remembered
          }
        }
      } catch {
      }
    }
    const retainedBodies = this.spaces.filter(body => !this.providerCatalog.has(body.providerId)
      || this.isNative(body.providerId)
      || this.providerServiceEnabled(body.providerId))
    if (retainedBodies.length !== this.spaces.length) {
      this.spaces = retainedBodies
      migratedProviderRegistry = true
    }
    this.reconcileDiscoveredStores()
    if (migratedSyntheticDefault || migratedProviderRegistry) this.save()
  }

  private reconcileDiscoveredStores(): void {
    if (!this.persistent) return
    try {
      this.state.activeFileMtimeMs = statSync(this.activeStorePath).mtimeMs
    } catch {
      this.state.activeFileMtimeMs = undefined
    }
    if (!existsSync(this.directory)) {
      this.state.directoryMtimeMs = undefined
      this.state.pendingStoreDirs = undefined
      return
    }
    try {
      this.state.directoryMtimeMs = statSync(this.directory).mtimeMs
    } catch {
      this.state.directoryMtimeMs = undefined
    }
    const timestamp = this.now().toISOString()
    const legacyActive = this.runner.effectiveStore()
    let changed = false
    const knownIds = new Set(this.spaces.map(body => body.id))
    const pendingStoreDirs: string[] = []
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !MEMORY_SPACE_ID_PATTERN.test(entry.name)) continue
      const storeDir = join(this.directory, entry.name)
      if (!existsSync(join(storeDir, MEMORY_SPACE_DATABASE_FILE))) {
        pendingStoreDirs.push(storeDir)
        continue
      }
      if (knownIds.has(entry.name)) continue
      this.spaces.push({
        id: entry.name,
        name: entry.name,
        description: 'Existing Mnemon Store discovered on disk.',
        active: this.spaces.length === 0 || entry.name === legacyActive,
        providerId: NATIVE_PROVIDER_ID,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      knownIds.add(entry.name)
      changed = true
    }
    this.state.pendingStoreDirs = pendingStoreDirs.length === 0 ? undefined : pendingStoreDirs
    if (changed) {
      this.invalidateSpacesIndex()
      this.save()
    }
  }

  private nativeStoreIds(): string[] {
    if (!existsSync(this.directory)) return []
    return readdirSync(this.directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && MEMORY_SPACE_ID_PATTERN.test(entry.name))
      .map(entry => entry.name)
      .sort()
  }

  private nextTimestamp(previous?: string, candidate = this.now().toISOString(), candidateMs?: number): string {
    if (previous === undefined) return candidate
    const previousTime = Date.parse(previous)
    const candidateTime = candidateMs ?? Date.parse(candidate)
    if (!Number.isFinite(previousTime) || !Number.isFinite(candidateTime) || candidateTime > previousTime) return candidate
    return new Date(previousTime + 1).toISOString()
  }

  private view(body: StoredMemorySpace): MemorySpace {
    const serviceRef = this.services[body.providerId]
    const cached = this.viewCache.get(body)
    if (cached !== undefined && cached.serviceRef === serviceRef) {
      return cloneMemorySpaceView(cached.view)
    }
    const descriptor = this.providerCatalog.descriptor(body.providerId)
    const nativeProvider = this.isNative(body.providerId)
    const connection = nativeProvider ? {} : this.connectionFor(body)
    const effectivePublicConnection = this.providerCatalog.public(body.providerId, connection)
    const publicConnection = nativeProvider
      ? effectivePublicConnection
      : this.providerCatalog.publicScoped(body.providerId, 'memory', body.connection ?? {})
    const location = nativeProvider
      ? join(this.directory, body.id, MEMORY_SPACE_DATABASE_FILE)
      : providerDisplayLocation(descriptor, connection)
    const provider: MemorySpaceProvider = {
      id: descriptor.id,
      ...(descriptor.typeId === undefined || descriptor.typeId === descriptor.id ? {} : { typeId: descriptor.typeId }),
      label: descriptor.label,
      ...(descriptor.icon === undefined ? {} : { icon: descriptor.icon }),
      origin: descriptor.origin,
      kind: descriptor.kind,
      location,
      ...(typeof connection.targetUri === 'string' && connection.targetUri !== '' ? { targetUri: connection.targetUri } : {}),
      ...(typeof connection.account === 'string' && connection.account !== '' ? { account: connection.account } : {}),
      ...(typeof connection.user === 'string' && connection.user !== '' ? { user: connection.user } : {}),
      ...(typeof connection.actorPeerId === 'string' && connection.actorPeerId !== '' ? { actorPeerId: connection.actorPeerId } : {}),
      apiKeyConfigured: effectivePublicConnection.configuredSecrets.includes('apiKey'),
      ...publicConnection,
      capabilities: descriptor.capabilities,
    }
    const { providerId: _providerId, externalId: _externalId, metadataSource: _metadataSource, connection: _connection, openViking: _openViking, ...metadata } = body
    const built: MemorySpace = { ...metadata, dbPath: nativeProvider ? provider.location : '', provider }
    this.viewCache.set(body, { serviceRef, view: built })
    return cloneMemorySpaceView(built)
  }

  private save(): void {
    if (!this.persistent) return
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const nativeBodies: StoredNativeMemorySpace[] = this.spaces
      .filter(body => body.providerId === NATIVE_PROVIDER_ID || this.providerCatalog.has(body.providerId) && this.isNative(body.providerId))
      .map(({ providerId: _providerId, connection: _connection, openViking: _openViking, ...body }) => body)
    this.writeRegistry(this.registryPath, { version: NATIVE_REGISTRY_VERSION, bodies: nativeBodies })

    const providerBodies = this.spaces.filter(body => body.providerId !== NATIVE_PROVIDER_ID && (!this.providerCatalog.has(body.providerId) || !this.isNative(body.providerId)))
    if (providerBodies.length === 0 && Object.keys(this.services).length === 0) {
      rmSync(this.providerRegistryPath, { force: true })
      this.state.diskRevision = this.diskRevision()
      return
    }
    mkdirSync(join(this.runner.effectiveDataDir(), 'state'), { recursive: true, mode: 0o700 })
    this.writeRegistry(this.providerRegistryPath, { version: PROVIDER_REGISTRY_VERSION, services: this.services, enabled: this.serviceEnabled, bodies: providerBodies })
    this.state.diskRevision = this.diskRevision()
  }

  private saveDisconnects(): void {
    if (!this.persistent) return
    const providers = Object.fromEntries(Object.entries(this.disconnected).filter(([, entries]) => entries !== undefined && entries.length > 0))
    if (Object.keys(providers).length === 0) rmSync(this.disconnectsPath, { force: true })
    else {
      mkdirSync(dirname(this.disconnectsPath), { recursive: true, mode: 0o700 })
      this.writeRegistry(this.disconnectsPath, { version: DISCONNECTS_VERSION, providers })
    }
    this.state.diskRevision = this.diskRevision()
  }

  private writeRegistry(path: string, file: NativeRegistryFile | ProviderRegistryFile | DisconnectsFile): void {
    const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, path)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
}
