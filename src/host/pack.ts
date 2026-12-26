import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { strToU8, unzipSync, zipSync, type Unzipped, type Zippable } from 'fflate'
import { createStorageRoot, type ResolvedConfig, type StorageRoot } from './config/index.ts'
import { writeAtomicFileSync } from './fs-atomic.ts'
import {
  DOCUMENTS_ACTIVE_LIMIT_BYTES, DOCUMENTS_DIRECTORY, DOCUMENTS_INDEX_FILE, DOCUMENTS_LOCK_FILE, DOCUMENTS_LOCK_STALE_MS, DOCUMENT_FILENAME_PATTERN,
  parseDocumentIndex, type DocumentIndex, type DocumentRecord,
} from 'dsh-mnemon-source-documents/contracts'
import {
  MEMORY_SPACE_DATABASE_FILE, MEMORY_SPACE_ID_PATTERN, MEMORY_SPACE_NAME_MAX_LENGTH, MEMORY_SPACE_REGISTRY_FILE, MEMORY_SPACE_SYNC_BASE_FILE, MEMORY_SPACES_DIRECTORY, MNEMON_ACTIVE_STORE_FILE,
  parseMemorySpaceRegistry, type MemorySpaceRegistryEntry, type MemorySpaceRegistryFile,
} from 'dsh-mnemon-source-memory-spaces/contracts'
import { MemorySpaceIdentity } from 'dsh-mnemon-source-memory-spaces/space-identity'
import {
  RUNTIME_ARCHIVE_DIRECTORY, RUNTIME_DIRECTORY, RUNTIME_ENTRY_MAX_BYTES, RUNTIME_LOCK_FILE, RUNTIME_LOCK_STALE_MS, RUNTIME_MEMORIES_FILE,
  RUNTIME_MEMORY_LIMITS, RUNTIME_MEMORY_VERSION, RUNTIME_PROJECTION_FILES,
  parseRuntimeBranches, runtimeProjection, assertRuntimePinnedBudget, type RuntimeMemoryEntry, type RuntimeMemoryLimits, type RuntimeMemoryTarget,
} from 'dsh-mnemon-source-runtime/contracts'
import { MNEMON_PACK_COMPONENTS, type MnemonEntryOrigin, type MnemonMachineIdentity, type MnemonPackComponent, type MnemonPackComponentSummary, type MnemonPackExport, type MnemonPackImportMode, type MnemonPackImportResult, type MnemonPackManifest, type MnemonPackPreview, type MnemonPackScope, type MnemonPackTarget, type MnemonRuntimeMergeReport, type MnemonTombstone, type MnemonTombstoneFile } from "./protocol.ts"
import { MnemonMachineStore } from './machine-identity.ts'
import { pluginPackageVersion } from './version-updates.ts'

export type { MnemonPackComponent, MnemonPackComponentSummary, MnemonPackExport, MnemonPackImportMode, MnemonPackImportResult, MnemonPackManifest, MnemonPackPreview, MnemonPackScope } from "./protocol.ts"

export type { StoredRuntimeEntry, RuntimeFile, DocumentIndex, TombstoneIndex }
export { createTombstoneIndex, entryKey, entryTombstoneKey, tombstoneCovers, tombstoneCoversTimestamp, tombstoneKey }

export const MNEMON_PACK_FORMAT = 'mnemonpack'
export const MNEMON_PACK_VERSION = 1
export const MNEMON_PACK_MIME = 'application/zip'
export const MNEMON_PACK_MAX_ARCHIVE_BYTES = 48 * 1024 * 1024
export const MNEMON_PACK_MAX_EXPANDED_BYTES = 256 * 1024 * 1024

const MAX_FILE_BYTES = 128 * 1024 * 1024
const MAX_FILES = 4096
const LOCK_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 30_000
const LOCK_RETRY_MS = 20
const COMPONENT_DIRECTORIES = { runtime: RUNTIME_DIRECTORY, documents: DOCUMENTS_DIRECTORY, 'memory-spaces': MEMORY_SPACES_DIRECTORY } as const
export const RUNTIME_MEMORIES_PATH = `payload/${RUNTIME_DIRECTORY}/${RUNTIME_MEMORIES_FILE}`
const RUNTIME_PROJECTION_PATHS = {
  user: `payload/${RUNTIME_DIRECTORY}/${RUNTIME_PROJECTION_FILES.user}`,
  memory: `payload/${RUNTIME_DIRECTORY}/${RUNTIME_PROJECTION_FILES.memory}`,
} as const satisfies Record<RuntimeMemoryTarget, string>
export const DOCUMENTS_INDEX_PATH = `payload/${DOCUMENTS_DIRECTORY}/${DOCUMENTS_INDEX_FILE}`
const MEMORY_SPACE_REGISTRY_PATH = `payload/${MEMORY_SPACES_DIRECTORY}/${MEMORY_SPACE_REGISTRY_FILE}`
const SPACE_DATABASE_FILES = new Set(['', '-wal', '-shm', '-journal'].map(suffix => MEMORY_SPACE_DATABASE_FILE + suffix))
const STATE_TOMBSTONE_FILE = 'tombstones.json'
const STATE_RUNTIME_INDEX_FILE = 'runtime-index.json'
const COMPONENT_ORDER = MNEMON_PACK_COMPONENTS
const COMPONENT_SET = new Set<string>(COMPONENT_ORDER)
const IMPORTANCE_RANK = { critical: 2, normal: 1, low: 0 } as const
const DELIMITER_UTF8_BYTES = 4
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const CONTENT_HASH = /^[a-f0-9]{64}$/u
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'binary')
const SQLITE_LOCK_TIMEOUT_MS = 5_000
const SNAPSHOT_READ_ATTEMPTS = 3
const CONCURRENT_IMPORT_ATTEMPTS = 3

type Sqlite = typeof import('node:sqlite')
type SqliteDatabase = InstanceType<Sqlite['DatabaseSync']>
type SqlValue = null | number | bigint | string | Uint8Array

interface MemorySpaceMergeSource {
  readonly body: MemorySpaceRegistryEntry
  readonly database: Uint8Array
}

interface MemorySpaceMergePlan {
  readonly updates: Map<string, MemorySpaceMergeSource[]>
  readonly additions: Array<{ body: MemorySpaceRegistryEntry; database: Uint8Array }>
  readonly removals: Map<string, { body: MemorySpaceRegistryEntry; content: string }>
  readonly recoveredMetadata: Map<string, MemorySpaceRegistryEntry>
  readonly registryNeedsWrite: boolean
}

interface LockedSpaceUpdate {
  readonly id: string
  readonly database: SqliteDatabase
  readonly beforeBytes: Uint8Array
  readonly afterBytes: Uint8Array
  applied: boolean
}

interface LockedSpaceRemoval {
  readonly id: string
  readonly content: string
  readonly database: SqliteDatabase
  readonly descriptor: number
  released: boolean
  moved: boolean
}

interface LockedSpaceAddition {
  readonly body: MemorySpaceRegistryEntry
  readonly stagedDir: string
  readonly database: SqliteDatabase | undefined
}

interface PublishedSpaceAddition extends LockedSpaceAddition {
  readonly targetDir: string
  reverted: boolean
}

class ConcurrentSpaceChangeError extends Error {}

class PartialPackImportError extends Error {}

function sqliteModule(): Sqlite | undefined {
  try {
    return process.getBuiltinModule?.('node:sqlite') as Sqlite | undefined
  } catch {
    return undefined
  }
}

function quoteSql(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"'
}

function sqlCell(value: unknown): unknown {
  if (value instanceof Uint8Array) return { blob: Buffer.from(value).toString('base64') }
  if (typeof value === 'bigint') return { integer: String(value) }
  if (typeof value === 'number') return { real: Object.is(value, -0) ? '-0' : String(value) }
  return value
}

function sqlKey(columns: readonly string[], row: Record<string, unknown>): string | undefined {
  const values: unknown[] = []
  for (const column of columns) {
    const value = row[column]
    if (value === null || value === undefined) return undefined
    values.push(sqlCell(value))
  }
  return JSON.stringify(values)
}

function sqlValueEqual(left: unknown, right: unknown): boolean {
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left === right || Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(Buffer.from(right.buffer, right.byteOffset, right.byteLength))
  }
  if (typeof left === 'number' && typeof right === 'number') return Object.is(left, right)
  return left === right
}

function walPending(path: string): boolean {
  const wal = `${path}-wal`
  try {
    return statSync(wal).size > 0
  } catch {
    return false
  }
}

function readDatabaseSnapshot(path: string, id: string): Uint8Array {
  for (let attempt = 0; attempt < SNAPSHOT_READ_ATTEMPTS; attempt += 1) {
    if (walPending(path)) throw new Error(`Memory Space ${id} is busy (${MEMORY_SPACE_DATABASE_FILE}-wal is not checkpointed); retry after writes settle`)
    const before = lstatSync(path)
    if (!before.isFile() || before.isSymbolicLink()) throw new Error(`Pack source is not a regular file: ${path}`)
    if (before.size > MAX_FILE_BYTES) throw new Error(`Pack source file exceeds the safety limit: ${path}`)
    const bytes = readFileSync(path)
    if (walPending(path)) {
      if (attempt + 1 < SNAPSHOT_READ_ATTEMPTS) continue
      throw new Error(`Memory Space ${id} is busy (${MEMORY_SPACE_DATABASE_FILE}-wal is not checkpointed); retry after writes settle`)
    }
    const after = lstatSync(path)
    if (before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs) {
      validDatabase(bytes, path)
      return bytes
    }
  }
  throw new Error(`Memory Space ${id} is busy (${MEMORY_SPACE_DATABASE_FILE} changed during read); retry after writes settle`)
}

function openExclusiveSqlite(sqlite: Sqlite, path: string, id: string): SqliteDatabase {
  assertRegularFile(path)
  let database: SqliteDatabase | undefined
  try {
    database = new sqlite.DatabaseSync(path)
    database.exec('PRAGMA trusted_schema = OFF')
    database.exec(`PRAGMA busy_timeout = ${SQLITE_LOCK_TIMEOUT_MS}`)
    database.exec('PRAGMA locking_mode = EXCLUSIVE')
    database.exec('BEGIN EXCLUSIVE')
    database.exec('COMMIT')
    const checkpoint = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number | bigint } | undefined
    if (Number(checkpoint?.busy ?? 0) !== 0 || walPending(path)) {
      throw new Error(`Memory Space ${id} is busy (${MEMORY_SPACE_DATABASE_FILE}-wal is not checkpointed); retry after writes settle`)
    }
    return database
  } catch (error) {
    if (database !== undefined) releaseExclusiveSqlite(database)
    const message = error instanceof Error ? error.message : String(error)
    if (/database is locked|SQLITE_BUSY/iu.test(message)) {
      throw new Error(`Memory Space ${id} is busy; retry after writes settle`)
    }
    throw error
  }
}

