import { createHash, randomUUID } from 'node:crypto'
import { memoryInputRecord as object, truncateMemoryText as clip, type ComposableMemoryView, type MemoryEvidence, type MemoryReadGrant, type MemoryStrategyRead, type MemoryStrategyReadRequest, type MemoryStrategyTurn } from 'dsh-mnemon/extension-sdk'
import type { MemoryJsonValue } from 'dsh-mnemon/contracts'

interface RecallInsight {
  id: string; content: string; score?: number; revision?: string
  category?: string; importance?: number; tags?: string[]; entities?: string[]; source?: string; createdAt?: string
  depth?: number; edgeType?: string; memoryBodyId?: string; memoryBodyName?: string
  memoryProviderId?: string; memoryCapabilities?: MemoryJsonValue; externalUri?: string
  relevanceTier?: 'high' | 'medium' | 'ranked' | 'low' | 'unknown'
}
type Insight = RecallInsight
interface SearchRequest { query: string; mode?: string; limit?: number; memoryBodyIds?: string[] }
interface RecallResult {
  query: string; mode: string; results: RecallInsight[]; hint?: string
  notRun?: true
  budgetExhausted?: true
  memoryEvidence?: Omit<MemoryEvidence, 'items'>
}
interface RecallAuthority {
  viewId: string
  sourceInstanceKey: string
  memoryBodyIds: string[]
  memoryBodyIdSet: ReadonlySet<string>
}
interface RecallAttempt { queryDigest: string; result?: RecallResult; pending?: Promise<RecallResult> }
interface TurnRetrievalState {
  documentSearchClaimed?: boolean; documentSearchPending?: Promise<unknown>; recallAttempts: RecallAttempt[]
  relatedDigest?: string; relatedResult?: RecallResult; relatedPending?: Promise<RecallResult>
  evidenceDigests: Set<string>; evidenceReferences: Set<string>
}

function optionalObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function cleanJson(value: unknown): MemoryJsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) {
    const out = new Array<MemoryJsonValue>(value.length)
    for (let i = 0; i < value.length; i++) {
      const element = value[i]
      out[i] = element === undefined || typeof element === 'function' || typeof element === 'symbol' ? null : cleanJson(element)
    }
    return out
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    const out: Record<string, MemoryJsonValue> = {}
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      const entry = record[key]
      if (entry !== undefined && typeof entry !== 'function' && typeof entry !== 'symbol') {
        out[key] = cleanJson(entry)
      }
    }
    return out
  }
  return null
}

function scopeRecall(request: SearchRequest, authority: RecallAuthority): SearchRequest {
  const raw = request.memoryBodyIds
  const requested: string[] = []
  if (raw !== undefined && raw.length > 0) {
    const seen = new Set<string>()
    for (let i = 0; i < raw.length; i++) {
      const trimmed = raw[i]!.trim()
      if (trimmed !== '' && !seen.has(trimmed)) {
        if (!authority.memoryBodyIdSet.has(trimmed)) {
          throw new Error('Recall requested a Memory Space outside pinned Source ' + authority.viewId)
        }
        seen.add(trimmed)
        requested.push(trimmed)
      }
    }
  }
  return { ...request, memoryBodyIds: requested.length === 0 ? [...authority.memoryBodyIds] : requested }
}

function scopeRelated(id: string | undefined, authority: RecallAuthority): string {
  const requested = id?.trim()
  if (!requested) {
    if (authority.memoryBodyIds.length === 1) return authority.memoryBodyIds[0]!
    throw new Error('related memory requires one Memory Space from pinned Source ' + authority.viewId)
  }
  if (!authority.memoryBodyIdSet.has(requested)) throw new Error('related memory requested a Memory Space outside pinned Source ' + authority.viewId)
  return requested
}

function evidenceInsights(evidence: MemoryEvidence): RecallInsight[] {
  return evidence.items.map(item => {
    const metadata = optionalObject(item.provenance) ?? {}
    return { ...metadata, id: item.id, content: item.text, score: item.score, revision: item.revision } as RecallInsight
  })
}

