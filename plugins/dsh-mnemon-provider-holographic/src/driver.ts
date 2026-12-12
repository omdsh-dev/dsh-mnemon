import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { topScored } from './top-scored.ts'
import type { JsonValue } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import type { MemorySpaceAuthority } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import type {
  Insight,
  MemoryBody as MemorySpace,
  MemoryBodyStats as MemorySpaceStats,
  MemoryGraphSnapshot,
  MemoryListRequest,
  MemoryProviderConnection,
  RememberRequest,
  SearchRequest,
} from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import { NORMALIZED_RELEVANCE_SCORE, type MemoryProviderAdapter, type ProviderBodyStatus as ProviderSpaceStatus, type ProviderMemorySpace, type ProviderSearchResult } from 'dsh-mnemon-source-memory-spaces/provider-sdk'

interface HolographicFact {
  id: string
  content: string
  category: string
  tags: string[]
  entities: string[]
  trustScore: number
  importance?: number
  createdAt: string
  updatedAt: string
}

interface HolographicStore {
  version: 1
  facts: HolographicFact[]
}

const WORD = /[\p{L}\p{N}_-]+/gu
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const QUOTED = /["“”'‘’]([^"“”'‘’]{2,100})["“”'‘’]/gu
const CAPITALIZED = /\b([A-Z][\p{L}\p{N}_-]+(?:\s+[A-Z][\p{L}\p{N}_-]+)*)\b/gu
const MAX_CACHED_HOLOGRAPHIC_STORES = 64

interface PreparedEntityMatcher {
  kind: 'substring' | 'word' | 'regex'
  value: string
  pattern?: RegExp | undefined
}

interface IndexedHolographicFact {
  contentLower: string
  searchTermCount: number
  contentTermCount: number
  entitiesLower: string[]
  entityMatchers: PreparedEntityMatcher[]
}

interface HolographicSearchIndex {
  indexedFacts: IndexedHolographicFact[]
  searchPostings: Map<string, number[]>
  contentPostings: Map<string, number[]>
  entityPostings: Map<string, number[]>
}

interface CachedHolographicStore {
  identity: string
  facts: HolographicFact[]
  byContent: Map<string, HolographicFact>
  byId: Map<string, number>
  index?: HolographicSearchIndex | undefined
}

function clampTrust(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function regularFileIdentity(path: string): string | 'missing' | undefined {
  try {
    const stat: BigIntStats = statSync(path, { bigint: true })
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : undefined
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined
  }
}

function prepareEntityMatcher(rawEntity: string): PreparedEntityMatcher | undefined {
  const entity = rawEntity.trim().toLocaleLowerCase()
  if (entity === '') return undefined
  if (HAS_CJK.test(entity)) return { kind: 'substring', value: entity }
  const entityWords = entity.match(WORD) ?? []
  if (entityWords.length === 0) return { kind: 'substring', value: entity }
  if (entityWords.length === 1 && entityWords[0] === entity) return { kind: 'word', value: entity }
  const escaped = entity.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return {
    kind: 'regex',
    value: entity,
    pattern: new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'u'),
  }
}

function matchesPreparedEntities(
  queryLower: string,
  queryWords: ReadonlySet<string>,
  matchers: readonly PreparedEntityMatcher[],
): boolean {
  for (const matcher of matchers) {
    if (matcher.kind === 'word') {
      if (queryWords.has(matcher.value)) return true
    } else if (matcher.kind === 'substring') {
      if (queryLower.includes(matcher.value)) return true
    } else if (matcher.pattern!.test(queryLower)) {
      return true
    }
  }
  return false
}

function terms(value: string): Set<string> {
  const normalized = value.toLocaleLowerCase()
  const output = new Set((normalized.match(WORD) ?? []).filter(token => token.length > 1))
  for (const run of normalized.match(CJK) ?? []) {
    for (const character of run) output.add(character)
    for (let index = 0; index < run.length - 1; index += 1) output.add(run.slice(index, index + 2))
  }
  return output
}

