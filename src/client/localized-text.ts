export const MNEMON_LOCALE_IDS = ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] as const

export type MnemonLocaleId = typeof MNEMON_LOCALE_IDS[number]

export type LocalePreference = string | readonly string[]

export interface LocaleSelection {
  active: string
  locales: readonly { id: string; fallback?: string }[]
}

const MNEMON_LOCALE_SET: ReadonlySet<string> = new Set(MNEMON_LOCALE_IDS)

function normalizeLocale(language: string): string {
  return language.trim().toLowerCase().replaceAll('_', '-')
}

export function isMnemonLocaleId(value: string): value is MnemonLocaleId {
  return MNEMON_LOCALE_SET.has(value)
}

export function matchMnemonLocale(language: string): MnemonLocaleId | undefined {
  const base = normalizeLocale(language).split('-')[0] ?? ''
  return isMnemonLocaleId(base) ? base : undefined
}

interface CachedFallbackChain {
  active: string
  locales: LocaleSelection['locales']
  length: number
  chain: readonly string[]
}

const fallbackChainCache = new WeakMap<LocaleSelection, CachedFallbackChain>()
const frozenChainLocaleCache = new WeakMap<readonly string[], MnemonLocaleId>()
const frozenChainNormalizedCache = new WeakMap<readonly string[], readonly string[]>()

export function resolveMnemonLocale(preference: LocalePreference): MnemonLocaleId {
  if (typeof preference === 'string') return matchMnemonLocale(preference) ?? 'en'
  const cached = frozenChainLocaleCache.get(preference)
  if (cached !== undefined) return cached
  let resolved: MnemonLocaleId = 'en'
  for (const item of preference) {
    const normalized = normalizeLocale(item)
    if (isMnemonLocaleId(normalized)) {
      resolved = normalized
      break
    }
  }
  if (Object.isFrozen(preference)) frozenChainLocaleCache.set(preference, resolved)
  return resolved
}

export function localeFallbackChain(snapshot: LocaleSelection): readonly string[] {
  const cached = fallbackChainCache.get(snapshot)
  if (
    cached !== undefined
    && cached.active === snapshot.active
    && cached.locales === snapshot.locales
    && cached.length === snapshot.locales.length
  ) {
    return cached.chain
  }
  const fallbacks = new Map<string, string | undefined>()
  for (const entry of snapshot.locales) fallbacks.set(normalizeLocale(entry.id), entry.fallback)
  const chain: string[] = []
  const seen = new Set<string>()
  for (let id: string | undefined = snapshot.active; id !== undefined;) {
    const key = normalizeLocale(id)
    if (seen.has(key) || (chain.length > 0 && !fallbacks.has(key))) break
    seen.add(key)
    chain.push(id)
    id = fallbacks.get(key)
  }
  if (!seen.has('en')) chain.push('en')
  const frozen = Object.freeze(chain)
  fallbackChainCache.set(snapshot, { active: snapshot.active, locales: snapshot.locales, length: snapshot.locales.length, chain: frozen })
  return frozen
}

export type LocalizedTextInput =
  | string
  | {
    readonly en?: string
    readonly 'zh-CN'?: string
    readonly zh?: string
    readonly ja?: string
    readonly es?: string
    readonly fr?: string
    readonly de?: string
    readonly ru?: string
    readonly pt?: string
  }
  | Readonly<Record<string, string | undefined>>

interface IndexedLocalizedRecord {
  byLocale: Map<string, string>
  first: string
  byFrozenChain: WeakMap<readonly string[], string>
  byString: Map<string, string>
}

const MAX_STRING_CACHE_PER_RECORD = 16
const localizedRecordCache = new WeakMap<object, IndexedLocalizedRecord>()

function indexLocalizedRecord(record: Readonly<Record<string, string | undefined>>): IndexedLocalizedRecord {
  const existing = localizedRecordCache.get(record)
  if (existing !== undefined) return existing
  const byLocale = new Map<string, string>()
  let first = ''
  for (const key of Object.keys(record)) {
    const item = record[key]
    if (typeof item !== 'string' || item === '') continue
    if (first === '') first = item
    const normalized = normalizeLocale(key)
    if (key === normalized || !byLocale.has(normalized)) byLocale.set(normalized, item)
  }
  const indexed: IndexedLocalizedRecord = { byLocale, first, byFrozenChain: new WeakMap(), byString: new Map() }
  localizedRecordCache.set(record, indexed)
  return indexed
}

function normalizedCandidates(preference: readonly string[]): readonly string[] {
  const cached = frozenChainNormalizedCache.get(preference)
  if (cached !== undefined) return cached
  const normalized = preference.map(normalizeLocale)
  if (Object.isFrozen(preference)) frozenChainNormalizedCache.set(preference, normalized)
  return normalized
}

function resolveIndexedText(indexed: IndexedLocalizedRecord, candidates: readonly string[]): string {
  const { byLocale } = indexed
  for (const id of candidates) {
    if (id === '') continue
    const translated = byLocale.get(id) ?? (id === 'zh' ? byLocale.get('zh-cn') : undefined)
    if (translated !== undefined) return translated
  }
  return byLocale.get('en') ?? indexed.first
}

export function pickLocalizedText(value: LocalizedTextInput | null | undefined, preference: LocalePreference): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  const indexed = indexLocalizedRecord(value as Readonly<Record<string, string | undefined>>)
  if (typeof preference === 'string') {
    const cached = indexed.byString.get(preference)
    if (cached !== undefined) return cached
    const normalized = normalizeLocale(preference)
    const base = normalized.split('-')[0] ?? ''
    const resolved = resolveIndexedText(indexed, base === normalized ? [normalized] : [normalized, base])
    if (indexed.byString.size < MAX_STRING_CACHE_PER_RECORD) indexed.byString.set(preference, resolved)
    return resolved
  }
  const cached = indexed.byFrozenChain.get(preference)
  if (cached !== undefined) return cached
  const resolved = resolveIndexedText(indexed, normalizedCandidates(preference))
  if (Object.isFrozen(preference)) indexed.byFrozenChain.set(preference, resolved)
  return resolved
}
