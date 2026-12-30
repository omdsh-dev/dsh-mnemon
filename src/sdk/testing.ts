import { Context } from '@deepseek-ai/cordis'
import { copyFileSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { hasServiceSlots, provideService } from '../core/cordis.ts'
import { MemoryRuntime, provideMemoryRuntime } from '../core/runtime.ts'
import type { MemoryGenerationHost } from '../core/generation.ts'
import { jsonClone } from '../core/definitions.ts'
import { DEFAULT_MEMORY_VIEW_BUDGET } from '../core/contracts/index.ts'
import type {
  ComposableMemoryView, MemoryActionOffer, MemoryCapability, MemoryCompositionEvaluationReport,
  MemoryEvidence, MemoryJsonValue, MemoryMutationReceipt, MemoryOperationScope,
  MemoryPackageProvenance, MemorySourceManagementCatalog, MemorySourceManagementRequest,
  MemorySourceManagementResult, MemorySourceManifest, MemoryViewRequest,
} from '../core/contracts/index.ts'

type MemoryTestPlugin<C> = Omit<Parameters<Context['plugin']>[0], 'apply'> & {
  apply(ctx: Context, config: C): unknown
}

export interface MemoryTestEntry<C> {
  instanceId: string
  config?: C
}

export interface MemoryTestTurn {
  readonly view: ComposableMemoryView
  executeRoute(routeId: string, input: MemoryJsonValue, signal?: AbortSignal): Promise<MemoryEvidence>
  executeAction(offerId: string, input: MemoryJsonValue, authorize: (offer: MemoryActionOffer) => boolean | Promise<boolean>, signal?: AbortSignal): Promise<MemoryMutationReceipt>
  release(): void
}

export interface MemoryTestSource {
  readonly sourceInstanceKey: string
  readonly manifest: MemorySourceManifest
  readonly provenance: MemoryPackageProvenance
}

export interface MemoryTestOptions {
  strategyInstanceKey?: string
  strategyTypeId?: string
  strategyFallback?: 'sole-strategy'
  sourceConfiguration?: (source: MemoryTestSource) => Readonly<Record<string, MemoryJsonValue>>
  sourceCapabilities?: (source: MemoryTestSource) => readonly MemoryCapability[]
  now?: () => Date
  sourceTimeoutMs?: number
}

export interface MemoryTestDiagnostics {
  servingGenerationId?: string
  drainingGenerationIds: string[]
  evaluation: MemoryCompositionEvaluationReport
}

export interface MemoryTestManagementClient {
  readonly sourceInstanceKey: string
  readonly revision: string
  read(operation: string, input?: MemoryJsonValue): Promise<MemorySourceManagementResult>
  mutate(operation: string, input: MemoryJsonValue, options: { confirmed: true; expectedRevision?: string }): Promise<MemorySourceManagementResult>
}

export class MemoryCompositionRunner {
  readonly context = new Context()
  readonly #runtime = new MemoryRuntime()
  readonly #ready?: PromiseLike<unknown>
  readonly #generations: MemoryGenerationHost
  readonly #entryIds = new WeakMap<object, string>()
  readonly #entries = new Map<string, { dispose(): Promise<void> }>()
  readonly #turns = new Set<() => void>()
  readonly #beginnings = new Set<AbortController>()
  #closed = false
  #closing: Promise<void> | undefined

  constructor(options: MemoryTestOptions = {}) {
    const install = (ctx: Context) => {
      provideMemoryRuntime(ctx, this.#runtime)
      provideService(ctx, 'loader', {
        locate: (fiber: object) => this.#entryIds.get(fiber),
        import: (specifier: string) => import(specifier),
        unwrapExports: (module: Record<string, unknown>) => module.default ?? module,
      })
    }
    if (hasServiceSlots(this.context)) {
      this.#ready = this.context.plugin({ provide: ['mnemonMemory', 'loader'], apply: install })
    } else install(this.context)
    const { sourceConfiguration, sourceCapabilities, ...selection } = options
    this.#generations = this.#runtime.attachGeneration({
      ...selection,
      ...(sourceConfiguration === undefined ? {} : { sourceConfiguration: source => sourceConfiguration(Object.freeze({
        sourceInstanceKey: source.instanceKey, manifest: source.definition.manifest, provenance: source.provenance,
      })) }),
      ...(sourceCapabilities === undefined ? {} : { sourceCapabilities: source => sourceCapabilities(Object.freeze({
        sourceInstanceKey: source.instanceKey, manifest: source.definition.manifest, provenance: source.provenance,
      })) }),
    }).host
  }

  async mount<C>(plugin: MemoryTestPlugin<C>, entry: MemoryTestEntry<C>): Promise<() => Promise<void>> {
    if (this.#ready) await this.#ready
    this.#assertOpen()
    const id = entry.instanceId.trim()
    if (id === '' || this.#entries.has(id)) throw new Error(`duplicate or empty test Entry id: ${id}`)
    const boundPlugin: MemoryTestPlugin<C | undefined> = {
      ...plugin,
      apply: (ctx: Context, config: C | undefined) => {
        this.#entryIds.set(ctx.fiber, id)
        return plugin.apply(ctx, config as C)
      },
    }
    const fiber = this.context.plugin(boundPlugin, entry.config)
    this.#entries.set(id, fiber)
    try {
      await fiber
      this.#assertOpen()
    } catch (error) {
      if (this.#entries.get(id) === fiber) this.#entries.delete(id)
      await fiber.dispose()
      throw error
    }
    return async () => {
      if (this.#entries.get(id) !== fiber) return
      this.#entries.delete(id)
      await fiber.dispose()
    }
  }

  async beginTurn(request: Partial<MemoryViewRequest> = {}, signal?: AbortSignal): Promise<MemoryTestTurn> {
    this.#assertOpen()
    signal?.throwIfAborted()
    const budget = { ...(request.budget ?? DEFAULT_MEMORY_VIEW_BUDGET) }
    const lease = this.#generations.acquire()
    const controller = new AbortController()
    const abort = () => controller.abort(signal!.reason)
    signal?.addEventListener('abort', abort, { once: true })
    this.#beginnings.add(controller)
    try {
      const view = await lease.generation.compose({
        scope: request.scope ?? { storage: 'custom' },
        scenario: request.scenario ?? 'plugin-test',
        budget,
      }, controller.signal)
      this.#assertOpen()
      let active = true
      const assertActive = () => {
        this.#assertOpen()
        if (!active) throw new Error('Memory test turn is released')
      }
      const release = () => {
        if (!active) return
        active = false
        this.#turns.delete(release)
        lease.release()
      }
      this.#turns.add(release)
      return Object.freeze({
        view,
        executeRoute: async (routeId: string, input: MemoryJsonValue, signal?: AbortSignal) => {
          assertActive()
          const operation = this.#generations.acquire(lease.id)
          try { return await operation.generation.executeRoute(view, routeId, input, signal, budget) }
          finally { operation.release() }
        },
        executeAction: async (offerId: string, input: MemoryJsonValue, authorize: (offer: MemoryActionOffer) => boolean | Promise<boolean>, signal?: AbortSignal) => {
          assertActive()
          const operation = this.#generations.acquire(lease.id)
          try { return await operation.generation.executeAction(view, offerId, input, authorize, signal) }
          finally { operation.release() }
        },
        release,
      })
    } catch (error) {
      lease.release()
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
      this.#beginnings.delete(controller)
    }
  }

  inspect(): MemoryTestDiagnostics {
    return jsonClone(this.#generations.inspect(), 'memory test diagnostics')
  }

  async managementCatalog(scope: MemoryOperationScope = { storage: 'custom' }): Promise<MemorySourceManagementCatalog> {
    this.#assertOpen()
    const lease = this.#generations.acquire()
    try { return await lease.generation.managementCatalog(scope) }
    finally { lease.release() }
  }

  async executeManagement(request: MemorySourceManagementRequest): Promise<MemorySourceManagementResult> {
    this.#assertOpen()
    const lease = this.#generations.acquire()
    try { return await lease.generation.executeManagement(request) }
    finally { lease.release() }
  }

  async managementClient(sourceInstanceKey: string, scopeValue: MemoryViewRequest['scope'] = { storage: 'custom' }): Promise<MemoryTestManagementClient> {
    const scope = structuredClone(scopeValue)
    const instance = (await this.managementCatalog(scope)).sources.find(source => source.sourceInstanceKey === sourceInstanceKey)
    if (instance === undefined) throw new Error(`No managed test Source: ${sourceInstanceKey}`)
    let revision = instance.revision
    const execute = async (mode: 'read' | 'mutate', operation: string, input: MemoryJsonValue, options?: { confirmed: true; expectedRevision?: string }) => {
      const result = await this.executeManagement({
        sourceInstanceKey, scope, mode, operation, input, confirmed: options?.confirmed === true,
        ...(mode === 'read' ? {} : { expectedRevision: options?.expectedRevision ?? revision }),
      })
      revision = result.revision
      return result
    }
    return {
      sourceInstanceKey, get revision() { return revision },
      read: (operation, input = null) => execute('read', operation, input),
      mutate: (operation, input, options) => execute('mutate', operation, input, options),
    }
  }

  dispose(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing
    this.#closed = true
    for (const controller of this.#beginnings) controller.abort(new Error('MemoryCompositionRunner is disposed'))
    for (const release of this.#turns) release()
    this.#closing = (async () => {
      const failures: unknown[] = []
      for (const fiber of [...this.#entries.values()].reverse()) {
        try { await fiber.dispose() } catch (error) { failures.push(error) }
      }
      this.#entries.clear()
      try { await this.context.fiber.dispose() } catch (error) { failures.push(error) }
      if (failures.length > 0) throw new AggregateError(failures, 'MemoryCompositionRunner cleanup failed')
    })()
    return this.#closing
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('MemoryCompositionRunner is disposed')
  }
}

export { DEFAULT_MEMORY_VIEW_BUDGET }

interface ClientArtifactDeclaration {
  id: string
  factory(require: (id: string) => unknown): unknown
}

const artifactRequire = createRequire(import.meta.url)
const ESM_ARTIFACT_CACHE = Symbol.for('dsh-mnemon.testing.esmClientArtifacts')

function esmArtifactCache(): Map<string, { stamp: string; declaration: ClientArtifactDeclaration }> {
  const holder = process as unknown as Record<symbol, Map<string, { stamp: string; declaration: ClientArtifactDeclaration }> | undefined>
  return holder[ESM_ARTIFACT_CACHE] ??= new Map()
}

function artifactFileStamp(path: string): string {
  const stat = statSync(path, { bigint: true })
  if (!stat.isFile()) throw new Error('Expected a DSH Client artifact file')
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function isModuleNamespace(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && Object.getPrototypeOf(value) === null
    && (value as Record<symbol, unknown>)[Symbol.toStringTag] === 'Module'
}

function isClientArtifactDeclaration(value: unknown): value is ClientArtifactDeclaration {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { id?: unknown }).id === 'string'
    && typeof (value as { factory?: unknown }).factory === 'function'
}

function withTemporaryWindow<T>(operation: (hostWindow: Record<string, unknown>) => T): T {
  const host = globalThis as Record<string, unknown>
  const existing = host.window
  if (typeof existing === 'object' && existing !== null) return operation(existing as Record<string, unknown>)
  const hadWindow = Object.prototype.hasOwnProperty.call(host, 'window')
  const previousWindow = Object.getOwnPropertyDescriptor(host, 'window')
  const syntheticWindow: Record<string, unknown> = {}
  Object.defineProperty(host, 'window', { value: syntheticWindow, configurable: true, writable: true, enumerable: true })
  try {
    return operation(syntheticWindow)
  } finally {
    if (hadWindow && previousWindow !== undefined) Object.defineProperty(host, 'window', previousWindow)
    else delete host.window
  }
}

function withModuleLoader<T>(hostWindow: Record<string, unknown>, loader: { load(value: unknown): void }, operation: () => T): T {
  const hadLoader = Object.prototype.hasOwnProperty.call(hostWindow, '__ModuleLoader__')
  const previousLoader = Object.getOwnPropertyDescriptor(hostWindow, '__ModuleLoader__')
  Object.defineProperty(hostWindow, '__ModuleLoader__', { value: loader, configurable: true, writable: true, enumerable: false })
  try {
    return operation()
  } finally {
    if (hadLoader && previousLoader !== undefined) Object.defineProperty(hostWindow, '__ModuleLoader__', previousLoader)
    else delete hostWindow.__ModuleLoader__
  }
}

function requireClientScript(path: string): unknown {
  const key = artifactRequire.resolve(path)
  const prior = artifactRequire.cache[key]
  delete artifactRequire.cache[key]
  try {
    return artifactRequire(key)
  } finally {
    if (prior === undefined) delete artifactRequire.cache[key]
    else artifactRequire.cache[key] = prior
  }
}

function requireCommonJsCopy(path: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'mnemon-testing-'))
  try {
    const script = join(dir, 'client.cjs')
    copyFileSync(path, script)
    return requireClientScript(script)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function loadClientDeclaration(hostWindow: Record<string, unknown>, resolvedPath: string): ClientArtifactDeclaration {
  const stamp = artifactFileStamp(resolvedPath)
  const cache = esmArtifactCache()
  const cached = cache.get(resolvedPath)
  if (cached?.stamp === stamp) return cached.declaration
  let declaration: ClientArtifactDeclaration | undefined
  const loader = {
    load(value: unknown) {
      if (declaration !== undefined || !isClientArtifactDeclaration(value)) {
        throw new Error('Expected exactly one DSH Client artifact declaration')
      }
      declaration = value
    },
  }
  const load = cached !== undefined || !process.features.require_module ? requireCommonJsCopy : requireClientScript
  const loaded = withModuleLoader(hostWindow, loader, () => load(resolvedPath))
  if (declaration === undefined) throw new Error('No DSH Client declaration in artifact')
  if (cached !== undefined || isModuleNamespace(loaded)) cache.set(resolvedPath, { stamp, declaration })
  return declaration
}

export function loadMemoryClientArtifact<T extends object = Record<string, unknown>>(
  path: string | URL,
  dependencies: Readonly<Record<string, unknown>>,
): T {
  const canonicalPath = realpathSync(path instanceof URL ? fileURLToPath(path) : resolve(path))
  return withTemporaryWindow(hostWindow => {
    const declaration = loadClientDeclaration(hostWindow, canonicalPath)
    return declaration.factory(id => {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Missing Client test dependency: ${id}`)
      return dependencies[id]
    }) as T
  })
}
