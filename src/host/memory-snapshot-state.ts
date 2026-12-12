import { createHash } from 'node:crypto'
import type { ComposableMemoryView, MemoryReadGrant } from '../core/contracts/index.ts'
import { canonicalMemoryJson } from '../core/definitions.ts'
import type { HostAgent } from './dsh.ts'
import { ptcMemoryBindings } from './tool-execution.ts'
import type { RuntimeSnapshotRefreshMode } from './protocol/config.ts'

export interface MemorySnapshotState {
  version: 1
  boundary: string
  entries: string[]
  branchVisibility?: string
}

export type RuntimeSnapshotRange = [start: number, end: number]

const digest = (value: unknown): string => createHash('sha256').update(canonicalMemoryJson(value)).digest('hex')
const digestTripleHash = (prefix: string, hexValue: string): string =>
  createHash('sha256').update(prefix).update(hexValue).update('"]').digest('hex')
function hash(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 64) return false
  for (let index = 0; index < 64; index += 1) {
    const code = value.charCodeAt(index)
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false
  }
  return true
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

const snapshotStateCache = new WeakMap<ComposableMemoryView, Map<string, MemorySnapshotState>>()

function cloneState(state: MemorySnapshotState): MemorySnapshotState {
  return {
    version: 1,
    boundary: state.boundary,
    entries: [...state.entries],
    ...(state.branchVisibility === undefined ? {} : { branchVisibility: state.branchVisibility }),
  }
}

function routedSourceType(provenance: unknown): 'documents' | 'memory-spaces' | undefined {
  if (!record(provenance)) return undefined
  return provenance.sourceTypeId === 'documents' || provenance.sourceTypeId === 'memory-spaces' ? provenance.sourceTypeId : undefined
}

function routedSourceScope(
  sourceTypeId: 'documents' | 'memory-spaces',
  grant: MemoryReadGrant,
): string | undefined {
  if (grant.consistency !== 'namespace-pinned-live-read' || !record(grant.value)) return undefined
  if (sourceTypeId === 'documents') {
    const { documentIds, archivedDocumentIds, ...scope } = grant.value
    if (grant.schema !== 'dsh-mnemon.documents/v1' || typeof scope.workspaceRoot !== 'string'
      || !stringList(documentIds) || !stringList(archivedDocumentIds)) return undefined
    return digest([grant.sourceInstanceKey, grant.schema, scope])
  }
  const { memoryBodyIds, knownMemoryBodyIds, ...scope } = grant.value
  if (grant.schema !== 'dsh-mnemon.memory-spaces/v1'
    || !stringList(memoryBodyIds) || !stringList(knownMemoryBodyIds)) return undefined
  const active = new Set(memoryBodyIds)
  const known = new Set(knownMemoryBodyIds)
  if (memoryBodyIds.some(id => !known.has(id))) return undefined
  const inactive = knownMemoryBodyIds.filter(id => !active.has(id)).sort()
  return digest([grant.sourceInstanceKey, grant.schema, scope, inactive])
}

export function readMemorySnapshotState(value: unknown): MemorySnapshotState | undefined {
  if (!record(value) || value.version !== 1 || !hash(value.boundary)
    || !Array.isArray(value.entries) || !value.entries.every(hash)) return undefined
  return {
    version: 1, boundary: value.boundary, entries: [...value.entries],
    ...(hash(value.branchVisibility) ? { branchVisibility: value.branchVisibility } : {}),
  }
}