function recallEvidence(evidence: MemoryEvidence, results: readonly RecallInsight[]): NonNullable<RecallResult['memoryEvidence']> {
  const { items, ...metadata } = evidence
  let truncated = metadata.truncated || results.length < items.length
  if (!truncated && results.length > 0) {
    const firstTextById = new Map<string, string>()
    let extraTextsById: Map<string, Set<string>> | undefined
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const first = firstTextById.get(item.id)
      if (first === undefined) {
        firstTextById.set(item.id, item.text)
      } else if (first !== item.text) {
        if (extraTextsById === undefined) extraTextsById = new Map()
        let extras = extraTextsById.get(item.id)
        if (extras === undefined) {
          extras = new Set([first])
          extraTextsById.set(item.id, extras)
        }
        extras.add(item.text)
      }
    }
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!
      const first = firstTextById.get(result.id)
      if (first === undefined) {
        truncated = true
        break
      }
      if (first !== result.content && !(extraTextsById?.get(result.id)?.has(result.content))) {
        truncated = true
        break
      }
    }
  }
  return { ...metadata, truncated }
}

const MODEL_RECALL_RESULT_LIMIT = 6
const MODEL_RECALL_CONTENT_LIMIT = 1_200
const MODEL_RECALL_TOTAL_CONTENT_LIMIT = 4_800
const MODEL_RECALL_ATTEMPT_LIMIT = 2
const MODEL_RECALL_INITIAL_RESULT_LIMIT = 4
const MODEL_RECALL_INITIAL_TOTAL_CONTENT_LIMIT = 3_600
const MODEL_RECALL_MEDIUM_LIMIT_PER_ATTEMPT = 1
const MODEL_RECALL_UNKNOWN_LIMIT_PER_ATTEMPT = 1
const MODEL_RECALL_LIST_LIMIT = 8
const MODEL_RECALL_METADATA_LIMIT = 300

interface ModelInsightAdmission {
  resultLimit?: number
  contentLimit?: number
  totalContentLimit?: number
  mediumLimit?: number
  unknownLimit?: number
  excludeDigests?: ReadonlySet<string>
}

interface ModelInsightEnvelope {
  results: RecallInsight[]
  digests: string[]
}

function insightDigest(result: Pick<Insight, 'content'>): string {
  return sha256(result.content.trim().replace(/\s+/gu, ' '))
}

function framedToken(value: string): string {
  return `${value.length}:${value}`
}

function recallQueryDigest(request: SearchRequest, sourceInstanceKey: string): string {
  const lexical = (request.query.match(/[\p{L}\p{N}]+/gu) ?? []).join(' ').toLocaleLowerCase()
  const sortedIds = [...(request.memoryBodyIds ?? [])]
  if (sortedIds.length > 1) sortedIds.sort()
  let key = `${framedToken(sourceInstanceKey)}|${framedToken(lexical)}|`
  for (let i = 0; i < sortedIds.length; i++) key += framedToken(sortedIds[i]!)
  return key
}

function replayEvidence(previous: RecallResult | undefined, memoryBodyIds: readonly string[] | undefined, sourceInstanceKey: string): Pick<RecallResult, 'results' | 'memoryEvidence'> {
  if (previous?.memoryEvidence?.sourceInstanceKey !== sourceInstanceKey) return { results: [] }
  const original = previous?.results ?? []
  let filtered = original
  if (memoryBodyIds !== undefined) {
    const allowed = new Set(memoryBodyIds)
    filtered = original.filter(result => result.memoryBodyId !== undefined && allowed.has(result.memoryBodyId))
  }
  const results = structuredClone(filtered) as RecallInsight[]
  return { results, ...(previous?.memoryEvidence === undefined ? {} : { memoryEvidence: {
    ...structuredClone(previous.memoryEvidence),
    truncated: previous.memoryEvidence.truncated || results.length < original.length,
  } }) }
}

