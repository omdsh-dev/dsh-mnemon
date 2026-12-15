import type { ComposableMemoryTurn, MemoryWakeBindings } from '../core/turns.ts'
import type { MemoryCompositionGeneration } from '../core/composition.ts'
import type { ComposableMemoryView, MemoryActionOffer, MemoryReadGrant, MemoryWake, MemoryViewRoute } from '../core/contracts/index.ts'
import type { MemoryViewInspection } from './view-protocol.ts'
import type { HostAgent } from './dsh.ts'
import type { MnemonRuntimeGraph } from './runtime.ts'
import { memoryTools } from './protocol.ts'
import { generationSourceIndex } from './source-session.ts'
import { ptcMemoryBindings } from './tool-execution.ts'

const ALL_MEMORY_TOOLS = memoryTools()

function namedBindings(kind: 'route' | 'action', available?: ReadonlySet<string>): Record<string, Record<string, string>> {
  const bindings: Record<string, Record<string, string>> = {}
  for (const [name, tool] of ALL_MEMORY_TOOLS) {
    if (available !== undefined && !available.has(name)) continue
    if (tool.sourceTypeId === undefined || tool.operation === undefined || (tool.kind === 'write') !== (kind === 'action')) continue
    const operations = bindings[tool.sourceTypeId] ??= {}
    const listed = operations[tool.operation]
    operations[tool.operation] = listed === undefined ? name : `${listed} / ${name}`
  }
  return bindings
}
const ROUTE_TOOLS = namedBindings('route')
const ACTION_TOOLS = namedBindings('action')
const NAMED_SOURCE_TYPES = [...new Set([...Object.keys(ROUTE_TOOLS), ...Object.keys(ACTION_TOOLS)])]

function fragmentSourceType(fragment: ComposableMemoryView['projection'][number]): string {
  const provenance = fragment.provenance
  if (typeof provenance === 'object' && provenance !== null && !Array.isArray(provenance)) {
    const typeId = provenance.sourceTypeId
    if (typeof typeId === 'string' && typeId.trim() !== '') return typeId
  }
  return fragment.sourceInstanceKey
}

interface ViewPresentationIndex {
  readonly grantsById: ReadonlyMap<string, MemoryReadGrant>
  readonly routesBySource: ReadonlyMap<string, readonly MemoryViewRoute[]>
  readonly actionsBySource: ReadonlyMap<string, readonly MemoryActionOffer[]>
  readonly coversBySource: ReadonlyMap<string, string>
  readonly sourceKeys: readonly string[]
  readonly sections: MemoryWake['sections']
  readonly eagerTexts: readonly string[]
  readonly routeIds: ReadonlySet<string>
  readonly actionIds: ReadonlySet<string>
  readonly routeEntries: ReadonlyArray<{ id: string; operation: string }>
  readonly actionEntries: ReadonlyArray<{ id: string; operation: string }>
  readonly defaultBindings: WeakMap<MemoryCompositionGeneration, MemoryWakeBindings>
  readonly subagentWakes: WeakMap<MemoryCompositionGeneration, MemoryWake>
}

const viewPresentationIndexes = new WeakMap<ComposableMemoryView, ViewPresentationIndex>()

