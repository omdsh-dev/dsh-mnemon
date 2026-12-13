import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DocumentCapacityPlan, DocumentIndex, DocumentMutation, DocumentMutationResult, DocumentRecord, DocumentSearchResult, DocumentSnapshot, DocumentStatus, DocumentView } from './contracts.ts'
import { lexicalRequiredMatchCount, lexicalSearchTokens } from './search-tokens.ts'
import { DOCUMENTS_VERSION, DOCUMENTS_ACTIVE_LIMIT_BYTES, DOCUMENTS_DIRECTORY, DOCUMENTS_INDEX_FILE, DOCUMENTS_LOCK_FILE, DOCUMENTS_LOCK_STALE_MS, DOCUMENT_FILENAME_PATTERN } from './contracts.ts'

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
const LOCK_TIMEOUT_MS = 5_000
const LOCK_RETRY_MS = 20
const MAX_EXCERPT_CACHE_ENTRIES = 2_048
const INDEX_EXCERPT_READ_BYTES = 16 * 1024
const LEGACY_MANAGED_PREFIX = ['.mnemon', DOCUMENTS_DIRECTORY].join('/')

interface CachedSearchDocument {
  identity: string
  content: string
  normalizedContent: string
  excerpt: string
  fileRevision: string
}

interface CachedRecordMeta {
  title: string
  description: string
  updatedAt: string
  normalizedTitle: string
  normalizedDescription: string
  updatedAtMs: number
}

export class DocumentCapacityError extends Error {
  readonly code = 'document-capacity' as const
  constructor(
    readonly projected: number,
    readonly limit: number,
    readonly candidates: DocumentRecord[],
  ) {
    super(`Would exceed active document capacity: ${projected} bytes (limit ${limit}). Archive the least-recently-used active document before retrying.`)
    this.name = 'DocumentCapacityError'
  }
}

export class DocumentConflictError extends Error {
  readonly code = 'revision-conflict' as const
  constructor() {
    super('document index or content changed; reload before retrying')
    this.name = 'DocumentConflictError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeLine(value: string | undefined, field: string, maximum: number, required: boolean): string {
  const normalized = value?.trim().replace(/\s+/gu, ' ') ?? ''
  if (required && normalized === '') throw new Error(`${field} is required`)
  if (normalized.length > maximum) throw new Error(`${field} is too long (max ${maximum} characters)`)
  return normalized
}

function normalizeContent(value: string | undefined, required: boolean): string | undefined {
  if (value === undefined && !required) return undefined
  const normalized = value?.replace(/\0/gu, '').trim() ?? ''
  if (normalized === '') throw new Error('document content is required')
  const size = Buffer.byteLength(normalized, 'utf8')
  if (size > MAX_DOCUMENT_BYTES) throw new Error(`document content is too large (${size} bytes; max ${MAX_DOCUMENT_BYTES})`)
  return normalized
}

function unique(values: readonly string[], maximum: number): string[] {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))].slice(0, maximum)
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function indexRevision(index: DocumentIndex, scope: 'management' | 'projection' = 'management'): string {
  const documents = index.documents.map(record => {
    const normalized = parseRecord(record)!
    if (scope === 'management') return normalized
    const { lastAccessedAt: _access, ...projected } = normalized
    return projected
  })
  return hash(JSON.stringify({ version: index.version, documents }))
}

function copyIndex(index: DocumentIndex): DocumentIndex {
  return { version: index.version, documents: index.documents.map(record => ({
    ...record,
    sourcePaths: [...record.sourcePaths],
    sessionIds: [...record.sessionIds],
    memoryBodyIds: [...record.memoryBodyIds],
  })) }
}

function slug(title: string): string {
  const result = title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 48)
  return result || 'document'
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

function renderDocument(record: DocumentRecord, content: string): string {
  const sources = record.sourcePaths.length === 0 ? '  []' : record.sourcePaths.map(path => `  - ${yamlString(path)}`).join('\n')
  const sessions = record.sessionIds.length === 0 ? '  []' : record.sessionIds.map(id => `  - ${yamlString(id)}`).join('\n')
  const bodies = record.memoryBodyIds.length === 0 ? '  []' : record.memoryBodyIds.map(id => `  - ${yamlString(id)}`).join('\n')
  return `---
id: ${yamlString(record.id)}
title: ${yamlString(record.title)}
description: ${yamlString(record.description)}
status: ${yamlString(record.status)}
created_at: ${yamlString(record.createdAt)}
updated_at: ${yamlString(record.updatedAt)}
content_hash: ${yamlString(record.contentHash)}
source_paths:
${sources}
session_ids:
${sessions}
memory_body_ids:
${bodies}
---

${content.trim()}\n`
}