function boundedModelInsights(results: readonly RecallInsight[], admission: ModelInsightAdmission = {}): ModelInsightEnvelope {
  const resultLimit = admission.resultLimit ?? MODEL_RECALL_RESULT_LIMIT
  const contentLimit = admission.contentLimit ?? MODEL_RECALL_CONTENT_LIMIT
  const totalContentLimit = admission.totalContentLimit ?? MODEL_RECALL_TOTAL_CONTENT_LIMIT
  const mediumLimit = admission.mediumLimit ?? MODEL_RECALL_MEDIUM_LIMIT_PER_ATTEMPT
  const unknownLimit = admission.unknownLimit ?? MODEL_RECALL_UNKNOWN_LIMIT_PER_ATTEMPT
  const seenReferences = new Set<string>()
  const seenDigests = new Set<string>(admission.excludeDigests)
  let mediumCount = 0
  let unknownCount = 0
  let contentCharacters = 0
  const admitted: RecallInsight[] = []
  const digests: string[] = []
  for (const result of results) {
    if (admitted.length >= resultLimit || result.id.length === 0 || result.id.length > 1_000) continue
    const tier = result.relevanceTier ?? 'unknown'
    if (tier === 'low') continue
    if (tier === 'medium' && mediumCount >= mediumLimit) continue
    if (tier === 'unknown' && unknownCount >= unknownLimit) continue
    const reference = `${result.memoryBodyId ?? ''}/${result.id}`
    if (seenReferences.has(reference)) continue
    const digest = insightDigest(result)
    if (seenDigests.has(digest)) continue
    const remainingContent = totalContentLimit - contentCharacters
    if (remainingContent <= 0) break
    const content = clip(result.content, Math.min(contentLimit, remainingContent))
    if (content === '') continue
    seenReferences.add(reference)
    seenDigests.add(digest)
    contentCharacters += content.length
    if (tier === 'medium') mediumCount += 1
    if (tier === 'unknown') unknownCount += 1
    digests.push(content === result.content ? digest : insightDigest({ content }))
    admitted.push({
      id: result.id,
      content,
      ...(result.category === undefined ? {} : { category: clip(result.category, MODEL_RECALL_METADATA_LIMIT) }),
      ...(typeof result.importance !== 'number' || !Number.isFinite(result.importance) ? {} : { importance: result.importance }),
      ...(result.tags === undefined ? {} : { tags: result.tags.slice(0, MODEL_RECALL_LIST_LIMIT).map(tag => clip(tag, MODEL_RECALL_METADATA_LIMIT)) }),
      ...(result.entities === undefined ? {} : { entities: result.entities.slice(0, MODEL_RECALL_LIST_LIMIT).map(entity => clip(entity, MODEL_RECALL_METADATA_LIMIT)) }),
      ...(result.source === undefined ? {} : { source: clip(result.source, MODEL_RECALL_METADATA_LIMIT) }),
      ...(result.createdAt === undefined ? {} : { createdAt: clip(result.createdAt, MODEL_RECALL_METADATA_LIMIT) }),
      ...(typeof result.depth !== 'number' || !Number.isFinite(result.depth) ? {} : { depth: result.depth }),
      ...(result.edgeType === undefined ? {} : { edgeType: clip(result.edgeType, MODEL_RECALL_METADATA_LIMIT) }),
      ...(result.memoryBodyId === undefined ? {} : { memoryBodyId: clip(result.memoryBodyId, 1_000) }),
      ...(result.memoryBodyName === undefined ? {} : { memoryBodyName: clip(result.memoryBodyName, MODEL_RECALL_METADATA_LIMIT) }),
      ...(result.memoryProviderId === undefined ? {} : { memoryProviderId: result.memoryProviderId }),
      ...(result.memoryCapabilities === undefined ? {} : { memoryCapabilities: structuredClone(result.memoryCapabilities) }),
      ...(result.externalUri === undefined ? {} : { externalUri: clip(result.externalUri, 2_000) }),
    })
  }
  return { results: admitted, digests }
}

class ThreeTierTurn implements MemoryStrategyTurn {
  private readonly state: TurnRetrievalState = { recallAttempts: [], evidenceDigests: new Set(), evidenceReferences: new Set() }
  private grantsCache: { ref: ComposableMemoryView['readGrants']; map: Map<string, MemoryReadGrant> } | undefined
  private readonly authorities = new WeakMap<MemoryReadGrant, RecallAuthority>()