function presentationIndex(view: ComposableMemoryView): ViewPresentationIndex {
  const cached = viewPresentationIndexes.get(view)
  if (cached !== undefined) return cached
  const readGrants = view.readGrants ?? []
  const projection = view.projection ?? []
  const viewRoutes = view.routes ?? []
  const actionOffers = view.actionOffers ?? []
  const grantsById = new Map<string, MemoryReadGrant>()
  for (const grant of readGrants) grantsById.set(grant.id, grant)
  const coversBySource = new Map<string, string>()
  const sourceKeySet = new Set<string>()
  const sections: MemoryWake['sections'] = new Array(projection.length)
  const eagerTexts: string[] = []
  for (let i = 0; i < projection.length; i += 1) {
    const fragment = projection[i]!
    if (fragment.sourceInstanceKey !== undefined) sourceKeySet.add(fragment.sourceInstanceKey)
    sections[i] = { layerId: fragmentSourceType(fragment), mode: fragment.mode, text: fragment.text }
    if (fragment.mode === 'eager' && fragment.text) eagerTexts.push(fragment.text)
    if (fragment.mode === 'routed' && fragment.sourceInstanceKey !== undefined && !coversBySource.has(fragment.sourceInstanceKey)) {
      coversBySource.set(fragment.sourceInstanceKey, fragment.text)
    }
  }
  const routesBySource = new Map<string, MemoryViewRoute[]>()
  const routeIds = new Set<string>()
  const routeEntries = new Array<{ id: string; operation: string }>(viewRoutes.length)
  for (let i = 0; i < viewRoutes.length; i += 1) {
    const route = viewRoutes[i]!
    routeIds.add(route.id)
    routeEntries[i] = { id: route.id, operation: route.sourceRouteId }
    if (route.sourceInstanceKey === undefined) continue
    sourceKeySet.add(route.sourceInstanceKey)
    let bucket = routesBySource.get(route.sourceInstanceKey)
    if (bucket === undefined) {
      bucket = []
      routesBySource.set(route.sourceInstanceKey, bucket)
    }
    bucket.push(route)
  }
  const actionsBySource = new Map<string, MemoryActionOffer[]>()
  const actionIds = new Set<string>()
  const actionEntries = new Array<{ id: string; operation: string }>(actionOffers.length)
  for (let i = 0; i < actionOffers.length; i += 1) {
    const offer = actionOffers[i]!
    actionIds.add(offer.id)
    actionEntries[i] = { id: offer.id, operation: offer.sourceActionId }
    if (offer.sourceInstanceKey === undefined) continue
    sourceKeySet.add(offer.sourceInstanceKey)
    let bucket = actionsBySource.get(offer.sourceInstanceKey)
    if (bucket === undefined) {
      bucket = []
      actionsBySource.set(offer.sourceInstanceKey, bucket)
    }
    bucket.push(offer)
  }
  const built: ViewPresentationIndex = {
    grantsById,
    routesBySource,
    actionsBySource,
    coversBySource,
    sourceKeys: [...sourceKeySet],
    sections,
    eagerTexts,
    routeIds,
    actionIds,
    routeEntries,
    actionEntries,
    defaultBindings: new WeakMap(),
    subagentWakes: new WeakMap(),
  }
  viewPresentationIndexes.set(view, built)
  return built
}

const documentSearchSources = new WeakMap<MemoryWake, string>()

export function documentSearchSource(wake: MemoryWake): string | undefined {
  return documentSearchSources.get(wake)
}

