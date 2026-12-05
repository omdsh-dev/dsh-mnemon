import { createMemoryWake, type ComposableMemoryTurn, type MemoryWakeBindings } from '../core/turns.ts'
import type { MemoryCompositionGeneration } from '../core/composition.ts'
import type { ComposableMemoryView } from '../core/contracts/index.ts'
import type { MemoryViewInspection } from './view-protocol.ts'
import type { HostAgent } from './dsh.ts'
import type { MnemonRuntimeGraph } from './runtime.ts'
import { memoryTools, namedToolInstance } from './protocol.ts'
import { ptcMemoryBindings } from './tool-execution.ts'

function namedBindings(kind: 'route' | 'action', available?: ReadonlySet<string>): Record<string, Record<string, string>> {
  const bindings: Record<string, Record<string, string>> = {}
  for (const [name, tool] of memoryTools()) {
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

function availableMemoryTools(agent?: HostAgent): ReadonlySet<string> | undefined {
  const tools = agent?.ctx?.tools
  if (agent === undefined || typeof tools?.get !== 'function') return undefined
  return new Set(ptcMemoryBindings(agent) ?? memoryTools().map(([name]) => name).filter(name => tools.get!(name, agent) !== undefined))
}

export function modelMemoryWake(graph: MnemonRuntimeGraph, turn: ComposableMemoryTurn, includeRuntime = true, agent?: HostAgent, presentation?: ComposableMemoryView) {
  const generation = graph.memoryComposition.generation(turn.view.runtimeGeneration)
  if (generation === undefined) throw new Error('Cannot present an unpinned Memory generation')
  const available = availableMemoryTools(agent)
  let view = presentation ?? turn.view
  const bindings = memoryWakeBindings(generation, view, available)
  if (presentation === undefined && includeRuntime && available === undefined) return graph.composableTurns.memoryWake(turn.view.id, bindings)
  if (!includeRuntime) {
    const runtimeSources = new Set(generation.sourceInstances().filter(source => source.sourceTypeId === 'runtime').map(source => source.sourceInstanceKey))
    view = { ...view, projection: view.projection.filter(fragment => !runtimeSources.has(fragment.sourceInstanceKey)) }
  }
  if (available !== undefined) {
    view = {
      ...view,
      routes: view.routes.filter(route => bindings.routes?.[route.id] !== undefined || available.has('mnemon_view_route')),
      actionOffers: view.actionOffers.filter(action => bindings.actions?.[action.id] !== undefined || available.has('mnemon_view_action')),
    }
  }
  return createMemoryWake(view, bindings)
}

export function presentMemoryWake(generation: MemoryCompositionGeneration, view: ComposableMemoryView) {
  return createMemoryWake(view, memoryWakeBindings(generation, view))
}

export function unofferedViewId(graph: MnemonRuntimeGraph, turn: ComposableMemoryTurn, kind: 'route' | 'action', id: unknown, agent?: HostAgent): string | undefined {
  const view = turn.view
  const offered = kind === 'route'
    ? view.routes.map(route => ({ id: route.id, operation: route.sourceRouteId }))
    : view.actionOffers.map(offer => ({ id: offer.id, operation: offer.sourceActionId }))
  const label = kind === 'route' ? 'memory View Route' : 'memory ActionOffer'
  if (typeof id !== 'string' || id === '') return `${label} needs ${kind === 'route' ? 'routeId' : 'offerId'}, the exact id of one it offers`
  if (offered.some(entry => entry.id === id)) return undefined
  const generation = graph.memoryComposition.generation(view.runtimeGeneration)
  const available = availableMemoryTools(agent)
  const bindings = generation === undefined ? {} : memoryWakeBindings(generation, view, available)
  const named = (kind === 'route' ? bindings.routes : bindings.actions) ?? {}
  const short = id.split('/').at(-1)!
  const tools = [...new Set(offered
    .filter(entry => named[entry.id] !== undefined && (entry.operation === short || entry.id.split('/').at(-1) === short))
    .map(entry => named[entry.id]!))]
  if (tools.length > 0) return `${label} is unavailable: ${id}; this View offers it as ${tools.join(' and ')}, so call that tool`
  const dispatch = kind === 'route' ? 'mnemon_view_route' : 'mnemon_view_action'
  const shown = available?.has(dispatch) === false ? [] : offered.filter(entry => named[entry.id] === undefined).map(entry => entry.id)
  if (shown.length === 0) return `${label} is unavailable: ${id}; MNEMON VIEW ROUTES offers none by id this turn, only the named tools in MNEMON VIEW TOOLS`
  const near = shown.filter(candidate => candidate.split('/').at(-1) === short)
  if (near.length === 1) return `${label} is unavailable: ${id}; ids are exact as MNEMON VIEW ROUTES lists them: ${JSON.stringify(near[0])}`
  const listed = [...near, ...shown.filter(candidate => !near.includes(candidate))]
  return `${label} is unavailable: ${id}; MNEMON VIEW ROUTES offers ${listed.slice(0, 12).map(candidate => JSON.stringify(candidate)).join(', ')}${listed.length > 12 ? ` and ${listed.length - 12} more` : ''}`
}

function memoryWakeBindings(generation: MemoryCompositionGeneration, view: ComposableMemoryView, available?: ReadonlySet<string>): MemoryWakeBindings {
  const routeTools = available === undefined ? ROUTE_TOOLS : namedBindings('route', available)
  const actionTools = available === undefined ? ACTION_TOOLS : namedBindings('action', available)
  const instances = generation.sourceInstances()
  const routes: Record<string, string> = {}, actions: Record<string, string> = {}
  for (const typeId of NAMED_SOURCE_TYPES) {
    const selected = namedToolInstance(instances.filter(source => source.sourceTypeId === typeId), typeId)
    if (selected === undefined) continue
    for (const route of view.routes.filter(route => route.sourceInstanceKey === selected.sourceInstanceKey)) {
      const grant = view.readGrants.find(grant => grant.id === route.readGrantId)
      if (grant?.schema !== `dsh-mnemon.${typeId}/v1`) continue
      const tool = routeTools[typeId]?.[route.sourceRouteId]
      if (tool !== undefined) routes[route.id] = tool
    }
    for (const action of view.actionOffers.filter(action => action.sourceInstanceKey === selected.sourceInstanceKey)) {
      const tool = actionTools[typeId]?.[action.sourceActionId]
      if (tool !== undefined) actions[action.id] = tool
    }
  }
  return { routes, actions, ...(available === undefined ? {} : { routingTools: ['mnemon_view_route', 'mnemon_view_action'].filter(name => available.has(name)) }) }
}

export function inspectMemoryView(generation: MemoryCompositionGeneration, view: ComposableMemoryView, state: MemoryViewInspection['state'], turn?: number, memoryText?: string): MemoryViewInspection {
  return structuredClone({
    id: view.id, digest: view.digest, generationId: view.runtimeGeneration, createdAt: view.createdAt,
    state, ...(turn === undefined ? {} : { turn }), strategyTypeId: view.strategyTypeId, strategyInstanceKey: view.strategyInstanceKey,
    extensions: view.strategyExtensions ?? [],
    projection: view.projection.map(({ id, sourceInstanceKey, mode, text, revision }) => ({ id, sourceInstanceKey, mode, text, revision })),
    sourcePresentations: view.sourcePresentations ?? [],
    routes: view.routes.map(({ id, sourceInstanceKey, sourceRouteId, description, maxCalls }) => ({ id, sourceInstanceKey, operationId: sourceRouteId, description, maxCalls })),
    actions: view.actionOffers.map(({ id, sourceInstanceKey, sourceActionId, description }) => ({ id, sourceInstanceKey, operationId: sourceActionId, description })),
    memoryText: memoryText ?? presentMemoryWake(generation, view).text,
    ...(view.guidance === undefined ? {} : { guidance: view.guidance }),
    diagnostics: (view.diagnostics ?? []).map(diagnostic => diagnostic.message),
  })
}
