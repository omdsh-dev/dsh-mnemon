import { namedToolInstance } from './protocol.ts'
import type {
  ComposableMemoryView,
  MemoryActionOffer,
  MemoryEvidence,
  MemoryJsonValue,
  MemoryMutationReceipt,
  MemoryOperationScope,
  MemorySourceManagementRequest,
  MemoryViewRoute,
} from '../core/contracts/index.ts'
import type { MemoryGenerationHost } from '../core/index.ts'
import type { ComposableMemoryTurn, ComposableMemoryTurnManager } from '../core/turns.ts'
import type { MemoryCompositionGeneration } from '../core/composition.ts'

type GenerationSource = ReturnType<MemoryCompositionGeneration['sourceInstances']>[number]

export interface GenerationSourceIndex {
  readonly byKey: ReadonlyMap<string, GenerationSource>
  readonly byType: ReadonlyMap<string, readonly GenerationSource[]>
  named(typeId: string): GenerationSource | undefined
}

const generationIndexes = new WeakMap<MemoryCompositionGeneration, GenerationSourceIndex>()

export function generationSourceIndex(generation: MemoryCompositionGeneration): GenerationSourceIndex {
  const cached = generationIndexes.get(generation)
  if (cached !== undefined) return cached
  const byKey = new Map<string, GenerationSource>()
  const byType = new Map<string, GenerationSource[]>()
  const namedCache = new Map<string, GenerationSource | null>()
  for (const source of generation.sourceInstances()) {
    byKey.set(source.sourceInstanceKey, source)
    let bucket = byType.get(source.sourceTypeId)
    if (bucket === undefined) {
      bucket = []
      byType.set(source.sourceTypeId, bucket)
    }
    bucket.push(source)
  }
  const built: GenerationSourceIndex = {
    byKey,
    byType,
    named(typeId: string) {
      const hit = namedCache.get(typeId)
      if (hit !== undefined) return hit ?? undefined
      const selected = namedToolInstance(byType.get(typeId) ?? [], typeId)
      namedCache.set(typeId, selected ?? null)
      return selected
    },
  }
  generationIndexes.set(generation, built)
  return built
}

interface ViewDispatchLookup {
  route(sourceInstanceKey: string, routeId: string): MemoryViewRoute | undefined
  offer(sourceInstanceKey: string, actionId: string): MemoryActionOffer | undefined
  offerById(offerId: string): MemoryActionOffer | undefined
}

const viewDispatches = new WeakMap<ComposableMemoryView, ViewDispatchLookup>()

export function viewDispatchLookup(view: ComposableMemoryView): ViewDispatchLookup {
  const cached = viewDispatches.get(view)
  if (cached !== undefined) return cached
  let routesByPair: Map<string, MemoryViewRoute> | undefined
  let offersByPair: Map<string, MemoryActionOffer> | undefined
  let offersById: Map<string, MemoryActionOffer> | undefined
  const built: ViewDispatchLookup = {
    route(sourceInstanceKey: string, routeId: string) {
      if (routesByPair === undefined) {
        routesByPair = new Map()
        for (const item of view.routes ?? []) {
          const key = `${item.sourceInstanceKey}\0${item.sourceRouteId}`
          if (!routesByPair.has(key)) routesByPair.set(key, item)
        }
      }
      return routesByPair.get(`${sourceInstanceKey}\0${routeId}`)
    },
    offer(sourceInstanceKey: string, actionId: string) {
      if (offersByPair === undefined) {
        offersByPair = new Map()
        for (const item of view.actionOffers ?? []) {
          const key = `${item.sourceInstanceKey}\0${item.sourceActionId}`
          if (!offersByPair.has(key)) offersByPair.set(key, item)
        }
      }
      return offersByPair.get(`${sourceInstanceKey}\0${actionId}`)
    },
    offerById(offerId: string) {
      if (offersById === undefined) {
        offersById = new Map()
        for (const item of view.actionOffers ?? []) offersById.set(item.id, item)
      }
      return offersById.get(offerId)
    },
  }
  viewDispatches.set(view, built)
  return built
}

export class SourceSession {
  constructor(
    private readonly generations: MemoryGenerationHost,
    private readonly turns: ComposableMemoryTurnManager,
    readonly typeId: string,
    readonly scope: MemoryOperationScope,
    private readonly pinnedTurn?: ComposableMemoryTurn,
    private readonly instanceKey?: string,
    private readonly generation?: MemoryCompositionGeneration,
  ) {}

  forTurn(turn: ComposableMemoryTurn): SourceSession {
    if (turn.scope.agentId !== this.scope.agentId || turn.scope.sessionId !== this.scope.sessionId
      || turn.scope.storage !== this.scope.storage || turn.scope.workspaceId !== this.scope.workspaceId) throw new Error('Source session scope does not match the pinned turn')
    return new SourceSession(this.generations, this.turns, this.typeId, this.scope, turn, this.instanceKey, this.generation)
  }

  forInstance(instanceKey: string): SourceSession {
    return new SourceSession(this.generations, this.turns, this.typeId, this.scope, this.pinnedTurn, instanceKey, this.generation)
  }

  forGeneration(generation: MemoryCompositionGeneration): SourceSession {
    return new SourceSession(this.generations, this.turns, this.typeId, this.scope, this.pinnedTurn, this.instanceKey, generation)
  }