  constructor(private readonly view: ComposableMemoryView) {}

  private findGrant(sourceInstanceKey: string, readGrantId: string): MemoryReadGrant | undefined {
    const readGrants = this.view.readGrants
    if (this.grantsCache === undefined || this.grantsCache.ref !== readGrants) {
      const map = new Map<string, MemoryReadGrant>()
      for (let i = 0; i < readGrants.length; i++) {
        const grant = readGrants[i]!
        const key = `${grant.sourceInstanceKey}\u0000${grant.id}`
        if (!map.has(key)) map.set(key, grant)
      }
      this.grantsCache = { ref: readGrants, map }
    }
    return this.grantsCache.map.get(`${sourceInstanceKey}\u0000${readGrantId}`)
  }

  private resolveAuthority(grant: MemoryReadGrant, sourceInstanceKey: string): RecallAuthority {
    const cached = this.authorities.get(grant)
    if (cached !== undefined) return cached
    const value = object(grant.value, 'Memory Spaces grant')
    if (!Array.isArray(value.memoryBodyIds) || value.memoryBodyIds.some(id => typeof id !== 'string')) {
      throw new Error('Invalid Memory Spaces read scope')
    }
    const memoryBodyIdSet = new Set<string>(value.memoryBodyIds as string[])
    const authority: RecallAuthority = {
      viewId: this.view.id,
      sourceInstanceKey,
      memoryBodyIds: [...memoryBodyIdSet],
      memoryBodyIdSet,
    }
    this.authorities.set(grant, authority)
    return authority
  }

  async query(request: MemoryStrategyReadRequest, read: MemoryStrategyRead): Promise<MemoryEvidence> {
    const grant = this.findGrant(request.route.sourceInstanceKey, request.route.readGrantId)
    if (grant === undefined) return read(request.input)
    const input = object(request.input, 'three-tier read')
    if (grant.schema === 'dsh-mnemon.documents/v1' && request.route.sourceRouteId === 'search') return this.documents(request, read)
    if (grant.schema !== 'dsh-mnemon.memory-spaces/v1' || (request.route.sourceRouteId !== 'recall' && request.route.sourceRouteId !== 'related' && request.route.sourceRouteId !== 'inspect')) {
      return read(request.input)
    }
    if (request.route.sourceRouteId === 'inspect') {
      const evidence = await read(request.input)
      return evidence.items.length === 1 ? { ...evidence, output: JSON.parse(evidence.items[0]!.text) as MemoryJsonValue } : evidence
    }
    const authority = this.resolveAuthority(grant, request.route.sourceInstanceKey)
    const signal = request.signal ?? new AbortController().signal
    const result = request.route.sourceRouteId === 'recall'
      ? await this.recall(input as unknown as SearchRequest, read, signal, authority)
      : await this.related(input.id as string, input.memoryBodyId as string | undefined, read, signal, authority, input)
    const { memoryEvidence, ...output } = result
    const items = result.results.map(({ id, content, score, ...provenance }) => ({
      id, text: content, provenance: cleanJson(provenance), ...(score === undefined ? {} : { score }),
    }))
    return { ...this.empty(request), ...memoryEvidence, items,
      output: cleanJson({ ...output, ...(memoryEvidence?.unavailable === undefined ? {} : { unavailable: memoryEvidence.unavailable }) }),
    }
  }

  private empty(request: MemoryStrategyReadRequest): MemoryEvidence {
    return { id: 'evidence:' + randomUUID(), viewId: this.view.id, routeId: request.route.id,
      sourceInstanceKey: request.route.sourceInstanceKey, observedAt: new Date().toISOString(), items: [], truncated: false }
  }

