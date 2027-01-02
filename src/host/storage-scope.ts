import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DOCUMENTS_DIRECTORY, DOCUMENTS_INDEX_FILE, summarizeDocumentIndex } from 'dsh-mnemon-source-documents/contracts'
import {
  MEMORY_PROVIDER_REGISTRY_FILE, MEMORY_SPACE_DATABASE_FILE, MEMORY_SPACE_REGISTRY_FILE, MEMORY_SPACES_DIRECTORY,
  summarizeMemoryProviderRegistry, summarizeMemorySpaceRegistry,
} from 'dsh-mnemon-source-memory-spaces/contracts'
import { RUNTIME_DIRECTORY, RUNTIME_MEMORIES_FILE, RUNTIME_PROJECTION_FILES, summarizeRuntimeMemories } from 'dsh-mnemon-source-runtime/contracts'
import { createStorageRoot, expandUserPath, resolveGlobalDataDir, type ResolvedConfig, type StorageRoot } from './config/index.ts'
import type { StorageAreaInventory, StorageAreaKind, StorageScopeCatalog, StorageScopeInventory, StorageScopeKind } from './protocol.ts'

export type { StorageAreaInventory, StorageAreaKind, StorageAreaStatus, StorageScopeCatalog, StorageScopeInventory, StorageScopeKind } from './protocol.ts'

function canonical(path: string): string {
  return resolve(expandUserPath(path))
}

function globalRoot(): string {
  return resolveGlobalDataDir()
}

function safeBytes(path: string, cache?: Map<string, number>): number {
  const cached = cache?.get(path)
  if (cached !== undefined) return cached
  let computed = 0
  try {
    const stats = lstatSync(path)
    if (!stats.isSymbolicLink()) {
      if (stats.isFile()) computed = stats.size
      else if (stats.isDirectory()) {
        computed = readdirSync(path, { withFileTypes: true }).reduce((total, entry) => entry.isSymbolicLink() ? total : total + safeBytes(join(path, entry.name)), 0)
      }
    }
  } catch {}
  cache?.set(path, computed)
  return computed
}

const MAX_SUMMARY_CACHE_ENTRIES = 128
const SUMMARY_CACHE = new Map<string, { readonly digest: string; readonly summary: unknown }>()
const summaryKey = (kind: string, path: string): string => `${kind}\0${path}`

function freezeSummary<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  for (const child of Object.values(value as Record<string, unknown>)) freezeSummary(child)
  return Object.freeze(value)
}

function existingOrEvict(kind: string, path: string): boolean {
  if (existsSync(path)) return true
  SUMMARY_CACHE.delete(summaryKey(kind, path))
  return false
}

export function hasCachedSummary(kind: string, path: string): boolean {
  return SUMMARY_CACHE.has(summaryKey(kind, path))
}

export function readCachedSummary<T>(kind: string, path: string, summarize: (value: unknown) => T): T {
  const key = summaryKey(kind, path)
  let raw: Buffer
  try { raw = readFileSync(path) } catch (error) { SUMMARY_CACHE.delete(key); throw error }
  const digest = createHash('sha256').update(raw).digest('hex')
  const cached = SUMMARY_CACHE.get(key)
  if (cached !== undefined && cached.digest === digest) {
    SUMMARY_CACHE.delete(key)
    SUMMARY_CACHE.set(key, cached)
    return cached.summary as T
  }
  let summary: T
  try { summary = freezeSummary(summarize(JSON.parse(raw.toString('utf8')) as unknown)) }
  catch (error) { SUMMARY_CACHE.delete(key); throw error }
  if (SUMMARY_CACHE.size >= MAX_SUMMARY_CACHE_ENTRIES && !SUMMARY_CACHE.has(key)) {
    const oldest = SUMMARY_CACHE.keys().next().value
    if (oldest !== undefined) SUMMARY_CACHE.delete(oldest)
  }
  SUMMARY_CACHE.set(key, { digest, summary })
  return summary
}

function missing(kind: StorageAreaKind, path: string): StorageAreaInventory {
  return { kind, path, status: 'missing', bytes: 0, itemCount: 0, details: {} }
}

function missingProjectionIssue(hasMemory: boolean, hasUser: boolean): string | undefined {
  if (hasMemory && hasUser) return undefined
  if (!hasMemory && !hasUser) return 'USER.md or MEMORY.md projection is missing'
  return hasMemory ? 'shared USER.md projection is missing' : 'MEMORY.md projection is missing'
}