function buildIndexedMemoryWake(view: ComposableMemoryView, bindings: MemoryWakeBindings = {}): MemoryWake {
  const idx = presentationIndex(view)
  let documentSearchSource: string | undefined
  const offers: Array<{
    source: string
    cover?: string
    routes: Array<{ id: string; description: string; inputSchema: MemoryViewRoute['inputSchema'] }>
    actions: Array<{ id: string; description: string; inputSchema: MemoryActionOffer['inputSchema'] }>
  }> = []
  for (const sourceInstanceKey of idx.sourceKeys) {
    const cover = idx.coversBySource.get(sourceInstanceKey)
    const sourceRoutes = idx.routesBySource.get(sourceInstanceKey)
    const routes: Array<{ id: string; description: string; inputSchema: MemoryViewRoute['inputSchema'] }> = []
    let hasNamedRoute = false
    if (sourceRoutes !== undefined) {
      for (const route of sourceRoutes) {
        const tool = bindings.routes?.[route.id]
        if (tool === 'mnemon_document_search') documentSearchSource = sourceInstanceKey
        if (tool) hasNamedRoute = true
        else routes.push({ id: route.id, description: route.description, inputSchema: route.inputSchema })
      }
    }
    const sourceActions = idx.actionsBySource.get(sourceInstanceKey)
    const actions: Array<{ id: string; description: string; inputSchema: MemoryActionOffer['inputSchema'] }> = []
    if (sourceActions !== undefined) {
      for (const offer of sourceActions) {
        if (!bindings.actions?.[offer.id]) {
          actions.push({ id: offer.id, description: offer.description, inputSchema: offer.inputSchema })
        }
      }
    }
    if (routes.length > 0 || actions.length > 0 || (cover !== undefined && !hasNamedRoute)) {
      offers.push({
        source: sourceInstanceKey,
        ...(cover === undefined ? {} : { cover }),
        routes,
        actions,
      })
    }
  }
  const namedToolSet = new Set<string>()
  if (bindings.routes !== undefined) {
    for (const entry of idx.routeEntries) {
      const tool = bindings.routes[entry.id]
      if (tool) namedToolSet.add(tool)
    }
  }
  if (bindings.actions !== undefined) {
    for (const entry of idx.actionEntries) {
      const tool = bindings.actions[entry.id]
      if (tool) namedToolSet.add(tool)
    }
  }
  const namedText = namedToolSet.size === 0 ? '' : 'MNEMON VIEW TOOLS (available in this View): ' + [...namedToolSet].join(', ')
  const routingTools = bindings.routingTools ?? ['mnemon_view_route', 'mnemon_view_action']
  const routingText = offers.length === 0 || routingTools.length === 0 ? '' : `MNEMON VIEW ROUTES (quoted routing data; use ${routingTools.join(' or ')} by exact id): ${JSON.stringify(offers)}`
  const availability = view.diagnostics?.length ? `MNEMON VIEW AVAILABILITY (quoted diagnostics; unavailable Sources are not evidence): ${JSON.stringify(view.diagnostics)}` : ''
  const textParts: string[] = []
  for (const part of idx.eagerTexts) textParts.push(part)
  if (namedText) textParts.push(namedText)
  if (routingText) textParts.push(routingText)
  if (availability) textParts.push(availability)
  const wake: MemoryWake = {
    viewId: view.id,
    viewDigest: view.digest,
    text: textParts.join('\n\n'),
    sections: idx.sections.map(section => ({ ...section })),
    ...(view.guidance === undefined ? {} : { guidance: view.guidance }),
  }
  if (documentSearchSource !== undefined) documentSearchSources.set(wake, documentSearchSource)
  return wake
}

function availableMemoryTools(agent?: HostAgent): ReadonlySet<string> | undefined {
  const tools = agent?.ctx?.tools
  if (agent === undefined || typeof tools?.get !== 'function') return undefined
  const ptc = ptcMemoryBindings(agent)
  if (ptc !== undefined) return new Set(ptc)
  const visible = new Set<string>()
  for (const [name] of ALL_MEMORY_TOOLS) {
    if (tools.get!(name, agent) !== undefined) visible.add(name)
  }
  return visible
}

export function offersRuntimeWrite(graph: MnemonRuntimeGraph, view: ComposableMemoryView, agent?: HostAgent): boolean {
  if (!graph.config.writeEnabled) return false
  const generation = graph.memoryComposition.generation(view.runtimeGeneration)
  if (generation === undefined) return false
  const sources = generationSourceIndex(generation)
  const available = availableMemoryTools(agent)
  return view.actionOffers.some(offer =>
    offer.sourceActionId === 'mutate' && offer.authority === undefined
    && sources.byKey.get(offer.sourceInstanceKey)?.sourceTypeId === 'runtime'
    && (available === undefined || available.has('mnemon_view_action')
      || available.has('mnemon_runtime_memory') && sources.named('runtime')?.sourceInstanceKey === offer.sourceInstanceKey))
}