function addPosting(postings: Map<string, number[]>, key: string, factIndex: number): void {
  let list = postings.get(key)
  if (list === undefined) {
    list = []
    postings.set(key, list)
  }
  list.push(factIndex)
}

function appendFactToIndex(fact: HolographicFact, factIndex: number, index: HolographicSearchIndex): void {
  const contentLower = fact.content.toLocaleLowerCase()
  const contentTerms = terms(fact.content)
  const searchTerms = fact.tags.length === 0 && fact.entities.length === 0
    ? contentTerms
    : terms(`${fact.content} ${fact.tags.join(' ')} ${fact.entities.join(' ')}`)
  for (const term of searchTerms) addPosting(index.searchPostings, term, factIndex)
  for (const term of contentTerms) addPosting(index.contentPostings, term, factIndex)
  const entitiesLower: string[] = []
  const entityMatchers: PreparedEntityMatcher[] = []
  for (const rawEntity of fact.entities) {
    const lower = rawEntity.toLocaleLowerCase()
    entitiesLower.push(lower)
    addPosting(index.entityPostings, lower, factIndex)
    const matcher = prepareEntityMatcher(rawEntity)
    if (matcher !== undefined) entityMatchers.push(matcher)
  }
  index.indexedFacts.push({
    contentLower,
    searchTermCount: searchTerms.size,
    contentTermCount: contentTerms.size,
    entitiesLower,
    entityMatchers,
  })
}

function buildSearchIndex(facts: readonly HolographicFact[]): HolographicSearchIndex {
  const index: HolographicSearchIndex = {
    indexedFacts: [],
    searchPostings: new Map(),
    contentPostings: new Map(),
    entityPostings: new Map(),
  }
  for (let i = 0; i < facts.length; i += 1) appendFactToIndex(facts[i]!, i, index)
  return index
}

function buildCachedStore(identity: string, facts: HolographicFact[]): CachedHolographicStore {
  const byContent = new Map<string, HolographicFact>()
  const byId = new Map<string, number>()
  for (let i = 0; i < facts.length; i += 1) {
    const fact = facts[i]!
    if (!byContent.has(fact.content)) byContent.set(fact.content, fact)
    if (!byId.has(fact.id)) byId.set(fact.id, i)
  }
  return { identity, facts, byContent, byId }
}

function extractEntities(content: string, supplied: string[] = []): string[] {
  const values = [...supplied]
  for (const match of content.matchAll(QUOTED)) values.push(match[1]!)
  for (const match of content.matchAll(CAPITALIZED)) values.push(match[1]!)
  return [...new Set(values.map(value => value.trim()).filter(value => value.length >= 2 && value.length <= 100))].slice(0, 50)
}

function insight(fact: HolographicFact, score?: number): Insight {
  return {
    id: fact.id,
    content: fact.content,
    category: fact.category,
    ...(fact.importance === undefined ? {} : { importance: fact.importance }),
    tags: fact.tags,
    entities: fact.entities,
    source: 'external',
    createdAt: fact.createdAt,
    ...(score === undefined ? {} : { score }),
  }
}

export class HolographicProvider implements MemoryProviderAdapter {
  readonly id = 'holographic' as const
  readonly scoreSemantics = NORMALIZED_RELEVANCE_SCORE
  private readonly storeCache = new Map<string, CachedHolographicStore>()

  constructor(private readonly memorySpaces: MemorySpaceAuthority) {}

  async discover(connection: MemoryProviderConnection): Promise<ProviderMemorySpace[]> {
    const configured = String(connection.dataPath ?? '').trim()
    const path = configured === ''
      ? join(this.memorySpaces.runner.effectiveDataDir(), 'state', 'holographic', 'store.json')
      : isAbsolute(configured)
        ? configured
        : resolve(this.memorySpaces.runner.effectiveDataDir(), configured)
    const label = basename(path).replace(/\.json$/iu, '') || 'Holographic'
    return [{
      externalId: path,
      name: label === 'store' ? 'Holographic' : label,
      description: `Holographic fact store at ${path}`,
      connection: { defaultTrust: 0.5, minTrust: 0.3 },
    }]
  }