function runtimeArea(root: string, userRoot: string = root, bytesCache?: Map<string, number>): StorageAreaInventory {
  const path = join(root, RUNTIME_DIRECTORY)
  const resolvedUserRoot = canonical(userRoot)
  const sharedUser = resolvedUserRoot !== root
  const source = join(path, RUNTIME_MEMORIES_FILE)
  if (!sharedUser) {
    if (!existingOrEvict('runtime', source)) return missing('runtime', path)
    try {
      const stored = readCachedSummary('runtime', source, summarizeRuntimeMemories)
      if (!stored.valid) throw new Error('memories.json is not a valid runtime-memory source')
      const projectionsHealthy = existsSync(join(path, RUNTIME_PROJECTION_FILES.user)) && existsSync(join(path, RUNTIME_PROJECTION_FILES.memory))
      return {
        kind: 'runtime', path,
        status: stored.entries === 0 ? 'empty' : projectionsHealthy ? 'ready' : 'invalid',
        bytes: safeBytes(path, bytesCache), itemCount: stored.entries,
        details: { userEntries: stored.user, memoryEntries: stored.memory, projectionsHealthy, source: RUNTIME_MEMORIES_FILE },
        ...(projectionsHealthy ? {} : { issue: 'USER.md or MEMORY.md projection is missing' }),
      }
    } catch (error) {
      return { kind: 'runtime', path, status: 'invalid', bytes: safeBytes(path, bytesCache), itemCount: 0, details: {}, issue: error instanceof Error ? error.message : String(error) }
    }
  }
  const userPath = join(resolvedUserRoot, RUNTIME_DIRECTORY)
  const userSource = join(userPath, RUNTIME_MEMORIES_FILE)
  const hasLocal = existingOrEvict('runtime', source)
  const hasGlobal = existingOrEvict('runtime', userSource)
  if (!hasLocal && !hasGlobal) return missing('runtime', path)
  try {
    const local = hasLocal ? readCachedSummary('runtime', source, summarizeRuntimeMemories) : undefined
    if (local !== undefined && !local.valid) throw new Error('memories.json is not a valid runtime-memory source')
    const global = hasGlobal ? readCachedSummary('runtime', userSource, summarizeRuntimeMemories) : undefined
    if (global !== undefined && !global.valid) throw new Error('shared USER.md memories.json is not a valid runtime-memory source')
    const userEntries = global?.user ?? 0
    const memoryEntries = local?.memory ?? 0
    const itemCount = userEntries + memoryEntries
    if (!hasLocal && userEntries === 0) return missing('runtime', path)
    const memoryProjection = !hasLocal || existsSync(join(path, RUNTIME_PROJECTION_FILES.memory))
    const userProjection = !hasGlobal || existsSync(join(userPath, RUNTIME_PROJECTION_FILES.user))
    const projectionsHealthy = memoryProjection && userProjection
    const issue = missingProjectionIssue(memoryProjection, userProjection)
    return {
      kind: 'runtime', path,
      status: itemCount === 0 ? 'empty' : projectionsHealthy ? 'ready' : 'invalid',
      bytes: safeBytes(path, bytesCache), itemCount,
      details: { userEntries, memoryEntries, projectionsHealthy, sharedUserProfile: true, source: RUNTIME_MEMORIES_FILE },
      ...(issue === undefined ? {} : { issue }),
    }
  } catch (error) {
    return { kind: 'runtime', path, status: 'invalid', bytes: safeBytes(path, bytesCache), itemCount: 0, details: {}, issue: error instanceof Error ? error.message : String(error) }
  }
}