  private async documents(request: MemoryStrategyReadRequest, read: MemoryStrategyRead): Promise<MemoryEvidence> {
    const input = object(request.input, 'Documents search')
    const query = String(input.query).trim()
    const includeArchived = input.includeArchived === true
    if (this.state.documentSearchPending !== undefined) {
      await Promise.allSettled([this.state.documentSearchPending])
      return this.documents(request, read)
    }
    if (this.state.documentSearchClaimed) return { ...this.empty(request), output: {
      query, includeArchived, notRun: true, budgetExhausted: true, results: [],
      hint: 'This query did not run: this Agent turn already used its Documents search. The empty list does not mean no document matches. Use the admitted evidence, make one focused mnemon_recall where it is offered only if exact durable history is still missing, or answer with appropriate uncertainty.',
    } }
    this.state.documentSearchClaimed = true
    const pending = read({ query, includeArchived, limit: Math.min(4, typeof input.limit === 'number' ? Math.max(1, input.limit) : 4) },
      { maxResults: 4, maxCharacters: 6_000 })
    this.state.documentSearchPending = pending
    let evidence: MemoryEvidence
    try {
      evidence = await pending
    } catch (error) {
      this.state.documentSearchClaimed = false
      throw error
    } finally {
      if (this.state.documentSearchPending === pending) delete this.state.documentSearchPending
    }
    const metadata = optionalObject(evidence.metadata) ?? {}
    const results: Array<Record<string, unknown>> = []
    const suggestions: Array<Record<string, unknown>> = []
    for (let i = 0; i < evidence.items.length; i++) {
      const item = evidence.items[i]!
      const record = optionalObject(item.provenance) ?? {}
      if (record.kind === 'suggestion') {
        suggestions.push({ id: item.id, title: record.title, description: record.description, status: record.status, excerpt: item.text })
      } else {
        results.push({
          id: item.id,
          title: clip(String(record.title ?? ''), 200),
          description: clip(String(record.description ?? ''), 500),
          status: record.status,
          relativePath: clip(String(record.relativePath ?? ''), 500),
          sourcePaths: Array.isArray(record.sourcePaths) ? record.sourcePaths.slice(0, 8).map(path => clip(String(path), 500)) : [],
          score: item.score,
          content: item.text,
        })
      }
    }
    return { ...evidence, output: cleanJson({ query, includeArchived, total: metadata.total ?? results.length, results,
      hint: 'Document evidence is bounded. Use it, then one focused mnemon_recall only if exact durable history is still missing; do not repeat Document search this turn.',
      ...(suggestions.length === 0 ? {} : { suggestions, suggestionHint: 'No exact match. Use one focused mnemon_recall rather than repeating Document search.' }),
      ...(evidence.unavailable === undefined ? {} : { unavailable: evidence.unavailable }),
    }) }
  }

