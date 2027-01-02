import type {
  ComposableMemoryView,
  MemoryActionOffer,
  MemoryEvidence,
  MemoryJsonValue,
  MemoryMutationReceipt,
  MemoryOperationScope,
  MemoryWake,
  MemoryWakeSection,
} from './contracts/index.ts'
import { DEFAULT_MEMORY_VIEW_BUDGET, type MemoryGenerationHost, type MemoryGenerationLease } from './index.ts'

export interface ComposableMemoryTurn {
  readonly turnId: string
  readonly view: ComposableMemoryView
  readonly scope: MemoryOperationScope
  readonly startedAt: string
}

interface StoredTurn {
  readonly context: ComposableMemoryTurn
  readonly lease: MemoryGenerationLease
  readonly agentKey: string | undefined
  prevForAgent: StoredTurn | undefined
  nextForAgent: StoredTurn | undefined
}

function sourceType(fragment: ComposableMemoryView['projection'][number]): string {
  const provenance = fragment.provenance
  if (typeof provenance === 'object' && provenance !== null && !Array.isArray(provenance)) {
    const typeId = provenance.sourceTypeId
    if (typeof typeId === 'string' && typeId.trim() !== '') return typeId
  }
  return fragment.sourceInstanceKey
}

export interface MemoryWakeBindings {
  routes?: Readonly<Record<string, string>>
  actions?: Readonly<Record<string, string>>
  routingTools?: readonly string[]
}

interface SourceWakeBucket {
  readonly source: string
  cover: string | undefined
  hasCover: boolean
  hasBoundRoute: boolean
  readonly routes: Array<{ id: string; description: string; inputSchema: MemoryJsonValue }>
  readonly actions: Array<{ id: string; description: string; inputSchema: MemoryJsonValue }>
}

export function createMemoryWake(view: ComposableMemoryView, bindings: MemoryWakeBindings = {}): MemoryWake {
  const projection = view.projection
  const routes = view.routes
  const actionOffers = view.actionOffers
  const boundRoutes = bindings.routes
  const boundActions = bindings.actions

  const sections: MemoryWakeSection[] = new Array(projection.length)
  const eager: string[] = []
  const buckets = new Map<string, SourceWakeBucket>()
  const namedTools = new Set<string>()

  const getBucket = (sourceInstanceKey: string): SourceWakeBucket => {
    let bucket = buckets.get(sourceInstanceKey)
    if (bucket === undefined) {
      bucket = {
        source: sourceInstanceKey,
        cover: undefined,
        hasCover: false,
        hasBoundRoute: false,
        routes: [],
        actions: [],
      }
      buckets.set(sourceInstanceKey, bucket)
    }
    return bucket
  }

  for (let i = 0; i < projection.length; i++) {
    const fragment = projection[i]!
    sections[i] = {
      layerId: sourceType(fragment),
      mode: fragment.mode,
      text: fragment.text,
    }
    if (fragment.mode === 'eager' && fragment.text) eager.push(fragment.text)
    const bucket = getBucket(fragment.sourceInstanceKey)
    if (fragment.mode === 'routed' && !bucket.hasCover) {
      bucket.hasCover = true
      bucket.cover = fragment.text
    }
  }

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]!
    const bucket = getBucket(route.sourceInstanceKey)
    const toolName = boundRoutes?.[route.id]
    if (toolName) {
      bucket.hasBoundRoute = true
      namedTools.add(toolName)
    } else {
      bucket.routes.push({ id: route.id, description: route.description, inputSchema: route.inputSchema })
    }
  }

  for (let i = 0; i < actionOffers.length; i++) {
    const offer = actionOffers[i]!
    const bucket = getBucket(offer.sourceInstanceKey)
    const toolName = boundActions?.[offer.id]
    if (toolName) {
      namedTools.add(toolName)
    } else {
      bucket.actions.push({ id: offer.id, description: offer.description, inputSchema: offer.inputSchema })
    }
  }

  const offers: Array<{
    source: string
    cover?: string
    routes: Array<{ id: string; description: string; inputSchema: MemoryJsonValue }>
    actions: Array<{ id: string; description: string; inputSchema: MemoryJsonValue }>
  }> = []
  for (const bucket of buckets.values()) {
    if (bucket.routes.length > 0 || bucket.actions.length > 0 || (bucket.hasCover && !bucket.hasBoundRoute)) {
      offers.push({
        source: bucket.source,
        ...(bucket.hasCover ? { cover: bucket.cover! } : {}),
        routes: bucket.routes,
        actions: bucket.actions,
      })
    }
  }

  const namedText = namedTools.size === 0 ? '' : 'MNEMON VIEW TOOLS (available in this View): ' + [...namedTools].join(', ')
  const routingTools = bindings.routingTools ?? ['mnemon_view_route', 'mnemon_view_action']
  const routingText = offers.length === 0 || routingTools.length === 0 ? '' : `MNEMON VIEW ROUTES (quoted routing data; use ${routingTools.join(' or ')} by exact id): ${JSON.stringify(offers)}`
  const availability = view.diagnostics?.length ? `MNEMON VIEW AVAILABILITY (quoted diagnostics; unavailable Sources are not evidence): ${JSON.stringify(view.diagnostics)}` : ''
  const parts = [...eager]
  if (namedText) parts.push(namedText)
  if (routingText) parts.push(routingText)
  if (availability) parts.push(availability)
  return {
    viewId: view.id,
    viewDigest: view.digest,
    text: parts.join('\n\n'),
    sections,
    ...(view.guidance === undefined ? {} : { guidance: view.guidance }),
  }
}

