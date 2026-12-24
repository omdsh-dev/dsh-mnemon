import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Sqlite = typeof import('node:sqlite')
type Database = InstanceType<Sqlite['DatabaseSync']>
type SqlValue = null | number | bigint | string | Uint8Array

const USAGE_TABLES = new Set(['oplog'])
const USAGE_COLUMNS = new Set(['access_count', 'last_accessed_at', 'effective_importance', 'embedding'])
const ROW_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['edges', new Set(['weight', 'metadata', 'created_at'])],
  ['insights', new Set(['updated_at'])],
])
const SCRATCH_PREFIX = '.dsh-space-identity-'
const IDENTITY_MAX_ROWS = 500_000
const MERGE_MAX_ROWS = 2_000_000

export interface MnemonStoreIdentityOptions {
  sqlite?: () => Sqlite | undefined
  maxRows?: number
  maxMergeRows?: number
}

interface InsightState {
  readonly base: string
  readonly forgotten: boolean
}

interface Table {
  columns: string[]
  all: string[]
  rows: Set<string>
  insights?: Map<string, InsightState>
  edgeEndpoints?: Map<string, readonly [string, string]>
}

interface Contents {
  identity: string
  tables: Map<string, Table>
  forgottenIds?: Set<string>
}

function sqlite(): Sqlite | undefined {
  try {
    return process.getBuiltinModule?.('node:sqlite') as Sqlite | undefined
  } catch {
    return undefined
  }
}

function quote(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"'
}

function cell(value: unknown): unknown {
  if (value instanceof Uint8Array) return { blob: Buffer.from(value).toString('base64') }
  if (typeof value === 'bigint') return { integer: String(value) }
  if (typeof value === 'number') return { real: Object.is(value, -0) ? '-0' : String(value) }
  return value
}

function idKey(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return JSON.stringify(cell(value))
}

function isForgotten(value: unknown): boolean {
  return value !== null && value !== undefined && value !== ''
}

function rowDigest(columns: readonly string[], row: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(columns.map(column => cell(row[column])))).digest('base64').slice(0, 22)
}

function insightDigest(base: string, forgotten: boolean): string {
  return createHash('sha256').update(JSON.stringify([base, forgotten])).digest('base64').slice(0, 22)
}

function edgeTouches(endpoints: readonly [string, string] | undefined, ids: ReadonlySet<string> | undefined): boolean {
  return endpoints !== undefined && ids !== undefined && (ids.has(endpoints[0]) || ids.has(endpoints[1]))
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left === right || Buffer.from(left.buffer, left.byteOffset, left.byteLength).equals(right)
}

function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 })
  } catch {}
}

export class MnemonStoreIdentity {
  private scratch: string | undefined
  private readonly known = new WeakMap<Uint8Array, Contents | null>()
  private readonly projections = new WeakMap<Uint8Array, Map<string, Set<string> | null>>()
  private readonly insightProjections = new WeakMap<Uint8Array, Map<string, Map<string, InsightState> | null>>()
  private readonly module: () => Sqlite | undefined
  private readonly maxRows: number
  private remaining: number

  constructor(private readonly parent: string, options: MnemonStoreIdentityOptions = {}) {
    this.module = options.sqlite ?? sqlite
    this.maxRows = options.maxRows ?? IDENTITY_MAX_ROWS
    this.remaining = options.maxMergeRows ?? MERGE_MAX_ROWS
  }

  of(bytes: Uint8Array): string {
    return this.contents(bytes)?.identity ?? 'bytes:' + digest(bytes)
  }