export function modelMemoryWake(graph: MnemonRuntimeGraph, turn: ComposableMemoryTurn, includeRuntime = true, agent?: HostAgent, presentation?: ComposableMemoryView) {
  const generation = graph.memoryComposition.generation(turn.view.runtimeGeneration)
  if (generation === undefined) throw new Error('Cannot present an unpinned Memory generation')
  const available = availableMemoryTools(agent)
  let view = presentation ?? turn.view
  if (presentation === undefined && !includeRuntime && available === undefined) {
    const idx = presentationIndex(view)
    const cachedWake = idx.subagentWakes.get(generation)
    if (cachedWake !== undefined) return cachedWake
    const bindings = memoryWakeBindings(generation, view)
    const runtimeSources = generationSourceIndex(generation).byType.get('runtime') ?? []
    const runtimeKeys = new Set(runtimeSources.map(source => source.sourceInstanceKey))
    const filteredView = runtimeKeys.size === 0 ? view : { ...view, projection: view.projection.filter(fragment => !runtimeKeys.has(fragment.sourceInstanceKey)) }
    const wake = buildIndexedMemoryWake(filteredView, bindings)
    idx.subagentWakes.set(generation, wake)
    return wake
  }
  const bindings = memoryWakeBindings(generation, view, available)
  if (presentation === undefined && includeRuntime && available === undefined) return graph.composableTurns.memoryWake(turn.view.id, bindings)
  if (!includeRuntime) {
    const runtimeSources = generationSourceIndex(generation).byType.get('runtime') ?? []
    const runtimeKeys = new Set(runtimeSources.map(source => source.sourceInstanceKey))
    view = { ...view, projection: view.projection.filter(fragment => !runtimeKeys.has(fragment.sourceInstanceKey)) }
  }
  if (available !== undefined) {
    view = {
      ...view,
      routes: view.routes.filter(route => bindings.routes?.[route.id] !== undefined || available.has('mnemon_view_route')),
      actionOffers: view.actionOffers.filter(action => bindings.actions?.[action.id] !== undefined || available.has('mnemon_view_action')),
    }
  }
  return buildIndexedMemoryWake(view, bindings)
}

export function presentMemoryWake(generation: MemoryCompositionGeneration, view: ComposableMemoryView) {
  return buildIndexedMemoryWake(view, memoryWakeBindings(generation, view))
}

export function unofferedViewId(graph: MnemonRuntimeGraph, turn: ComposableMemoryTurn, kind: 'route' | 'action', id: unknown, agent?: HostAgent): string | undefined {
  const label = kind === 'route' ? 'memory View Route' : 'memory ActionOffer'
  if (typeof id !== 'string' || id === '') return `${label} needs ${kind === 'route' ? 'routeId' : 'offerId'}, the exact id of one it offers`
  const view = turn.view
  const idx = presentationIndex(view)
  if ((kind === 'route' ? idx.routeIds : idx.actionIds).has(id)) return undefined
  const offered = kind === 'route' ? idx.routeEntries : idx.actionEntries
  const generation = graph.memoryComposition.generation(view.runtimeGeneration)
  const available = availableMemoryTools(agent)
  const bindings = generation === undefined ? {} : memoryWakeBindings(generation, view, available)
  const named = (kind === 'route' ? bindings.routes : bindings.actions) ?? {}
  const slashIndex = id.lastIndexOf('/')
  const short = slashIndex < 0 ? id : id.slice(slashIndex + 1)
  const toolSet = new Set<string>()
  for (const entry of offered) {
    const toolName = named[entry.id]
    if (toolName === undefined) continue
    const entrySlash = entry.id.lastIndexOf('/')
    const entryShort = entrySlash < 0 ? entry.id : entry.id.slice(entrySlash + 1)
    if (entry.operation === short || entryShort === short) toolSet.add(toolName)
  }
  if (toolSet.size > 0) return `${label} is unavailable: ${id}; this View offers it as ${[...toolSet].join(' and ')}, so call that tool`
  const dispatch = kind === 'route' ? 'mnemon_view_route' : 'mnemon_view_action'
  if (available?.has(dispatch) === false) {
    return `${label} is unavailable: ${id}; MNEMON VIEW ROUTES offers none by id this turn, only the named tools in MNEMON VIEW TOOLS`
  }
  const shown: string[] = []
  const near: string[] = []
  for (const entry of offered) {
    if (named[entry.id] !== undefined) continue
    shown.push(entry.id)
    const entrySlash = entry.id.lastIndexOf('/')
    const entryShort = entrySlash < 0 ? entry.id : entry.id.slice(entrySlash + 1)
    if (entryShort === short) near.push(entry.id)
  }
  if (shown.length === 0) return `${label} is unavailable: ${id}; MNEMON VIEW ROUTES offers none by id this turn, only the named tools in MNEMON VIEW TOOLS`
  if (near.length === 1) return `${label} is unavailable: ${id}; ids are exact as MNEMON VIEW ROUTES lists them: ${JSON.stringify(near[0])}`
  const nearSet = near.length === 0 ? undefined : new Set(near)
  const preview: string[] = []
  for (const item of near) {
    preview.push(JSON.stringify(item))
    if (preview.length >= 12) break
  }
  if (preview.length < 12) {
    for (const candidate of shown) {
      if (nearSet?.has(candidate)) continue
      preview.push(JSON.stringify(candidate))
      if (preview.length >= 12) break
    }
  }
  return `${label} is unavailable: ${id}; MNEMON VIEW ROUTES offers ${preview.join(', ')}${shown.length > 12 ? ` and ${shown.length - 12} more` : ''}`
}