function memorySpacesArea(root: string, targetRoot: string = root, bytesCache?: Map<string, number>): StorageAreaInventory {
  const resolvedTarget = canonical(targetRoot)
  const sharedGlobal = resolvedTarget !== root
  const path = join(resolvedTarget, MEMORY_SPACES_DIRECTORY)
  const registryPath = join(path, MEMORY_SPACE_REGISTRY_FILE)
  if (!existsSync(path)) {
    SUMMARY_CACHE.delete(summaryKey('memory-spaces', registryPath))
    return { ...missing('memory-bodies', path), ...(sharedGlobal ? { details: { sharedGlobal: true } } : {}) }
  }
  try {
    const rawEntries = readdirSync(path, { withFileTypes: true })
    const hasRegistry = rawEntries.some(entry => entry.name === MEMORY_SPACE_REGISTRY_FILE) && existingOrEvict('memory-spaces', registryPath)
    if (!hasRegistry) SUMMARY_CACHE.delete(summaryKey('memory-spaces', registryPath))
    const registry = hasRegistry ? readCachedSummary('memory-spaces', registryPath, summarizeMemorySpaceRegistry) : undefined
    const registered = registry?.spaces ?? 0
    const databaseCount = rawEntries.filter(entry => !entry.isSymbolicLink() && entry.isDirectory() && existsSync(join(path, entry.name, MEMORY_SPACE_DATABASE_FILE))).length
    const invalidRegistry = registry !== undefined && !registry.valid
    return {
      kind: 'memory-bodies', path,
      status: invalidRegistry ? 'invalid' : databaseCount === 0 && registered === 0 ? 'empty' : 'ready',
      bytes: safeBytes(path, bytesCache), itemCount: Math.max(registered, databaseCount),
      details: { registeredBodies: registered, activeBodies: registry?.active ?? 0, databases: databaseCount, registry: registry !== undefined, ...(sharedGlobal ? { sharedGlobal: true } : {}) },
      ...(invalidRegistry ? { issue: 'memory-space registry is invalid' } : {}),
    }
  } catch (error) {
    return { kind: 'memory-bodies', path, status: 'invalid', bytes: safeBytes(path, bytesCache), itemCount: 0, details: sharedGlobal ? { sharedGlobal: true } : {}, issue: error instanceof Error ? error.message : String(error) }
  }
}

function documentsArea(root: string, targetRoot: string = root, bytesCache?: Map<string, number>): StorageAreaInventory {
  const resolvedTarget = canonical(targetRoot)
  const sharedGlobal = resolvedTarget !== root
  const path = join(resolvedTarget, DOCUMENTS_DIRECTORY)
  const indexPath = join(path, DOCUMENTS_INDEX_FILE)
  if (!existingOrEvict('documents', indexPath)) return { ...missing('documents', path), ...(sharedGlobal ? { details: { sharedGlobal: true } } : {}) }
  try {
    const index = readCachedSummary('documents', indexPath, summarizeDocumentIndex)
    if (!index.valid) throw new Error('index.json is not a valid Documents index')
    return {
      kind: 'documents', path, status: index.documents === 0 ? 'empty' : 'ready',
      bytes: safeBytes(path, bytesCache), itemCount: index.documents,
      details: { activeDocuments: index.active, archivedDocuments: index.archived, index: DOCUMENTS_INDEX_FILE, ...(sharedGlobal ? { sharedGlobal: true } : {}) },
    }
  } catch (error) {
    return { kind: 'documents', path, status: 'invalid', bytes: safeBytes(path, bytesCache), itemCount: 0, details: sharedGlobal ? { sharedGlobal: true } : {}, issue: error instanceof Error ? error.message : String(error) }
  }
}

function stateArea(root: string, bytesCache?: Map<string, number>): StorageAreaInventory {
  const path = join(root, 'state')
  const providerRegistryPath = join(path, MEMORY_PROVIDER_REGISTRY_FILE)
  if (!existsSync(path)) {
    SUMMARY_CACHE.delete(summaryKey('providers', providerRegistryPath))
    return missing('state', path)
  }
  try {
    const rawEntries = readdirSync(path, { withFileTypes: true })
    const entries = rawEntries.filter(entry => !entry.isSymbolicLink())
    const files = entries.filter(entry => entry.isFile())
    const directories = entries.filter(entry => entry.isDirectory())
    const bytes = safeBytes(path, bytesCache)
    let providerConnections = 0, providerServices = 0
    if (rawEntries.some(entry => entry.name === MEMORY_PROVIDER_REGISTRY_FILE && (!entry.isSymbolicLink() || existsSync(providerRegistryPath)))) {
      try {
        const registry = readCachedSummary('providers', providerRegistryPath, summarizeMemoryProviderRegistry)
        providerConnections = registry.connections
        providerServices = registry.services
      } catch {}
    } else {
      SUMMARY_CACHE.delete(summaryKey('providers', providerRegistryPath))
    }
    const hasReviewLedger = rawEntries.some(entry => entry.name === 'review-ledger.json' && (!entry.isSymbolicLink() || existsSync(join(path, 'review-ledger.json'))))
    const occupied = files.length > 0 || directories.length > 0 || bytes > 0
    return {
      kind: 'state', path, status: occupied ? 'ready' : 'empty', bytes, itemCount: files.length > 0 ? files.length : directories.length,
      details: { reviewLedger: hasReviewLedger, providerServices, providerConnections, files: files.length },
    }
  } catch (error) {
    return { kind: 'state', path, status: 'invalid', bytes: safeBytes(path, bytesCache), itemCount: 0, details: {}, issue: error instanceof Error ? error.message : String(error) }
  }
}