  contains(outer: Uint8Array, inner: Uint8Array): boolean {
    if (sameBytes(outer, inner)) return true
    const whole = this.contents(outer)
    const part = this.contents(inner)
    if (whole === undefined || part === undefined) return false
    for (const [name, table] of part.tables) {
      if (table.insights !== undefined) {
        const present = this.insightsOn(outer, whole, table.columns)
        if (present === undefined) return false
        for (const [key, state] of table.insights) {
          const held = present.get(key)
          if (held === undefined || held.base !== state.base || (state.forgotten && !held.forgotten)) return false
        }
        continue
      }
      const present = this.rowsOn(outer, whole, name, table.columns)
      if (present === undefined) return false
      for (const row of table.rows) {
        if (present.has(row)) continue
        if (edgeTouches(table.edgeEndpoints?.get(row), whole.forgottenIds)) continue
        return false
      }
    }
    return true
  }

  merge(local: Uint8Array, incoming: Uint8Array): Uint8Array | undefined {
    if (sameBytes(local, incoming)) return local
    const mine = this.contents(local)
    const theirs = this.contents(incoming)
    if (mine === undefined || theirs === undefined) return undefined
    const insertInsights = new Set<string>()
    const forgetInsights = new Set<string>()
    const mergedForgotten = new Set<string>(mine.forgottenIds ?? [])
    const theirInsights = theirs.tables.get('insights')
    const mergeForgets = theirInsights?.insights !== undefined
    if (mergeForgets) {
      const localInsights = this.insightsOn(local, mine, theirInsights.columns)
      if (localInsights === undefined) return undefined
      for (const [key, state] of theirInsights.insights!) {
        const held = localInsights.get(key)
        if (held === undefined) {
          insertInsights.add(key)
          if (state.forgotten) mergedForgotten.add(key)
        } else if (held.base !== state.base) {
          return undefined
        } else if (state.forgotten && !held.forgotten) {
          forgetInsights.add(key)
          mergedForgotten.add(key)
        }
      }
    }
    const missing = new Map<string, Set<string>>()
    for (const [name, table] of theirs.tables) {
      if (mergeForgets && name === 'insights') continue
      const present = this.rowsOn(local, mine, name, table.columns)
      if (present === undefined) return undefined
      const rows = new Set([...table.rows].filter(row => !present.has(row) && !edgeTouches(table.edgeEndpoints?.get(row), mergedForgotten)))
      if (rows.size > 0) missing.set(name, rows)
    }
    if (insertInsights.size === 0 && forgetInsights.size === 0 && missing.size === 0) return local
    const module = this.module()
    const directory = this.directory()
    if (module === undefined || directory === undefined) return undefined
    const target = join(directory, randomUUID() + '.db')
    const source = join(directory, randomUUID() + '.db')
    let writer: Database | undefined
    let reader: Database | undefined
    try {
      writeFileSync(target, local, { mode: 0o600 })
      writeFileSync(source, incoming, { mode: 0o600 })
      writer = this.open(module, target, false)
      reader = this.open(module, source, true)
      if (writer === undefined || reader === undefined) return undefined
      writer.exec('BEGIN IMMEDIATE')
      writer.exec('PRAGMA defer_foreign_keys = ON')
      if (insertInsights.size > 0 || forgetInsights.size > 0) {
        const own = mine.tables.get('insights')!
        const written = theirInsights!.all.filter(column => own.all.includes(column))
        const insert = insertInsights.size === 0
          ? undefined
          : writer.prepare(`INSERT INTO "insights" (${written.map(quote).join(', ')}) VALUES (${written.map(() => '?').join(', ')})`)
        const updateUpdatedAt = own.all.includes('updated_at') && theirInsights!.all.includes('updated_at')
        const forget = forgetInsights.size === 0
          ? undefined
          : writer.prepare(updateUpdatedAt
            ? 'UPDATE "insights" SET "deleted_at" = ?, "updated_at" = COALESCE(?, "updated_at") WHERE "id" = ?'
            : 'UPDATE "insights" SET "deleted_at" = ? WHERE "id" = ?')
        const statement = reader.prepare(`SELECT ${written.map(quote).join(', ')} FROM "insights"`)
        statement.setReadBigInts(true)
        const forgottenRawIds: SqlValue[] = []
        for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
          if (!this.spend()) throw new Error('the merge read limit was reached')
          const key = idKey(row.id)
          if (key === undefined) continue
          if (insert !== undefined && insertInsights.has(key)) {
            insert.run(...written.map(column => row[column] as SqlValue))
          } else if (forget !== undefined && forgetInsights.has(key)) {
            const rawId = row.id as SqlValue
            if (updateUpdatedAt) forget.run(row.deleted_at as SqlValue, row.updated_at as SqlValue, rawId)
            else forget.run(row.deleted_at as SqlValue, rawId)
            forgottenRawIds.push(rawId)
          }
        }
        const ownEdges = mine.tables.get('edges')
        if (forgottenRawIds.length > 0 && ownEdges !== undefined && ownEdges.all.includes('source_id') && ownEdges.all.includes('target_id')) {
          const removeEdges = writer.prepare('DELETE FROM "edges" WHERE "source_id" = ? OR "target_id" = ?')
          for (const rawId of forgottenRawIds) removeEdges.run(rawId, rawId)
        }
      }
      for (const [name, rows] of missing) {
        const table = theirs.tables.get(name)!
        const own = mine.tables.get(name)!
        const written = table.all.filter(column => own.all.includes(column))
        const insert = writer.prepare(`INSERT INTO ${quote(name)} (${written.map(quote).join(', ')}) VALUES (${written.map(() => '?').join(', ')})`)
        const statement = reader.prepare(`SELECT ${written.map(quote).join(', ')} FROM ${quote(name)}`)
        statement.setReadBigInts(true)
        for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
          if (!this.spend()) throw new Error('the merge read limit was reached')
          if (!rows.has(rowDigest(table.columns, row))) continue
          insert.run(...written.map(column => row[column] as SqlValue))
        }
      }
      writer.exec('COMMIT')
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      writer.close()
      writer = undefined
      return readFileSync(target)
    } catch {
      return undefined
    } finally {
      for (const database of [writer, reader]) {
        try {
          database?.close()
        } catch {}
      }
      for (const path of [target, source]) for (const suffix of ['', '-wal', '-shm', '-journal']) remove(path + suffix)
    }
  }

  dispose(): void {
    if (this.scratch !== undefined) remove(this.scratch)
    this.scratch = undefined
  }

  private spend(): boolean {
    this.remaining -= 1
    return this.remaining >= 0
  }

  private contents(bytes: Uint8Array): Contents | undefined {
    const known = this.known.get(bytes)
    if (known !== undefined) return known ?? undefined
    const contents = this.read(bytes)
    this.known.set(bytes, contents ?? null)
    return contents
  }

  private insightsOn(bytes: Uint8Array, contents: Contents, columns: readonly string[]): Map<string, InsightState> | undefined {
    const table = contents.tables.get('insights')
    if (table?.insights === undefined || !columns.every(column => table.columns.includes(column))) return undefined
    if (columns.length === table.columns.length) return table.insights
    const key = JSON.stringify(columns)
    const cached = this.insightProjections.get(bytes) ?? new Map<string, Map<string, InsightState> | null>()
    this.insightProjections.set(bytes, cached)
    if (!cached.has(key)) cached.set(key, this.withCopy(bytes, true, database => this.insightStates(database, columns) ?? null) ?? null)
    return cached.get(key) ?? undefined
  }

  private insightStates(database: Database, columns: readonly string[]): Map<string, InsightState> | undefined {
    const rows = new Map<string, InsightState>()
    const selectColumns = [...new Set([...columns, 'id', 'deleted_at'])]
    const statement = database.prepare(`SELECT ${selectColumns.map(quote).join(', ')} FROM "insights"`)
    statement.setReadBigInts(true)
    let budget = this.maxRows
    for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
      budget -= 1
      if (budget < 0 || !this.spend()) return undefined
      const key = idKey(row.id)
      if (key === undefined) return undefined
      rows.set(key, { base: rowDigest(columns, row), forgotten: isForgotten(row.deleted_at) })
    }
    return rows
  }

  private rowsOn(bytes: Uint8Array, contents: Contents, name: string, columns: readonly string[]): Set<string> | undefined {
    const table = contents.tables.get(name)
    if (table === undefined || !columns.every(column => table.columns.includes(column))) return undefined
    if (table.insights === undefined && columns.length === table.columns.length) return table.rows
    const key = JSON.stringify([name, columns])
    const cached = this.projections.get(bytes) ?? new Map<string, Set<string> | null>()
    this.projections.set(bytes, cached)
    if (!cached.has(key)) {
      const skipEdges = name === 'edges' && table.all.includes('source_id') && table.all.includes('target_id') ? contents.forgottenIds : undefined
      cached.set(key, this.withCopy(bytes, true, database => this.digests(database, name, columns, skipEdges) ?? null) ?? null)
    }
    return cached.get(key) ?? undefined
  }

  private digests(database: Database, name: string, columns: readonly string[], forgottenIds?: ReadonlySet<string>): Set<string> | undefined {
    const rows = new Set<string>()
    if (columns.length === 0) return rows
    const filterEdges = forgottenIds !== undefined && forgottenIds.size > 0
    const selectColumns = filterEdges ? [...new Set([...columns, 'source_id', 'target_id'])] : columns
    const statement = database.prepare(`SELECT ${selectColumns.map(quote).join(', ')} FROM ${quote(name)}`)
    statement.setReadBigInts(true)
    let budget = this.maxRows
    for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
      budget -= 1
      if (budget < 0 || !this.spend()) return undefined
      if (filterEdges) {
        const source = idKey(row.source_id)
        const target = idKey(row.target_id)
        if (source !== undefined && target !== undefined && (forgottenIds.has(source) || forgottenIds.has(target))) continue
      }
      rows.add(rowDigest(columns, row))
    }
    return rows
  }

  private directory(): string | undefined {
    try {
      if (this.scratch === undefined) {
        for (const name of readdirSync(this.parent)) if (name.startsWith(SCRATCH_PREFIX)) remove(join(this.parent, name))
      }
      if (this.scratch === undefined || !existsSync(this.scratch)) this.scratch = mkdtempSync(join(this.parent, SCRATCH_PREFIX))
    } catch {
      return undefined
    }
    return this.scratch
  }

  private open(module: Sqlite, path: string, readOnly: boolean): Database | undefined {
    if (!existsSync(path)) return undefined
    const database = new module.DatabaseSync(path, { readOnly })
    database.exec('PRAGMA trusted_schema = OFF')
    const pages = database.prepare('PRAGMA page_count').get() as { page_count?: number | bigint } | undefined
    if (Number(pages?.page_count ?? 0) <= 0) {
      database.close()
      return undefined
    }
    return database
  }

  private withCopy<T>(bytes: Uint8Array, readOnly: boolean, use: (database: Database) => T | undefined): T | undefined {
    const module = this.module()
    if (module === undefined) return undefined
    const directory = this.directory()
    if (directory === undefined) return undefined
    const path = join(directory, randomUUID() + '.db')
    let database: Database | undefined
    try {
      writeFileSync(path, bytes, { mode: 0o600 })
      database = this.open(module, path, readOnly)
      return database === undefined ? undefined : use(database)
    } catch {
      return undefined
    } finally {
      try {
        database?.close()
      } catch {}
      for (const suffix of ['', '-wal', '-shm', '-journal']) remove(path + suffix)
    }
  }

  private read(bytes: Uint8Array): Contents | undefined {
    return this.withCopy(bytes, true, database => {
      const listed = database.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main'").all() as Array<{ name: string; type: string }>
      if (listed.some(entry => entry.type !== 'table' && entry.type !== 'view')) return undefined
      const names = listed.filter(entry => entry.type === 'table' && !entry.name.startsWith('sqlite_') && !USAGE_TABLES.has(entry.name))
        .map(entry => entry.name).sort()
      const readOrder = names.includes('insights') ? ['insights', ...names.filter(name => name !== 'insights')] : names
      const tables = new Map<string, Table>()
      const rawDigests = new Map<string, { hashColumns: string[]; sorted: string[] }>()
      let forgottenIds: Set<string> | undefined
      let budget = this.maxRows
      for (const name of readOrder) {
        const info = database.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string; pk: number }>
        const all = info.map(column => column.name)
        const primaryKeys = info.filter(column => Number(column.pk) > 0).map(column => column.name)
        const trackForgets = name === 'insights' && primaryKeys.length === 1 && primaryKeys[0] === 'id' && all.includes('deleted_at')
        if (trackForgets) {
          const columns = all.filter(column => !USAGE_COLUMNS.has(column) && ROW_VALUES.get(name)?.has(column) !== true && column !== 'deleted_at').sort()
          const queryColumns = [...columns, 'deleted_at']
          const rows: string[] = []
          const insights = new Map<string, InsightState>()
          forgottenIds = new Set<string>()
          const statement = database.prepare(`SELECT ${queryColumns.map(quote).join(', ')} FROM "insights"`)
          statement.setReadBigInts(true)
          for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
            budget -= 1
            if (budget < 0 || !this.spend()) return undefined
            const key = idKey(row.id)
            if (key === undefined) return undefined
            const base = rowDigest(columns, row)
            const forgotten = isForgotten(row.deleted_at)
            if (forgotten) forgottenIds.add(key)
            insights.set(key, { base, forgotten })
            rows.push(insightDigest(base, forgotten))
          }
          rows.sort()
          rawDigests.set(name, { hashColumns: [...columns, 'deleted_at'].sort(), sorted: rows })
          tables.set(name, { columns, all, rows: new Set(rows), insights })
          continue
        }
        const columns = all.filter(column => !USAGE_COLUMNS.has(column) && ROW_VALUES.get(name)?.has(column) !== true).sort()
        const trackEdges = name === 'edges' && all.includes('source_id') && all.includes('target_id')
        const rows: string[] = []
        const edgeEndpoints = trackEdges ? new Map<string, readonly [string, string]>() : undefined
        if (columns.length > 0) {
          const selectColumns = trackEdges ? [...new Set([...columns, 'source_id', 'target_id'])] : columns
          const statement = database.prepare(`SELECT ${selectColumns.map(quote).join(', ')} FROM ${quote(name)}`)
          statement.setReadBigInts(true)
          for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
            budget -= 1
            if (budget < 0 || !this.spend()) return undefined
            if (trackEdges) {
              const source = idKey(row.source_id)
              const target = idKey(row.target_id)
              if (source !== undefined && target !== undefined) {
                if (forgottenIds !== undefined && (forgottenIds.has(source) || forgottenIds.has(target))) continue
                const digest = rowDigest(columns, row)
                rows.push(digest)
                edgeEndpoints!.set(digest, [source, target])
                continue
              }
            }
            rows.push(rowDigest(columns, row))
          }
        }
        rows.sort()
        rawDigests.set(name, { hashColumns: columns, sorted: rows })
        tables.set(name, { columns, all, rows: new Set(rows), ...(edgeEndpoints === undefined ? {} : { edgeEndpoints }) })
      }
      const hash = createHash('sha256')
      for (const name of names) {
        const entry = rawDigests.get(name)!
        hash.update(JSON.stringify(['table', name, entry.hashColumns, entry.sorted.length]))
        for (const row of entry.sorted) hash.update(row)
      }
      return { identity: 'content:' + hash.digest('hex'), tables, ...(forgottenIds === undefined ? {} : { forgottenIds }) }
    })
  }
}
