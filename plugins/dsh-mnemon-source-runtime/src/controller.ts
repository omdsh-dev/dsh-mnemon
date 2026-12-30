import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  MAX_RUNTIME_MEMORY_LIMIT_BYTES,
} from './defaults.ts'
import type { RuntimeMemoryStorage } from './config.ts'
import type {
  RuntimeMemoryAction,
  RuntimeMemoryCompactedEntry,
  RuntimeMemoryEntry,
  RuntimeMemoryEntryOrigin,
  RuntimeMemoryImportance,
  RuntimeMemoryMaintenancePlan,
  RuntimeMemoryMutation,
  RuntimeMemoryMutationResult,
  RuntimeMemorySnapshot,
  RuntimeMemoryTarget,
  RuntimeMemoryTargetView,
} from './contracts.ts'
import {
  RUNTIME_MEMORY_VERSION, RUNTIME_ENTRY_DELIMITER, RUNTIME_MEMORY_LIMITS, RUNTIME_BRANCH_NAME_MAX, RUNTIME_BRANCHES_PER_ENTRY_MAX,
  RUNTIME_ARCHIVE_DIRECTORY, RUNTIME_DIRECTORY, RUNTIME_ENTRY_MAX_BYTES, RUNTIME_LOCK_FILE, RUNTIME_LOCK_STALE_MS, RUNTIME_MEMORIES_FILE, RUNTIME_PROJECTION_FILES,
  isValidRuntimeBranchName, parseRuntimeBranches, runtimeBytes, runtimePinnedProjection, assertRuntimePinnedBudget, RUNTIME_PINNED_PROJECTION_LIMIT, type RuntimeMemoryLimits,
} from './contracts.ts'

export { RUNTIME_BRANCH_NAME_MAX, RUNTIME_BRANCHES_PER_ENTRY_MAX }

export interface RuntimeMemoryContextProjection {
  revision: string
  branchVisibility: string
  text: string
  entries: RuntimeMemoryEntry[]
  deferredEntries: RuntimeMemoryEntry[]
  totalEntries: number
  minimumCharacters: number
  bm25?: { text: string }
}

const LOCK_TIMEOUT_MS = 5_000
const LOCK_RETRY_MS = 20
const RUNTIME_ENTRY_DELIMITER_BYTES = Buffer.byteLength(RUNTIME_ENTRY_DELIMITER, 'utf8')
const MAX_BRANCH_VISIBILITY_CACHE_ENTRIES = 64
const EMPTY_RUNTIME_REVISION = createHash('sha256')
  .update(JSON.stringify({ version: RUNTIME_MEMORY_VERSION, entries: [] }))
  .digest('hex')
const entryByteLengths = new WeakMap<RuntimeMemoryEntry, number>()

interface RuntimeMemoryFile {
  version: typeof RUNTIME_MEMORY_VERSION
  entries: RuntimeMemoryEntry[]
}

interface IndexedRuntimeEntry {
  entry: RuntimeMemoryEntry
  bytes: number
  createdMs?: number | undefined
  updatedMs?: number | undefined
}

interface CachedTargetMetrics {
  entryCount: number
  used: number
  pinned: { count: number; characters: number; limit: number }
}

interface CachedRuntimeSource {
  identity: string
  file: RuntimeMemoryFile
  indexed: IndexedRuntimeEntry[]
  revision: string
  memoryProjection: string
  userProjection: string
  targets: Record<RuntimeMemoryTarget, CachedTargetMetrics>
  branchVisibilities: Map<string, string>
  memoryProjectionIdentity?: string | undefined
  userProjectionIdentity?: string | undefined
}

interface CombinedRuntimeSource {
  localRevision: string
  globalRevision: string
  file: RuntimeMemoryFile
  indexed: IndexedRuntimeEntry[]
  revision: string
}

type RuntimeMemoryResultFields = Pick<RuntimeMemoryMutationResult, 'message' | 'added' | 'replaced' | 'removed'>

interface PreparedRuntimeMemoryMutation {
  changed: boolean
  projectedEntries: RuntimeMemoryEntry[]
  compactableEntries: RuntimeMemoryEntry[]
  pendingEntry?: RuntimeMemoryEntry
  pendingEntryBytes?: number
  excludedEntry?: RuntimeMemoryEntry
  fields: RuntimeMemoryResultFields
}

interface IndexedCompactionCandidate {
  entry: RuntimeMemoryEntry
  bytes: number
  key: string
}

function parseRuntimeFile(parsed: unknown): RuntimeMemoryFile {
  if (!isRecord(parsed) || parsed.version !== RUNTIME_MEMORY_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`runtime memories.json must use version ${RUNTIME_MEMORY_VERSION}`)
  }
  const entries = parsed.entries.map(parseEntry)
  if (entries.some(entry => entry === undefined)) throw new Error('runtime memories.json contains an invalid entry')
  return { version: RUNTIME_MEMORY_VERSION, entries: collapseDuplicateEntries(entries as RuntimeMemoryEntry[]) }
}

function serializeSource(file: RuntimeMemoryFile): string {
  return `${JSON.stringify(file, null, 2)}\n`
}

function matchesPrivateFile(path: string, expected: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat?.isFile() === true && stat.nlink === 1 && (process.platform === 'win32' || (stat.mode & 0o077) === 0)
    && readFileSync(path, 'utf8') === expected
}

function writeDurably(files: Array<[string, string | Buffer]>): void {
  const descriptors: number[] = []
  try {
    for (const [path, content] of files) {
      const descriptor = openSync(path, 'wx', 0o600)
      descriptors.push(descriptor)
      writeFileSync(descriptor, content)
    }
    for (const descriptor of descriptors) fsyncSync(descriptor)
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor)
  }
}

function appendWithoutLinks(path: string, text: string): void {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    const bytes = Buffer.from(text, 'utf8')
    for (let offset = 0; offset < bytes.length;) offset += writeSync(descriptor, bytes, offset, bytes.length - offset)
    fsyncSync(descriptor)
  } finally { closeSync(descriptor) }
}

export class RuntimeMemoryCapacityError extends Error {
  readonly code = 'runtime-capacity' as const
  constructor(
    readonly target: RuntimeMemoryTarget,
    readonly used: number,
    readonly projected: number,
    readonly limit: number,
  ) {
    super(`Would exceed ${target} runtime memory capacity: ${projected} bytes (current ${used}, limit ${limit}). Archive and compact runtime memory before retrying.`)
    this.name = 'RuntimeMemoryCapacityError'
  }
}