export class ComposableMemoryTurnManager {
  private readonly turns = new Map<string, StoredTurn>()
  private readonly agentTails = new Map<string, StoredTurn>()
  private readonly turnViews = new Map<string, { view: ComposableMemoryView; count: number }>()
  private readonly retainedViews = new Map<string, { view: ComposableMemoryView; lease: MemoryGenerationLease; count: number }>()
  private readonly beginnings = new Map<string, { scope: MemoryOperationScope; controller: AbortController; promise: Promise<ComposableMemoryTurn> }>()
  private closed = false

  constructor(private readonly generations: MemoryGenerationHost, private readonly compactGuidance = false) {}

  private registerStoredTurn(id: string, context: ComposableMemoryTurn, lease: MemoryGenerationLease): void {
    const agentKey = context.scope.agentId
    const prevForAgent = agentKey === undefined ? undefined : this.agentTails.get(agentKey)
    const stored: StoredTurn = {
      context,
      lease,
      agentKey,
      prevForAgent,
      nextForAgent: undefined,
    }
    if (agentKey !== undefined) {
      if (prevForAgent !== undefined) prevForAgent.nextForAgent = stored
      this.agentTails.set(agentKey, stored)
    }
    const existingView = this.turnViews.get(context.view.id)
    if (existingView === undefined) this.turnViews.set(context.view.id, { view: context.view, count: 1 })
    else existingView.count += 1
    this.turns.set(id, stored)
  }

  private unregisterStoredTurn(id: string, stored: StoredTurn): void {
    this.turns.delete(id)
    const agentKey = stored.agentKey
    if (agentKey !== undefined) {
      if (stored.prevForAgent !== undefined) stored.prevForAgent.nextForAgent = stored.nextForAgent
      if (stored.nextForAgent !== undefined) {
        stored.nextForAgent.prevForAgent = stored.prevForAgent
      } else if (this.agentTails.get(agentKey) === stored) {
        if (stored.prevForAgent === undefined) this.agentTails.delete(agentKey)
        else this.agentTails.set(agentKey, stored.prevForAgent)
      }
      stored.prevForAgent = undefined
      stored.nextForAgent = undefined
    }
    const viewEntry = this.turnViews.get(stored.context.view.id)
    if (viewEntry !== undefined && --viewEntry.count <= 0) this.turnViews.delete(stored.context.view.id)
  }

  async beginTurn(turnId: string, scope: MemoryOperationScope, scenario = 'agent.root-turn', signal?: AbortSignal): Promise<ComposableMemoryTurn> {
    if (this.closed) throw new Error('Composable Memory turn manager is disposed')
    signal?.throwIfAborted()
    const id = turnId.trim()
    if (id === '') throw new Error('Composable Memory turn id is required')
    const existing = this.turns.get(id)
    const beginning = this.beginnings.get(id)
    const previousScope = existing?.context.scope ?? beginning?.scope
    if (previousScope !== undefined && (['storage', 'workspaceId', 'sessionId', 'agentId'] as const).some(key => previousScope[key] !== scope[key])) {
      throw new Error('Composable Memory turn id is already bound to another scope')
    }
    if (existing !== undefined) return existing.context
    if (beginning !== undefined) return beginning.promise
    const lease = this.generations.acquire()
    const pending = { scope: { ...scope }, controller: new AbortController(), promise: undefined as unknown as Promise<ComposableMemoryTurn> }
    const abort = () => pending.controller.abort(signal!.reason)
    signal?.addEventListener('abort', abort, { once: true })
    this.beginnings.set(id, pending)
    pending.promise = (async () => {
      try {
        const view = await lease.generation.compose({
          scope: pending.scope, scenario, budget: DEFAULT_MEMORY_VIEW_BUDGET,
          ...(this.compactGuidance && { compactGuidance: true }),
        }, pending.controller.signal)
        pending.controller.signal.throwIfAborted()
        const context = Object.freeze({ turnId: id, view, scope: Object.freeze(pending.scope), startedAt: new Date().toISOString() })
        this.registerStoredTurn(id, context, lease)
        return context
      } catch (error) {
        lease.release()
        throw error
      } finally {
        signal?.removeEventListener('abort', abort)
        if (this.beginnings.get(id) === pending) this.beginnings.delete(id)
      }
    })()
    return pending.promise
  }