  async status(body: MemorySpace): Promise<ProviderSpaceStatus> {
    try {
      const path = this.path(body)
      const store = this.loadCachedFromPath(path)
      return { healthy: true, stats: this.stats(store.facts, path) }
    } catch (error) {
      return { healthy: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async search(body: MemorySpace, request: SearchRequest): Promise<ProviderSearchResult> {
    const cached = this.loadCached(body)
    const { facts } = cached
    if (facts.length === 0) return { results: [] }
    const index = this.ensureIndex(cached)
    const connection = this.connection(body)
    const minTrust = clampTrust(Number(connection.minTrust ?? 0.3))
    const queryTerms = terms(request.query)
    const queryTermCount = queryTerms.size
    const query = request.query.toLocaleLowerCase()
    const queryWords = new Set(query.match(WORD) ?? [])
    const limit = Math.min(Math.max(request.limit ?? 10, 1), 50)
    const sharedCounts = new Int32Array(facts.length)
    for (const term of queryTerms) {
      const postings = index.searchPostings.get(term)
      if (postings === undefined) continue
      for (let k = 0; k < postings.length; k += 1) sharedCounts[postings[k]!] = (sharedCounts[postings[k]!] ?? 0) + 1
    }
    const candidates: Array<{ fact: HolographicFact; score: number }> = []
    for (let i = 0; i < facts.length; i += 1) {
      const fact = facts[i]!
      if (fact.trustScore < minTrust || (request.category !== undefined && fact.category !== request.category)) continue
      const indexed = index.indexedFacts[i]!
      const shared = sharedCounts[i]!
      const lexical = shared === 0 ? 0 : shared / (queryTermCount + indexed.searchTermCount - shared)
      const phrase = indexed.contentLower.includes(query) ? 1 : 0
      const entity = matchesPreparedEntities(query, queryWords, indexed.entityMatchers) ? 1 : 0
      const relevance = Math.max(lexical, phrase * 0.9, entity * 0.8)
      if (relevance > 0) candidates.push({ fact, score: relevance * fact.trustScore })
    }
    const results = topScored(candidates, limit)
    return { results: results.map(result => insight(result.fact, result.score)) }
  }

  async list(body: MemorySpace, request: MemoryListRequest): Promise<Insight[]> {
    if (request.query !== undefined && request.query.trim() !== '') {
      return (await this.search(body, {
        query: request.query,
        ...(request.category === undefined ? {} : { category: request.category }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      })).results
    }
    const cached = this.loadCached(body)
    const minTrust = clampTrust(Number(this.connection(body).minTrust ?? 0.3))
    return cached.facts
      .filter(fact => fact.trustScore >= minTrust && (request.category === undefined || fact.category === request.category))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, Math.min(Math.max(request.limit ?? 200, 1), 1000))
      .map(fact => insight(fact))
  }

  async graph(body: MemorySpace): Promise<MemoryGraphSnapshot> {
    const facts = (await this.list(body, { limit: 500 }))
    const entities = [...new Set(facts.flatMap(fact => fact.entities ?? []))]
    return {
      nodes: [
        ...facts.map(fact => ({ ...fact, color: '#6574d9', kind: 'memory' as const })),
        ...entities.map(entity => ({ id: `entity:${encodeURIComponent(entity)}`, content: entity, color: '#2ecc71', kind: 'entity' as const })),
      ],
      edges: facts.flatMap(fact => (fact.entities ?? []).map(entity => ({
        sourceId: fact.id,
        targetId: `entity:${encodeURIComponent(entity)}`,
        label: 'entity',
        color: '#2ecc71',
        type: 'entity' as const,
      }))),
      generatedAt: new Date().toISOString(),
    }
  }

  async related(body: MemorySpace, id: string, _depth: number): Promise<Insight[]> {
    const cached = this.loadCached(body)
    const sourceIndex = cached.byId.get(id)
    if (sourceIndex === undefined) return []
    const { facts } = cached
    const index = this.ensureIndex(cached)
    const source = facts[sourceIndex]!
    const sourceIndexed = index.indexedFacts[sourceIndex]!
    const sourceEntities = new Set(sourceIndexed.entitiesLower)
    const sourceTerms = terms(source.content)
    const sourceTermCount = sourceTerms.size
    const minTrust = clampTrust(Number(this.connection(body).minTrust ?? 0.3))
    const sharedTermCounts = new Int32Array(facts.length)
    for (const term of sourceTerms) {
      const postings = index.contentPostings.get(term)
      if (postings === undefined) continue
      for (let k = 0; k < postings.length; k += 1) sharedTermCounts[postings[k]!] = (sharedTermCounts[postings[k]!] ?? 0) + 1
    }
    const sharedEntityCounts = new Int32Array(facts.length)
    for (const entityLower of sourceEntities) {
      const postings = index.entityPostings.get(entityLower)
      if (postings === undefined) continue
      for (let k = 0; k < postings.length; k += 1) sharedEntityCounts[postings[k]!] = (sharedEntityCounts[postings[k]!] ?? 0) + 1
    }
    const candidates: Array<{ fact: HolographicFact; score: number }> = []
    for (let i = 0; i < facts.length; i += 1) {
      if (i === sourceIndex) continue
      const sharedTerms = sharedTermCounts[i]!
      const sharedEntities = sharedEntityCounts[i]!
      if (sharedTerms === 0 && sharedEntities === 0) continue
      const fact = facts[i]!
      if (fact.trustScore < minTrust) continue
      const entityScore = sharedEntities === 0 ? 0 : Math.min(1, 0.5 + sharedEntities * 0.2)
      const termScore = sharedTerms === 0 ? 0 : sharedTerms / (sourceTermCount + index.indexedFacts[i]!.contentTermCount - sharedTerms)
      const score = Math.max(entityScore, termScore) * fact.trustScore
      if (score > 0) candidates.push({ fact, score })
    }
    return topScored(candidates, 20).map(result => insight(result.fact, result.score))
  }

  async remember(body: MemorySpace, request: RememberRequest): Promise<JsonValue> {
    if (request.importance !== undefined && (!Number.isInteger(request.importance) || request.importance < 1 || request.importance > 5)) {
      throw new Error('importance must be an integer from 1 through 5')
    }
    const path = this.path(body)
    const cached = this.loadCachedFromPath(path)
    const trimmed = request.content.trim()
    const existing = cached.byContent.get(trimmed)
    if (existing !== undefined) return { action: 'skipped', provider: this.id, id: existing.id, content: existing.content, summary: 'Holographic already contains this fact.' }
    const now = new Date().toISOString()
    const connection = this.connection(body)
    const fact: HolographicFact = {
      id: `holo-${randomUUID()}`,
      content: trimmed,
      category: request.category ?? 'general',
      tags: [...new Set(request.tags ?? [])],
      entities: extractEntities(request.content, request.entities),
      trustScore: request.importance === undefined ? clampTrust(Number(connection.defaultTrust ?? 0.5)) : request.importance / 5,
      importance: request.importance ?? 3,
      createdAt: now,
      updatedAt: now,
    }
    const nextFacts = [...cached.facts, fact]
    this.saveToPath(path, { version: 1, facts: nextFacts }, cached, fact)
    return { action: 'stored', provider: this.id, id: fact.id, summary: 'Holographic stored the structured fact.' }
  }

  async forget(body: MemorySpace, id: string): Promise<JsonValue> {
    const path = this.path(body)
    const cached = this.loadCachedFromPath(path)
    if (!cached.byId.has(id)) throw new Error(`unknown Holographic fact: ${id}`)
    const nextFacts = cached.facts.filter(fact => fact.id !== id)
    if (nextFacts.length === cached.facts.length) throw new Error(`unknown Holographic fact: ${id}`)
    this.saveToPath(path, { version: 1, facts: nextFacts })
    return { action: 'deleted', provider: this.id, id }
  }

  private connection(body: MemorySpace): Record<string, string | number | boolean> {
    if ((body.provider.typeId ?? body.provider.id) !== this.id) throw new Error(`Holographic cannot serve provider ${body.provider.id}`)
    return this.memorySpaces.providerConnection(body.id, body.provider.id)
  }

  private path(body: MemorySpace): string {
    const configured = String(this.connection(body).dataPath ?? '').trim()
    if (configured === '') return join(this.memorySpaces.runner.effectiveDataDir(), 'state', 'holographic', 'store.json')
    return isAbsolute(configured) ? configured : resolve(this.memorySpaces.runner.effectiveDataDir(), configured)
  }

  private ensureIndex(cached: CachedHolographicStore): HolographicSearchIndex {
    if (cached.index === undefined) cached.index = buildSearchIndex(cached.facts)
    return cached.index
  }

  private rememberStoreCache(path: string, entry: CachedHolographicStore): void {
    this.storeCache.delete(path)
    if (this.storeCache.size >= MAX_CACHED_HOLOGRAPHIC_STORES) {
      const oldest = this.storeCache.keys().next().value
      if (oldest !== undefined) this.storeCache.delete(oldest)
    }
    this.storeCache.set(path, entry)
  }

  private loadCached(body: MemorySpace): CachedHolographicStore {
    return this.loadCachedFromPath(this.path(body))
  }

  private loadCachedFromPath(path: string): CachedHolographicStore {
    const identity = regularFileIdentity(path)
    const cached = this.storeCache.get(path)
    if (identity !== undefined && cached?.identity === identity) {
      this.storeCache.delete(path)
      this.storeCache.set(path, cached)
      return cached
    }
    this.storeCache.delete(path)
    if (!existsSync(path)) {
      const empty = buildCachedStore('missing', [])
      if (identity === 'missing') this.rememberStoreCache(path, empty)
      return empty
    }
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<HolographicStore>
    if (value.version !== 1 || !Array.isArray(value.facts)) throw new Error(`invalid Holographic fact store: ${path}`)
    const built = buildCachedStore(identity ?? '', value.facts)
    if (identity !== undefined && regularFileIdentity(path) === identity) {
      this.rememberStoreCache(path, built)
    }
    return built
  }

  private saveToPath(
    path: string,
    store: HolographicStore,
    previousCached?: CachedHolographicStore,
    appendedFact?: HolographicFact,
  ): void {
    this.storeCache.delete(path)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, path)
      chmodSync(path, 0o600)
    } finally {
      rmSync(temporary, { force: true })
    }
    const identity = regularFileIdentity(path)
    if (identity === undefined || identity === 'missing') return
    if (previousCached !== undefined && appendedFact !== undefined) {
      const newIndex = previousCached.facts.length
      previousCached.identity = identity
      previousCached.facts = store.facts
      if (!previousCached.byContent.has(appendedFact.content)) previousCached.byContent.set(appendedFact.content, appendedFact)
      if (!previousCached.byId.has(appendedFact.id)) previousCached.byId.set(appendedFact.id, newIndex)
      if (previousCached.index !== undefined) appendFactToIndex(appendedFact, newIndex, previousCached.index)
      this.rememberStoreCache(path, previousCached)
      return
    }
    this.rememberStoreCache(path, buildCachedStore(identity, store.facts))
  }

  private stats(facts: readonly HolographicFact[], path: string): MemorySpaceStats {
    const byCategory: Record<string, number> = {}
    const entityCounts = new Map<string, number>()
    let edgeCount = 0
    for (const fact of facts) {
      byCategory[fact.category] = (byCategory[fact.category] ?? 0) + 1
      edgeCount += fact.entities.length
      for (const entity of fact.entities) entityCounts.set(entity, (entityCounts.get(entity) ?? 0) + 1)
    }
    return {
      totalInsights: facts.length,
      deletedInsights: 0,
      edgeCount,
      oplogCount: 0,
      dbSizeBytes: existsSync(path) ? statSync(path).size : 0,
      byCategory,
      topEntities: [...entityCounts].map(([entity, count]) => ({ entity, count })).sort((left, right) => right.count - left.count).slice(0, 20),
    }
  }
}