  async recall(request: SearchRequest, read: MemoryStrategyRead, signal: AbortSignal, authority: RecallAuthority): Promise<RecallResult> {
    signal.throwIfAborted()
    const limited: SearchRequest = {
      query: request.query,
      ...(request.mode === undefined ? {} : { mode: request.mode }),
      limit: Math.min(request.limit ?? MODEL_RECALL_RESULT_LIMIT, MODEL_RECALL_RESULT_LIMIT),
      ...(request.memoryBodyIds === undefined ? {} : { memoryBodyIds: request.memoryBodyIds }),
    }
    const scoped = scopeRecall(limited, authority)
    const digest = recallQueryDigest(scoped, authority.sourceInstanceKey)
    const retrieval = this.state
    let repeated: RecallAttempt | undefined
    for (let i = 0; i < retrieval.recallAttempts.length; i++) {
      const candidate = retrieval.recallAttempts[i]!
      if (candidate.queryDigest === digest) {
        repeated = candidate
        break
      }
    }
    if (repeated !== undefined) {
      const previous = repeated.result ?? await repeated.pending
      return {
        query: previous?.query ?? scoped.query,
        mode: previous?.mode ?? scoped.mode ?? 'smart',
        ...replayEvidence(previous, scoped.memoryBodyIds, authority.sourceInstanceKey),
        hint: retrieval.recallAttempts.length === MODEL_RECALL_ATTEMPT_LIMIT
          ? 'This Recall query already ran. The Host replayed its admitted evidence without another Provider query. The turn Recall budget is closed; stop retrieval and answer from the evidence or state what remains unknown.'
          : 'This Recall query already ran. The Host replayed its admitted evidence without another Provider query. If this evidence is insufficient, use at most one materially different focused query; otherwise stop retrieval.',
      }
    }
    if (retrieval.recallAttempts.length >= MODEL_RECALL_ATTEMPT_LIMIT) {
      const inflight = retrieval.recallAttempts.flatMap(entry => entry.pending === undefined ? [] : [entry.pending])
      if (inflight.length > 0) {
        await Promise.allSettled(inflight)
        signal.throwIfAborted()
        return this.recall(request, read, signal, authority)
      }
      return {
        query: scoped.query,
        mode: scoped.mode ?? 'smart',
        results: [],
        notRun: true,
        budgetExhausted: true,
        hint: 'The two-query turn Recall budget is exhausted, so this query did not run. It has no results; the empty list does not mean nothing matches. Answer from the evidence the other Recall calls returned, or state what remains unknown.',
      }
    }
    const attemptIndex = retrieval.recallAttempts.length
    const predecessor = attemptIndex === 0 ? undefined : retrieval.recallAttempts[attemptIndex - 1]?.pending
    const attempt: RecallAttempt = { queryDigest: digest }
    retrieval.recallAttempts.push(attempt)
    const operation = (async (): Promise<RecallResult> => {
      if (predecessor !== undefined) await predecessor
      signal.throwIfAborted()
      const evidence = await read(cleanJson(scoped))
      const result = { query: scoped.query, mode: scoped.mode ?? 'smart', results: evidenceInsights(evidence) }
      let priorResultCount = 0
      let priorContentCharacters = 0
      for (let i = 0; i < attemptIndex; i++) {
        const prior = retrieval.recallAttempts[i]?.result?.results
        if (prior !== undefined) {
          priorResultCount += prior.length
          for (let r = 0; r < prior.length; r++) priorContentCharacters += prior[r]!.content.length
        }
      }
      const requestedLimit = Math.min(limited.limit ?? MODEL_RECALL_RESULT_LIMIT, MODEL_RECALL_RESULT_LIMIT)
      const envelope = boundedModelInsights(result.results, {
        resultLimit: Math.min(requestedLimit, attemptIndex === 0
          ? MODEL_RECALL_INITIAL_RESULT_LIMIT
          : Math.max(0, MODEL_RECALL_RESULT_LIMIT - priorResultCount)),
        totalContentLimit: attemptIndex === 0
          ? MODEL_RECALL_INITIAL_TOTAL_CONTENT_LIMIT
          : Math.max(0, MODEL_RECALL_TOTAL_CONTENT_LIMIT - priorContentCharacters),
        mediumLimit: MODEL_RECALL_MEDIUM_LIMIT_PER_ATTEMPT,
        unknownLimit: MODEL_RECALL_UNKNOWN_LIMIT_PER_ATTEMPT,
        excludeDigests: retrieval.evidenceDigests,
      })
      const results = envelope.results
      const response: RecallResult = {
        query: result.query,
        mode: result.mode,
        results,
        memoryEvidence: recallEvidence(evidence, results),
        hint: attemptIndex === 0
          ? results.length === 0
            ? 'No durable evidence was admitted. If exact history is still required, you may make one materially different focused Recall query; otherwise stop and answer with appropriate uncertainty.'
            : 'Answer from this admitted evidence. Only if it is insufficient for the current question may you make one materially different focused Recall query; otherwise stop retrieval. Use Related only when graph context is materially required.'
          : results.length === 0
            ? 'Recall refinement admitted no new durable evidence. The turn Recall budget is closed; stop retrieval and answer with appropriate uncertainty.'
            : 'Recall refinement is complete. The turn Recall budget is closed; stop retrieval and answer from the admitted evidence. Use Related only when graph context is materially required.',
      }
      attempt.result = structuredClone(response)
      for (let i = 0; i < results.length; i++) {
        const insight = results[i]!
        retrieval.evidenceDigests.add(envelope.digests[i]!)
        retrieval.evidenceReferences.add(`${authority.sourceInstanceKey}/${insight.memoryBodyId ?? ''}/${insight.id}`)
      }
      return response
    })()
    attempt.pending = operation
    try {
      return await operation
    } catch (error) {
      if (attempt.result === undefined) {
        const index = retrieval.recallAttempts.indexOf(attempt)
        if (index >= 0) retrieval.recallAttempts.splice(index, 1)
      }
      throw error
    } finally {
      if (attempt.pending === operation) delete attempt.pending
    }
  }