export class RuntimeMemoryConflictError extends Error {
  readonly code = 'revision-conflict' as const
  constructor() {
    super('runtime memory changed while archival was running; no compacted data was applied')
    this.name = 'RuntimeMemoryConflictError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTarget(value: unknown): value is RuntimeMemoryTarget {
  return value === 'memory' || value === 'user'
}

function isImportance(value: unknown): value is RuntimeMemoryImportance {
  return value === 'critical' || value === 'normal' || value === 'low'
}

export function normalizeRuntimeBranches(value: unknown, field = 'branches'): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of git branch names`)
  const branches: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(`${field} must contain only git branch names`)
    const branch = item.trim()
    if (!isValidRuntimeBranchName(branch)) {
      throw new Error(`${field} must contain git branch names (letters, numbers, dot, underscore, slash, dash)`)
    }
    if (seen.has(branch)) throw new Error(`${field} must not repeat a branch name`)
    seen.add(branch)
    branches.push(branch)
  }
  if (branches.length > RUNTIME_BRANCHES_PER_ENTRY_MAX) {
    throw new Error(`${field} supports at most ${RUNTIME_BRANCHES_PER_ENTRY_MAX} branch names`)
  }
  return branches
}

function entryMatchesBranch(entry: RuntimeMemoryEntry, branch: string): boolean {
  return entry.branches === undefined || entry.branches.length === 0 || entry.branches.includes(branch)
}

function selectedBranches(target: RuntimeMemoryTarget, value: string[] | undefined): ReadonlySet<string> | undefined {
  if (value === undefined) return undefined
  if (target !== 'memory') throw new Error('matchBranches applies to target=memory only')
  return new Set(normalizeRuntimeBranches(value, 'matchBranches'))
}

function matchesSelectedBranches(entry: RuntimeMemoryEntry, selection: ReadonlySet<string> | undefined): boolean {
  if (selection === undefined) return true
  const branches = entry.branches ?? []
  return branches.length === selection.size && branches.every(branch => selection.has(branch))
}

function scopeBranch(branch: string | undefined): string | undefined {
  const value = branch?.trim()
  return value === undefined || value === '' ? undefined : value
}

function missingMutationFieldError(action: RuntimeMemoryAction, target: RuntimeMemoryTarget, missing: 'content' | 'oldText' | 'both'): string {
  if (action === 'add') {
    return `content is required for action=add (example: ${JSON.stringify({ action: 'add', target, content: '...' })})`
  }
  if (action === 'replace') {
    const subject = missing === 'both' ? 'oldText and content are' : `${missing} is`
    return `${subject} required for action=replace (example: ${JSON.stringify({ action: 'replace', target, oldText: '...', content: '...' })})`
  }
  return `oldText is required for action=remove (example: ${JSON.stringify({ action: 'remove', target, oldText: '...' })})`
}

function normalizeContentText(value: string | undefined, field: string, missingHint?: () => string): string {
  const content = value?.trim().replace(/\s+/gu, ' ') ?? ''
  if (content === '') throw new Error(missingHint === undefined ? `${field} is required` : missingHint())
  if (content.includes('§')) throw new Error(`${field} must not contain the reserved § entry delimiter`)
  return content
}

function assertEntryByteLimit(bytes: number, field: string): void {
  if (bytes > RUNTIME_ENTRY_MAX_BYTES) throw new Error(`${field} is too large (${bytes} bytes; max ${RUNTIME_ENTRY_MAX_BYTES})`)
}

function normalizeContentWithBytes(value: string | undefined, field: string, missingHint?: () => string): { content: string; bytes: number } {
  const content = normalizeContentText(value, field, missingHint)
  const bytes = Buffer.byteLength(content, 'utf8')
  assertEntryByteLimit(bytes, field)
  return { content, bytes }
}

function normalizeContent(value: string | undefined, field: string, missingHint?: () => string): string {
  const content = normalizeContentText(value, field, missingHint)
  if (content.length * 3 > RUNTIME_ENTRY_MAX_BYTES) {
    assertEntryByteLimit(Buffer.byteLength(content, 'utf8'), field)
  }
  return content
}

function parseOrigin(value: unknown): RuntimeMemoryEntryOrigin | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.machine !== 'string' || typeof value.label !== 'string' || typeof value.at !== 'string') return undefined
  return { machine: value.machine, label: value.label, at: value.at }
}

function parseEntry(value: unknown): RuntimeMemoryEntry | undefined {
  if (!isRecord(value) || typeof value.content !== 'string' || !isTarget(value.target) || !isImportance(value.importance)) return undefined
  if (typeof value.created_at !== 'string' || typeof value.updated_at !== 'string') return undefined
  const content = value.content.trim().replace(/\s+/gu, ' ')
  if (content === '' || content.includes('§')) return undefined
  if (value.target === 'user' && value.branches !== undefined) return undefined
  if (value.pinned !== undefined && typeof value.pinned !== 'boolean') return undefined
  const branches = parseRuntimeBranches(value.branches)
  const origin = parseOrigin(value.origin)
  return {
    content,
    created_at: value.created_at,
    updated_at: value.updated_at,
    target: value.target,
    importance: value.importance,
    ...(value.pinned === undefined ? {} : { pinned: value.pinned }),
    ...(branches === undefined ? {} : { branches }),
    ...(origin === undefined ? {} : { origin }),
  }
}

function sortedBranchKey(branches: readonly string[] | undefined): string {
  if (branches === undefined || branches.length === 0) return ''
  if (branches.length === 1) return branches[0]!
  return [...branches].sort().join('§')
}

function runtimeEntryKey(entry: { target: RuntimeMemoryTarget; content: string; branches?: readonly string[] | undefined }): string {
  return `${entry.target}§${entry.content}§${sortedBranchKey(entry.branches)}`
}

function isNewerTimestamp(updated: number, previousUpdated: number): boolean {
  return Number.isFinite(updated) && (!Number.isFinite(previousUpdated) || updated > previousUpdated)
}

function collapseDuplicateEntries(entries: readonly RuntimeMemoryEntry[]): RuntimeMemoryEntry[] {
  const groups = new Map<string, { latest: RuntimeMemoryEntry; latestMs?: number | undefined; pin?: RuntimeMemoryEntry | undefined; pinMs?: number | undefined }>()
  for (const entry of entries) {
    const key = runtimeEntryKey(entry)
    const group = groups.get(key)
    if (group === undefined) {
      groups.set(key, {
        latest: entry,
        ...(entry.pinned === undefined ? {} : { pin: entry }),
      })
      continue
    }
    const updatedMs = Date.parse(entry.updated_at)
    const previousLatestMs = group.latestMs ?? (group.latestMs = Date.parse(group.latest.updated_at))
    if (isNewerTimestamp(updatedMs, previousLatestMs)) {
      group.latest = entry
      group.latestMs = updatedMs
    }
    if (entry.pinned !== undefined) {
      const previousPinMs = group.pin === undefined ? Number.NaN : (group.pinMs ?? (group.pinMs = Date.parse(group.pin.updated_at)))
      if (group.pin === undefined || isNewerTimestamp(updatedMs, previousPinMs)) {
        group.pin = entry
        group.pinMs = updatedMs
      }
    }
  }
  return [...groups.values()].map(({ latest, pin }) => pin?.pinned === undefined ? latest : { ...latest, pinned: pin.pinned })
}

function ageFromMs(time: number, projectedAt: number): string {
  if (!Number.isFinite(time)) return 'unknown'
  if (time > projectedAt) return 'future'
  return `${Math.floor((projectedAt - time) / 86_400_000)}d`
}

function formatContextEntry(item: IndexedRuntimeEntry, projectedAt: number): string {
  const { entry } = item
  const createdMs = item.createdMs ?? (item.createdMs = Date.parse(entry.created_at))
  const updatedMs = item.updatedMs ?? (item.updatedMs = Date.parse(entry.updated_at))
  const createdElapsed = ageFromMs(createdMs, projectedAt)
  const updatedElapsed = ageFromMs(updatedMs, projectedAt)
  if (entry.importance === 'normal' && createdElapsed === '0d' && updatedElapsed === '0d') return entry.content
  const annotations: string[] = []
  if (entry.importance !== 'normal') annotations.push(`importance=${entry.importance}`)
  if (createdElapsed !== '0d') annotations.push(`created=${createdElapsed}`)
  if (updatedElapsed !== '0d') annotations.push(`updated=${updatedElapsed}`)
  return `[${annotations.join('; ')}]\n${entry.content}`
}

function revision(file: RuntimeMemoryFile): string {
  if (file.entries.length === 0) return EMPTY_RUNTIME_REVISION
  return createHash('sha256').update(JSON.stringify(file)).digest('hex')
}

function cloneEntry(entry: RuntimeMemoryEntry): RuntimeMemoryEntry {
  const cloned: RuntimeMemoryEntry = {
    ...entry,
    ...(entry.branches === undefined ? {} : { branches: [...entry.branches] }),
    ...(entry.origin === undefined ? {} : { origin: { ...entry.origin } }),
  }
  const knownBytes = entryByteLengths.get(entry)
  if (knownBytes !== undefined) entryByteLengths.set(cloned, knownBytes)
  return cloned
}

function entryBytesOf(entry: RuntimeMemoryEntry): number {
  const cached = entryByteLengths.get(entry)
  if (cached !== undefined) return cached
  const computed = Buffer.byteLength(entry.content, 'utf8')
  entryByteLengths.set(entry, computed)
  return computed
}

function regularFileIdentity(path: string): string | 'missing' | undefined {
  try {
    const stat: BigIntStats = statSync(path, { bigint: true })
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : undefined
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined
  }
}

function indexEntry(entry: RuntimeMemoryEntry): IndexedRuntimeEntry {
  const stored = cloneEntry(entry)
  return {
    entry: stored,
    bytes: entryBytesOf(stored),
  }
}

function buildCachedSource(identity: string, file: RuntimeMemoryFile): CachedRuntimeSource {
  const indexed = file.entries.map(indexEntry)
  const storedFile: RuntimeMemoryFile = { version: RUNTIME_MEMORY_VERSION, entries: indexed.map(item => item.entry) }
  const memoryContents: string[] = []
  const userContents: string[] = []
  let memoryBytes = 0
  let userBytes = 0
  let memoryPinnedCount = 0
  let userPinnedCount = 0
  for (const item of indexed) {
    if (item.entry.target === 'memory') {
      memoryBytes += item.bytes + (memoryContents.length === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES)
      memoryContents.push(item.entry.content)
      if (item.entry.pinned === true) memoryPinnedCount += 1
    } else {
      userBytes += item.bytes + (userContents.length === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES)
      userContents.push(item.entry.content)
      if (item.entry.pinned === true) userPinnedCount += 1
    }
  }
  const memoryJoined = memoryContents.join(RUNTIME_ENTRY_DELIMITER)
  const userJoined = userContents.join(RUNTIME_ENTRY_DELIMITER)
  return {
    identity,
    file: storedFile,
    indexed,
    revision: revision(storedFile),
    memoryProjection: memoryJoined === '' ? '' : `${memoryJoined}\n`,
    userProjection: userJoined === '' ? '' : `${userJoined}\n`,
    targets: {
      memory: {
        entryCount: memoryContents.length,
        used: memoryBytes,
        pinned: {
          count: memoryPinnedCount,
          characters: memoryPinnedCount === 0 ? 0 : runtimePinnedProjection(storedFile.entries, 'memory').length,
          limit: RUNTIME_PINNED_PROJECTION_LIMIT,
        },
      },
      user: {
        entryCount: userContents.length,
        used: userBytes,
        pinned: {
          count: userPinnedCount,
          characters: userPinnedCount === 0 ? 0 : runtimePinnedProjection(storedFile.entries, 'user').length,
          limit: RUNTIME_PINNED_PROJECTION_LIMIT,
        },
      },
    },
    branchVisibilities: new Map(),
  }
}

function prepareMutation(
  before: readonly RuntimeMemoryEntry[],
  request: RuntimeMemoryMutation,
  now: string,
  preserveImportance = false,
): PreparedRuntimeMemoryMutation {
  if (!isTarget(request.target)) throw new Error('target must be memory or user')
  if (!['add', 'replace', 'remove'].includes(request.action)) throw new Error('action must be add, replace, or remove')
  if (request.importance !== undefined && !isImportance(request.importance)) throw new Error('importance must be critical, normal, or low')
  if (request.target === 'user' && request.branches !== undefined) throw new Error('branches applies to target=memory only')
  const branchScope = request.branches === undefined ? undefined : normalizeRuntimeBranches(request.branches)
  const selection = selectedBranches(request.target, request.matchBranches)
  const entries = before.map(cloneEntry)

  if (request.action === 'add') {
    if (selection !== undefined) throw new Error('matchBranches applies to replace and remove only')
    const { content, bytes } = normalizeContentWithBytes(request.content, 'content', () => missingMutationFieldError('add', request.target, 'content'))
    const duplicate = entries.find(entry => entry.target === request.target && entry.content === content)
    if (duplicate !== undefined) {
      return {
        changed: false,
        projectedEntries: entries,
        compactableEntries: entries.filter(entry => entry.target === request.target),
        fields: { message: 'Entry already exists (no duplicate added).', added: duplicate.content },
      }
    }
    const pendingEntry: RuntimeMemoryEntry = {
      content,
      created_at: now,
      updated_at: now,
      target: request.target,
      importance: request.importance ?? 'normal',
      ...(branchScope !== undefined && branchScope.length > 0 ? { branches: branchScope } : {}),
    }
    entryByteLengths.set(pendingEntry, bytes)
    return {
      changed: true,
      projectedEntries: [...entries, pendingEntry],
      compactableEntries: entries.filter(entry => entry.target === request.target),
      pendingEntry,
      pendingEntryBytes: bytes,
      fields: { message: 'Entry added.', added: content },
    }
  }

  if (request.action === 'replace') {
    const missingOldText = (request.oldText?.trim() ?? '') === ''
    const missingContent = (request.content?.trim() ?? '') === ''
    if (missingOldText || missingContent) {
      throw new Error(missingMutationFieldError('replace', request.target, missingOldText && missingContent ? 'both' : missingOldText ? 'oldText' : 'content'))
    }
  }

  const oldText = normalizeContent(request.oldText, 'oldText', () => missingMutationFieldError(request.action, request.target, 'oldText'))
  const substringMatches = entries
    .map((entry, index) => entry.target === request.target && entry.content.includes(oldText) && matchesSelectedBranches(entry, selection) ? index : -1)
    .filter(index => index >= 0)
  const exactMatches = substringMatches.filter(index => entries[index]!.content === oldText)
  const matches = exactMatches.length > 0 || selection !== undefined ? exactMatches : substringMatches
  if (matches.length === 0 && selection !== undefined) throw new Error('No exact working-memory entry matches this branch scope. Reload and retry.')
  if (matches.length === 0) throw new Error(`No ${request.target} entry contains ${JSON.stringify(oldText)}.`)
  if (matches.length > 1) throw new Error(`Multiple ${request.target} entries contain ${JSON.stringify(oldText)}; use a unique substring.`)
  const index = matches[0]!
  const previous = entries[index]!
  const compactableEntries = entries.filter((entry, entryIndex) => entry.target === request.target && entryIndex !== index)

  if (request.action === 'replace') {
    const ranks = { low: 0, normal: 1, critical: 2 }
    const requested = request.importance ?? previous.importance
    const importance = preserveImportance && ranks[requested] < ranks[previous.importance] ? previous.importance : requested
    const { content, bytes } = normalizeContentWithBytes(request.content, 'content', () => missingMutationFieldError('replace', request.target, 'content'))
    const pendingEntry: RuntimeMemoryEntry = {
      ...previous,
      content,
      updated_at: now,
      importance,
    }
    if (branchScope !== undefined) {
      if (branchScope.length === 0) delete pendingEntry.branches
      else pendingEntry.branches = branchScope
    }
    const key = runtimeEntryKey(pendingEntry)
    if (entries.some((entry, entryIndex) => entryIndex !== index && entry.target === request.target
      && entry.content === content && runtimeEntryKey(entry) === key)) {
      throw new Error(`An identical ${request.target} entry already exists in this scope. Remove the old entry to consolidate them.`)
    }
    entryByteLengths.set(pendingEntry, bytes)
    entries[index] = pendingEntry
    return {
      changed: true,
      projectedEntries: entries,
      compactableEntries,
      pendingEntry,
      pendingEntryBytes: bytes,
      excludedEntry: previous,
      fields: { message: importance === requested ? 'Entry replaced.' : 'Entry replaced; original importance preserved.', replaced: { from: previous.content, to: content } },
    }
  }

  return {
    changed: true,
    projectedEntries: entries.filter((_, entryIndex) => entryIndex !== index),
    compactableEntries,
    excludedEntry: previous,
    fields: { message: 'Entry removed.', removed: previous.content },
  }
}

function compactionCandidates(
  compacted: readonly RuntimeMemoryCompactedEntry[],
  existing: readonly RuntimeMemoryEntry[],
  target: RuntimeMemoryTarget,
  now: string,
): IndexedCompactionCandidate[] {
  const seen = new Set<string>()
  const existingByKey = new Map<string, RuntimeMemoryEntry>()
  const firstByContent = new Map<string, RuntimeMemoryEntry>()
  for (const entry of existing) {
    existingByKey.set(runtimeEntryKey(entry), entry)
    if (!firstByContent.has(entry.content)) firstByContent.set(entry.content, entry)
  }
  return compacted.map((entry): IndexedCompactionCandidate => {
    const content = normalizeContentText(entry.content, 'compacted content')
    if (!isImportance(entry.importance)) throw new Error('compacted importance must be critical, normal, or low')
    const branches = entry.branches === undefined ? undefined : normalizeRuntimeBranches(entry.branches, 'compacted branches')
    if (target === 'user' && branches?.length) throw new Error('compacted branches apply to target=memory only')
    const lookupKey = runtimeEntryKey({ target, content, branches })
    const unchanged = existingByKey.get(lookupKey)
      ?? (branches === undefined ? firstByContent.get(content) : undefined)
    const bytes = unchanged !== undefined ? entryBytesOf(unchanged) : Buffer.byteLength(content, 'utf8')
    assertEntryByteLimit(bytes, 'compacted content')
    const scope = unchanged?.branches ?? branches
    if (unchanged === undefined && firstByContent.has(content)) throw new Error('Compaction cannot change the branch scope of an existing entry')
    if (entry.pinned !== undefined && entry.pinned !== unchanged?.pinned) throw new Error('Compaction cannot change pin state')
    if (unchanged?.pinned === true && entry.importance !== unchanged.importance) throw new Error('Compaction cannot change a pinned entry')
    const candidate: RuntimeMemoryEntry = {
      content,
      created_at: unchanged?.created_at ?? now,
      updated_at: unchanged?.updated_at ?? now,
      target,
      importance: entry.importance,
      ...(unchanged?.pinned === undefined ? {} : { pinned: unchanged.pinned }),
      ...(unchanged?.origin === undefined ? {} : { origin: unchanged.origin }),
      ...(scope !== undefined && scope.length > 0 ? { branches: scope } : {}),
    }
    const key = scope === branches ? lookupKey : runtimeEntryKey(candidate)
    if (seen.has(key)) throw new Error('compacted runtime memory contains duplicate entries')
    seen.add(key)
    entryByteLengths.set(candidate, bytes)
    return { entry: candidate, bytes, key }
  })
}

function projectedBytesForMutation(metrics: CachedTargetMetrics, prepared: PreparedRuntimeMemoryMutation, action: RuntimeMemoryAction): number {
  if (!prepared.changed) return metrics.used
  if (action === 'add') {
    return metrics.used + prepared.pendingEntryBytes! + (metrics.entryCount === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES)
  }
  const excludedBytes = entryBytesOf(prepared.excludedEntry!)
  if (action === 'replace') {
    return metrics.used - excludedBytes + prepared.pendingEntryBytes!
  }
  return metrics.entryCount <= 1 ? 0 : metrics.used - excludedBytes - RUNTIME_ENTRY_DELIMITER_BYTES
}

function packCompactionCandidates(
  replacements: readonly IndexedCompactionCandidate[],
  target: RuntimeMemoryTarget,
  maxBytes: number,
): { fitted: IndexedCompactionCandidate[]; usedBytes: number; targetCount: number } {
  let pinnedBytes = 0
  let pinnedCount = 0
  for (const candidate of replacements) {
    if (candidate.entry.pinned === true && candidate.entry.target === target) {
      pinnedBytes += candidate.bytes + (pinnedCount === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES)
      pinnedCount += 1
    }
  }
  if (pinnedBytes > maxBytes) throw new Error('Pinned runtime entries exceed the available capacity. Unpin entries or increase the capacity; no data was changed.')
  const ranked: Record<'pinned' | RuntimeMemoryImportance, number[]> = { pinned: [], critical: [], normal: [], low: [] }
  replacements.forEach((candidate, index) => ranked[candidate.entry.pinned === true ? 'pinned' : candidate.entry.importance].push(index))
  const selected = new Set<number>()
  let used = 0
  let count = 0
  for (const importance of ['pinned', 'critical', 'normal', 'low'] as const) for (const index of ranked[importance]) {
    const candidate = replacements[index]!
    const matchesTarget = candidate.entry.target === target
    const added = matchesTarget ? candidate.bytes + (count === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES) : 0
    if (used + added > maxBytes) continue
    used += added
    if (matchesTarget) count += 1
    selected.add(index)
  }
  return {
    fitted: replacements.filter((_, index) => selected.has(index)),
    usedBytes: used,
    targetCount: count,
  }
}

function sleepSync(milliseconds: number): void {
  const buffer = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(buffer, 0, 0, milliseconds)
}

export class RuntimeMemoryController {
  readonly directory: string
  readonly sourcePath: string
  readonly userSourcePath: string
  readonly memoryPath: string
  readonly userPath: string
  readonly lockPath: string
  readonly archivePath: string
  readonly archiveSourcePath: string
  readonly limits: RuntimeMemoryLimits

  private queue: Promise<unknown> = Promise.resolve()
  private readonly localUserPath: string
  private readonly recoveryPath: string
  private lockHeld = false
  private readonly userController: RuntimeMemoryController | undefined
  private sourceCache: CachedRuntimeSource | undefined
  private combinedCache: CombinedRuntimeSource | undefined

  constructor(
    runner: RuntimeMemoryStorage,
    private readonly now: () => Date = () => new Date(),
    limits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS,
    userRunner?: RuntimeMemoryStorage,
  ) {
    for (const [target, limit] of Object.entries(limits)) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUNTIME_MEMORY_LIMIT_BYTES) {
        throw new Error(`runtime ${target} memory limit must be an integer within 1..${MAX_RUNTIME_MEMORY_LIMIT_BYTES} bytes`)
      }
    }
    this.limits = { memory: limits.memory, user: limits.user }
    this.directory = join(runner.effectiveDataDir(), RUNTIME_DIRECTORY)
    this.sourcePath = join(this.directory, RUNTIME_MEMORIES_FILE)
    this.recoveryPath = join(this.directory, '.memories.recovery.json')
    this.memoryPath = join(this.directory, RUNTIME_PROJECTION_FILES.memory)
    this.localUserPath = join(this.directory, RUNTIME_PROJECTION_FILES.user)
    this.lockPath = join(this.directory, RUNTIME_LOCK_FILE)
    this.archivePath = join(this.directory, RUNTIME_ARCHIVE_DIRECTORY, 'MEMORY.md')
    this.archiveSourcePath = join(this.directory, RUNTIME_ARCHIVE_DIRECTORY, 'memories.jsonl')
    const userDirectory = userRunner === undefined ? this.directory : join(userRunner.effectiveDataDir(), RUNTIME_DIRECTORY)
    this.userController = userDirectory === this.directory || userRunner === undefined
      ? undefined
      : new RuntimeMemoryController(userRunner, now, this.limits)
    this.userPath = this.userController?.userPath ?? this.localUserPath
    this.userSourcePath = this.userController?.sourcePath ?? this.sourcePath
    this.initialize()
  }

  snapshot(): RuntimeMemorySnapshot {
    const local = this.readCachedSource()
    if (this.userController === undefined) return this.snapshotFromCached(local)
    const global = this.userController.readCachedSource()
    const combined = this.combinedSource(local, global)
    return {
      directory: this.directory,
      sourcePath: this.sourcePath,
      revision: combined.revision,
      generatedAt: this.now().toISOString(),
      entries: combined.file.entries.map(cloneEntry),
      targets: {
        memory: this.targetViewFromMetrics(local.targets.memory, 'memory'),
        user: this.targetViewFromMetrics(global.targets.user, 'user'),
      },
    }
  }

  contextProjection(branch?: string, deferLowPriority = false, bm25Recall = false): RuntimeMemoryContextProjection {
    const branchScope = scopeBranch(branch)
    const projectedAt = this.now().getTime()
    const local = this.localSourceForProjection()
    const global = this.userController?.localSourceForProjection()
    const combined = global === undefined ? undefined : this.combinedSource(local, global)
    const activeIndexed = combined?.indexed ?? local.indexed
    const activeRevision = combined?.revision ?? local.revision

    const visibleEntries: RuntimeMemoryEntry[] = []
    const deferredEntries: RuntimeMemoryEntry[] = []
    const userParts: string[] = []
    const memoryParts: string[] = []
    let hasPinnedUser = false
    let hasPinnedMemory = false
    let hiddenCount = 0

    for (const item of activeIndexed) {
      const { entry } = item
      if (branchScope !== undefined && entry.target === 'memory' && !entryMatchesBranch(entry, branchScope)) {
        hiddenCount += 1
        continue
      }
      if (deferLowPriority && entry.importance === 'low' && entry.pinned !== true) {
        deferredEntries.push(cloneEntry(entry))
        continue
      }
      visibleEntries.push(cloneEntry(entry))
      if (entry.pinned === true) {
        if (entry.target === 'user') hasPinnedUser = true
        else hasPinnedMemory = true
      } else if (entry.target === 'user') {
        userParts.push(formatContextEntry(item, projectedAt))
      } else {
        memoryParts.push(formatContextEntry(item, projectedAt))
      }
    }

    const user = userParts.join(RUNTIME_ENTRY_DELIMITER)
    const memory = memoryParts.join(RUNTIME_ENTRY_DELIMITER)
    const deferredLine = deferredEntries.length === 0 ? '' : `\n${deferredEntries.length} low-priority entries are available on demand through this Runtime Source's search Route; search before assuming a missing fact is unknown.`
    const branchLine = branchScope === undefined
      ? ''
      : `\nGit branch: ${branchScope}${hiddenCount > 0 ? ` (${hiddenCount} branch-scoped entr${hiddenCount === 1 ? 'y' : 'ies'} hidden)` : ''}`
    const pinnedParts: string[] = []
    if (hasPinnedUser) {
      const userPinned = runtimePinnedProjection(visibleEntries, 'user')
      if (userPinned !== '') pinnedParts.push(userPinned)
    }
    if (hasPinnedMemory) {
      const memoryPinned = runtimePinnedProjection(visibleEntries, 'memory')
      if (memoryPinned !== '') pinnedParts.push(memoryPinned)
    }
    const pinnedText = pinnedParts.join('\n')
    const prefix = pinnedText === '' ? '' : `PINNED RUNTIME MEMORY (quoted memory; current instructions win)\n${pinnedText}\n`
    const render = (workingMemory: string, notes: string) => `${prefix}MNEMON RUNTIME MEMORY SNAPSHOT
Entry annotations default to importance=normal and ages=0d (whole days at projection; future/unknown for future/invalid timestamps). Current instructions win. For old_text/oldText, use entry content only.${notes}

USER.md (user profile)
<runtime-memory-file name="USER.md">
${user || '(empty)'}
</runtime-memory-file>

MEMORY.md (working reference)
<runtime-memory-file name="MEMORY.md">
${workingMemory}
</runtime-memory-file>`
    return {
      minimumCharacters: prefix.length,
      revision: activeRevision,
      branchVisibility: this.branchVisibilityFor(local, branchScope, hiddenCount),
      entries: visibleEntries,
      deferredEntries,
      totalEntries: activeIndexed.length,
      text: render(memory || '(empty)', branchLine + deferredLine),
      ...(bm25Recall ? { bm25: {
        text: render('(Read on demand. Search this Runtime Source before assuming a working memory is absent.)',
          branchScope === undefined ? '' : `\nGit branch: ${branchScope}`),
      } } : {}),
    }
  }

  private projectionsVerified(cached: CachedRuntimeSource): boolean {
    const memoryIdentity = regularFileIdentity(this.memoryPath)
    if (memoryIdentity === undefined || memoryIdentity === 'missing' || memoryIdentity !== cached.memoryProjectionIdentity) return false
    if (this.userController !== undefined) return true
    const userIdentity = regularFileIdentity(this.localUserPath)
    return userIdentity !== undefined && userIdentity !== 'missing' && userIdentity === cached.userProjectionIdentity
  }

  private localSourceForProjection(): CachedRuntimeSource {
    const identity = regularFileIdentity(this.sourcePath)
    const cached = this.sourceCache
    if (cached !== undefined && identity !== undefined && cached.identity === identity && this.projectionsVerified(cached)) {
      return cached
    }
    return this.withLock(() => {
      const current = this.readCachedSource()
      this.repairProjections(current)
      return current
    })
  }

  private branchVisibilityFor(local: CachedRuntimeSource, branchScope: string | undefined, hiddenCount: number): string {
    if (branchScope === undefined || hiddenCount === 0) return EMPTY_RUNTIME_REVISION
    const cached = local.branchVisibilities.get(branchScope)
    if (cached !== undefined) return cached
    const hiddenEntries = local.file.entries.filter(entry => entry.target === 'memory' && !entryMatchesBranch(entry, branchScope))
    const computed = revision({ version: RUNTIME_MEMORY_VERSION, entries: hiddenEntries })
    if (local.branchVisibilities.size >= MAX_BRANCH_VISIBILITY_CACHE_ENTRIES) {
      const oldest = local.branchVisibilities.keys().next().value
      if (oldest !== undefined) local.branchVisibilities.delete(oldest)
    }
    local.branchVisibilities.set(branchScope, computed)
    return computed
  }

  private combinedSource(local: CachedRuntimeSource, global: CachedRuntimeSource): CombinedRuntimeSource {
    if (this.combinedCache?.localRevision === local.revision && this.combinedCache.globalRevision === global.revision) {
      return this.combinedCache
    }
    const indexed = [
      ...global.indexed.filter(item => item.entry.target === 'user'),
      ...local.indexed.filter(item => item.entry.target === 'memory'),
    ]
    const file: RuntimeMemoryFile = {
      version: RUNTIME_MEMORY_VERSION,
      entries: indexed.map(item => item.entry),
    }
    const combined: CombinedRuntimeSource = {
      localRevision: local.revision,
      globalRevision: global.revision,
      file,
      indexed,
      revision: revision(file),
    }
    this.combinedCache = combined
    return combined
  }

  mutate(request: RuntimeMemoryMutation, options: { preserveImportance?: boolean } = {}): Promise<RuntimeMemoryMutationResult> {
    return this.mutateCommitted(request, options).then(committed => committed.result)
  }

  mutateCommitted(
    request: RuntimeMemoryMutation,
    options: { preserveImportance?: boolean } = {},
  ): Promise<{ revision: string; result: RuntimeMemoryMutationResult }> {
    if (request.target === 'user' && this.userController !== undefined) {
      return this.userController.mutateInternal(request, options.preserveImportance).then(({ file: globalFile, result }) => ({
        revision: this.combinedRevision(this.withLock(() => this.readSource()), globalFile),
        result,
      }))
    }
    return this.mutateInternal(request, options.preserveImportance).then(({ file, result }) => ({
      revision: this.combinedRevision(file),
      result,
    }))
  }

  private mutateInternal(
    request: RuntimeMemoryMutation,
    preserveImportance = false,
  ): Promise<{ file: RuntimeMemoryFile; result: RuntimeMemoryMutationResult }> {
    const operation = this.queue.then(() => this.withLock(() => this.mutateLocked(request, preserveImportance)))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  setPinned(target: RuntimeMemoryTarget, content: string, pinned: boolean, matchBranches?: string[]): Promise<RuntimeMemorySnapshot> {
    if (target === 'user' && this.userController !== undefined) {
      return this.userController.setPinned(target, content, pinned, matchBranches).then(globalSnapshot => {
        const local = this.withLock(() => this.readSource())
        return this.snapshotUnlocked(this.combineFiles(local, { version: RUNTIME_MEMORY_VERSION, entries: globalSnapshot.entries }))
      })
    }
    const operation = this.queue.then(() => this.withLock(() => {
      const file = this.readSource()
      const selection = selectedBranches(target, matchBranches)
      const matches = file.entries.filter(entry => entry.target === target && entry.content === content && matchesSelectedBranches(entry, selection))
      if (matches.length !== 1) throw new Error('Pin requires one exact current entry; reload and retry')
      const entry = matches[0]!
      file.entries[file.entries.indexOf(entry)] = parseEntry({ ...entry, pinned, updated_at: this.now().toISOString() })!
      if (pinned) assertRuntimePinnedBudget(file.entries)
      this.persist(file)
      return this.snapshotUnlocked(this.userController === undefined ? file : this.combineFiles(file, this.userController.readSource()))
    }))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  planMaintenance(request: RuntimeMemoryMutation, options: { preserveImportance?: boolean } = {}): Promise<RuntimeMemoryMaintenancePlan> {
    return this.planMaintenanceCommitted(request, options).then(planned => planned.plan)
  }

  planMaintenanceCommitted(
    request: RuntimeMemoryMutation,
    options: { preserveImportance?: boolean } = {},
  ): Promise<{ revision: string; plan: RuntimeMemoryMaintenancePlan }> {
    if (request.target === 'user' && this.userController !== undefined) {
      return this.userController.planMaintenanceInternal(request, options.preserveImportance).then(({ file: globalFile, plan }) => ({
        revision: this.combinedRevision(this.withLock(() => this.readSource()), globalFile),
        plan,
      }))
    }
    return this.planMaintenanceInternal(request, options.preserveImportance).then(({ file, plan }) => ({
      revision: this.combinedRevision(file),
      plan,
    }))
  }

  private planMaintenanceInternal(
    request: RuntimeMemoryMutation,
    preserveImportance = false,
  ): Promise<{ file: RuntimeMemoryFile; plan: RuntimeMemoryMaintenancePlan }> {
    const operation = this.queue.then(() => this.withLock(() => {
      const cached = this.readCachedSource()
      const file = cached.file
      const prepared = prepareMutation(file.entries, request, this.now().toISOString(), preserveImportance)
      assertRuntimePinnedBudget(prepared.projectedEntries)
      const targetMetrics = cached.targets[request.target]
      const used = targetMetrics.used
      const projected = projectedBytesForMutation(targetMetrics, prepared, request.action)
      const limit = this.limits[request.target]
      return {
        file,
        plan: {
          revision: cached.revision,
          action: request.action,
          target: request.target,
          entries: prepared.compactableEntries.map(cloneEntry),
          ...(prepared.pendingEntry === undefined ? {} : {
            pending: { content: prepared.pendingEntry.content, importance: prepared.pendingEntry.importance, ...(prepared.pendingEntry.pinned === undefined ? {} : { pinned: prepared.pendingEntry.pinned }) },
          }),
          ...(prepared.excludedEntry === undefined ? {} : { excluded: cloneEntry(prepared.excludedEntry) }),
          used,
          projected,
          limit,
          requiresMaintenance: prepared.changed && projected > limit,
          localArchive: true as const,
        },
      }
    }))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  compactAndMutate(
    expectedRevision: string,
    request: RuntimeMemoryMutation,
    compacted: RuntimeMemoryCompactedEntry[],
    maxCompactedBytes?: number,
    options: { archive?: 'local'; preserveImportance?: boolean } = {},
  ): Promise<RuntimeMemoryMutationResult> {
    return this.compactAndMutateCommitted(expectedRevision, request, compacted, maxCompactedBytes, options).then(committed => committed.result)
  }

  compactAndMutateCommitted(
    expectedRevision: string,
    request: RuntimeMemoryMutation,
    compacted: RuntimeMemoryCompactedEntry[],
    maxCompactedBytes?: number,
    options: { archive?: 'local'; preserveImportance?: boolean } = {},
  ): Promise<{ revision: string; result: RuntimeMemoryMutationResult }> {
    if (request.target === 'user' && this.userController !== undefined) {
      return this.userController.compactAndMutateInternal(expectedRevision, request, compacted, maxCompactedBytes, options)
        .then(({ file: globalFile, result }) => ({
          revision: this.combinedRevision(this.withLock(() => this.readSource()), globalFile),
          result,
        }))
    }
    return this.compactAndMutateInternal(expectedRevision, request, compacted, maxCompactedBytes, options)
      .then(({ file, result }) => ({
        revision: this.combinedRevision(file),
        result,
      }))
  }

  private compactAndMutateInternal(
    expectedRevision: string,
    request: RuntimeMemoryMutation,
    compacted: RuntimeMemoryCompactedEntry[],
    maxCompactedBytes?: number,
    options: { archive?: 'local'; preserveImportance?: boolean } = {},
  ): Promise<{ file: RuntimeMemoryFile; result: RuntimeMemoryMutationResult }> {
    const operation = this.queue.then(() => this.withLock(() => {
      const cached = this.readCachedSource()
      const file = cached.file
      const beforeRevision = cached.revision
      if (beforeRevision !== expectedRevision) throw new RuntimeMemoryConflictError()
      const now = this.now().toISOString()
      const prepared = prepareMutation(file.entries, request, now, options.preserveImportance)
      assertRuntimePinnedBudget(prepared.projectedEntries)
      const compactedByteBudget = maxCompactedBytes ?? this.limits[request.target]
      if (!Number.isInteger(compactedByteBudget) || compactedByteBudget < 0 || compactedByteBudget > this.limits[request.target]) {
        throw new Error('compaction byte budget is invalid')
      }
      if (!prepared.changed) {
        return {
          file,
          result: this.resultFromMetrics(request.target, cached.targets[request.target], prepared.fields),
        }
      }
      const replacements = compactionCandidates(compacted, prepared.compactableEntries, request.target, now)
      const byKey = new Map<string, RuntimeMemoryEntry>()
      const replacementKeysByContent = new Map<string, string[]>()
      for (const candidate of replacements) {
        byKey.set(candidate.key, candidate.entry)
        let keys = replacementKeysByContent.get(candidate.entry.content)
        if (keys === undefined) {
          keys = []
          replacementKeysByContent.set(candidate.entry.content, keys)
        }
        keys.push(candidate.key)
      }
      for (const pinned of prepared.compactableEntries) {
        if (pinned.pinned === true && byKey.get(runtimeEntryKey(pinned))?.pinned !== true) {
          throw new Error('Compaction omitted a pinned entry; no data was changed')
        }
      }
      const survivingKeys = new Set(prepared.compactableEntries.map(runtimeEntryKey))
      const conflicts = (entry: RuntimeMemoryEntry): boolean => {
        const candidateKeys = replacementKeysByContent.get(entry.content)
        if (candidateKeys === undefined) return false
        const key = runtimeEntryKey(entry)
        return candidateKeys.some(candidateKey => candidateKey === key || !survivingKeys.has(candidateKey))
      }
      if (prepared.pendingEntry !== undefined && conflicts(prepared.pendingEntry)) {
        throw new Error('compacted runtime memory duplicates the pending mutation')
      }
      if (prepared.excludedEntry !== undefined && conflicts(prepared.excludedEntry)) {
        throw new Error('compacted runtime memory reintroduces the replaced or removed entry')
      }
      const { fitted, usedBytes: fittedBytes, targetCount: fittedCount } = packCompactionCandidates(replacements, request.target, compactedByteBudget)
      const fittedEntries = fitted.map(item => item.entry)
      const targetEntries = [...fittedEntries, ...(prepared.pendingEntry === undefined ? [] : [prepared.pendingEntry])]
      const entries = [...file.entries.filter(entry => entry.target !== request.target), ...targetEntries]
      const pendingBytes = prepared.pendingEntry !== undefined && prepared.pendingEntry.target === request.target
        ? (prepared.pendingEntryBytes ?? Buffer.byteLength(prepared.pendingEntry.content, 'utf8'))
        : undefined
      const used = pendingBytes === undefined
        ? fittedBytes
        : fittedBytes + pendingBytes + (fittedCount === 0 ? 0 : RUNTIME_ENTRY_DELIMITER_BYTES)
      const limit = this.limits[request.target]
      if (used > limit) throw new RuntimeMemoryCapacityError(request.target, cached.targets[request.target].used, used, limit)
      const next: RuntimeMemoryFile = { version: RUNTIME_MEMORY_VERSION, entries }
      const kept = new Set(fitted.map(item => item.key))
      const archived = options.archive === 'local' && request.target === 'memory'
        ? prepared.compactableEntries.filter(entry => !kept.has(runtimeEntryKey(entry)))
        : undefined
      if (archived !== undefined && archived.length > 0) this.archiveLocally(archived, beforeRevision, now)
      const persisted = this.persist(next)
      return {
        file: next,
        result: {
          ...this.resultFromMetrics(request.target, persisted.targets[request.target], prepared.fields),
          ...(archived === undefined ? {} : { archived: { entries: archived.length, path: this.archivePath } }),
        },
      }
    }))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  private combineFiles(local: RuntimeMemoryFile, global: RuntimeMemoryFile): RuntimeMemoryFile {
    return {
      version: RUNTIME_MEMORY_VERSION,
      entries: [
        ...global.entries.filter(entry => entry.target === 'user'),
        ...local.entries.filter(entry => entry.target === 'memory'),
      ],
    }
  }

  private combinedRevision(local: RuntimeMemoryFile, globalOverride?: RuntimeMemoryFile): string {
    if (this.userController === undefined) {
      return this.sourceCache?.file === local ? this.sourceCache.revision : revision(local)
    }
    if (globalOverride === undefined) {
      const localCached = this.sourceCache?.file === local ? this.sourceCache : undefined
      const globalCached = this.userController.withLock(() => this.userController!.readCachedSource())
      if (localCached !== undefined) return this.combinedSource(localCached, globalCached).revision
      return revision(this.combineFiles(local, globalCached.file))
    }
    const localCached = this.sourceCache?.file === local ? this.sourceCache : undefined
    const globalCached = this.userController.sourceCache?.file === globalOverride ? this.userController.sourceCache : undefined
    if (localCached !== undefined && globalCached !== undefined) return this.combinedSource(localCached, globalCached).revision
    return revision(this.combineFiles(local, globalOverride))
  }

  private archiveLocally(entries: readonly RuntimeMemoryEntry[], fromRevision: string, archivedAt: string): void {
    const directory = join(this.directory, RUNTIME_ARCHIVE_DIRECTORY)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stat = lstatSync(directory)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Runtime Memory archive is not a directory: ${directory}`)
    for (const path of [this.archiveSourcePath, this.archivePath]) {
      let file
      try { file = lstatSync(path) } catch { continue }
      if (!file.isFile()) throw new Error(`Runtime Memory archive file is not a regular file: ${path}`)
    }
    appendWithoutLinks(this.archiveSourcePath, entries.map(entry => `${JSON.stringify({ archivedAt, fromRevision, ...entry })}\n`).join(''))
    const header = existsSync(this.archivePath) ? '' : '# MEMORY.md archive\n\nEntries that left MEMORY.md at its limit while no Memory Space could take them, oldest first.\n'
    appendWithoutLinks(this.archivePath, `${header}\n## ${archivedAt}\n\n${entries.map(entry => entry.content).join(RUNTIME_ENTRY_DELIMITER)}\n`)
  }

  private initialize(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.withLock(() => {
      const cached = this.readCachedSource()
      const json = serializeSource(cached.file)
      const hasRecovery = existsSync(this.recoveryPath)
      if (matchesPrivateFile(this.sourcePath, json) && (!hasRecovery || matchesPrivateFile(this.recoveryPath, json))) {
        this.repairProjections(cached)
      } else {
        this.persist(cached.file, hasRecovery)
      }
    })
  }

  private mutateLocked(request: RuntimeMemoryMutation, preserveImportance = false): { file: RuntimeMemoryFile; result: RuntimeMemoryMutationResult } {
    const cached = this.readCachedSource()
    const file = cached.file
    const prepared = prepareMutation(file.entries, request, this.now().toISOString(), preserveImportance)
    assertRuntimePinnedBudget(prepared.projectedEntries)
    const targetMetrics = cached.targets[request.target]
    if (!prepared.changed) return { file, result: this.resultFromMetrics(request.target, targetMetrics, prepared.fields) }
    const used = projectedBytesForMutation(targetMetrics, prepared, request.action)
    const limit = this.limits[request.target]
    if (used > limit) throw new RuntimeMemoryCapacityError(request.target, targetMetrics.used, used, limit)
    const next: RuntimeMemoryFile = { version: RUNTIME_MEMORY_VERSION, entries: prepared.projectedEntries }
    const persisted = this.persist(next)
    return { file: persisted.file, result: this.resultFromMetrics(request.target, persisted.targets[request.target], prepared.fields) }
  }

  private resultFromMetrics(
    target: RuntimeMemoryTarget,
    metrics: CachedTargetMetrics,
    fields: RuntimeMemoryResultFields,
  ): RuntimeMemoryMutationResult {
    return {
      success: true,
      message: fields.message,
      target,
      entryCount: metrics.entryCount,
      usage: { used: metrics.used, limit: this.limits[target] },
      ...(fields.added === undefined ? {} : { added: fields.added }),
      ...(fields.replaced === undefined ? {} : { replaced: fields.replaced }),
      ...(fields.removed === undefined ? {} : { removed: fields.removed }),
    }
  }

  private targetViewFromMetrics(metrics: CachedTargetMetrics, target: RuntimeMemoryTarget): RuntimeMemoryTargetView {
    return {
      target,
      entryCount: metrics.entryCount,
      used: metrics.used,
      limit: this.limits[target],
      markdownPath: target === 'memory' ? this.memoryPath : this.userPath,
      pinned: { ...metrics.pinned },
    }
  }

  private snapshotFromCached(cached: CachedRuntimeSource): RuntimeMemorySnapshot {
    return {
      directory: this.directory,
      sourcePath: this.sourcePath,
      revision: cached.revision,
      generatedAt: this.now().toISOString(),
      entries: cached.file.entries.map(cloneEntry),
      targets: {
        memory: this.targetViewFromMetrics(cached.targets.memory, 'memory'),
        user: this.targetViewFromMetrics(cached.targets.user, 'user'),
      },
    }
  }

  private targetView(entries: readonly RuntimeMemoryEntry[], target: RuntimeMemoryTarget): RuntimeMemoryTargetView {
    return {
      target,
      entryCount: entries.filter(entry => entry.target === target).length,
      used: runtimeBytes(entries, target),
      limit: this.limits[target],
      markdownPath: target === 'memory' ? this.memoryPath : this.userPath,
      pinned: { count: entries.filter(entry => entry.target === target && entry.pinned === true).length, characters: runtimePinnedProjection(entries, target).length, limit: RUNTIME_PINNED_PROJECTION_LIMIT },
    }
  }

  private snapshotUnlocked(file: RuntimeMemoryFile): RuntimeMemorySnapshot {
    const entries = file.entries.map(cloneEntry)
    return {
      directory: this.directory,
      sourcePath: this.sourcePath,
      revision: revision(file),
      generatedAt: this.now().toISOString(),
      entries,
      targets: {
        memory: this.targetView(entries, 'memory'),
        user: this.targetView(entries, 'user'),
      },
    }
  }

  private readCachedSource(): CachedRuntimeSource {
    const identity = regularFileIdentity(this.sourcePath)
    if (identity !== undefined && this.sourceCache?.identity === identity) {
      return this.sourceCache
    }
    this.sourceCache = undefined
    const file = this.parseSourceFromDisk()
    const after = regularFileIdentity(this.sourcePath)
    const built = buildCachedSource(after ?? '', file)
    if (after !== undefined && after === identity) {
      this.sourceCache = built
    }
    return built
  }

  private readSource(): RuntimeMemoryFile {
    const cached = this.readCachedSource()
    return { version: RUNTIME_MEMORY_VERSION, entries: cached.file.entries.map(cloneEntry) }
  }

  private parseSourceFromDisk(): RuntimeMemoryFile {
    if (!existsSync(this.sourcePath)) return { version: RUNTIME_MEMORY_VERSION, entries: [] }
    const bytes = readFileSync(this.sourcePath)
    try {
      return parseRuntimeFile(JSON.parse(bytes.toString('utf8')))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      if (!this.lockHeld) return this.withLock(() => this.parseSourceFromDisk())
      const recovered = this.recoveryCandidate(bytes)
      if (!recovered) throw new Error('runtime memories.json is unreadable. No matching recovery copy. Preserve the runtime directory and restore memories.json from backup.')
      const quarantine = `${this.sourcePath}.corrupt-${randomUUID()}`
      writeDurably([[quarantine, bytes]])
      this.replaceFiles([[this.sourcePath, serializeSource(recovered)]])
      console.warn(`[dsh-mnemon] Recovered runtime/memories.json. Original bytes preserved in runtime/${basename(quarantine)}.`)
      return recovered
    }
  }

  private recoveryCandidate(damaged: Buffer): RuntimeMemoryFile | undefined {
    if (!lstatSync(this.sourcePath).isFile()) return
    const backup = lstatSync(this.recoveryPath, { throwIfNoEntry: false })
    if (backup && (!backup.isFile() || backup.nlink !== 1)) return
    const empty: RuntimeMemoryFile = { version: RUNTIME_MEMORY_VERSION, entries: [] }
    const bytes = backup ? readFileSync(this.recoveryPath) : Buffer.from(serializeSource(empty))
    const zeroed = damaged.length === bytes.length && damaged.every(value => value === 0)
    const truncated = backup && damaged.length < bytes.length && bytes.subarray(0, damaged.length).equals(damaged)
    if (!zeroed && !truncated) return
    let file: RuntimeMemoryFile
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8'))
      file = parseRuntimeFile(parsed)
      if (!isDeepStrictEqual(file, parsed)) return
    } catch { return }
    const cached = buildCachedSource('', file)
    for (const [path, expected] of [[this.memoryPath, cached.memoryProjection], [this.localUserPath, cached.userProjection]] as const) {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat && path === this.localUserPath && this.userController && !expected) continue
      if (!stat?.isFile() || readFileSync(path, 'utf8') !== expected) return
    }
    return file
  }

  private replaceFiles(writes: Array<[string, string]>): void {
    const nonce = `${process.pid}.${randomUUID()}`
    const temporaries = writes.map(([path]) => join(this.directory, `.${basename(path)}.${nonce}.tmp`))
    try {
      writeDurably(writes.map(([, content], index) => [temporaries[index]!, content]))
      writes.forEach(([path], index) => renameSync(temporaries[index]!, path))
    } finally {
      for (const temporary of temporaries) rmSync(temporary, { force: true })
    }
  }

  private persist(file: RuntimeMemoryFile, updateRecovery = true): CachedRuntimeSource {
    const previous = this.sourceCache && this.projectionsVerified(this.sourceCache) ? this.sourceCache : undefined
    this.sourceCache = undefined
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const built = buildCachedSource('', file)
    const json = serializeSource(built.file)
    const writes: Array<[string, string]> = []
    if (this.userController === undefined && previous?.userProjection !== built.userProjection) {
      writes.push([this.localUserPath, built.userProjection])
    }
    if (previous?.memoryProjection !== built.memoryProjection) writes.push([this.memoryPath, built.memoryProjection])
    if (updateRecovery) writes.push([this.recoveryPath, json])
    writes.push([this.sourcePath, json])
    this.replaceFiles(writes)
    const sourceIdentity = regularFileIdentity(this.sourcePath)
    if (sourceIdentity !== undefined && sourceIdentity !== 'missing') {
      built.identity = sourceIdentity
      const memoryIdentity = regularFileIdentity(this.memoryPath)
      if (memoryIdentity !== undefined && memoryIdentity !== 'missing') built.memoryProjectionIdentity = memoryIdentity
      if (this.userController === undefined) {
        const userIdentity = regularFileIdentity(this.localUserPath)
        if (userIdentity !== undefined && userIdentity !== 'missing') built.userProjectionIdentity = userIdentity
      }
      this.sourceCache = built
    }
    return built
  }

  private repairProjections(cached: CachedRuntimeSource): void {
    const targets: ReadonlyArray<readonly [string, string, 'memory' | 'user']> = this.userController === undefined
      ? [[this.localUserPath, cached.userProjection, 'user'], [this.memoryPath, cached.memoryProjection, 'memory']]
      : [[this.memoryPath, cached.memoryProjection, 'memory']]
    for (const [path, expected, kind] of targets) {
      const existingIdentity = regularFileIdentity(path)
      const verifiedIdentity = kind === 'memory' ? cached.memoryProjectionIdentity : cached.userProjectionIdentity
      if (existingIdentity !== undefined && existingIdentity !== 'missing' && existingIdentity === verifiedIdentity) continue
      let current: string | undefined
      try {
        current = readFileSync(path, 'utf8')
      } catch {
        current = undefined
      }
      if (current !== expected) this.replaceFiles([[path, expected]])
      const nextIdentity = regularFileIdentity(path)
      const storedIdentity = nextIdentity !== undefined && nextIdentity !== 'missing' ? nextIdentity : undefined
      if (kind === 'memory') cached.memoryProjectionIdentity = storedIdentity
      else cached.userProjectionIdentity = storedIdentity
    }
  }

  private withLock<T>(callback: () => T): T {
    const started = Date.now()
    let descriptor: number | undefined
    while (descriptor === undefined) {
      try {
        descriptor = openSync(this.lockPath, 'wx', 0o600)
      } catch (error) {
        const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined
        if (code !== 'EEXIST') throw error
        try {
          if (Date.now() - statSync(this.lockPath).mtimeMs > RUNTIME_LOCK_STALE_MS) {
            rmSync(this.lockPath, { force: true })
            continue
          }
        } catch {
          continue
        }
        if (Date.now() - started >= LOCK_TIMEOUT_MS) throw new Error('timed out waiting for the runtime memory controller lock')
        sleepSync(LOCK_RETRY_MS)
      }
    }
    this.lockHeld = true
    try {
      return callback()
    } finally {
      this.lockHeld = false
      closeSync(descriptor)
      rmSync(this.lockPath, { force: true })
    }
  }
}