interface SplitRoots {
  userRoot?: string
  documentsRoot?: string
  memorySpacesRoot?: string
}

function inspect(kind: StorageScopeKind, rawRoot: string | undefined, activeRoot: string, split?: SplitRoots, bytesCache?: Map<string, number>): StorageScopeInventory {
  if (rawRoot === undefined) return { kind, configured: false, active: false, available: false, totalBytes: 0, areas: [], issue: 'scope is not configured' }
  const root = canonical(rawRoot)
  const areas = [
    runtimeArea(root, split?.userRoot ?? root, bytesCache),
    memorySpacesArea(root, split?.memorySpacesRoot ?? root, bytesCache),
    documentsArea(root, split?.documentsRoot ?? root, bytesCache),
    stateArea(root, bytesCache),
  ]
  const exists = existsSync(root)
  const available = exists && (() => { try { return statSync(root).isDirectory() } catch { return false } })()
  return {
    kind, root, configured: true, active: root === activeRoot, available,
    totalBytes: areas.reduce((total, area) => total + (area.details.sharedGlobal === true ? 0 : area.bytes), 0), areas,
    ...(exists && !available ? { issue: 'storage root is not a directory' } : {}),
  }
}

export class StorageScopeInspector {
  constructor(
    private readonly runner: Pick<StorageRoot, 'effectiveDataDir'>,
    private readonly config: Pick<ResolvedConfig, 'dataDir' | 'storageScope'> & Partial<Pick<ResolvedConfig, 'runtimeUserScope' | 'documentsScope' | 'memorySpacesScope'>>,
  ) {}

  catalog(workspaceRoot?: string): StorageScopeCatalog {
    const activeRoot = canonical(this.runner.effectiveDataDir())
    const global = globalRoot()
    const workspace = workspaceRoot === undefined || workspaceRoot.trim() === '' ? undefined : join(canonical(workspaceRoot), '.mnemon')
    const configuredDataDir = this.config.dataDir === undefined ? undefined : canonical(this.config.dataDir)
    const activeKind: StorageScopeKind = this.config.storageScope
    const custom = configuredDataDir !== undefined && configuredDataDir !== global && configuredDataDir !== workspace ? configuredDataDir : undefined
    const workspaces = workspace === undefined ? undefined : createStorageRoot({ ...this.config, storageScope: 'workspaces' }, workspaceRoot).effectiveDataDir()
    const split: SplitRoots = {
      ...(this.config.runtimeUserScope === 'global' ? { userRoot: global } : {}),
      ...(this.config.documentsScope === 'global' ? { documentsRoot: global } : {}),
      ...(this.config.memorySpacesScope === 'global' ? { memorySpacesRoot: global } : {}),
    }
    const bytesCache = new Map<string, number>()
    return {
      activeKind,
      activeRoot,
      scopes: [
        inspect('global', activeKind === 'global' ? activeRoot : global, activeRoot, undefined, bytesCache),
        inspect('workspace', activeKind === 'workspace' ? activeRoot : workspace, activeRoot, activeKind === 'workspace' ? split : undefined, bytesCache),
        inspect('custom', activeKind === 'custom' ? activeRoot : custom, activeRoot, activeKind === 'custom' ? split : undefined, bytesCache),
        inspect('workspaces', activeKind === 'workspaces' ? activeRoot : workspaces, activeRoot, activeKind === 'workspaces' ? split : undefined, bytesCache),
      ].map(scope => ({ ...scope, active: scope.kind === activeKind })),
      generatedAt: new Date().toISOString(),
    }
  }
}