  async related(id: string, memoryBodyId: string | undefined, read: MemoryStrategyRead, signal: AbortSignal, authority: RecallAuthority, options: { depth?: number; edge?: string }): Promise<RecallResult> {
    signal.throwIfAborted()
    const selected = scopeRelated(memoryBodyId, authority)
    const retrieval = this.state
    const reference = `${authority.sourceInstanceKey}/${selected}/${id}`
    if (!retrieval.evidenceReferences.has(reference)) {
      return {
        query: `related:${id}`,
        mode: 'related',
        results: [],
        notRun: true,
        hint: 'Related traversal requires an insight admitted by the current turn\'s direct Recall. No Provider query was made.',
      }
    }
    const digest = `${framedToken(authority.sourceInstanceKey)}|${framedToken(id)}|${framedToken(selected)}|${String(options.depth ?? 2)}|${framedToken(options.edge ?? '')}`
    if (retrieval.relatedDigest !== undefined) {
      if (retrieval.relatedDigest !== digest) {
        if (retrieval.relatedPending !== undefined) {
          await Promise.allSettled([retrieval.relatedPending])
          signal.throwIfAborted()
          return this.related(id, memoryBodyId, read, signal, authority, options)
        }
        return {
          query: `related:${id}`,
          mode: 'related',
          results: [],
          notRun: true,
          budgetExhausted: true,
          hint: 'Related traversal is complete for this turn, so this one did not run. It has no results; the empty list does not mean nothing is related. Answer from the evidence the other calls returned.',
        }
      }
      const last = retrieval.relatedResult ?? await retrieval.relatedPending
      const previous = last?.memoryEvidence?.sourceInstanceKey === authority.sourceInstanceKey ? last : undefined
      return {
        query: previous?.query ?? `related:${id}`,
        mode: previous?.mode ?? 'related',
        ...replayEvidence(previous, [selected], authority.sourceInstanceKey),
        hint: 'This exact Related traversal already ran. The Host replayed its admitted evidence without another Provider query; stop retrieval and answer from it.',
      }
    }
    retrieval.relatedDigest = digest
    const operation = (async (): Promise<RecallResult> => {
      const request = { id, ...(options.depth === undefined ? {} : { depth: options.depth }), ...(options.edge === undefined ? {} : { edge: options.edge }), memoryBodyId: selected }
      const evidence = await read(cleanJson(request))
      const results = evidenceInsights(evidence)
      const admitted = boundedModelInsights(results, {
        resultLimit: 4,
        totalContentLimit: 4_000,
        mediumLimit: 4,
        unknownLimit: 4,
        excludeDigests: retrieval.evidenceDigests,
      })
      for (let i = 0; i < admitted.results.length; i++) {
        const insight = admitted.results[i]!
        retrieval.evidenceDigests.add(admitted.digests[i]!)
        retrieval.evidenceReferences.add(`${authority.sourceInstanceKey}/${insight.memoryBodyId ?? ''}/${insight.id}`)
      }
      const response: RecallResult = {
        query: `related:${id}`,
        mode: 'related',
        results: admitted.results,
        memoryEvidence: recallEvidence(evidence, admitted.results),
        hint: admitted.results.length === 0
          ? 'No new graph evidence was admitted; stop retrieval and answer from the existing evidence.'
          : 'Related traversal is complete for this turn; stop retrieval and answer from the admitted evidence.',
      }
      retrieval.relatedResult = structuredClone(response)
      return response
    })()
    retrieval.relatedPending = operation
    try {
      return await operation
    } catch (error) {
      if (retrieval.relatedDigest === digest) {
        delete retrieval.relatedDigest
        delete retrieval.relatedResult
      }
      throw error
    } finally {
      if (retrieval.relatedPending === operation) delete retrieval.relatedPending
    }
  }
}

export const createThreeTierTurn = (view: ComposableMemoryView): MemoryStrategyTurn => new ThreeTierTurn(view)