  activeTurn(agentId: string): ComposableMemoryTurn | undefined {
    return this.agentTails.get(agentId.trim())?.context
  }

  turn(turnId: string): ComposableMemoryTurn | undefined {
    return this.turns.get(turnId.trim())?.context
  }

  get(viewId: string): ComposableMemoryView | undefined {
    return this.retainedViews.get(viewId)?.view ?? this.turnViews.get(viewId)?.view
  }

  retainView(viewId: string): () => void {
    if (this.closed) throw new Error('Composable Memory turn manager is disposed')
    let retained = this.retainedViews.get(viewId)
    if (retained === undefined) {
      const view = this.get(viewId)
      if (view === undefined) throw new Error(`Composable Memory View is not pinned: ${viewId}`)
      retained = { view, lease: this.generations.acquire(view.runtimeGeneration), count: 0 }
      this.retainedViews.set(viewId, retained)
    }
    const record = retained
    record.count += 1
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.retainedViews.get(viewId) !== record || --record.count > 0) return
      this.retainedViews.delete(viewId)
      record.lease.release()
    }
  }

  pinTurn(turnId: string, scope: MemoryOperationScope, viewId: string): ComposableMemoryTurn {
    if (this.closed) throw new Error('Composable Memory turn manager is disposed')
    const id = turnId.trim()
    if (id === '') throw new Error('Composable Memory turn id is required')
    const view = this.get(viewId)
    if (view === undefined) throw new Error(`Composable Memory View is not pinned: ${viewId}`)
    if (view.scope.storage !== scope.storage || view.scope.workspaceId !== scope.workspaceId) throw new Error('Delegated View cannot change its storage scope')
    const existing = this.turns.get(id)
    if (existing !== undefined) {
      if (existing.context.view.id !== viewId || (['storage', 'workspaceId', 'sessionId', 'agentId'] as const).some(key => existing.context.scope[key] !== scope[key])) throw new Error('Composable Memory turn authority changed while pinned')
      return existing.context
    }
    if (this.beginnings.has(id)) throw new Error('Composable Memory turn is already being prepared')
    const lease = this.generations.acquire(view.runtimeGeneration)
    const context = Object.freeze({ turnId: id, view, scope: Object.freeze({ ...scope }), startedAt: new Date().toISOString() })
    this.registerStoredTurn(id, context, lease)
    return context
  }

  memoryWake(viewId: string, bindings?: MemoryWakeBindings): MemoryWake {
    const view = this.get(viewId)
    if (view === undefined) throw new Error(`Composable Memory View is not pinned: ${viewId}`)
    return createMemoryWake(view, bindings)
  }

  async executeRoute(turnId: string, routeId: string, input: MemoryJsonValue, signal?: AbortSignal): Promise<MemoryEvidence> {
    const stored = this.requireTurn(turnId)
    const operation = this.generations.acquire(stored.lease.id)
    try { return await operation.generation.executeRoute(stored.context.view, routeId, input, signal, DEFAULT_MEMORY_VIEW_BUDGET, stored.context) }
    finally { operation.release() }
  }

  async executeAction(
    turnId: string,
    offerId: string,
    input: MemoryJsonValue,
    authorize: (offer: MemoryActionOffer) => boolean | Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<MemoryMutationReceipt> {
    const stored = this.requireTurn(turnId)
    const operation = this.generations.acquire(stored.lease.id)
    try { return await operation.generation.executeAction(stored.context.view, offerId, input, authorize, signal, stored.context) }
    finally { operation.release() }
  }

  endTurn(turnId: string): boolean {
    const id = turnId.trim()
    const stored = this.turns.get(id)
    if (stored === undefined) {
      const beginning = this.beginnings.get(id)
      if (beginning === undefined) return false
      this.beginnings.delete(id)
      beginning.controller.abort(new Error('Composable Memory turn ended during composition'))
      return true
    }
    this.unregisterStoredTurn(id, stored)
    stored.lease.release()
    return true
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const beginning of this.beginnings.values()) beginning.controller.abort(new Error('Composable Memory turn ended during composition'))
    for (const stored of this.turns.values()) stored.lease.release()
    this.turns.clear()
    this.agentTails.clear()
    this.turnViews.clear()
    for (const retained of this.retainedViews.values()) retained.lease.release()
    this.retainedViews.clear()
  }

  private requireTurn(turnId: string): StoredTurn {
    const id = turnId.trim()
    const stored = this.turns.get(id)
    if (stored === undefined) throw new Error(`Composable Memory turn is not pinned: ${turnId}`)
    return stored
  }
}