  read<T>(operation: string, input: unknown = null, signal?: AbortSignal): Promise<T> {
    return this.execute<T>('read', operation, input, signal)
  }

  identity() {
    return this.selected(this.activeTurn())
  }
  mutate<T>(operation: string, input: unknown, signal?: AbortSignal): Promise<T> {
    return this.execute<T>('mutate', operation, input, signal)
  }

  mutateResult<T>(operation: string, input: unknown, signal?: AbortSignal): Promise<{ revision: string; value: T }> {
    return this.executeResult<T>('mutate', operation, input, signal)
  }

  async route(routeId: string, input: unknown, signal?: AbortSignal): Promise<MemoryEvidence> {
    const turn = this.requireTurn()
    const source = await this.selected(turn)
    const route = viewDispatchLookup(turn.view).route(source.sourceInstanceKey, routeId)
    if (route === undefined) throw new Error('Source Route is not offered by the current View: ' + this.typeId + '/' + routeId)
    this.assertTurn(turn)
    return this.turns.executeRoute(turn.turnId, route.id, json(input), signal)
  }
  async action(actionId: string, input: unknown, authorize: (offer: MemoryActionOffer) => boolean, signal?: AbortSignal): Promise<MemoryMutationReceipt> {
    const turn = this.requireTurn()
    const offer = await this.offeredAction(turn, actionId)
    return this.turns.executeAction(turn.turnId, offer.id, json(input), authorize, signal)
  }
  async assertActionOffered(actionId: string, authorize: (offer: MemoryActionOffer) => boolean): Promise<void> {
    const offer = await this.offeredAction(this.requireTurn(), actionId)
    if (!authorize(offer)) throw new Error('memory ActionOffer is not currently authorized: ' + offer.id)
  }
  private async offeredAction(turn: ComposableMemoryTurn, actionId: string): Promise<MemoryActionOffer> {
    const source = await this.selected(turn)
    const offer = viewDispatchLookup(turn.view).offer(source.sourceInstanceKey, actionId)
    if (offer === undefined) throw new Error('Source Action is not offered by the current View: ' + this.typeId + '/' + actionId)
    this.assertTurn(turn)
    return offer
  }
  private activeTurn(): ComposableMemoryTurn | undefined {
    if (this.pinnedTurn !== undefined) {
      this.assertTurn(this.pinnedTurn)
      return this.pinnedTurn
    }
    return this.scope.agentId === undefined ? undefined : this.turns.activeTurn(this.scope.agentId)
  }
  private assertTurn(turn: ComposableMemoryTurn): void {
    if (this.turns.turn(turn.turnId) !== turn) throw new Error('Memory operation belongs to an ended turn')
  }
  private requireTurn(): ComposableMemoryTurn {
    const turn = this.activeTurn()
    if (turn === undefined) throw new Error('Memory operation requires the View pinned to the current turn')
    return turn
  }
  private async selected(turn?: ComposableMemoryTurn) {
    if (this.generation !== undefined) return this.select(this.generation)
    const lease = this.generations.acquire(turn?.view.runtimeGeneration)
    try { return await this.select(lease.generation) } finally { lease.release() }
  }
  private select(generation: MemoryCompositionGeneration) {
    const index = generationSourceIndex(generation)
    const candidates = index.byType.get(this.typeId) ?? []
    let source: GenerationSource | undefined
    if (this.instanceKey !== undefined) {
      const candidate = index.byKey.get(this.instanceKey)
      source = candidate?.sourceTypeId === this.typeId ? candidate : undefined
    } else {
      source = index.named(this.typeId)
    }
    if (source === undefined) throw new Error('Source ' + this.typeId + ' is ' + (candidates.length === 0 ? 'not installed' : 'ambiguous; select an explicit instance'))
    return source
  }
  private async execute<T>(mode: MemorySourceManagementRequest['mode'], operation: string, input: unknown, signal?: AbortSignal): Promise<T> {
    return (await this.executeResult<T>(mode, operation, input, signal)).value
  }

  private async executeResult<T>(mode: MemorySourceManagementRequest['mode'], operation: string, input: unknown, signal?: AbortSignal): Promise<{ revision: string; value: T }> {
    const turn = this.activeTurn()
    const lease = this.generation === undefined ? this.generations.acquire(turn?.view.runtimeGeneration) : undefined
    const generation = this.generation ?? lease!.generation
    try {
      const source = await this.select(generation)
      const expectedRevision = mode === 'mutate' ? await generation.managementRevision(source.sourceInstanceKey, this.scope, signal) : undefined
      if (turn !== undefined) this.assertTurn(turn)
      const result = await generation.executeManagement({
        sourceInstanceKey: source.sourceInstanceKey, scope: this.scope, mode, operation, input: json(input),
        confirmed: mode === 'mutate',
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(signal === undefined ? {} : { signal }),
      })
      return { revision: result.revision, value: result.value as T }
    } finally { lease?.release() }
  }
}

function json(input: unknown): MemoryJsonValue {
  if (input === null || typeof input === 'string' || typeof input === 'boolean') return input
  if (typeof input === 'number' && Number.isFinite(input)) return input
  return JSON.parse(JSON.stringify(input)) as MemoryJsonValue
}

export function sourceFailure<T extends { code: string }>(value: unknown, code: T['code']): value is T {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && 'code' in value && value.code === code
}