function memoryWakeBindings(generation: MemoryCompositionGeneration, view: ComposableMemoryView, available?: ReadonlySet<string>): MemoryWakeBindings {
  const idx = presentationIndex(view)
  if (available === undefined) {
    const cached = idx.defaultBindings.get(generation)
    if (cached !== undefined) return cached
  }
  const routeTools = available === undefined ? ROUTE_TOOLS : namedBindings('route', available)
  const actionTools = available === undefined ? ACTION_TOOLS : namedBindings('action', available)
  const sources = generationSourceIndex(generation)
  const routes: Record<string, string> = {}, actions: Record<string, string> = {}
  for (const typeId of NAMED_SOURCE_TYPES) {
    const selected = sources.named(typeId)
    if (selected === undefined) continue
    const expectedSchema = `dsh-mnemon.${typeId}/v1`
    const typeRouteTools = routeTools[typeId]
    if (typeRouteTools !== undefined) {
      for (const route of idx.routesBySource.get(selected.sourceInstanceKey) ?? []) {
        const grant = idx.grantsById.get(route.readGrantId)
        if (grant?.schema !== expectedSchema) continue
        const tool = typeRouteTools[route.sourceRouteId]
        if (tool !== undefined) routes[route.id] = tool
      }
    }
    const typeActionTools = actionTools[typeId]
    if (typeActionTools !== undefined) {
      for (const action of idx.actionsBySource.get(selected.sourceInstanceKey) ?? []) {
        const tool = typeActionTools[action.sourceActionId]
        if (tool !== undefined) actions[action.id] = tool
      }
    }
  }
  const result: MemoryWakeBindings = {
    routes,
    actions,
    ...(available === undefined ? {} : { routingTools: ['mnemon_view_route', 'mnemon_view_action'].filter(name => available.has(name)) }),
  }
  if (available === undefined) idx.defaultBindings.set(generation, result)
  return result
}

export function inspectMemoryView(generation: MemoryCompositionGeneration, view: ComposableMemoryView, state: MemoryViewInspection['state'], turn?: number, memoryText?: string): MemoryViewInspection {
  return {
    id: view.id,
    digest: view.digest,
    generationId: view.runtimeGeneration,
    createdAt: view.createdAt,
    state,
    ...(turn === undefined ? {} : { turn }),
    strategyTypeId: view.strategyTypeId,
    strategyInstanceKey: view.strategyInstanceKey,
    extensions: view.strategyExtensions === undefined ? [] : structuredClone(view.strategyExtensions),
    projection: view.projection.map(({ id, sourceInstanceKey, mode, text, revision }) => ({ id, sourceInstanceKey, mode, text, revision })),
    sourcePresentations: view.sourcePresentations === undefined ? [] : structuredClone(view.sourcePresentations),
    routes: view.routes.map(({ id, sourceInstanceKey, sourceRouteId, description, maxCalls }) => ({ id, sourceInstanceKey, operationId: sourceRouteId, description, maxCalls })),
    actions: view.actionOffers.map(({ id, sourceInstanceKey, sourceActionId, description }) => ({ id, sourceInstanceKey, operationId: sourceActionId, description })),
    memoryText: memoryText ?? presentMemoryWake(generation, view).text,
    ...(view.guidance === undefined ? {} : { guidance: structuredClone(view.guidance) }),
    diagnostics: (view.diagnostics ?? []).map(diagnostic => diagnostic.message),
  }
}