function documentBody(markdown: string): string {
  if (!markdown.startsWith('---\n')) return markdown.trim()
  const end = markdown.indexOf('\n---\n', 4)
  return end < 0 ? markdown.trim() : markdown.slice(end + 5).trim()
}

function excerpt(content: string, maximum = 220): string {
  const normalized = content.replace(/[#>*_`\[\]]/gu, '').replace(/\s+/gu, ' ').trim()
  return normalized.length <= maximum ? normalized : `${normalized.slice(0, maximum - 1)}…`
}

function diskIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`
}

function needsIndexExcerpt(record: DocumentRecord): boolean {
  return record.status === 'active' && record.description.trim() === ''
}

function readIndexExcerpt(path: string, identity: string): string {
  const descriptor = openSync(path, 'r')
  try {
    if (diskIdentity(fstatSync(descriptor, { bigint: true })) !== identity) return ''
    const buffer = Buffer.allocUnsafe(INDEX_EXCERPT_READ_BYTES)
    const bytes = readSync(descriptor, buffer, 0, buffer.length, 0)
    const prefix = new TextDecoder().decode(buffer.subarray(0, bytes), { stream: bytes === buffer.length }).replace(/\r\n/gu, '\n')
    if (prefix.startsWith('---\n') && !prefix.includes('\n---\n', 4)) return ''
    return excerpt(documentBody(prefix))
  } finally {
    closeSync(descriptor)
  }
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function parseRecord(value: unknown): DocumentRecord | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string' || typeof value.description !== 'string') return undefined
  if ((value.status !== 'active' && value.status !== 'archived') || typeof value.filename !== 'string' || typeof value.relativePath !== 'string') return undefined
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string' || typeof value.lastAccessedAt !== 'string') return undefined
  if (typeof value.revision !== 'number' || typeof value.contentHash !== 'string' || typeof value.sizeBytes !== 'number') return undefined
  if (!Array.isArray(value.sourcePaths) || !Array.isArray(value.sessionIds) || !Array.isArray(value.memoryBodyIds)) return undefined
  return {
    id: value.id,
    title: value.title,
    description: value.description,
    status: value.status,
    filename: value.filename,
    relativePath: value.relativePath,
    sourcePaths: value.sourcePaths.filter((entry): entry is string => typeof entry === 'string'),
    sessionIds: value.sessionIds.filter((entry): entry is string => typeof entry === 'string'),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    lastAccessedAt: value.lastAccessedAt,
    revision: value.revision,
    contentHash: value.contentHash,
    sizeBytes: value.sizeBytes,
    ...(typeof value.archivedAt === 'string' ? { archivedAt: value.archivedAt } : {}),
    ...(typeof value.archiveSummary === 'string' ? { archiveSummary: value.archiveSummary } : {}),
    memoryBodyIds: value.memoryBodyIds.filter((entry): entry is string => typeof entry === 'string'),
  }
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

function workspaceIdentity(root: string): string | undefined {
  try {
    const stat = statSync(root, { bigint: true })
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

export class DocumentController {
  readonly workspaceRoot: string
  readonly storageRoot: string
  readonly directory: string
  readonly activeDirectory: string
  readonly archivedDirectory: string
  readonly indexPath: string
  readonly lockPath: string
  private readonly managedRelativePrefix: string
  private readonly managedRoot: string
  private queue: Promise<unknown> = Promise.resolve()
  private readonly excerpts = new Map<string, { identity: string; value: string }>()
  private readonly indexExcerpts = new Map<string, { identity: string; value: string }>()
  private readonly searchDocuments = new Map<string, CachedSearchDocument>()
  private readonly recordMeta = new Map<string, CachedRecordMeta>()
  private indexCache: { identity: string; index: DocumentIndex; revision: string; projectionRevision?: string } | undefined
  private readonly indexRevisions = new WeakMap<DocumentIndex, string>()

  constructor(
    workspaceRoot: string,
    readonly limitBytes = DOCUMENTS_ACTIVE_LIMIT_BYTES,
    private readonly now: () => Date = () => new Date(),
    storageRoot?: string,
  ) {
    this.workspaceRoot = resolve(workspaceRoot)
    if (workspaceIdentity(this.workspaceRoot) === undefined) throw codedError('workspace-unavailable', `document workspace is unavailable: ${this.workspaceRoot}`)
    if (!Number.isSafeInteger(limitBytes) || limitBytes < 1) throw new Error('active document limit must be a positive integer')
    this.storageRoot = storageRoot === undefined ? join(this.workspaceRoot, '.mnemon') : resolve(storageRoot)
    this.managedRelativePrefix = storageRoot === undefined ? LEGACY_MANAGED_PREFIX : DOCUMENTS_DIRECTORY
    this.directory = join(this.storageRoot, DOCUMENTS_DIRECTORY)
    this.managedRoot = `${resolve(this.directory)}${sep}`
    this.activeDirectory = join(this.directory, 'active')
    this.archivedDirectory = join(this.directory, 'archived')
    this.indexPath = join(this.directory, DOCUMENTS_INDEX_FILE)
    this.lockPath = join(this.directory, DOCUMENTS_LOCK_FILE)
    this.initialize()
  }

  snapshot(): DocumentSnapshot {
    return this.withLock(() => this.snapshotUnlocked(this.readIndex()))
  }

  catalog(includeIndexExcerpts = false): DocumentSnapshot & { projectionRevision: string } {
    return this.withLock(() => {
      const index = this.readIndex()
      const snapshot = this.snapshotUnlocked(index, includeIndexExcerpts ? 'index' : false)
      const projectionRevision = this.indexCache?.projectionRevision ?? indexRevision(index, 'projection')
      if (this.indexCache) this.indexCache.projectionRevision = projectionRevision
      return { ...snapshot, projectionRevision }
    })
  }

  revision(): string {
    return this.withLock(() => this.revisionOf(this.readIndex()))
  }

  get(id: string): DocumentView {
    return this.withLock(() => this.view(this.requireDocument(this.readIndex(), id)))
  }

  capacityPlan(request: DocumentMutation): DocumentCapacityPlan {
    return this.withLock(() => {
      const index = this.readIndex()
      const active = index.documents.filter(record => record.status === 'active')
      const used = active.reduce((sum, record) => sum + record.sizeBytes, 0)
      let projected: number
      let excludeId: string | undefined
      if (request.action === 'create') {
        const now = this.now().toISOString()
        const title = normalizeLine(request.title, 'document title', 160, true)
        const content = normalizeContent(request.content, true)!
        const id = crypto.randomUUID()
        const record: DocumentRecord = {
          id, title,
          description: normalizeLine(request.description, 'document description', 600, false),
          status: 'active', filename: `${slug(title)}-${id.slice(0, 8)}.md`, relativePath: '',
          sourcePaths: this.normalizeSourcePaths(request.sourcePaths ?? []), sessionIds: unique(request.sessionIds ?? [], 20),
          createdAt: now, updatedAt: now, lastAccessedAt: now, revision: 1,
          contentHash: hash(content), sizeBytes: 0, memoryBodyIds: [],
        }
        projected = used + Buffer.byteLength(renderDocument(record, content), 'utf8')
      } else if (request.action === 'delete') {
        const current = this.requireDocument(index, request.id)
        return { projected: used - (current.status === 'active' ? current.sizeBytes : 0), limit: this.limitBytes, fits: true, candidates: [] }
      } else {
        const current = this.requireDocument(index, request.id)
        if (current.status !== 'active') throw new Error('archived documents are immutable; create a new active revision instead')
        const content = normalizeContent(request.content, false) ?? this.readBody(current)
        const updated: DocumentRecord = {
          ...current,
          title: request.title === undefined ? current.title : normalizeLine(request.title, 'document title', 160, true),
          description: request.description === undefined ? current.description : normalizeLine(request.description, 'document description', 600, false),
          sourcePaths: request.sourcePaths === undefined ? current.sourcePaths : this.normalizeSourcePaths(request.sourcePaths),
          sessionIds: request.sessionIds === undefined ? current.sessionIds : unique([...current.sessionIds, ...request.sessionIds], 20),
          contentHash: hash(content), revision: current.revision + 1,
        }
        projected = used - current.sizeBytes + Buffer.byteLength(renderDocument(updated, content), 'utf8')
        excludeId = current.id
      }
      const candidates = active
        .filter(record => record.id !== excludeId)
        .sort((left, right) => Date.parse(left.lastAccessedAt) - Date.parse(right.lastAccessedAt) || Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
      return { projected, limit: this.limitBytes, fits: projected <= this.limitBytes, candidates }
    })
  }

  search(query: string, options: { includeArchived?: boolean; limit?: number; allowedIds?: readonly string[] } = {}): Promise<DocumentSearchResult> {
    const operation = this.queue.then(() => this.withLock(() => {
      const index = this.readIndex()
      const normalized = query.trim().normalize('NFKC').toLocaleLowerCase()
      const tokens = normalized === '' ? [] : lexicalSearchTokens(normalized)
      const requiredTokenMatches = lexicalRequiredMatchCount(tokens)
      const includeArchived = options.includeArchived === true
      const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)))
      const allowedIds = options.allowedIds === undefined ? undefined : new Set(options.allowedIds)
      const candidates: Array<{ record: DocumentRecord; body: CachedSearchDocument; score: number; updatedAtMs: number }> = []
      for (const record of index.documents) {
        if (allowedIds !== undefined && !allowedIds.has(record.id)) continue
        if (!includeArchived && record.status !== 'active') continue
        const body = this.searchEntry(record)
        if (body === undefined) continue
        const meta = this.metaFor(record)
        const title = meta.normalizedTitle
        const description = meta.normalizedDescription
        const content = body.normalizedContent
        let score = normalized === '' ? 1 : title.includes(normalized) ? 12 : description.includes(normalized) ? 7 : content.includes(normalized) ? 4 : 0
        let tokenMatches = 0
        for (const token of tokens) {
          const titleMatch = title.includes(token)
          const descriptionMatch = description.includes(token)
          const contentMatch = content.includes(token)
          if (titleMatch || descriptionMatch || contentMatch) tokenMatches += 1
          score += titleMatch ? 4 : descriptionMatch ? 2 : contentMatch ? 1 : 0
        }
        if (normalized !== '' && (score <= 0 || tokenMatches < requiredTokenMatches)) continue
        candidates.push({ record, body, score, updatedAtMs: meta.updatedAtMs })
      }
      candidates.sort((left, right) => right.score - left.score || right.updatedAtMs - left.updatedAtMs)
      const ranked = candidates.slice(0, limit).map(({ record, body, score }) => ({
        ...record,
        content: body.content,
        fileRevision: body.fileRevision,
        score,
        excerpt: body.excerpt,
      }))
      if (ranked.length > 0) {
        const accessedAt = this.now().toISOString()
        const ids = new Set(ranked.map(result => result.id))
        let changed = false
        index.documents = index.documents.map(record => {
          if (!ids.has(record.id) || record.lastAccessedAt === accessedAt) return record
          changed = true
          return { ...record, lastAccessedAt: accessedAt }
        })
        if (changed) this.persistIndex(index)
      }
      return { query: query.trim(), includeArchived, total: ranked.length, generatedAt: this.now().toISOString(), results: ranked }
    }))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  mutate(request: DocumentMutation, expectedRevision?: string): Promise<DocumentMutationResult> {
    const operation = this.queue.then(() => this.withLock(() => this.mutateLocked(request, expectedRevision)))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  deleteDocument(id: string, expectedRevision: string, fileRevision: string): Promise<DocumentMutationResult> {
    return this.mutate({ action: 'delete', id, fileRevision }, expectedRevision)
  }

  archive(id: string, expectedRevision: number, details: { summary: string; memoryBodyIds: string[] }): Promise<DocumentMutationResult> {
    const operation: Promise<DocumentMutationResult> = this.queue.then(() => this.withLock((): DocumentMutationResult => {
      const index = this.readIndex()
      const current = this.requireDocument(index, id)
      if (current.status !== 'active') throw new Error('only active documents can be archived')
      if (current.revision !== expectedRevision) throw new DocumentConflictError()
      const source = this.pathFor(current)
      const now = this.now().toISOString()
      const updated: DocumentRecord = {
        ...current,
        status: 'archived',
        relativePath: this.relativeManagedPath('archived', current.filename),
        updatedAt: now,
        lastAccessedAt: now,
        revision: current.revision + 1,
        archivedAt: now,
        archiveSummary: normalizeLine(details.summary, 'archive summary', 1000, true),
        memoryBodyIds: unique(details.memoryBodyIds, 20),
      }
      const content = this.readBody(current)
      const rendered = renderDocument(updated, content)
      updated.sizeBytes = Buffer.byteLength(rendered, 'utf8')
      const destination = this.pathFor(updated)
      this.atomicWrite(destination, rendered)
      try {
        index.documents = index.documents.map(record => record.id === id ? updated : record)
        this.persistIndex(index)
      } catch (error) {
        rmSync(destination, { force: true })
        throw error
      }
      rmSync(source, { force: true })
      this.excerpts.delete(source)
      this.searchDocuments.delete(source)
      return { success: true, action: 'archived', document: { ...updated, content, fileRevision: hash(rendered) }, snapshot: this.snapshotUnlocked(index) }
    }))
    this.queue = operation.catch(() => undefined)
    return operation
  }

  private mutateLocked(request: DocumentMutation, expectedRevision?: string): DocumentMutationResult {
    const index = this.readIndex()
    if (expectedRevision !== undefined && this.revisionOf(index) !== expectedRevision) throw new DocumentConflictError()
    if (request.action === 'delete') {
      if (expectedRevision === undefined || expectedRevision === '') throw new Error('Documents deletion requires an index revision')
      const current = this.requireDocument(index, request.id)
      const path = this.pathFor(current)
      const root = realpathSync(this.storageRoot)
      if (!DOCUMENT_FILENAME_PATTERN.test(current.filename)
        || path !== join(this.directory, current.status, current.filename)
        || index.documents.some(record => record !== current && this.pathFor(record) === path)
        || realpathSync(dirname(path)) !== join(root, DOCUMENTS_DIRECTORY, current.status)) {
        throw new Error('document index contains an unsafe managed path')
      }
      if (!lstatSync(path).isFile()) throw new Error('Documents deletion requires a regular managed file')
      const original = readFileSync(path)
      if (typeof request.fileRevision !== 'string' || request.fileRevision === '') throw new Error('Documents deletion requires the current file revision')
      const fileRevision = hash(original)
      if (fileRevision !== request.fileRevision) throw new DocumentConflictError()
      unlinkSync(path)
      index.documents = index.documents.filter(record => record.id !== current.id)
      try {
        this.persistIndex(index)
      } catch (error) {
        this.atomicWrite(path, original)
        throw error
      }
      this.excerpts.delete(path)
      this.searchDocuments.delete(path)
      this.recordMeta.delete(current.id)
      return { success: true, action: 'deleted', document: { ...current, content: documentBody(original.toString('utf8')), fileRevision }, snapshot: this.snapshotUnlocked(index) }
    }
    const now = this.now().toISOString()
    if (request.action === 'create') {
      const title = normalizeLine(request.title, 'document title', 160, true)
      const description = normalizeLine(request.description, 'document description', 600, false)
      const content = normalizeContent(request.content, true)!
      const id = crypto.randomUUID()
      const filename = `${slug(title)}-${id.slice(0, 8)}.md`
      const record: DocumentRecord = {
        id, title, description, status: 'active', filename,
        relativePath: this.relativeManagedPath('active', filename),
        sourcePaths: this.normalizeSourcePaths(request.sourcePaths ?? []),
        sessionIds: unique(request.sessionIds ?? [], 20),
        createdAt: now, updatedAt: now, lastAccessedAt: now, revision: 1,
        contentHash: hash(content), sizeBytes: 0, memoryBodyIds: [],
      }
      const rendered = renderDocument(record, content)
      record.sizeBytes = Buffer.byteLength(rendered, 'utf8')
      this.assertCapacity(index, record.sizeBytes)
      this.persistDocument(record, rendered)
      index.documents.push(record)
      this.persistIndex(index)
      return { success: true, action: 'created', document: { ...record, content, fileRevision: hash(rendered) }, snapshot: this.snapshotUnlocked(index) }
    }

    const current = this.requireDocument(index, request.id)
    if (current.status !== 'active') throw new Error('archived documents are immutable; create a new active revision instead')
    const content = normalizeContent(request.content, false) ?? this.readBody(current)
    const updated: DocumentRecord = {
      ...current,
      title: request.title === undefined ? current.title : normalizeLine(request.title, 'document title', 160, true),
      description: request.description === undefined ? current.description : normalizeLine(request.description, 'document description', 600, false),
      sourcePaths: request.sourcePaths === undefined ? current.sourcePaths : this.normalizeSourcePaths(request.sourcePaths),
      sessionIds: request.sessionIds === undefined ? current.sessionIds : unique([...current.sessionIds, ...request.sessionIds], 20),
      updatedAt: now,
      lastAccessedAt: now,
      revision: current.revision + 1,
      contentHash: hash(content),
    }
    const rendered = renderDocument(updated, content)
    updated.sizeBytes = Buffer.byteLength(rendered, 'utf8')
    this.assertCapacity(index, updated.sizeBytes - current.sizeBytes, current.id)
    this.persistDocument(updated, rendered)
    index.documents = index.documents.map(record => record.id === current.id ? updated : record)
    this.persistIndex(index)
    return { success: true, action: 'updated', document: { ...updated, content, fileRevision: hash(rendered) }, snapshot: this.snapshotUnlocked(index) }
  }

  private initialize(): void {
    mkdirSync(this.activeDirectory, { recursive: true })
    mkdirSync(this.archivedDirectory, { recursive: true })
    if (!existsSync(this.indexPath)) this.atomicWrite(this.indexPath, `${JSON.stringify({ version: DOCUMENTS_VERSION, documents: [] }, null, 2)}\n`)
    this.readIndex()
  }

  private readIndex(): DocumentIndex {
    const identity = diskIdentity(statSync(this.indexPath, { bigint: true }))
    if (this.indexCache?.identity === identity) {
      const index = copyIndex(this.indexCache.index)
      this.indexRevisions.set(index, this.indexCache.revision)
      return index
    }
    this.indexCache = undefined
    const raw = JSON.parse(readFileSync(this.indexPath, 'utf8')) as unknown
    if (!isRecord(raw) || raw.version !== DOCUMENTS_VERSION || !Array.isArray(raw.documents)) throw codedError('invalid-index', `invalid document index: ${this.indexPath}`)
    const documents = raw.documents.map(parseRecord)
    if (documents.some(record => record === undefined)) throw codedError('invalid-index', `invalid document record in ${this.indexPath}`)
    const index: DocumentIndex = { version: DOCUMENTS_VERSION, documents: documents as DocumentRecord[] }
    const revision = indexRevision(index)
    this.indexRevisions.set(index, revision)
    try {
      if (diskIdentity(statSync(this.indexPath, { bigint: true })) === identity) {
        this.indexCache = { identity, index: copyIndex(index), revision }
      }
    } catch { }
    return index
  }

  private revisionOf(index: DocumentIndex): string {
    return this.indexRevisions.get(index) ?? indexRevision(index)
  }

  private snapshotUnlocked(index: DocumentIndex, includeExcerpts: boolean | 'index' = true): DocumentSnapshot {
    const cache = includeExcerpts === 'index' ? this.indexExcerpts : this.excerpts
    const excerptRecords = includeExcerpts === 'index' ? index.documents.filter(needsIndexExcerpt) : index.documents
    const cachedPaths = includeExcerpts === false ? undefined
      : excerptRecords.slice(0, MAX_EXCERPT_CACHE_ENTRIES).map(record => this.pathFor(record))
    const eligiblePaths = cachedPaths === undefined ? undefined : new Set(cachedPaths)
    if (eligiblePaths !== undefined) {
      for (const path of cache.keys()) if (!eligiblePaths.has(path)) cache.delete(path)
    }
    const documents = index.documents.map((record, position) => {
      const path = (includeExcerpts === true ? cachedPaths?.[position] : undefined) ?? this.pathFor(record)
      const indexExcerpt = includeExcerpts === 'index' && needsIndexExcerpt(record)
      let stat: BigIntStats
      try { stat = indexExcerpt ? lstatSync(path, { bigint: true }) : statSync(path, { bigint: true }) }
      catch {
        cache.delete(path)
        return { ...record, healthy: false, excerpt: '' }
      }
      const sample = includeExcerpts === true || indexExcerpt && stat.isFile()
      return { ...record, healthy: true, excerpt: sample ? this.bodyExcerpt(record, path, stat, eligiblePaths!.has(path), indexExcerpt) : '' }
    })
    const active = documents.filter(record => record.status === 'active')
    return {
      workspaceRoot: this.workspaceRoot,
      directory: this.directory,
      indexPath: this.indexPath,
      generatedAt: this.now().toISOString(),
      revision: this.revisionOf(index),
      limitBytes: this.limitBytes,
      activeBytes: active.reduce((sum, record) => sum + record.sizeBytes, 0),
      activeCount: active.length,
      archivedCount: documents.length - active.length,
      total: documents.length,
      documents,
    }
  }

  private bodyExcerpt(record: DocumentRecord, path: string, stat: BigIntStats, cacheable: boolean, indexExcerpt: boolean): string {
    const identity = diskIdentity(stat)
    const cache = indexExcerpt ? this.indexExcerpts : this.excerpts
    const cached = cacheable ? cache.get(path) : undefined
    if (cached?.identity === identity) return cached.value
    cache.delete(path)
    let value: string
    try { value = indexExcerpt ? readIndexExcerpt(path, identity) : excerpt(this.readBody(record)) }
    catch (error) {
      if (indexExcerpt) return ''
      throw error
    }
    if (!cacheable) return value
    try {
      if (diskIdentity(statSync(path, { bigint: true })) === identity) {
        cache.set(path, { identity, value })
      }
    } catch { }
    return value
  }

  private requireDocument(index: DocumentIndex, rawId: string): DocumentRecord {
    const id = rawId.trim()
    const record = index.documents.find(document => document.id === id)
    if (record === undefined) throw new Error(`document not found: ${id}`)
    return record
  }

  private assertCapacity(index: DocumentIndex, delta: number, excludeId?: string): void {
    const active = index.documents.filter(record => record.status === 'active')
    const used = active.reduce((sum, record) => sum + record.sizeBytes, 0)
    const projected = used + delta
    if (projected <= this.limitBytes) return
    const candidates = active
      .filter(record => record.id !== excludeId)
      .sort((left, right) => Date.parse(left.lastAccessedAt) - Date.parse(right.lastAccessedAt) || Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
    throw new DocumentCapacityError(projected, this.limitBytes, candidates)
  }

  private normalizeSourcePaths(paths: readonly string[]): string[] {
    return unique(paths, 50).map(value => {
      const absolute = resolve(this.workspaceRoot, value)
      const workspaceRelative = relative(this.workspaceRoot, absolute)
      if (workspaceRelative === '..' || workspaceRelative.startsWith(`..${sep}`) || isAbsolute(workspaceRelative)) throw new Error(`source path must stay inside the workspace: ${value}`)
      if (absolute === this.directory || absolute.startsWith(`${this.directory}${sep}`)) throw new Error('managed document paths cannot be used as source paths')
      return workspaceRelative.split(sep).join('/') || '.'
    })
  }

  private relativeManagedPath(status: DocumentStatus, filename: string): string {
    return [this.managedRelativePrefix, status, basename(filename)].join('/')
  }

  private metaFor(record: DocumentRecord): CachedRecordMeta {
    const cached = this.recordMeta.get(record.id)
    if (cached !== undefined && cached.title === record.title && cached.description === record.description && cached.updatedAt === record.updatedAt) {
      return cached
    }
    const computed: CachedRecordMeta = {
      title: record.title,
      description: record.description,
      updatedAt: record.updatedAt,
      normalizedTitle: record.title.normalize('NFKC').toLocaleLowerCase(),
      normalizedDescription: record.description.normalize('NFKC').toLocaleLowerCase(),
      updatedAtMs: Date.parse(record.updatedAt),
    }
    if (!this.recordMeta.has(record.id) && this.recordMeta.size >= MAX_EXCERPT_CACHE_ENTRIES) {
      const oldest = this.recordMeta.keys().next().value
      if (oldest !== undefined) this.recordMeta.delete(oldest)
    }
    this.recordMeta.set(record.id, computed)
    return computed
  }

  private searchEntry(record: DocumentRecord): CachedSearchDocument | undefined {
    const path = this.pathFor(record)
    let stat: BigIntStats
    try {
      stat = statSync(path, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.excerpts.delete(path)
        this.searchDocuments.delete(path)
        return undefined
      }
      throw error
    }
    if (!stat.isFile()) {
      this.searchDocuments.delete(path)
      const view = this.view(record)
      return {
        identity: '',
        content: view.content,
        normalizedContent: view.content.normalize('NFKC').toLocaleLowerCase(),
        excerpt: excerpt(view.content),
        fileRevision: view.fileRevision!,
      }
    }
    const identity = diskIdentity(stat)
    const cached = this.searchDocuments.get(path)
    if (cached?.identity === identity) {
      this.searchDocuments.delete(path)
      this.searchDocuments.set(path, cached)
      return cached
    }
    this.searchDocuments.delete(path)
    let raw: Buffer<ArrayBuffer>
    try {
      raw = readFileSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.excerpts.delete(path)
        return undefined
      }
      throw error
    }
    const content = this.readBody(record, raw)
    const loaded: CachedSearchDocument = {
      identity,
      content,
      normalizedContent: content.normalize('NFKC').toLocaleLowerCase(),
      excerpt: excerpt(content),
      fileRevision: hash(raw),
    }
    try {
      if (diskIdentity(statSync(path, { bigint: true })) === identity) {
        if (this.searchDocuments.size >= MAX_EXCERPT_CACHE_ENTRIES) {
          const oldest = this.searchDocuments.keys().next().value
          if (oldest !== undefined) this.searchDocuments.delete(oldest)
        }
        this.searchDocuments.set(path, loaded)
      }
    } catch { }
    return loaded
  }

  private pathFor(record: Pick<DocumentRecord, 'relativePath'>): string {
    const relativePath = record.relativePath === LEGACY_MANAGED_PREFIX || record.relativePath.startsWith(`${LEGACY_MANAGED_PREFIX}/`)
      ? record.relativePath.slice('.mnemon/'.length)
      : record.relativePath
    const path = resolve(this.storageRoot, relativePath)
    if (!path.startsWith(this.managedRoot)) throw new Error('document index contains an unsafe managed path')
    return path
  }

  private readBody(record: DocumentRecord, raw = readFileSync(this.pathFor(record))): string {
    return documentBody(raw.toString('utf8'))
  }

  private view(record: DocumentRecord): DocumentView {
    const raw = readFileSync(this.pathFor(record))
    return { ...record, content: this.readBody(record, raw), fileRevision: hash(raw) }
  }

  private persistDocument(record: DocumentRecord, rendered: string): void {
    this.atomicWrite(this.pathFor(record), rendered)
  }

  private persistIndex(index: DocumentIndex): void {
    this.indexCache = undefined
    this.indexRevisions.delete(index)
    this.atomicWrite(this.indexPath, `${JSON.stringify(index, null, 2)}\n`)
    const revision = indexRevision(index)
    this.indexRevisions.set(index, revision)
    try {
      const identity = diskIdentity(statSync(this.indexPath, { bigint: true }))
      this.indexCache = { identity, index: copyIndex(index), revision }
    } catch { }
  }

  private atomicWrite(path: string, content: string | Uint8Array): void {
    const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      if (typeof content === 'string') writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
      else writeFileSync(temporary, content, { mode: 0o600 })
      renameSync(temporary, path)
    } finally {
      rmSync(temporary, { force: true })
    }
  }

  private withLock<T>(callback: () => T): T {
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let descriptor: number | undefined
    while (descriptor === undefined) {
      try {
        descriptor = openSync(this.lockPath, 'wx', 0o600)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST') throw error
        try {
          if (Date.now() - statSync(this.lockPath).mtimeMs > DOCUMENTS_LOCK_STALE_MS) rmSync(this.lockPath, { force: true })
        } catch {}
        if (Date.now() >= deadline) throw codedError('lock-timeout', `timed out waiting for document lock: ${this.lockPath}`)
        sleepSync(LOCK_RETRY_MS)
      }
    }
    try {
      return callback()
    } finally {
      closeSync(descriptor)
      rmSync(this.lockPath, { force: true })
    }
  }
}

export class DocumentManager {
  private readonly controllers = new Map<string, { identity: string; controller: DocumentController }>()

  constructor(
    private readonly limitBytes = DOCUMENTS_ACTIVE_LIMIT_BYTES,
    private readonly now: () => Date = () => new Date(),
    private readonly storageRoot?: () => string,
  ) {}

  forWorkspace(workspaceRoot: string): DocumentController {
    const controller = this.findWorkspace(workspaceRoot)
    if (controller === undefined) throw codedError('workspace-unavailable', `document workspace is unavailable: ${resolve(workspaceRoot)}`)
    return controller
  }

  findWorkspace(workspaceRoot: string): DocumentController | undefined {
    const root = resolve(workspaceRoot)
    const storageRoot = this.storageRoot?.()
    const key = storageRoot === undefined ? root : `${resolve(storageRoot)}\0${root}`
    const identity = workspaceIdentity(root)
    if (identity === undefined) {
      this.controllers.delete(key)
      return undefined
    }
    const cached = this.controllers.get(key)
    if (cached?.identity === identity) return cached.controller
    const controller = new DocumentController(root, this.limitBytes, this.now, storageRoot)
    this.controllers.set(key, { identity, controller })
    return controller
  }
}