function releaseExclusiveSqlite(database: SqliteDatabase): void {
  try { database.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
  try {
    database.exec('PRAGMA locking_mode = NORMAL')
    database.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
  } catch {}
  try { database.close() } catch {}
}

function releaseSpaceRemoval(entry: LockedSpaceRemoval): void {
  if (entry.released) return
  entry.released = true
  releaseExclusiveSqlite(entry.database)
  closeSync(entry.descriptor)
}

function openStagedAdditionLock(sqlite: Sqlite | undefined, path: string): SqliteDatabase | undefined {
  if (process.platform === 'win32' || sqlite === undefined) return undefined
  let database: SqliteDatabase | undefined
  try {
    database = new sqlite.DatabaseSync(path)
    database.exec('PRAGMA trusted_schema = OFF')
    database.exec(`PRAGMA busy_timeout = ${SQLITE_LOCK_TIMEOUT_MS}`)
    database.exec('PRAGMA locking_mode = EXCLUSIVE')
    database.exec('BEGIN EXCLUSIVE')
    return database
  } catch (error) {
    if (database !== undefined) releaseStagedAdditionLock(database)
    const errcode = typeof error === 'object' && error !== null && 'errcode' in error
      ? Number((error as { errcode?: unknown }).errcode)
      : undefined
    const message = error instanceof Error ? error.message : String(error)
    if (errcode === 11 || errcode === 26 || /malformed|not a database/iu.test(message)) return undefined
    throw error
  }
}

function releaseStagedAdditionLock(database: SqliteDatabase, livePath?: string): void {
  if (livePath !== undefined) {
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${livePath}${suffix}`
      try {
        if (statSync(sidecar).size === 0) rmSync(sidecar, { force: true })
      } catch {}
    }
  }
  try { database.exec('ROLLBACK') } catch {}
  try { database.close() } catch {}
}

function restoreFileBestEffort(path: string, previous: Uint8Array | undefined): void {
  if (previous === undefined) {
    rmSync(path, { force: true })
    return
  }
  try {
    writeAtomicFileSync(path, previous)
  } catch {
    writeFileSync(path, previous, { mode: 0o600 })
  }
}

function replaceTableContents(live: SqliteDatabase, reader: SqliteDatabase, name: string, columns: readonly string[]): void {
  live.exec(`DELETE FROM ${quoteSql(name)}`)
  const insert = live.prepare(`INSERT INTO ${quoteSql(name)} (${columns.map(quoteSql).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
  const select = reader.prepare(`SELECT ${columns.map(quoteSql).join(', ')} FROM ${quoteSql(name)}`)
  select.setReadBigInts(true)
  for (const row of select.iterate() as Iterable<Record<string, unknown>>) {
    insert.run(...columns.map(column => row[column] as SqlValue))
  }
}

function syncKeyedTable(live: SqliteDatabase, reader: SqliteDatabase, name: string, columns: readonly string[], primaryKeys: readonly string[]): boolean {
  const existing = new Map<string, Record<string, unknown>>()
  const readLive = live.prepare(`SELECT ${columns.map(quoteSql).join(', ')} FROM ${quoteSql(name)}`)
  readLive.setReadBigInts(true)
  for (const row of readLive.iterate() as Iterable<Record<string, unknown>>) {
    const key = sqlKey(primaryKeys, row)
    if (key === undefined) return false
    existing.set(key, { ...row })
  }
  const primarySet = new Set(primaryKeys)
  const nonPrimary = columns.filter(column => !primarySet.has(column))
  const whereClause = primaryKeys.map(column => `${quoteSql(column)} = ?`).join(' AND ')
  const insert = live.prepare(`INSERT INTO ${quoteSql(name)} (${columns.map(quoteSql).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
  const update = nonPrimary.length === 0
    ? undefined
    : live.prepare(`UPDATE ${quoteSql(name)} SET ${nonPrimary.map(column => `${quoteSql(column)} = ?`).join(', ')} WHERE ${whereClause}`)
  const remove = live.prepare(`DELETE FROM ${quoteSql(name)} WHERE ${whereClause}`)
  const readMerged = reader.prepare(`SELECT ${columns.map(quoteSql).join(', ')} FROM ${quoteSql(name)}`)
  readMerged.setReadBigInts(true)
  for (const row of readMerged.iterate() as Iterable<Record<string, unknown>>) {
    const key = sqlKey(primaryKeys, row)
    if (key === undefined) return false
    const held = existing.get(key)
    if (held === undefined) {
      insert.run(...columns.map(column => row[column] as SqlValue))
      continue
    }
    existing.delete(key)
    if (update !== undefined && nonPrimary.some(column => !sqlValueEqual(held[column], row[column]))) {
      update.run(...nonPrimary.map(column => row[column] as SqlValue), ...primaryKeys.map(column => row[column] as SqlValue))
    }
  }
  for (const oldRow of existing.values()) {
    remove.run(...primaryKeys.map(column => oldRow[column] as SqlValue))
  }
  return true
}

function syncSqliteDatabase(sqlite: Sqlite, live: SqliteDatabase, targetBytes: Uint8Array, scratchDir: string): void {
  const tempPath = join(scratchDir, `${randomUUID()}.db`)
  let reader: SqliteDatabase | undefined
  let inTransaction = false
  try {
    writeFileSync(tempPath, targetBytes, { mode: 0o600 })
    reader = new sqlite.DatabaseSync(tempPath, { readOnly: true })
    reader.exec('PRAGMA trusted_schema = OFF')
    const listed = (live.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all() as Array<{ name: string }>)
      .map(entry => entry.name)
      .filter(name => !name.startsWith('sqlite_') && name !== 'oplog')
    const tables = listed.includes('insights') ? ['insights', ...listed.filter(name => name !== 'insights')] : listed
    live.exec('BEGIN IMMEDIATE')
    inTransaction = true
    live.exec('PRAGMA defer_foreign_keys = ON')
    for (const name of tables) {
      const info = live.prepare(`PRAGMA table_info(${quoteSql(name)})`).all() as Array<{ name: string; pk: number }>
      const columns = info.map(column => column.name)
      if (columns.length === 0) continue
      const primaryKeys = info.filter(column => Number(column.pk) > 0).sort((left, right) => Number(left.pk) - Number(right.pk)).map(column => column.name)
      if (primaryKeys.length === 0 || !syncKeyedTable(live, reader, name, columns, primaryKeys)) {
        replaceTableContents(live, reader, name, columns)
      }
    }
    live.exec('COMMIT')
    inTransaction = false
  } catch (error) {
    if (inTransaction) {
      try { live.exec('ROLLBACK') } catch {}
    }
    throw error
  } finally {
    try { reader?.close() } catch {}
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(tempPath + suffix, { force: true })
  }
}

interface ChecksumFile {
  algorithm: 'sha256'
  files: Record<string, string>
}

interface ParsedPack {
  archiveBytes: number
  expandedBytes: number
  files: Unzipped
  manifest: MnemonPackManifest
}

type StoredRuntimeEntry = RuntimeMemoryEntry & { origin?: MnemonEntryOrigin }

interface RuntimeFile {
  version: 1
  entries: StoredRuntimeEntry[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function utf8(bytes: Uint8Array, label: string): string {
  try {
    return UTF8_DECODER.decode(bytes)
  } catch {
    throw new Error(`${label} is not valid UTF-8`)
  }
}

function json(bytes: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(utf8(bytes, label)) as unknown
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${label} is not valid JSON`)
    throw error
  }
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeArchivePath(path: string): void {
  if (path === '' || path.length > 512 || path.includes('\0') || path.includes('\\') || path.startsWith('/') || /^[a-zA-Z]:/.test(path)) {
    throw new Error(`unsafe Pack entry path: ${JSON.stringify(path)}`)
  }
  const parts = path.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new Error(`unsafe Pack entry path: ${JSON.stringify(path)}`)
}

export function payloadPrefix(component: MnemonPackComponent): string {
  return `payload/${COMPONENT_DIRECTORIES[component]}/`
}

function payloadSegments(path: string, component: MnemonPackComponent): string[] | undefined {
  const prefix = payloadPrefix(component)
  return path.startsWith(prefix) ? path.slice(prefix.length).split('/') : undefined
}

function databasePayloadPath(id: string): string {
  return `${payloadPrefix('memory-spaces')}${id}/${MEMORY_SPACE_DATABASE_FILE}`
}

function payloadComponent(path: string): MnemonPackComponent | undefined {
  return COMPONENT_ORDER.find(component => path.startsWith(payloadPrefix(component)))
}

function allowedPayloadPath(path: string): boolean {
  if (path === RUNTIME_MEMORIES_PATH || path === RUNTIME_PROJECTION_PATHS.user || path === RUNTIME_PROJECTION_PATHS.memory) return true
  if (path === DOCUMENTS_INDEX_PATH) return true
  const document = payloadSegments(path, 'documents')
  if (document?.length === 2 && (document[0] === 'active' || document[0] === 'archived') && DOCUMENT_FILENAME_PATTERN.test(document[1]!)) return true
  if (path === MEMORY_SPACE_REGISTRY_PATH) return true
  const space = payloadSegments(path, 'memory-spaces')
  return space?.length === 2 && MEMORY_SPACE_ID_PATTERN.test(space[0]!) && space[1] === MEMORY_SPACE_DATABASE_FILE
}

function componentsForScope(scope: MnemonPackScope): MnemonPackComponent[] {
  if (scope === 'full') return [...COMPONENT_ORDER]
  if (!COMPONENT_SET.has(scope)) throw new Error('Mnemon Pack scope must be full, runtime, documents, or memory-spaces')
  return [scope]
}

export function parseManifest(value: unknown): MnemonPackManifest {
  const manifest = record(value)
  if (manifest?.format !== MNEMON_PACK_FORMAT || manifest.version !== MNEMON_PACK_VERSION) throw new Error('unsupported Mnemon Pack format or version')
  if (manifest.scope !== 'full' && !COMPONENT_ORDER.includes(manifest.scope as MnemonPackComponent)) throw new Error('Mnemon Pack scope is invalid')
  if (typeof manifest.exportedAt !== 'string') throw new Error('Mnemon Pack exportedAt is invalid')
  if (!Array.isArray(manifest.components)) throw new Error('Mnemon Pack components are invalid')
  const components = manifest.components.map(String) as MnemonPackComponent[]
  if (components.length === 0 || new Set(components).size !== components.length || components.some(component => !COMPONENT_ORDER.includes(component))) {
    throw new Error('Mnemon Pack components are invalid')
  }
  const expected = componentsForScope(manifest.scope as MnemonPackScope)
  if (components.length !== expected.length || expected.some(component => !components.includes(component))) throw new Error('Mnemon Pack scope does not match its components')
  const source = record(manifest.source)
  if (source?.plugin !== 'dsh-mnemon' || typeof source.pluginVersion !== 'string') throw new Error('Mnemon Pack source is invalid')
  if (!Array.isArray(manifest.summary)) throw new Error('Mnemon Pack summary is invalid')
  const summary = manifest.summary.map((entry): MnemonPackComponentSummary => {
    const item = record(entry)
    const component = item?.component as MnemonPackComponent
    if (!COMPONENT_ORDER.includes(component) || !Number.isSafeInteger(item?.files) || !Number.isSafeInteger(item?.bytes) || !Number.isSafeInteger(item?.items)
      || Number(item?.files) < 0 || Number(item?.bytes) < 0 || Number(item?.items) < 0) {
      throw new Error('Mnemon Pack summary entry is invalid')
    }
    return { component, files: Number(item!.files), bytes: Number(item!.bytes), items: Number(item!.items) }
  })
  return {
    format: MNEMON_PACK_FORMAT,
    version: MNEMON_PACK_VERSION,
    scope: manifest.scope as MnemonPackScope,
    exportedAt: manifest.exportedAt,
    source: { plugin: 'dsh-mnemon', pluginVersion: source.pluginVersion },
    components,
    summary,
  }
}

export function parseMachineIdentity(value: unknown): MnemonMachineIdentity | undefined {
  if (value === undefined || value === null) return undefined
  const machine = record(value)
  if (typeof machine?.id !== 'string' || machine.id.trim() === '' || typeof machine.label !== 'string' || typeof machine.createdAt !== 'string') {
    throw new Error('Mnemon Pack machine identity is invalid')
  }
  return { id: machine.id, label: machine.label, createdAt: machine.createdAt }
}

function parseEntryOrigin(value: unknown): MnemonEntryOrigin | undefined {
  if (value === undefined || value === null) return undefined
  const origin = record(value)
  if (typeof origin?.machine !== 'string' || typeof origin.label !== 'string' || typeof origin.at !== 'string') return undefined
  return { machine: origin.machine, label: origin.label, at: origin.at }
}

const BASE64_LINEAR_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

function isBase64(value: string): boolean {
  return value.length % 4 === 0 && BASE64_LINEAR_PATTERN.test(value)
}

function decodeArchive(base64: string): Buffer {
  if (typeof base64 !== 'string' || base64 === '' || base64.length > Math.ceil(MNEMON_PACK_MAX_ARCHIVE_BYTES / 3) * 4 + 4) throw new Error('Mnemon Pack archive is empty or too large')
  if (!isBase64(base64)) throw new Error('Mnemon Pack payload is not valid base64')
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length === 0 || bytes.length > MNEMON_PACK_MAX_ARCHIVE_BYTES) throw new Error('Mnemon Pack archive is empty or too large')
  return bytes
}

function parseArchive(base64: string, runtimeLimits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS): ParsedPack {
  const archive = decodeArchive(base64)
  let count = 0
  let expandedBytes = 0
  const files = unzipSync(archive, {
    filter(info) {
      safeArchivePath(info.name)
      if (info.name.endsWith('/')) return false
      count += 1
      expandedBytes += info.originalSize
      if (count > MAX_FILES) throw new Error(`Mnemon Pack contains more than ${MAX_FILES} files`)
      if (info.originalSize > MAX_FILE_BYTES || expandedBytes > MNEMON_PACK_MAX_EXPANDED_BYTES) throw new Error('Mnemon Pack expanded data exceeds the safety limit')
      return true
    },
  })
  const names = Object.keys(files)
  if (!names.includes('manifest.json') || !names.includes('checksums.json')) throw new Error('Mnemon Pack is missing manifest.json or checksums.json')
  for (const path of names) {
    safeArchivePath(path)
    if (path !== 'manifest.json' && path !== 'checksums.json' && !allowedPayloadPath(path)) throw new Error(`unsupported Mnemon Pack entry: ${path}`)
  }
  const manifest = parseManifest(json(files['manifest.json']!, 'manifest.json'))
  const checksumValue = record(json(files['checksums.json']!, 'checksums.json'))
  const checksumFiles = record(checksumValue?.files)
  if (checksumValue?.algorithm !== 'sha256' || checksumFiles === undefined) throw new Error('Mnemon Pack checksums are invalid')
  const payloadNames = names.filter(path => path.startsWith('payload/')).sort()
  if (Object.keys(checksumFiles).length !== payloadNames.length) throw new Error('Mnemon Pack checksum inventory does not match the payload')
  for (const path of payloadNames) {
    const component = payloadComponent(path)
    if (component === undefined || !manifest.components.includes(component)) throw new Error(`Mnemon Pack payload is outside its declared components: ${path}`)
    const expected = checksumFiles[path]
    if (typeof expected !== 'string' || expected !== sha256(files[path]!)) throw new Error(`Mnemon Pack checksum mismatch: ${path}`)
  }
  const validatedItems = validatePackPayload(files, manifest.components, runtimeLimits)
  const actualSummary = summaryFor(manifest.components, files, runtimeLimits, validatedItems)
  return { archiveBytes: archive.length, expandedBytes, files, manifest: { ...manifest, summary: actualSummary } }
}

function targetUtf8Bytes(entries: readonly Pick<RuntimeMemoryEntry, 'target' | 'content'>[], target: RuntimeMemoryTarget): number {
  let bytes = 0
  let count = 0
  for (const entry of entries) {
    if (entry.target !== target) continue
    if (count > 0) bytes += DELIMITER_UTF8_BYTES
    bytes += Buffer.byteLength(entry.content, 'utf8')
    count += 1
  }
  return bytes
}

export function parseRuntime(value: unknown, limits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS): RuntimeFile {
  const source = record(value)
  if (source?.version !== RUNTIME_MEMORY_VERSION || !Array.isArray(source.entries)) throw new Error('runtime memories.json is invalid')
  const usedBytes: Record<RuntimeMemoryTarget, number> = { user: 0, memory: 0 }
  const counts: Record<RuntimeMemoryTarget, number> = { user: 0, memory: 0 }
  const entries = source.entries.map((raw): RuntimeMemoryEntry => {
    const entry = record(raw)
    if (typeof entry?.content !== 'string' || (entry.target !== 'memory' && entry.target !== 'user')
      || typeof entry.importance !== 'string' || !Object.hasOwn(IMPORTANCE_RANK, entry.importance)) {
      throw new Error('runtime memories.json contains an invalid entry')
    }
    if (typeof entry.created_at !== 'string' || typeof entry.updated_at !== 'string') throw new Error('runtime memories.json contains invalid timestamps')
    if (entry.pinned !== undefined && typeof entry.pinned !== 'boolean') throw new Error('runtime memories.json contains invalid pin state')
    const content = entry.content.trim().replace(/\s+/gu, ' ')
    const contentBytes = Buffer.byteLength(content, 'utf8')
    if (content === '' || content.includes('§') || contentBytes > RUNTIME_ENTRY_MAX_BYTES) throw new Error('runtime memories.json contains invalid content')
    if (counts[entry.target] > 0) usedBytes[entry.target] += DELIMITER_UTF8_BYTES
    usedBytes[entry.target] += contentBytes
    counts[entry.target] += 1
    const branches = entry.target === 'memory' ? parseRuntimeBranches(entry.branches) : undefined
    const origin = parseEntryOrigin(entry.origin)
    return {
      content, target: entry.target, importance: entry.importance as RuntimeMemoryEntry['importance'],
      created_at: entry.created_at, updated_at: entry.updated_at,
      ...(entry.pinned === undefined ? {} : { pinned: entry.pinned }),
      ...(branches === undefined ? {} : { branches }),
      ...(origin === undefined ? {} : { origin }),
    }
  })
  assertRuntimePinnedBudget(entries)
  for (const target of ['user', 'memory'] as const) {
    const used = usedBytes[target]
    if (used > limits[target]) throw new Error(`runtime ${target} memory holds ${used} bytes and exceeds its ${limits[target]} byte limit`)
  }
  return { version: 1, entries }
}

function emptyTombstones(): MnemonTombstoneFile {
  return { version: 1, tombstones: [] }
}

export function parseTombstones(value: unknown): MnemonTombstoneFile {
  const source = record(value)
  if (source?.version !== 1 || !Array.isArray(source.tombstones)) throw new Error('runtime tombstones.json is invalid')
  const tombstones = source.tombstones.map((raw): MnemonTombstone => {
    const tombstone = record(raw)
    if (tombstone?.target !== 'memory' && tombstone?.target !== 'user') throw new Error('runtime tombstones.json contains an invalid entry')
    if (typeof tombstone.contentHash !== 'string' || !CONTENT_HASH.test(tombstone.contentHash) || typeof tombstone.deletedAt !== 'string') {
      throw new Error('runtime tombstones.json contains an invalid entry')
    }
    return {
      target: tombstone.target,
      contentHash: tombstone.contentHash,
      deletedAt: tombstone.deletedAt,
      ...(typeof tombstone.machine === 'string' ? { machine: tombstone.machine } : {}),
    }
  })
  return { version: 1, tombstones }
}

function validDatabase(bytes: Uint8Array, path: string): void {
  if (bytes.length < 100 || !Buffer.from(bytes.subarray(0, SQLITE_HEADER.length)).equals(SQLITE_HEADER)) throw new Error(`${path} is not a SQLite ${MEMORY_SPACE_DATABASE_FILE}`)
}

function assertDocumentPayload(document: DocumentRecord, bytes: Uint8Array): void {
  if (!CONTENT_HASH.test(document.contentHash)) throw new Error(`Documents index records a content hash that is not a sha256 digest for ${document.relativePath}`)
  if (bytes.length !== document.sizeBytes) throw new Error(`Documents payload size does not match ${document.relativePath}`)
  const markdown = utf8(bytes, `payload/${document.relativePath}`)
  const frontmatterEnd = markdown.startsWith('---\n') ? markdown.indexOf('\n---\n', 4) : -1
  if (frontmatterEnd < 0 || !markdown.slice(4, frontmatterEnd).split('\n').includes(`id: ${JSON.stringify(document.id)}`)) throw new Error(`Documents payload identity does not match ${document.relativePath}`)
  const body = markdown.slice(frontmatterEnd + 5).trim()
  if (sha256(body) !== document.contentHash) throw new Error(`Documents payload content hash does not match ${document.relativePath}`)
}

function validatePackPayload(
  files: Record<string, Uint8Array>,
  components: MnemonPackComponent[],
  runtimeLimits: RuntimeMemoryLimits,
): Partial<Record<MnemonPackComponent, number>> {
  const items: Partial<Record<MnemonPackComponent, number>> = {}
  if (components.includes('runtime')) {
    items.runtime = parseRuntime(json(files[RUNTIME_MEMORIES_PATH] ?? new Uint8Array(), RUNTIME_MEMORIES_PATH), runtimeLimits).entries.length
  }
  if (components.includes('documents')) {
    const index = parseDocumentIndex(json(files[DOCUMENTS_INDEX_PATH] ?? new Uint8Array(), DOCUMENTS_INDEX_PATH))
    for (const document of index.documents) {
      const bytes = files[`payload/${document.relativePath}`]
      if (bytes === undefined) throw new Error(`Documents payload is missing ${document.relativePath}`)
      assertDocumentPayload(document, bytes)
    }
    items.documents = index.documents.length
  }
  if (components.includes('memory-spaces')) {
    const registry = parseMemorySpaceRegistry(json(files[MEMORY_SPACE_REGISTRY_PATH] ?? new Uint8Array(), MEMORY_SPACE_REGISTRY_PATH))
    for (const body of registry.bodies) {
      const path = databasePayloadPath(body.id)
      const database = files[path]
      if (database === undefined) throw new Error(`Memory Space payload is missing ${body.id}/${MEMORY_SPACE_DATABASE_FILE}`)
      validDatabase(database, path)
    }
    let databaseCount = 0
    for (const path of Object.keys(files)) {
      const segments = payloadSegments(path, 'memory-spaces')
      if (segments?.length === 2 && segments[0] !== '' && segments[1] === MEMORY_SPACE_DATABASE_FILE) databaseCount += 1
    }
    if (databaseCount !== registry.bodies.length) throw new Error('Memory Space registry does not match the database payload')
    items['memory-spaces'] = registry.bodies.length
  }
  return items
}

function tryAcquireLockSync(path: string, staleMs: number): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let descriptor: number | undefined
  for (let attempt = 0; attempt < 2 && descriptor === undefined; attempt++) {
    try {
      descriptor = openSync(path, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (attempt === 0) {
        try {
          if (Date.now() - statSync(path).mtimeMs > staleMs) {
            rmSync(path, { force: true })
            continue
          }
        } catch {}
      }
      return undefined
    }
  }
  if (descriptor === undefined) return undefined
  const identity = fstatSync(descriptor)
  closeSync(descriptor)
  return () => {
    try {
      const current = lstatSync(path)
      if (current.dev === identity.dev && current.ino === identity.ino) rmSync(path, { force: true })
    } catch {}
  }
}

function sourceLocks(root: string, components: readonly MnemonPackComponent[]): Array<{ path: string; staleMs: number }> {
  const locks: Array<{ path: string; staleMs: number }> = []
  if (components.includes('runtime')) locks.push({ path: join(root, RUNTIME_DIRECTORY, RUNTIME_LOCK_FILE), staleMs: RUNTIME_LOCK_STALE_MS })
  if (components.includes('documents')) locks.push({ path: join(root, DOCUMENTS_DIRECTORY, DOCUMENTS_LOCK_FILE), staleMs: DOCUMENTS_LOCK_STALE_MS })
  return locks
}

async function withLocks<T>(root: string, components: MnemonPackComponent[], operation: () => T): Promise<T> {
  const locks = [{ path: join(root, '.dsh-pack.lock'), staleMs: LOCK_STALE_MS }, ...sourceLocks(root, components)]
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    const releases: Array<() => void> = []
    let contendedPath: string | undefined
    try {
      for (const lock of locks) {
        const release = tryAcquireLockSync(lock.path, lock.staleMs)
        if (release === undefined) {
          contendedPath = lock.path
          break
        }
        releases.push(release)
      }
      if (contendedPath === undefined) return operation()
    } finally {
      for (const release of releases.reverse()) release()
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for Pack component lock: ${contendedPath}`)
    await delay(LOCK_RETRY_MS)
  }
}

function assertRegularFile(path: string): void {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Pack source is not a regular file: ${path}`)
  if (stat.size > MAX_FILE_BYTES) throw new Error(`Pack source file exceeds the safety limit: ${path}`)
}

function sourceBytes(path: string): Uint8Array {
  assertRegularFile(path)
  return readFileSync(path)
}

function emptyRuntime(): RuntimeFile {
  return { version: 1, entries: [] }
}

function readCurrentRuntime(root: string, limits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS): RuntimeFile {
  const path = join(root, RUNTIME_DIRECTORY, RUNTIME_MEMORIES_FILE)
  return existsSync(path) ? parseRuntime(JSON.parse(readFileSync(path, 'utf8')) as unknown, limits) : emptyRuntime()
}

function keepRuntimeArchive(root: string, stagedRuntime: string): void {
  const copy = (from: string, to: string): void => {
    let stat
    try { stat = lstatSync(from) } catch { return }
    if (stat.isSymbolicLink()) return
    if (stat.isFile()) {
      copyFileSync(from, to)
      chmodSync(to, 0o600)
    } else if (stat.isDirectory()) {
      mkdirSync(to, { recursive: true, mode: 0o700 })
      for (const name of readdirSync(from)) copy(join(from, name), join(to, name))
    }
  }
  copy(join(root, RUNTIME_DIRECTORY, RUNTIME_ARCHIVE_DIRECTORY), join(stagedRuntime, RUNTIME_ARCHIVE_DIRECTORY))
}

function archiveRuntimeOverflow(stagedRuntime: string, entries: RuntimeMemoryEntry[]): number {
  if (entries.length === 0) return 0
  const directory = join(stagedRuntime, RUNTIME_ARCHIVE_DIRECTORY, 'import-overflow')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  let added = 0
  for (const entry of entries) {
    const content = `${canonicalJson({ version: 1, entries: [entry] })}\n`
    const path = join(directory, `${sha256(content)}.json`)
    if (existsSync(path)) {
      if (readFileSync(path, 'utf8') !== content) throw new Error('Runtime overflow archive content mismatch')
      continue
    }
    writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
    added += 1
  }
  return added
}

function fitMergedRuntime(entries: RuntimeMemoryEntry[], limits: RuntimeMemoryLimits): { entries: RuntimeMemoryEntry[]; archived: RuntimeMemoryEntry[] } {
  interface RankedMemoryEntry {
    readonly entry: RuntimeMemoryEntry
    readonly bytes: number
    readonly key: string
    readonly pinnedRank: number
    readonly importanceRank: number
  }
  const ranked: RankedMemoryEntry[] = []
  let pinnedBytes = 0
  let pinnedCount = 0
  let totalBytes = 0
  for (const entry of entries) {
    if (entry.target !== 'memory') continue
    const bytes = Buffer.byteLength(entry.content, 'utf8')
    if (ranked.length > 0) totalBytes += DELIMITER_UTF8_BYTES
    totalBytes += bytes
    if (entry.pinned === true) {
      if (pinnedCount > 0) pinnedBytes += DELIMITER_UTF8_BYTES
      pinnedBytes += bytes
      pinnedCount += 1
    }
    ranked.push({
      entry,
      bytes,
      key: entryKey(entry),
      pinnedRank: entry.pinned === true ? 1 : 0,
      importanceRank: IMPORTANCE_RANK[entry.importance],
    })
  }
  if (pinnedBytes > limits.memory) throw new Error('Pinned runtime entries exceed the merge capacity. Unpin entries or increase the capacity; no data was changed.')
  if (totalBytes <= limits.memory) return { entries, archived: [] }
  const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
  ranked.sort((left, right) =>
    right.pinnedRank - left.pinnedRank
    || right.importanceRank - left.importanceRank
    || compare(right.entry.updated_at, left.entry.updated_at)
    || compare(left.key, right.key))
  const selected = new Set<RuntimeMemoryEntry>()
  const archived: RuntimeMemoryEntry[] = []
  let keptBytes = 0
  for (const item of ranked) {
    const candidateBytes = selected.size === 0 ? item.bytes : keptBytes + DELIMITER_UTF8_BYTES + item.bytes
    if (candidateBytes <= limits.memory) {
      selected.add(item.entry)
      keptBytes = candidateBytes
    } else {
      archived.push(item.entry)
    }
  }
  return { entries: entries.filter(entry => entry.target === 'user' || selected.has(entry)), archived }
}

function writeRuntime(directory: string, file: RuntimeFile): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, RUNTIME_MEMORIES_FILE), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  writeFileSync(join(directory, RUNTIME_PROJECTION_FILES.user), runtimeProjection(file.entries, 'user'), { mode: 0o600 })
  writeFileSync(join(directory, RUNTIME_PROJECTION_FILES.memory), runtimeProjection(file.entries, 'memory'), { mode: 0o600 })
}

function readCurrentDocuments(root: string): { index: DocumentIndex; files: Map<string, Uint8Array> } {
  const indexPath = join(root, DOCUMENTS_DIRECTORY, DOCUMENTS_INDEX_FILE)
  const index = existsSync(indexPath) ? parseDocumentIndex(JSON.parse(readFileSync(indexPath, 'utf8')) as unknown) : { version: 1 as const, documents: [] }
  const files = new Map<string, Uint8Array>()
  for (const document of index.documents) {
    const path = join(root, document.relativePath)
    if (!existsSync(path)) throw new Error(`current Documents index is missing ${document.relativePath}`)
    files.set(document.id, sourceBytes(path))
  }
  return { index, files }
}

function writeDocuments(directory: string, index: DocumentIndex, files: Map<string, Uint8Array>): void {
  mkdirSync(join(directory, 'active'), { recursive: true, mode: 0o700 })
  mkdirSync(join(directory, 'archived'), { recursive: true, mode: 0o700 })
  for (const document of index.documents) {
    const bytes = files.get(document.id)
    if (bytes === undefined) throw new Error(`Documents staging is missing ${document.id}`)
    writeFileSync(join(directory, document.status, document.filename), bytes, { mode: 0o600 })
  }
  writeFileSync(join(directory, DOCUMENTS_INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 })
}

function archiveDocuments(pack: ParsedPack): { index: DocumentIndex; files: Map<string, Uint8Array> } {
  const index = parseDocumentIndex(json(pack.files[DOCUMENTS_INDEX_PATH]!, DOCUMENTS_INDEX_PATH))
  return { index, files: new Map(index.documents.map(document => [document.id, pack.files[`payload/${document.relativePath}`]!])) }
}

function remapDocument(document: DocumentRecord, bytes: Uint8Array, id: string): { document: DocumentRecord; bytes: Uint8Array } {
  const base = document.filename.replace(/\.md$/u, '').slice(0, 80) || 'document'
  const filename = `${base}-${id.slice(0, 8)}.md`
  const markdown = utf8(bytes, document.filename).replace(/^id:\s*.*$/mu, `id: ${JSON.stringify(id)}`)
  const output = strToU8(markdown)
  return {
    document: { ...document, id, filename, relativePath: `${DOCUMENTS_DIRECTORY}/${document.status}/${filename}`, sizeBytes: output.length },
    bytes: output,
  }
}

function readCurrentRegistryMetadata(root: string): { registry: MemorySpaceRegistryFile; hasFile: boolean; discoveredMissing: boolean; discoveredIds: Set<string>; listedIds: Set<string> } {
  const data = join(root, MEMORY_SPACES_DIRECTORY)
  if (!existsSync(data)) return { registry: { version: 1, bodies: [] }, hasFile: false, discoveredMissing: false, discoveredIds: new Set(), listedIds: new Set() }
  const discovered = readdirSync(data, { withFileTypes: true }).filter(entry => entry.isDirectory() && MEMORY_SPACE_ID_PATTERN.test(entry.name) && existsSync(join(data, entry.name, MEMORY_SPACE_DATABASE_FILE))).map(entry => entry.name)
  const registryPath = join(data, MEMORY_SPACE_REGISTRY_FILE)
  const hasFile = existsSync(registryPath)
  const existing = hasFile ? parseMemorySpaceRegistry(JSON.parse(readFileSync(registryPath, 'utf8')) as unknown) : { version: 1 as const, bodies: [] }
  const byId = new Map(existing.bodies.map(body => [body.id, body]))
  const timestamp = new Date().toISOString()
  let discoveredMissing = false
  const discoveredIds = new Set<string>()
  const bodies = discovered.map(id => {
    const found = byId.get(id)
    if (found !== undefined) return found
    discoveredMissing = true
    discoveredIds.add(id)
    return { id, name: id, description: 'Existing Mnemon Store discovered on disk.', active: false, createdAt: timestamp, updatedAt: timestamp }
  })
  return { registry: { version: 1, bodies }, hasFile, discoveredMissing, discoveredIds, listedIds: new Set(byId.keys()) }
}

function readCurrentRegistry(root: string): { registry: MemorySpaceRegistryFile; databases: Map<string, Uint8Array>; hasFile: boolean; discoveredMissing: boolean; discoveredIds: Set<string>; listedIds: Set<string> } {
  const { registry, hasFile, discoveredMissing, discoveredIds, listedIds } = readCurrentRegistryMetadata(root)
  const data = join(root, MEMORY_SPACES_DIRECTORY)
  const databases = new Map<string, Uint8Array>()
  for (const body of registry.bodies) {
    const path = join(data, body.id, MEMORY_SPACE_DATABASE_FILE)
    databases.set(body.id, readDatabaseSnapshot(path, body.id))
  }
  return { registry, databases, hasFile, discoveredMissing, discoveredIds, listedIds }
}

function archiveRegistry(pack: ParsedPack): { registry: MemorySpaceRegistryFile; databases: Map<string, Uint8Array> } {
  const registry = parseMemorySpaceRegistry(json(pack.files[MEMORY_SPACE_REGISTRY_PATH]!, MEMORY_SPACE_REGISTRY_PATH))
  return { registry, databases: new Map(registry.bodies.map(body => [body.id, pack.files[databasePayloadPath(body.id)]!])) }
}

function writeRegistry(directory: string, registry: MemorySpaceRegistryFile, databases: Map<string, Uint8Array>): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  for (const body of registry.bodies) {
    const bytes = databases.get(body.id)
    if (bytes === undefined) throw new Error(`Memory Space staging is missing ${body.id}/${MEMORY_SPACE_DATABASE_FILE}`)
    const bodyDirectory = join(directory, body.id)
    mkdirSync(bodyDirectory, { recursive: true, mode: 0o700 })
    writeFileSync(join(bodyDirectory, MEMORY_SPACE_DATABASE_FILE), bytes, { mode: 0o600 })
  }
  writeFileSync(join(directory, MEMORY_SPACE_REGISTRY_FILE), `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 })
}

function componentItems(component: MnemonPackComponent, files: Record<string, Uint8Array>, runtimeLimits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS): number {
  if (component === 'runtime') return parseRuntime(json(files[RUNTIME_MEMORIES_PATH]!, RUNTIME_MEMORIES_PATH), runtimeLimits).entries.length
  if (component === 'documents') return parseDocumentIndex(json(files[DOCUMENTS_INDEX_PATH]!, DOCUMENTS_INDEX_PATH)).documents.length
  return parseMemorySpaceRegistry(json(files[MEMORY_SPACE_REGISTRY_PATH]!, MEMORY_SPACE_REGISTRY_PATH)).bodies.length
}

function summaryFor(
  components: MnemonPackComponent[],
  files: Record<string, Uint8Array>,
  runtimeLimits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS,
  knownItems?: Partial<Record<MnemonPackComponent, number>>,
): MnemonPackComponentSummary[] {
  const fileCounts: Record<MnemonPackComponent, number> = { runtime: 0, documents: 0, 'memory-spaces': 0 }
  const byteCounts: Record<MnemonPackComponent, number> = { runtime: 0, documents: 0, 'memory-spaces': 0 }
  for (const [path, bytes] of Object.entries(files)) {
    const component = payloadComponent(path)
    if (component === undefined) continue
    fileCounts[component] += 1
    byteCounts[component] += bytes.length
  }
  return components.map(component => ({
    component,
    files: fileCounts[component],
    bytes: byteCounts[component],
    items: knownItems?.[component] ?? componentItems(component, files, runtimeLimits),
  }))
}

function collectExport(
  root: string,
  components: MnemonPackComponent[],
  runtimeLimits: RuntimeMemoryLimits = RUNTIME_MEMORY_LIMITS,
  stamp?: { machine: MnemonMachineIdentity; at: string },
): { files: Record<string, Uint8Array>; items: Partial<Record<MnemonPackComponent, number>> } {
  const files: Record<string, Uint8Array> = {}
  const items: Partial<Record<MnemonPackComponent, number>> = {}
  if (components.includes('runtime')) {
    const runtime = readCurrentRuntime(root, runtimeLimits)
    const entries = stamp === undefined ? runtime.entries : stampedEntries(runtime.entries, stamp.machine)
    if (stamp !== undefined) advanceTombstones(root, runtime.entries, stamp.machine, stamp.at)
    files[RUNTIME_MEMORIES_PATH] = strToU8(`${JSON.stringify({ ...runtime, entries }, null, 2)}\n`)
    files[RUNTIME_PROJECTION_PATHS.user] = strToU8(runtimeProjection(entries, 'user'))
    files[RUNTIME_PROJECTION_PATHS.memory] = strToU8(runtimeProjection(entries, 'memory'))
    items.runtime = entries.length
  }
  if (components.includes('documents')) {
    const current = readCurrentDocuments(root)
    files[DOCUMENTS_INDEX_PATH] = strToU8(`${JSON.stringify(current.index, null, 2)}\n`)
    for (const document of current.index.documents) files[`payload/${document.relativePath}`] = current.files.get(document.id)!
    items.documents = current.index.documents.length
  }
  if (components.includes('memory-spaces')) {
    const current = readCurrentRegistry(root)
    files[MEMORY_SPACE_REGISTRY_PATH] = strToU8(`${JSON.stringify(current.registry, null, 2)}\n`)
    for (const body of current.registry.bodies) files[databasePayloadPath(body.id)] = current.databases.get(body.id)!
    items['memory-spaces'] = current.registry.bodies.length
  }
  return { files, items }
}

function readCurrentTombstones(root: string): MnemonTombstoneFile {
  const path = join(root, 'state', STATE_TOMBSTONE_FILE)
  return existsSync(path) ? parseTombstones(JSON.parse(readFileSync(path, 'utf8')) as unknown) : emptyTombstones()
}

function writeTombstones(directory: string, file: MnemonTombstoneFile): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, STATE_TOMBSTONE_FILE), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
}

interface RuntimeIndexFile {
  version: 1
  entries: Array<{ target: RuntimeMemoryTarget; contentHash: string }>
}

function emptyRuntimeIndex(): RuntimeIndexFile {
  return { version: 1, entries: [] }
}

function parseRuntimeIndex(value: unknown): RuntimeIndexFile {
  const source = record(value)
  if (source?.version !== 1 || !Array.isArray(source.entries)) return emptyRuntimeIndex()
  const entries: RuntimeIndexFile['entries'] = []
  for (const raw of source.entries) {
    const entry = record(raw)
    if (entry?.target !== 'memory' && entry?.target !== 'user') continue
    if (typeof entry.contentHash !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.contentHash)) continue
    entries.push({ target: entry.target, contentHash: entry.contentHash })
  }
  return { version: 1, entries }
}

function readRuntimeIndex(root: string): RuntimeIndexFile {
  const path = join(root, 'state', STATE_RUNTIME_INDEX_FILE)
  if (!existsSync(path)) return emptyRuntimeIndex()
  try {
    return parseRuntimeIndex(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return emptyRuntimeIndex()
  }
}

function writeRuntimeIndex(directory: string, file: RuntimeIndexFile): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, STATE_RUNTIME_INDEX_FILE), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
}

function deletedSince(root: string, entries: StoredRuntimeEntry[], machine: MnemonMachineIdentity, at: string): MnemonTombstone[] {
  const present = new Set(entries.map(entry => `${entry.target}\0${tombstoneHash(entry)}`))
  return readRuntimeIndex(root).entries
    .filter(entry => !present.has(`${entry.target}\0${entry.contentHash}`))
    .map(entry => ({ target: entry.target, contentHash: entry.contentHash, deletedAt: at, machine: machine.id }))
}

function advanceTombstones(root: string, entries: StoredRuntimeEntry[], machine: MnemonMachineIdentity, at: string): MnemonTombstoneFile {
  const file = mergeTombstoneFiles(readCurrentTombstones(root), { version: 1, tombstones: deletedSince(root, entries, machine, at) })
  writeTombstones(join(root, 'state'), file)
  writeRuntimeIndex(join(root, 'state'), { version: 1, entries: entries.map(entry => ({ target: entry.target, contentHash: tombstoneHash(entry) })) })
  return file
}

function entryKey(entry: { target: RuntimeMemoryTarget; content: string }): string {
  return `${entry.target}\0${entry.content}`
}

function tombstoneHash(entry: { target: RuntimeMemoryTarget; content: string }): string {
  return sha256(`${entry.target}\0${entry.content}`)
}

function entryTombstoneKey(entry: { target: RuntimeMemoryTarget; content: string }): string {
  return `${entry.target}\0${tombstoneHash(entry)}`
}

function tombstoneKey(tombstone: MnemonTombstone): string {
  return `${tombstone.target}\0${tombstone.contentHash}`
}

function tombstoneCoversTimestamp(deletedAtText: string, updatedAtText: string): boolean {
  const deletedAt = Date.parse(deletedAtText)
  const updatedAt = Date.parse(updatedAtText)
  if (Number.isNaN(deletedAt) || Number.isNaN(updatedAt)) return deletedAtText >= updatedAtText
  return deletedAt >= updatedAt
}

function tombstoneCovers(tombstone: MnemonTombstone, entry: StoredRuntimeEntry): boolean {
  if (tombstone.target !== entry.target || tombstone.contentHash !== tombstoneHash(entry)) return false
  return tombstoneCoversTimestamp(tombstone.deletedAt, entry.updated_at)
}

interface TombstoneIndex {
  covers(entry: StoredRuntimeEntry): boolean
  matching(entry: StoredRuntimeEntry): MnemonTombstone[]
}

function createTombstoneIndex(tombstones: readonly MnemonTombstone[]): TombstoneIndex {
  const byKey = new Map<string, MnemonTombstone[]>()
  for (const tombstone of tombstones) {
    const key = tombstoneKey(tombstone)
    const bucket = byKey.get(key)
    if (bucket === undefined) byKey.set(key, [tombstone])
    else bucket.push(tombstone)
  }
  return {
    covers(entry) {
      if (byKey.size === 0) return false
      const bucket = byKey.get(entryTombstoneKey(entry))
      return bucket !== undefined && bucket.some(tombstone => tombstoneCoversTimestamp(tombstone.deletedAt, entry.updated_at))
    },
    matching(entry) {
      if (byKey.size === 0) return []
      const bucket = byKey.get(entryTombstoneKey(entry))
      return bucket === undefined ? [] : bucket.filter(tombstone => tombstoneCoversTimestamp(tombstone.deletedAt, entry.updated_at))
    },
  }
}

function stampedEntries(entries: StoredRuntimeEntry[], machine: MnemonMachineIdentity | undefined): StoredRuntimeEntry[] {
  if (machine === undefined) return entries
  return entries.map(entry => parseEntryOrigin(entry.origin) === undefined
    ? { ...entry, origin: { machine: machine.id, label: machine.label, at: entry.updated_at } }
    : entry)
}

type RuntimeMergeReport = MnemonRuntimeMergeReport

function mergeRuntime(root: string, pack: ParsedPack, runtimeLimits: RuntimeMemoryLimits, options: { revive?: boolean; tombstones?: MnemonTombstoneFile } = {}): { runtime: RuntimeFile; report: RuntimeMergeReport; revived: MnemonTombstone[]; archived: RuntimeMemoryEntry[] } {
  const current = readCurrentRuntime(root, runtimeLimits)
  const incoming = parseRuntime(json(pack.files[RUNTIME_MEMORIES_PATH]!, RUNTIME_MEMORIES_PATH), runtimeLimits)
  const tombstones = options.tombstones === undefined ? undefined : mergeTombstoneFiles(readCurrentTombstones(root), options.tombstones).tombstones
  const tombstoneIndex = tombstones === undefined ? undefined : createTombstoneIndex(tombstones)
  const entries = tombstoneIndex === undefined ? [...current.entries] : current.entries.filter(entry => !tombstoneIndex.covers(entry))
  const entriesByKey = new Map<string, StoredRuntimeEntry>()
  for (const entry of entries) entriesByKey.set(entryKey(entry), entry)
  const report: RuntimeMergeReport = { added: 0, held: 0 }
  const incomingKeys = new Set<string>()
  const revivedSet = new Set<MnemonTombstone>()
  const revived: MnemonTombstone[] = []
  for (const entry of incoming.entries) {
    const key = entryKey(entry)
    const hidden = tombstoneIndex === undefined ? [] : tombstoneIndex.matching(entry)
    if (hidden.length > 0) {
      if (options.revive !== true) { report.held += 1; continue }
      for (const tombstone of hidden) {
        if (!revivedSet.has(tombstone)) {
          revivedSet.add(tombstone)
          revived.push(tombstone)
        }
      }
    }
    const existing = entriesByKey.get(key)
    if (existing !== undefined) {
      if (entry.pinned !== undefined && (existing.pinned === undefined || entry.updated_at > existing.updated_at)) {
        existing.pinned = entry.pinned
        if (entry.updated_at > existing.updated_at) existing.updated_at = entry.updated_at
      }
      continue
    }
    entriesByKey.set(key, entry)
    entries.push(entry)
    incomingKeys.add(key)
  }
  const fitted = fitMergedRuntime(entries, runtimeLimits)
  assertRuntimePinnedBudget(fitted.entries)
  for (const target of ['user', 'memory'] as const) {
    const used = targetUtf8Bytes(fitted.entries, target)
    if (used > runtimeLimits[target]) throw new Error(`runtime ${target} memory holds ${used} bytes and exceeds its ${runtimeLimits[target]} byte limit`)
  }
  let addedCount = 0
  for (const entry of fitted.entries) {
    if (incomingKeys.has(entryKey(entry))) addedCount += 1
  }
  report.added = addedCount
  return {
    runtime: { version: 1, entries: fitted.entries },
    archived: fitted.archived,
    report,
    revived: revived.length === 0 ? [] : mergeTombstoneFiles({ version: 1, tombstones: revived }, { version: 1, tombstones: [] }).tombstones,
  }
}

function mergeTombstoneFiles(current: MnemonTombstoneFile, incoming: MnemonTombstoneFile): MnemonTombstoneFile {
  const byKey = new Map<string, MnemonTombstone>()
  for (const tombstone of [...current.tombstones, ...incoming.tombstones]) {
    const key = tombstoneKey(tombstone)
    const existing = byKey.get(key)
    if (existing === undefined || tombstone.deletedAt > existing.deletedAt) byKey.set(key, tombstone)
  }
  return { version: 1, tombstones: [...byKey.values()].sort((left, right) => left.deletedAt < right.deletedAt ? -1 : left.deletedAt > right.deletedAt ? 1 : 0) }
}

export function documentVersion(document: DocumentRecord): string {
  const { lastAccessedAt: _read, ...fields } = document
  return sha256(canonicalJson(fields))
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, unknown>
    return `{${Object.keys(fields).filter(key => fields[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(fields[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function sameDocument(left: DocumentRecord, right: DocumentRecord): boolean {
  return left.contentHash === right.contentHash && left.title === right.title && left.description === right.description
    && left.status === right.status && (left.archiveSummary ?? '') === (right.archiveSummary ?? '')
}

export function documentVersions(files: Readonly<Record<string, Uint8Array>>): Record<string, string> | undefined {
  const bytes = files[DOCUMENTS_INDEX_PATH]
  if (bytes === undefined) return undefined
  try {
    return Object.fromEntries(parseDocumentIndex(json(bytes, DOCUMENTS_INDEX_PATH)).documents.map(document => [document.id, documentVersion(document)]))
  } catch {
    return undefined
  }
}

function memorySpaceVersion(body: MemorySpaceRegistryEntry, identity: string): string {
  return sha256(JSON.stringify([identity, body.name, body.description]))
}

export function memorySpaceVersions(files: Readonly<Record<string, Uint8Array>>, scratchParent: string): Record<string, string> | undefined {
  const bytes = files[MEMORY_SPACE_REGISTRY_PATH]
  if (bytes === undefined) return undefined
  const identity = new MemorySpaceIdentity(scratchParent)
  try {
    return Object.fromEntries(parseMemorySpaceRegistry(json(bytes, MEMORY_SPACE_REGISTRY_PATH)).bodies
      .map(body => [body.id, memorySpaceVersion(body, identity.of(files[databasePayloadPath(body.id)]!))]))
  } catch {
    return undefined
  } finally {
    identity.dispose()
  }
}

function mergeDocuments(root: string, pack: ParsedPack, base?: Readonly<Record<string, string>>): { index: DocumentIndex; files: Map<string, Uint8Array> } {
  const current = readCurrentDocuments(root)
  const incoming = archiveDocuments(pack)
  const ids = new Map<string, DocumentRecord>()
  const indexById = new Map<string, number>()
  const byContentHash = new Map<string, Set<DocumentRecord>>()
  const trackHash = (document: DocumentRecord): void => {
    let bucket = byContentHash.get(document.contentHash)
    if (bucket === undefined) {
      bucket = new Set()
      byContentHash.set(document.contentHash, bucket)
    }
    bucket.add(document)
  }
  const untrackHash = (document: DocumentRecord): void => {
    const bucket = byContentHash.get(document.contentHash)
    if (bucket === undefined) return
    bucket.delete(document)
    if (bucket.size === 0) byContentHash.delete(document.contentHash)
  }
  for (let index = 0; index < current.index.documents.length; index += 1) {
    const document = current.index.documents[index]!
    ids.set(document.id, document)
    indexById.set(document.id, index)
    trackHash(document)
  }
  const add = (document: DocumentRecord, bytes: Uint8Array): void => {
    indexById.set(document.id, current.index.documents.length)
    current.index.documents.push(document)
    current.files.set(document.id, bytes)
    ids.set(document.id, document)
    trackHash(document)
  }
  const replaceAt = (at: number, previous: DocumentRecord, next: DocumentRecord): void => {
    untrackHash(previous)
    current.index.documents[at] = next
    ids.set(next.id, next)
    trackHash(next)
  }
  const hasSameDocument = (target: DocumentRecord): boolean => {
    const bucket = byContentHash.get(target.contentHash)
    if (bucket === undefined) return false
    for (const candidate of bucket) {
      if (sameDocument(candidate, target)) return true
    }
    return false
  }
  const copy = (source: DocumentRecord): void => {
    const remapped = remapDocument(source, incoming.files.get(source.id)!, randomUUID())
    add(remapped.document, remapped.bytes)
  }
  for (const source of incoming.index.documents) {
    const existing = ids.get(source.id)
    const recorded = existing !== undefined && base !== undefined && Object.hasOwn(base, source.id) ? base[source.id] : undefined
    let sourceVersion: string | undefined
    const versionOfSource = (): string => (sourceVersion ??= documentVersion(source))
    const agreed = recorded !== undefined && versionOfSource() === recorded && source.revision > existing!.revision ? undefined : recorded
    if (existing !== undefined && agreed !== undefined) {
      if (versionOfSource() === agreed) continue
      const at = indexById.get(existing.id)!
      if (documentVersion(existing) !== agreed) {
        const kept = { ...existing, revision: Math.max(existing.revision, source.revision) + 1 }
        replaceAt(at, existing, kept)
        if (!hasSameDocument(source)) copy(source)
        continue
      }
      if (source.revision >= existing.revision) {
        replaceAt(at, existing, source)
        current.files.set(source.id, incoming.files.get(source.id)!)
        continue
      }
    }
    if (existing !== undefined && existing.contentHash === source.contentHash) continue
    if (existing !== undefined && byContentHash.has(source.contentHash)) continue
    if (existing !== undefined) copy(source)
    else add(source, incoming.files.get(source.id)!)
  }
  let activeBytes = 0
  for (const document of current.index.documents) {
    if (document.status === 'active') activeBytes += document.sizeBytes
  }
  if (activeBytes > DOCUMENTS_ACTIVE_LIMIT_BYTES) throw new Error(`merged Documents exceed the ${DOCUMENTS_ACTIVE_LIMIT_BYTES} byte active limit`)
  return current
}

function conflictSpaceName(source: MemorySpaceRegistryEntry): string {
  const suffix = ` (import conflict ${createHash('sha256').update(source.id).digest('hex').slice(0, 8)})`
  return source.name.slice(0, MEMORY_SPACE_NAME_MAX_LENGTH - suffix.length) + suffix
}

function planMemorySpacesMerge(root: string, pack: ParsedPack, base: Readonly<Record<string, string>> = {}): MemorySpaceMergePlan {
  const current = readCurrentRegistry(root)
  const incoming = archiveRegistry(pack)
  const existingIds = new Set(current.registry.bodies.map(body => body.id))
  const ids = new Set(existingIds)
  const updates = new Map<string, MemorySpaceMergeSource[]>()
  const additions: Array<{ body: MemorySpaceRegistryEntry; database: Uint8Array }> = []
  const removals: MemorySpaceMergePlan['removals'] = new Map()
  const recoveredMetadata = new Map<string, MemorySpaceRegistryEntry>()
  const identity = new MemorySpaceIdentity(root)
  try {
    const covers = (outer: Uint8Array, inner: Uint8Array): boolean => identity.of(outer) === identity.of(inner) || identity.contains(outer, inner)
    const held = (database: Uint8Array, accept: (body: MemorySpaceRegistryEntry) => boolean): boolean =>
      current.registry.bodies.some(body => accept(body) && covers(current.databases.get(body.id)!, database))
    const add = (body: MemorySpaceRegistryEntry, database: Uint8Array): void => {
      ids.add(body.id)
      current.registry.bodies.push(body)
      current.databases.set(body.id, database)
      additions.push({ body, database })
    }
    const queueUpdate = (targetId: string, body: MemorySpaceRegistryEntry, database: Uint8Array, merged: Uint8Array): void => {
      current.databases.set(targetId, merged)
      if (!existingIds.has(targetId)) {
        const added = additions.find(entry => entry.body.id === targetId)
        if (added !== undefined) added.database = merged
        return
      }
      const list = updates.get(targetId)
      if (list === undefined) updates.set(targetId, [{ body, database }])
      else list.push({ body, database })
    }
    const unchanged = (body: MemorySpaceRegistryEntry, database: Uint8Array): boolean =>
      Object.hasOwn(base, body.id) && memorySpaceVersion(body, identity.of(database)) === base[body.id]
    for (const source of incoming.registry.bodies) {
      const sourceDb = incoming.databases.get(source.id)!
      if (ids.has(source.id)) {
        const localDb = current.databases.get(source.id)!
        if (covers(localDb, sourceDb)) {
          if (current.discoveredIds.has(source.id)) recoveredMetadata.set(source.id, source)
          continue
        }
        const merged = identity.merge(localDb, sourceDb)
        if (merged !== undefined) {
          if (current.discoveredIds.has(source.id)) recoveredMetadata.set(source.id, source)
          if (merged !== localDb) queueUpdate(source.id, source, sourceDb, merged)
          continue
        }
        if (held(sourceDb, body => body.id !== source.id)) continue
        const copy = current.registry.bodies.find(body => body.id !== source.id && (body.name === conflictSpaceName(source) || body.name === source.name)
          && identity.contains(sourceDb, current.databases.get(body.id)!))
        const advanced = copy === undefined ? undefined : identity.merge(current.databases.get(copy.id)!, sourceDb)
        if (copy !== undefined && advanced !== undefined) {
          if (advanced !== current.databases.get(copy.id)) queueUpdate(copy.id, source, sourceDb, advanced)
          continue
        }
        add({ ...source, id: randomUUID(), name: conflictSpaceName(source), active: false, updatedAt: new Date().toISOString() }, sourceDb)
      } else if (!held(sourceDb, body => body.name === source.name)) {
        const deletedHere = existingIds.size > 0 && current.hasFile && !current.listedIds.has(source.id) && unchanged(source, sourceDb)
        if (!deletedHere) add(source, sourceDb)
      }
    }
    const incomingIds = new Set(incoming.registry.bodies.map(body => body.id))
    const incomingNames = new Set(incoming.registry.bodies.map(body => body.name))
    if (incomingIds.size > 0 && sqliteModule() !== undefined) {
      for (const body of current.registry.bodies) {
        if (!existingIds.has(body.id) || incomingIds.has(body.id) || incomingNames.has(body.name)) continue
        const database = current.databases.get(body.id)!
        if (unchanged(body, database)) removals.set(body.id, { body, content: identity.of(database) })
      }
      if (removals.size === current.registry.bodies.length) removals.clear()
    }
    return {
      updates,
      additions,
      removals,
      recoveredMetadata,
      registryNeedsWrite: additions.length > 0 || removals.size > 0 || recoveredMetadata.size > 0 || !current.hasFile || current.discoveredMissing,
    }
  } finally {
    identity.dispose()
  }
}

function persistedStore(root: string): string {
  try {
    const value = readFileSync(join(root, MNEMON_ACTIVE_STORE_FILE), 'utf8').trim()
    if (MEMORY_SPACE_ID_PATTERN.test(value)) return value
  } catch {}
  return 'default'
}

function reconcilePersistedStore(root: string, knownBodies?: readonly MemorySpaceRegistryEntry[]): boolean {
  const current = knownBodies ?? readCurrentRegistryMetadata(root).registry.bodies
  const ids = new Set(current.map(body => body.id))
  const selected = persistedStore(root)
  if (ids.has(selected)) return false
  const replacement = ids.has('default')
    ? 'default'
    : current.filter(body => body.active).map(body => body.id).sort()[0] ?? [...ids].sort()[0] ?? 'default'
  writeAtomicFileSync(join(root, MNEMON_ACTIVE_STORE_FILE), `${replacement}\n`)
  return true
}

function stageImport(root: string, pack: ParsedPack, components: MnemonPackComponent[], mode: MnemonPackImportMode, runtimeLimits: RuntimeMemoryLimits, options: { revive?: boolean; tombstones?: MnemonTombstoneFile; documentsBase?: Readonly<Record<string, string>>; spacesBase?: Readonly<Record<string, string>> } = {}): { staging: string; report: RuntimeMergeReport | undefined; revived: MnemonTombstone[]; memoryMerge?: MemorySpaceMergePlan } {
  const staging = join(root, `.dsh-pack-stage-${randomUUID()}`)
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  try {
    let report: RuntimeMergeReport | undefined
    let revived: MnemonTombstone[] = []
    let memoryMerge: MemorySpaceMergePlan | undefined
    if (components.includes('runtime')) {
      const merged = mode === 'merge' ? mergeRuntime(root, pack, runtimeLimits, options) : undefined
      const runtime = merged === undefined ? parseRuntime(json(pack.files[RUNTIME_MEMORIES_PATH]!, RUNTIME_MEMORIES_PATH), runtimeLimits) : merged.runtime
      writeRuntime(join(staging, RUNTIME_DIRECTORY), runtime)
      if (options.tombstones !== undefined) {
        const tombstones = mergeTombstoneFiles(readCurrentTombstones(root), options.tombstones)
        if (merged === undefined) {
          writeTombstones(join(staging, 'state'), tombstones)
        } else {
          report = merged.report
          revived = merged.revived
          const dropped = new Set(revived.map(tombstoneKey))
          writeTombstones(join(staging, 'state'), dropped.size === 0 ? tombstones : { version: 1, tombstones: tombstones.tombstones.filter(tombstone => !dropped.has(tombstoneKey(tombstone))) })
        }
      } else if (merged !== undefined) {
        report = merged.report
        revived = merged.revived
      }
      keepRuntimeArchive(root, join(staging, RUNTIME_DIRECTORY))
      if (merged !== undefined && merged.archived.length > 0) {
        const archived = archiveRuntimeOverflow(join(staging, RUNTIME_DIRECTORY), merged.archived)
        if (archived > 0) merged.report.archived = archived
        const archivedKeys = new Set(merged.archived.map(entry => `${entry.target}\0${tombstoneHash(entry)}`))
        writeRuntimeIndex(join(staging, 'state'), { version: 1, entries: readRuntimeIndex(root).entries.filter(entry => !archivedKeys.has(`${entry.target}\0${entry.contentHash}`)) })
      }
    }
    if (components.includes('documents')) {
      const documents = mode === 'merge' ? mergeDocuments(root, pack, options.documentsBase) : archiveDocuments(pack)
      writeDocuments(join(staging, DOCUMENTS_DIRECTORY), documents.index, documents.files)
    }
    if (components.includes('memory-spaces')) {
      if (mode === 'merge') {
        memoryMerge = planMemorySpacesMerge(root, pack, options.spacesBase)
        for (const addition of memoryMerge.additions) {
          const bodyDirectory = join(staging, MEMORY_SPACES_DIRECTORY, addition.body.id)
          mkdirSync(bodyDirectory, { recursive: true, mode: 0o700 })
          writeFileSync(join(bodyDirectory, MEMORY_SPACE_DATABASE_FILE), addition.database, { mode: 0o600 })
        }
      } else {
        const memory = archiveRegistry(pack)
        if (readCurrentRegistry(root).registry.bodies.length > 0 && memory.registry.bodies.length === 0) {
          throw new Error('cannot replace the last Mnemon Store with an empty Memory Space set')
        }
        writeRegistry(join(staging, MEMORY_SPACES_DIRECTORY), memory.registry, memory.databases)
      }
    }
    return { staging, report, revived, ...(memoryMerge === undefined ? {} : { memoryMerge }) }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

function commitStaging(root: string, staging: string, components: MnemonPackComponent[], memoryMerge?: MemorySpaceMergePlan, retryAdditionIds?: ReadonlySet<string>): void {
  const backup = join(root, `.dsh-pack-backup-${randomUUID()}`)
  mkdirSync(backup, { recursive: true, mode: 0o700 })
  const swapComponents = memoryMerge === undefined ? components : components.filter(component => component !== 'memory-spaces')
  const committed: Array<{ directory: string; hadPrevious: boolean }> = []
  const replacementLocks = sourceLocks(staging, swapComponents).map(lock => lock.path)
  const activePath = join(root, MNEMON_ACTIVE_STORE_FILE)
  const previousActive = existsSync(activePath) ? readFileSync(activePath) : undefined
  const stateSwaps: Array<{ file: string; hadPrevious: boolean }> = []
  const dataDir = join(root, MEMORY_SPACES_DIRECTORY)
  const registryPath = join(dataDir, MEMORY_SPACE_REGISTRY_FILE)
  const lockedUpdates: LockedSpaceUpdate[] = []
  const lockedRemovals: LockedSpaceRemoval[] = []
  const lockedAdditions: LockedSpaceAddition[] = []
  const publishedAdditions: PublishedSpaceAddition[] = []
  const publishedById = new Map<string, PublishedSpaceAddition>()
  const lockedSnapshotDescriptors: number[] = []
  let previousRegistry: Uint8Array | undefined
  let preAdditionBodies: MemorySpaceRegistryEntry[] | undefined
  let plannedBodies: MemorySpaceRegistryEntry[] | undefined
  let registryModified = false
  let activeModified = false
  let keepBackup = false
  const sqlite = memoryMerge !== undefined ? sqliteModule() : undefined
  const identity = memoryMerge !== undefined && memoryMerge.updates.size + memoryMerge.removals.size > 0 ? new MemorySpaceIdentity(root) : undefined
  try {
    const extraAdditions: Array<{ body: MemorySpaceRegistryEntry; database: Uint8Array }> = []
    if (memoryMerge !== undefined) {
      if (memoryMerge.updates.size > 0 && sqlite === undefined) {
        throw new Error('Memory Space merge requires node:sqlite to update databases safely in place')
      }
      for (const id of [...memoryMerge.updates.keys()].sort()) {
        const livePath = join(dataDir, id, MEMORY_SPACE_DATABASE_FILE)
        if (!existsSync(livePath)) throw new ConcurrentSpaceChangeError(`Memory Space ${id} changed during merge`)
        const database = openExclusiveSqlite(sqlite!, livePath, id)
        try {
          assertRegularFile(livePath)
          const descriptor = openSync(livePath, 'r')
          lockedSnapshotDescriptors.push(descriptor)
          const beforeBytes: Uint8Array = readFileSync(descriptor)
          validDatabase(beforeBytes, livePath)
          let afterBytes = beforeBytes
          for (const source of memoryMerge.updates.get(id)!) {
            if (identity!.of(afterBytes) === identity!.of(source.database) || identity!.contains(afterBytes, source.database)) continue
            const next = identity!.merge(afterBytes, source.database)
            if (next === undefined) {
              extraAdditions.push({
                body: { ...source.body, id: randomUUID(), name: conflictSpaceName(source.body), active: false, updatedAt: new Date().toISOString() },
                database: source.database,
              })
            } else {
              afterBytes = next
            }
          }
          lockedUpdates.push({ id, database, beforeBytes, afterBytes, applied: false })
        } catch (error) {
          releaseExclusiveSqlite(database)
          throw error
        }
      }
      for (const [id, { content }] of [...memoryMerge.removals].sort(([left], [right]) => left.localeCompare(right))) {
        const livePath = join(dataDir, id, MEMORY_SPACE_DATABASE_FILE)
        if (!existsSync(livePath)) throw new ConcurrentSpaceChangeError(`Memory Space ${id} changed during merge`)
        if (readdirSync(dirname(livePath), { withFileTypes: true }).some(file => !file.isFile() || !SPACE_DATABASE_FILES.has(file.name))) continue
        const database = openExclusiveSqlite(sqlite!, livePath, id)
        const entry: LockedSpaceRemoval = { id, content, database, descriptor: openSync(livePath, 'r'), released: false, moved: false }
        lockedRemovals.push(entry)
        if (identity!.of(readFileSync(entry.descriptor)) !== content) throw new ConcurrentSpaceChangeError(`Memory Space ${id} changed during merge`)
      }
      const allAdditions = [...memoryMerge.additions, ...extraAdditions].sort((left, right) => left.body.id.localeCompare(right.body.id))
      for (const addition of allAdditions) {
        if (existsSync(join(dataDir, addition.body.id))) {
          throw new ConcurrentSpaceChangeError(`Memory Space ${addition.body.id} appeared during merge`)
        }
      }
      for (const addition of extraAdditions) {
        const bodyDirectory = join(staging, MEMORY_SPACES_DIRECTORY, addition.body.id)
        mkdirSync(bodyDirectory, { recursive: true, mode: 0o700 })
        writeFileSync(join(bodyDirectory, MEMORY_SPACE_DATABASE_FILE), addition.database, { mode: 0o600 })
      }
      for (const addition of allAdditions) {
        const stagedDir = join(staging, MEMORY_SPACES_DIRECTORY, addition.body.id)
        lockedAdditions.push({
          body: addition.body,
          stagedDir,
          database: openStagedAdditionLock(sqlite, join(stagedDir, MEMORY_SPACE_DATABASE_FILE)),
        })
      }
    }
    for (const lock of replacementLocks) writeFileSync(lock, 'pack-import\n', { mode: 0o600 })
    for (const component of swapComponents) {
      const directory = COMPONENT_DIRECTORIES[component]
      const target = join(root, directory)
      const previous = join(backup, directory)
      const hadPrevious = existsSync(target)
      if (hadPrevious) renameSync(target, previous)
      try {
        renameSync(join(staging, directory), target)
      } catch (error) {
        if (hadPrevious) renameSync(previous, target)
        throw error
      }
      committed.push({ directory, hadPrevious })
    }
    for (const file of [STATE_TOMBSTONE_FILE, STATE_RUNTIME_INDEX_FILE]) {
      if (!components.includes('runtime') || !existsSync(join(staging, 'state', file))) continue
      const directory = join(root, 'state')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const target = join(directory, file)
      const previous = join(backup, file)
      const hadPrevious = existsSync(target)
      if (hadPrevious) renameSync(target, previous)
      stateSwaps.push({ file, hadPrevious })
      renameSync(join(staging, 'state', file), target)
    }
    if (memoryMerge !== undefined) {
      for (const entry of lockedUpdates) {
        if (entry.afterBytes === entry.beforeBytes) continue
        syncSqliteDatabase(sqlite!, entry.database, entry.afterBytes, backup)
        entry.applied = true
      }
      if (lockedAdditions.length > 0 || memoryMerge.registryNeedsWrite) {
        mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      }
      previousRegistry = existsSync(registryPath) ? readFileSync(registryPath) : undefined
      const disk = readCurrentRegistryMetadata(root)
      const preAdditionById = new Map(disk.registry.bodies.map(body => [body.id, body]))
      for (const [id, recovered] of memoryMerge.recoveredMetadata) {
        if (retryAdditionIds?.has(id) && disk.discoveredIds.has(id)) preAdditionById.set(id, recovered)
      }
      preAdditionBodies = [...preAdditionById.values()]
      const plannedById = new Map(preAdditionById)
      for (const { id } of lockedRemovals) {
        const expected = memoryMerge.removals.get(id)!.body
        const current = plannedById.get(id)
        if (current?.name !== expected.name || current.description !== expected.description) {
          throw new ConcurrentSpaceChangeError(`Memory Space ${id} changed during merge`)
        }
        plannedById.delete(id)
      }
      for (const addition of lockedAdditions) plannedById.set(addition.body.id, addition.body)
      plannedBodies = [...plannedById.values()]
      if (memoryMerge.registryNeedsWrite || extraAdditions.length > 0) {
        const removedIds = new Set(lockedRemovals.map(entry => entry.id))
        const dropsMissingSpace = [...disk.listedIds].some(id => !plannedById.has(id) && !removedIds.has(id))
        if (dropsMissingSpace) rmSync(join(dataDir, MEMORY_SPACE_SYNC_BASE_FILE), { force: true })
        const nextRegistry: MemorySpaceRegistryFile = { version: 1, bodies: plannedBodies }
        writeAtomicFileSync(registryPath, `${JSON.stringify(nextRegistry, null, 2)}\n`)
        registryModified = true
      }
    }
    if (components.includes('memory-spaces')) {
      activeModified = reconcilePersistedStore(root, plannedBodies)
    }
    for (const entry of lockedRemovals) {
      const releaseFirst = process.platform === 'win32'
      if (releaseFirst) releaseSpaceRemoval(entry)
      const removedDir = join(backup, 'removed-spaces', entry.id)
      mkdirSync(dirname(removedDir), { recursive: true, mode: 0o700 })
      renameSync(join(dataDir, entry.id), removedDir)
      entry.moved = true
      const removedPath = join(removedDir, MEMORY_SPACE_DATABASE_FILE)
      if (releaseFirst && (walPending(removedPath) || identity!.of(readFileSync(removedPath)) !== entry.content)) {
        throw new ConcurrentSpaceChangeError(`Memory Space ${entry.id} changed during merge`)
      }
    }
    for (const addition of lockedAdditions) {
      const targetDir = join(dataDir, addition.body.id)
      if (existsSync(targetDir)) throw new ConcurrentSpaceChangeError(`Memory Space ${addition.body.id} appeared during merge`)
      renameSync(addition.stagedDir, targetDir)
      const published: PublishedSpaceAddition = { ...addition, targetDir, reverted: false }
      publishedAdditions.push(published)
      publishedById.set(addition.body.id, published)
    }
    try {
      for (const lock of sourceLocks(root, swapComponents)) rmSync(lock.path, { force: true })
    } catch {}
  } catch (error) {
    for (const entry of lockedRemovals) {
      if (!entry.moved) continue
      try { renameSync(join(backup, 'removed-spaces', entry.id), join(dataDir, entry.id)) } catch { keepBackup = true }
    }
    const retainedAdditions: PublishedSpaceAddition[] = []
    for (const entry of [...publishedAdditions].reverse()) {
      if (entry.database !== undefined) {
        const revertedDir = join(backup, 'reverted-additions', entry.body.id)
        try {
          mkdirSync(dirname(revertedDir), { recursive: true, mode: 0o700 })
          renameSync(entry.targetDir, revertedDir)
          entry.reverted = true
          continue
        } catch {}
      }
      retainedAdditions.push(entry)
    }
    for (const entry of lockedUpdates.reverse()) {
      if (!entry.applied) continue
      try { syncSqliteDatabase(sqlite!, entry.database, entry.beforeBytes, backup) } catch {}
    }
    for (const entry of committed.reverse()) {
      const target = join(root, entry.directory)
      rmSync(target, { recursive: true, force: true })
      if (entry.hadPrevious) renameSync(join(backup, entry.directory), target)
    }
    for (const entry of stateSwaps.reverse()) {
      const target = join(root, 'state', entry.file)
      rmSync(target, { force: true })
      if (entry.hadPrevious) renameSync(join(backup, entry.file), target)
    }
    if (retainedAdditions.length === 0) {
      if (registryModified) restoreFileBestEffort(registryPath, previousRegistry)
      if (activeModified) restoreFileBestEffort(activePath, previousActive)
      if (keepBackup) throw new PartialPackImportError(`Pack merge failed and a removed Memory Space could not be restored; its files are kept in ${backup}`, { cause: error })
      throw error
    }
    const reconciledById = new Map((preAdditionBodies ?? []).map(body => [body.id, body]))
    for (const retained of retainedAdditions) reconciledById.set(retained.body.id, retained.body)
    const reconciledBodies = [...reconciledById.values()]
    let registryRecovered = true
    try {
      const reconciledRegistry: MemorySpaceRegistryFile = { version: 1, bodies: reconciledBodies }
      writeAtomicFileSync(registryPath, `${JSON.stringify(reconciledRegistry, null, 2)}\n`)
    } catch {
      registryRecovered = false
    }
    try {
      if (activeModified) restoreFileBestEffort(activePath, previousActive)
      reconcilePersistedStore(root, reconciledBodies)
    } catch {
      if (activeModified) {
        try { restoreFileBestEffort(activePath, previousActive) } catch {}
      }
    }
    const retainedIds = retainedAdditions.map(entry => entry.body.id).sort()
    const causeMessage = error instanceof Error ? error.message : String(error)
    const registryNote = registryRecovered
      ? 'registry updated for retained spaces'
      : 'registry update also failed; retry merge to reconstruct metadata from disk'
    throw new PartialPackImportError(
      `Pack merge failed after publishing Memory Space(s) ${retainedIds.join(', ')}; retained published directories to avoid discarding concurrent writes (${registryNote})${keepBackup ? `; files that could not be restored are kept in ${backup}` : ''}: ${causeMessage}`,
      { cause: error },
    )
  } finally {
    for (const entry of lockedUpdates) releaseExclusiveSqlite(entry.database)
    for (const entry of lockedRemovals) releaseSpaceRemoval(entry)
    for (const entry of lockedAdditions) {
      if (entry.database === undefined) continue
      const published = publishedById.get(entry.body.id)
      const livePath = published !== undefined && !published.reverted
        ? join(published.targetDir, MEMORY_SPACE_DATABASE_FILE)
        : undefined
      releaseStagedAdditionLock(entry.database, livePath)
    }
    for (const descriptor of lockedSnapshotDescriptors) closeSync(descriptor)
    identity?.dispose()
    rmSync(staging, { recursive: true, force: true })
    if (!keepBackup) rmSync(backup, { recursive: true, force: true })
  }
}

function occupied(root: string, component: MnemonPackComponent): boolean {
  const directory = join(root, COMPONENT_DIRECTORIES[component])
  if (!existsSync(directory)) return false
  try { return readdirSync(directory).some(name => !name.startsWith('.')) } catch { return true }
}

function safeName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const name = basename(value.trim()).replace(/[^a-zA-Z0-9._-]+/gu, '-')
  return name === '' ? undefined : name.slice(0, 160)
}

export class MnemonPackManager {
  private readonly root: string
  private readonly runtimeLimits: RuntimeMemoryLimits
  private readonly machine: MnemonMachineStore

  constructor(
    private readonly runner: StorageRoot,
    private readonly config: Pick<ResolvedConfig, 'storageScope' | 'runtimeMemory'>,
    private readonly afterImport: (components: MnemonPackComponent[]) => void = () => {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.root = resolve(runner.effectiveDataDir())
    this.machine = new MnemonMachineStore(runner)
    this.runtimeLimits = {
      memory: config.runtimeMemory.memoryLimitBytes,
      user: config.runtimeMemory.userLimitBytes,
    }
  }

  identity(): MnemonMachineIdentity {
    return this.machine.read()
  }

  tombstones(): MnemonTombstoneFile {
    return readCurrentTombstones(this.root)
  }

  async recordDeletions(): Promise<void> {
    return this.runner.withExclusive(async () => {
      await new Promise<void>(resolveReady => setImmediate(resolveReady))
      await withLocks(this.root, ['runtime'], () => {
        const runtime = readCurrentRuntime(this.root, this.runtimeLimits)
        advanceTombstones(this.root, runtime.entries, this.identity(), this.now().toISOString())
      })
    })
  }

  target(): MnemonPackTarget {
    return { root: this.root, scope: this.config.storageScope, defaultRoot: resolve(createStorageRoot({ storageScope: 'global' }).effectiveDataDir()) }
  }

  async exportPack(scope: MnemonPackScope, options: { stamp?: boolean } = {}): Promise<MnemonPackExport> {
    const components = componentsForScope(scope)
    return this.runner.withExclusive(async () => {
      await new Promise<void>(resolveReady => setImmediate(resolveReady))
      return withLocks(this.root, components, () => {
        const exportedAt = this.now().toISOString()
        const collected = collectExport(this.root, components, this.runtimeLimits, options.stamp === true ? { machine: this.identity(), at: exportedAt } : undefined)
        const payload = collected.files
        const items = options.stamp === true ? validatePackPayload(payload, components, this.runtimeLimits) : collected.items
        const summary = summaryFor(components, payload, this.runtimeLimits, items)
        const manifest: MnemonPackManifest = {
          format: MNEMON_PACK_FORMAT, version: MNEMON_PACK_VERSION, scope, exportedAt,
          source: { plugin: 'dsh-mnemon', pluginVersion: pluginPackageVersion() }, components, summary,
        }
        const checksums: ChecksumFile = { algorithm: 'sha256', files: Object.fromEntries(Object.entries(payload).map(([path, bytes]) => [path, sha256(bytes)])) }
        const entries: Zippable = {
          'manifest.json': strToU8(`${JSON.stringify(manifest, null, 2)}\n`),
          'checksums.json': strToU8(`${JSON.stringify(checksums, null, 2)}\n`),
          ...payload,
        }
        const archive = zipSync(entries, { level: 6, mtime: new Date(1980, 0, 1) })
        if (archive.length > MNEMON_PACK_MAX_ARCHIVE_BYTES) throw new Error('exported Mnemon Pack exceeds the transport safety limit')
        const stamp = exportedAt.replace(/[:.]/gu, '-').replace('T', '_').replace('Z', '')
        return {
          fileName: `mnemon-backup-${stamp}.zip`, mimeType: MNEMON_PACK_MIME, bytes: archive.length,
          base64: Buffer.from(archive).toString('base64'), targetRoot: this.root, manifest,
        }
      })
    })
  }

  inspectPack(base64: string, fileName?: string): MnemonPackPreview {
    const pack = parseArchive(base64, this.runtimeLimits)
    const sanitizedName = safeName(fileName)
    return {
      ...(sanitizedName === undefined ? {} : { fileName: sanitizedName }),
      archiveBytes: pack.archiveBytes, expandedBytes: pack.expandedBytes, targetRoot: this.root, targetScope: this.config.storageScope,
      manifest: pack.manifest,
      occupied: Object.fromEntries(COMPONENT_ORDER.map(component => [component, occupied(this.root, component)])) as Record<MnemonPackComponent, boolean>,
    }
  }

  async importPack(base64: string, options: { mode: MnemonPackImportMode; components?: MnemonPackComponent[]; revive?: boolean; tombstones?: MnemonTombstoneFile; documentsBase?: Readonly<Record<string, string>>; spacesBase?: Readonly<Record<string, string>> }): Promise<MnemonPackImportResult> {
    const pack = parseArchive(base64, this.runtimeLimits)
    if (options.mode !== 'merge' && options.mode !== 'replace') throw new Error('Pack import mode must be merge or replace')
    const tombstones = options.tombstones === undefined ? undefined : parseTombstones(options.tombstones)
    if (options.components !== undefined && (new Set(options.components).size !== options.components.length || options.components.some(component => !COMPONENT_ORDER.includes(component)))) {
      throw new Error('requested import components are invalid')
    }
    const components = options.components === undefined ? pack.manifest.components : COMPONENT_ORDER.filter(component => options.components!.includes(component))
    if (components.length === 0 || components.some(component => !pack.manifest.components.includes(component))) throw new Error('requested import components are not present in this Pack')
    return this.runner.withExclusive(async () => {
      await new Promise<void>(resolveReady => setImmediate(resolveReady))
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      return withLocks(this.root, components, (): MnemonPackImportResult => {
        let retryAdditionIds: Set<string> | undefined
        for (let attempt = 0; attempt < CONCURRENT_IMPORT_ATTEMPTS; attempt += 1) {
          const staged = stageImport(this.root, pack, components, options.mode, this.runtimeLimits, { ...options, ...(tombstones === undefined ? {} : { tombstones }) })
          try {
            commitStaging(this.root, staged.staging, components, staged.memoryMerge, retryAdditionIds)
            this.afterImport(components)
            return {
              imported: true, mode: options.mode, targetRoot: this.root, components,
              summary: pack.manifest.summary.filter(summary => components.includes(summary.component)),
              ...(staged.report === undefined ? {} : { runtime: staged.report }),
            }
          } catch (error) {
            if (error instanceof ConcurrentSpaceChangeError && attempt + 1 < CONCURRENT_IMPORT_ATTEMPTS) {
              retryAdditionIds ??= new Set(staged.memoryMerge?.additions.map(({ body }) => body.id))
              continue
            }
            throw error
          }
        }
        throw new Error('Memory Space changed concurrently during merge; retry after writes settle')
      })
    })
  }
}