export function memorySnapshotState(view: ComposableMemoryView | undefined, refresh: RuntimeSnapshotRefreshMode = 'on-change', agent?: HostAgent): MemorySnapshotState | undefined {
  if (view === undefined) return undefined
  const bindings = ptcMemoryBindings(agent)
  const cacheKey = bindings === undefined ? refresh : `${refresh}\0${bindings.join('\0')}`
  let byOption = snapshotStateCache.get(view)
  const cached = byOption?.get(cacheKey)
  if (cached !== undefined) return cloneState(cached)

  const entries: string[] = []
  const branchVisibility: string[] = []
  const runtimeScopes = new Map<string, string>()
  let completeRuntime = true
  const runtimeNormalized = view.projection.map(fragment => {
    const provenance = fragment.provenance
    const snapshot = record(provenance) ? provenance.snapshot : undefined
    if (!record(provenance) || provenance.sourceTypeId !== 'runtime') return fragment
    if (!record(snapshot) || snapshot.version !== 1 || !hash(snapshot.scope) || !Array.isArray(snapshot.entries) || !snapshot.entries.every(hash)) {
      completeRuntime = false
      return fragment
    }
    const triplePrefix = `[${JSON.stringify(fragment.sourceInstanceKey)},${JSON.stringify(fragment.id)},"`
    if (hash(snapshot.branchVisibility)) {
      branchVisibility.push(digestTripleHash(triplePrefix, snapshot.branchVisibility))
      if (refresh === 'session-start') runtimeScopes.set(fragment.sourceInstanceKey, snapshot.scope)
    } else completeRuntime = false
    for (const entry of snapshot.entries) entries.push(digestTripleHash(triplePrefix, entry))
    const { text: _text, revision: _revision, ...identity } = fragment
    return { ...identity, provenance: { ...provenance, snapshot: { version: 1, scope: snapshot.scope } } }
  })
  const routedScopes = new Map<string, string>()
  if (refresh === 'session-start' && completeRuntime && runtimeScopes.size > 0) {
    const routedTypes = new Map<string, 'documents' | 'memory-spaces' | null>()
    for (const fragment of view.projection) {
      const sourceType = fragment.mode === 'routed' ? routedSourceType(fragment.provenance) : undefined
      const current = routedTypes.get(fragment.sourceInstanceKey)
      if (sourceType === undefined) routedTypes.set(fragment.sourceInstanceKey, null)
      else if (current === undefined) routedTypes.set(fragment.sourceInstanceKey, sourceType)
      else if (current !== sourceType) routedTypes.set(fragment.sourceInstanceKey, null)
    }
    const uniqueGrants = new Map<string, MemoryReadGrant | null>()
    for (const grant of view.readGrants) {
      if (!routedTypes.has(grant.sourceInstanceKey)) continue
      if (uniqueGrants.has(grant.sourceInstanceKey)) uniqueGrants.set(grant.sourceInstanceKey, null)
      else uniqueGrants.set(grant.sourceInstanceKey, grant)
    }
    for (const [sourceInstanceKey, sourceType] of routedTypes) {
      if (sourceType === null) continue
      const grant = uniqueGrants.get(sourceInstanceKey)
      if (grant === undefined || grant === null) continue
      const scope = routedSourceScope(sourceType, grant)
      if (scope !== undefined) routedScopes.set(sourceInstanceKey, scope)
    }
  }
  const projection = routedScopes.size === 0 ? runtimeNormalized : runtimeNormalized.map((fragment, index) => {
    const raw = view.projection[index]!
    if (!routedScopes.has(raw.sourceInstanceKey)) return fragment
    const { text: _text, revision: _revision, ...identity } = raw
    return identity
  })
  const grantIds = new Map<string, string>()
  const grants = !completeRuntime || runtimeScopes.size === 0 ? view.readGrants : view.readGrants.map(grant => {
    const scope = grant.schema === 'dsh-mnemon.runtime/v1' && grant.consistency === 'exact-snapshot'
      ? runtimeScopes.get(grant.sourceInstanceKey)
      : routedScopes.get(grant.sourceInstanceKey)
    if (scope === undefined) return grant
    const stableId = `${grant.sourceInstanceKey}/grant/${scope}`
    grantIds.set(grant.id, stableId)
    return { ...grant, id: stableId, revision: scope, value: null }
  })
  const routes = grantIds.size === 0 ? view.routes
    : view.routes.map(route => ({ ...route, readGrantId: grantIds.get(route.readGrantId) ?? route.readGrantId }))
  const computed: MemorySnapshotState = {
    version: 1,
    boundary: digest({
      generation: view.runtimeGeneration, scope: view.scope,
      strategy: [view.strategyInstanceKey, view.strategyTypeId, view.strategyExtensions ?? []],
      projection, routes, actions: view.actionOffers, grants,
      ...(bindings === undefined ? {} : { ptcBindings: bindings }),
      guidance: view.guidance ?? null, diagnostics: view.diagnostics ?? [],
    }),
    entries: entries.sort(),
    ...(completeRuntime && branchVisibility.length > 0
      ? { branchVisibility: createHash('sha256').update(`[${branchVisibility.sort().map(item => `"${item}"`).join(',')}]`).digest('hex') }
      : {}),
  }
  if (byOption === undefined) {
    byOption = new Map()
    snapshotStateCache.set(view, byOption)
  }
  byOption.set(cacheKey, computed)
  return cloneState(computed)
}

export interface BoundDocuments {
  view: ComposableMemoryView
  agent: HostAgent
  source: string
}

export interface DocumentPrefix {
  messageId: string
  source: string
  boundary: string
  revision: string
  text: string
  ids: string[]
}

export function documentPrefix(
  { view, agent, source }: BoundDocuments, messageId: string, boundary: string, previous?: DocumentPrefix,
): DocumentPrefix | undefined {
  const grants = view.readGrants.filter(grant => grant.sourceInstanceKey === source)
  const fragments = view.projection.filter(fragment => fragment.sourceInstanceKey === source)
  const grant = grants[0], fragment = fragments[0]
  if (grants.length !== 1 || fragments.length !== 1 || fragment?.mode !== 'routed'
    || routedSourceType(fragment.provenance) !== 'documents' || grant?.schema !== 'dsh-mnemon.documents/v1'
    || grant.consistency !== 'namespace-pinned-live-read' || grant.id !== `${source}/grant/${grant.revision}`
    || fragment.revision !== grant.revision || !record(grant.value)) return
  const value = grant.value
  const { documentIds: ids, archivedDocumentIds, workspaceRoot } = value
  if (!stringList(ids) || !stringList(archivedDocumentIds) || typeof workspaceRoot !== 'string') return
  const active = new Set(ids)
  if (active.size !== ids.length || archivedDocumentIds.some(id => active.has(id))) return
  if (previous !== undefined) {
    if (source !== previous.source || ids.length <= previous.ids.length || !previous.ids.every(id => active.has(id))) return
    const id = `${source}/grant/${previous.revision}`
    const comparison = memorySnapshotState({
      ...view,
      projection: view.projection.map(item => item === fragment ? { ...item, revision: previous.revision, text: previous.text } : item),
      readGrants: view.readGrants.map(item => item === grant
        ? { ...item, id, revision: previous.revision, value: { ...value, documentIds: previous.ids } } : item),
      routes: view.routes.map(route => route.readGrantId === grant.id ? { ...route, readGrantId: id } : route),
    }, 'on-change', agent)
    if (comparison?.boundary !== previous.boundary) return
  }
  return { messageId, source, boundary, revision: grant.revision, text: fragment.text, ids }
}

function isNonDecreasing(items: readonly string[]): boolean {
  for (let index = 1; index < items.length; index += 1) {
    if (items[index]! < items[index - 1]!) return false
  }
  return true
}

function retainsUnsortedEntries(previous: readonly string[], current: readonly string[]): boolean {
  const counts = new Map<string, number>()
  for (const entry of current) counts.set(entry, (counts.get(entry) ?? 0) + 1)
  for (const entry of previous) {
    const count = counts.get(entry) ?? 0
    if (count === 0) return false
    counts.set(entry, count - 1)
  }
  return true
}

export function retainsSnapshotEntries(previous: readonly string[], current: readonly string[]): boolean {
  if (previous.length === 0 || previous === current) return true
  if (previous.length > current.length) return false
  let prevIndex = 0
  let currIndex = 0
  while (prevIndex < previous.length && currIndex < current.length) {
    const needed = previous[prevIndex]!
    if (prevIndex > 0 && needed < previous[prevIndex - 1]!) return retainsUnsortedEntries(previous, current)
    const candidate = current[currIndex]!
    if (currIndex > 0 && candidate < current[currIndex - 1]!) return retainsUnsortedEntries(previous, current)
    if (candidate === needed) {
      prevIndex += 1
      currIndex += 1
    } else if (candidate < needed) {
      currIndex += 1
    } else {
      return isNonDecreasing(previous) && isNonDecreasing(current) ? false : retainsUnsortedEntries(previous, current)
    }
  }
  if (prevIndex === previous.length) return true
  return isNonDecreasing(previous) && isNonDecreasing(current) ? false : retainsUnsortedEntries(previous, current)
}
