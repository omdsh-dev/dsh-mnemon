import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../src/host/config.ts'
import { MnemonPackManager } from '../src/host/pack.ts'
import { createStorageRoot } from '../src/host/storage-root.ts'
import { sqlite as nodeSqlite, writeSpace, type SpaceInsight } from '../plugins/dsh-mnemon-source-memory-spaces/tests/memory-space-db.ts'

type RenameHook = (
  from: string,
  to: string,
  realRename: (oldPath: import('node:fs').PathLike, newPath: import('node:fs').PathLike) => void,
) => void

const renameControl = vi.hoisted(() => ({ hook: undefined as RenameHook | undefined }))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const renameSync: typeof actual.renameSync = (oldPath, newPath) => {
    const hook = renameControl.hook
    if (hook === undefined) return actual.renameSync(oldPath, newPath)
    hook(String(oldPath), String(newPath), actual.renameSync)
  }
  return { ...actual, default: { ...actual, renameSync }, renameSync }
})

const directories: string[] = []
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
const now = () => new Date('2026-12-24T10:00:00.000Z')

function temporary(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `dsh-mnemon-${label}-`))
  directories.push(directory)
  return directory
}

function packRoot(label: string, bodies: Array<{ id: string; name: string; description?: string; active?: boolean; insights: SpaceInsight[] }>, activeStore?: string) {
  const root = temporary(label)
  const data = join(root, 'data')
  mkdirSync(data, { recursive: true })
  const at = now().toISOString()
  for (const body of bodies) {
    mkdirSync(join(data, body.id), { recursive: true })
    writeSpace(join(data, body.id, 'mnemon.db'), { insights: body.insights })
  }
  writeFileSync(join(data, '.dsh-memory-bodies.json'), `${JSON.stringify({
    version: 1,
    bodies: bodies.map(body => ({
      id: body.id,
      name: body.name,
      description: body.description ?? '',
      active: body.active ?? true,
      createdAt: at,
      updatedAt: at,
    })),
  }, null, 2)}\n`)
  if (activeStore !== undefined) writeFileSync(join(root, 'active'), `${activeStore}\n`)
  const config = resolveConfig({ storageScope: 'custom', dataDir: root, cliPath: '/fake/mnemon' })
  const storage = createStorageRoot(config)
  return { root, manager: new MnemonPackManager(storage, config, undefined, now) }
}

function externalInsert(dbPath: string, id: string, content: string): 'saved' | 'busy' {
  return execFileSync(process.execPath, ['--no-warnings', '-e', `
    const sqlite = process.getBuiltinModule('node:sqlite')
    const db = new sqlite.DatabaseSync(process.argv[1])
    try {
      db.exec('PRAGMA busy_timeout = 100')
      const at = '2026-12-24T10:05:00Z'
      db.prepare(\`INSERT INTO insights (id, content, category, importance, tags, entities, source, access_count, stored_at, created_at, updated_at, deleted_at, last_accessed_at, embedding, effective_importance)
        VALUES (?, ?, 'fact', 3, '[]', '[]', 'user', 0, ?, ?, ?, NULL, NULL, NULL, 0.6)\`).run(process.argv[2], process.argv[3], at, at, at)
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      console.log('saved')
    } catch (error) {
      if (error && (error.errcode === 5 || /database is locked/i.test(String(error.message)))) {
        console.log('busy')
      } else {
        throw error
      }
    } finally {
      db.close()
    }
  `, dbPath, id, content], { encoding: 'utf8', timeout: 5000 }).trim() as 'saved' | 'busy'
}

function insightIds(dbPath: string): string[] {
  const db = new nodeSqlite!.DatabaseSync(dbPath, { readOnly: true })
  try {
    return (db.prepare('SELECT id FROM insights WHERE deleted_at IS NULL ORDER BY id').all() as Array<{ id: string }>).map(row => row.id)
  } finally {
    db.close()
  }
}

function registryBodies(root: string): Array<{ id: string; name: string; description: string; active: boolean }> {
  return (JSON.parse(readFileSync(join(root, 'data', '.dsh-memory-bodies.json'), 'utf8')) as {
    bodies: Array<{ id: string; name: string; description: string; active: boolean }>
  }).bodies
}

function eio(label: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`Synthetic EIO during ${label}`), { code: 'EIO' })
}

afterEach(() => {
  renameControl.hook = undefined
  Object.defineProperty(process, 'platform', platformDescriptor)
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe.skipIf(nodeSqlite === undefined)('Mnemon Pack merge addition rollback safety (#889)', () => {
  it.each(['registry', 'active'] as const)('never discards an acknowledged CLI write when %s rename fails with EIO', async arm => {
    const source = packRoot('pack-889-src-' + arm, [
      { id: 'incoming', name: 'Incoming', description: 'Remote space', insights: [{ id: 'source-fact', content: 'From source pack' }] },
    ], 'incoming')
    const target = packRoot('pack-889-dst-' + arm, [
      { id: 'existing', name: 'Existing', description: 'Local space', insights: [{ id: 'existing-fact', content: 'Local fact' }] },
    ], arm === 'active' ? 'missing-store' : 'existing')
    const archive = await source.manager.exportPack('memory-spaces')
    const incomingDir = join(target.root, 'data', 'incoming')
    const incomingDb = join(incomingDir, 'mnemon.db')
    const registryPath = join(target.root, 'data', '.dsh-memory-bodies.json')
    const activePath = join(target.root, 'active')
    const registryBefore = readFileSync(registryPath, 'utf8')
    const activeBefore = readFileSync(activePath, 'utf8')

    let postRenameReceipt: 'saved' | 'busy' | undefined
    renameControl.hook = (from, to, realRename) => {
      if (arm === 'registry' && to === registryPath) throw eio('registry rename')
      if (arm === 'active' && to === activePath) throw eio('active-store rename')
      realRename(from, to)
      if (to === incomingDir) {
        postRenameReceipt = externalInsert(incomingDb, 'cli-post-rename', 'Acknowledged post-rename write')
      }
    }

    await expect(target.manager.importPack(archive.base64, { mode: 'merge' })).rejects.toThrow(/Synthetic EIO/u)

    if (postRenameReceipt === 'saved') {
      expect(existsSync(incomingDb)).toBe(true)
      expect(insightIds(incomingDb)).toContain('cli-post-rename')
    } else {
      expect(existsSync(incomingDir)).toBe(false)
      expect(readFileSync(registryPath, 'utf8')).toBe(registryBefore)
      expect(readFileSync(activePath, 'utf8')).toBe(activeBefore)
    }
    expect(insightIds(join(target.root, 'data', 'existing', 'mnemon.db'))).toEqual(['existing-fact'])
    expect(readdirSync(target.root).some(name => name.startsWith('.dsh-pack-stage-') || name.startsWith('.dsh-pack-backup-'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('holds an exclusive SQLite lock on newly published additions through commit and releases cleanly', async () => {
    const source = packRoot('pack-889-lock-src', [
      { id: 'incoming', name: 'Incoming', insights: [{ id: 'source-fact', content: 'From source' }] },
    ], 'incoming')
    const target = packRoot('pack-889-lock-dst', [
      { id: 'existing', name: 'Existing', insights: [{ id: 'existing-fact', content: 'Local' }] },
    ], 'existing')
    const archive = await source.manager.exportPack('memory-spaces')
    const incomingDir = join(target.root, 'data', 'incoming')
    const incomingDb = join(incomingDir, 'mnemon.db')

    let duringCommitReceipt: 'saved' | 'busy' | undefined
    renameControl.hook = (from, to, realRename) => {
      realRename(from, to)
      if (to === incomingDir) {
        duringCommitReceipt = externalInsert(incomingDb, 'cli-during-commit', 'Blocked while commit holds lock')
      }
    }

    await target.manager.importPack(archive.base64, { mode: 'merge' })

    expect(duringCommitReceipt).toBe('busy')
    await expect(target.manager.exportPack('memory-spaces')).resolves.toMatchObject({ bytes: expect.any(Number) })
    expect(externalInsert(incomingDb, 'cli-after-commit', 'Allowed once commit finishes')).toBe('saved')
    expect(readdirSync(incomingDir)).toEqual(['mnemon.db'])
    expect(insightIds(incomingDb)).toEqual(['cli-after-commit', 'source-fact'])
  })

  it.skipIf(process.platform === 'win32')('blocks concurrent writes and cleanly rolls back earlier additions when a later addition fails on POSIX', async () => {
    const source = packRoot('pack-889-multi-posix-src', [
      { id: 'incoming-a', name: 'Incoming A', insights: [{ id: 'a-seed', content: 'Alpha' }] },
      { id: 'incoming-b', name: 'Incoming B', insights: [{ id: 'b-seed', content: 'Beta' }] },
    ], 'incoming-a')
    const target = packRoot('pack-889-multi-posix-dst', [
      { id: 'existing', name: 'Existing', insights: [{ id: 'existing-fact', content: 'Local' }] },
    ], 'missing-store')
    const archive = await source.manager.exportPack('memory-spaces')
    const dirA = join(target.root, 'data', 'incoming-a')
    const dirB = join(target.root, 'data', 'incoming-b')
    const registryPath = join(target.root, 'data', '.dsh-memory-bodies.json')
    const activePath = join(target.root, 'active')
    const registryBefore = readFileSync(registryPath, 'utf8')
    const activeBefore = readFileSync(activePath, 'utf8')

    let receiptA: 'saved' | 'busy' | undefined
    renameControl.hook = (from, to, realRename) => {
      if (to === dirB) throw eio('second addition rename')
      realRename(from, to)
      if (to === dirA) {
        receiptA = externalInsert(join(dirA, 'mnemon.db'), 'cli-blocked-a', 'Blocked before failure')
      }
    }

    await expect(target.manager.importPack(archive.base64, { mode: 'merge' })).rejects.toThrow(/second addition rename/u)

    expect(receiptA).toBe('busy')
    expect(existsSync(dirA)).toBe(false)
    expect(existsSync(dirB)).toBe(false)
    expect(readFileSync(registryPath, 'utf8')).toBe(registryBefore)
    expect(readFileSync(activePath, 'utf8')).toBe(activeBefore)
    expect(insightIds(join(target.root, 'data', 'existing', 'mnemon.db'))).toEqual(['existing-fact'])
    expect(readdirSync(target.root).some(name => name.startsWith('.dsh-pack-stage-') || name.startsWith('.dsh-pack-backup-'))).toBe(false)
  })

  it('retains unlocked published additions with acknowledged writes on later failure, reconciles registry and active store, and converges on retry', async () => {
    const source = packRoot('pack-889-retain-src', [
      { id: 'existing', name: 'Existing', active: false, insights: [{ id: 'existing-fact', content: 'Local' }, { id: 'remote-existing', content: 'Merged existing' }] },
      { id: 'incoming-a', name: 'Incoming Alpha', description: 'Alpha notes', active: false, insights: [{ id: 'a-seed', content: 'Alpha' }] },
      { id: 'incoming-b', name: 'Incoming Beta', description: 'Beta notes', active: true, insights: [{ id: 'b-seed', content: 'Beta' }] },
    ], 'incoming-b')
    const target = packRoot('pack-889-retain-dst', [
      { id: 'existing', name: 'Existing', active: false, insights: [{ id: 'existing-fact', content: 'Local' }] },
    ], 'missing-store')
    const archive = await source.manager.exportPack('memory-spaces')
    const dirA = join(target.root, 'data', 'incoming-a')
    const dbA = join(dirA, 'mnemon.db')
    const dirB = join(target.root, 'data', 'incoming-b')

    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' })
    let receiptA: 'saved' | 'busy' | undefined
    renameControl.hook = (from, to, realRename) => {
      if (to === dirB) throw eio('second addition rename')
      realRename(from, to)
      if (to === dirA) {
        receiptA = externalInsert(dbA, 'cli-alpha-ack', 'Acknowledged write during unlocked addition')
      }
    }

    await expect(target.manager.importPack(archive.base64, { mode: 'merge' })).rejects.toThrow(/incoming-a.*retained/iu)

    expect(receiptA).toBe('saved')
    expect(existsSync(dbA)).toBe(true)
    expect(insightIds(dbA)).toEqual(['a-seed', 'cli-alpha-ack'])
    expect(existsSync(dirB)).toBe(false)
    expect(insightIds(join(target.root, 'data', 'existing', 'mnemon.db'))).toEqual(['existing-fact'])
    expect(registryBodies(target.root).map(body => ({ id: body.id, name: body.name, description: body.description }))).toEqual([
      { id: 'existing', name: 'Existing', description: '' },
      { id: 'incoming-a', name: 'Incoming Alpha', description: 'Alpha notes' },
    ])
    expect(readFileSync(join(target.root, 'active'), 'utf8').trim()).not.toBe('incoming-b')

    renameControl.hook = undefined
    await target.manager.importPack(archive.base64, { mode: 'merge' })

    expect(insightIds(dbA)).toEqual(['a-seed', 'cli-alpha-ack'])
    expect(insightIds(join(dirB, 'mnemon.db'))).toEqual(['b-seed'])
    expect(insightIds(join(target.root, 'data', 'existing', 'mnemon.db'))).toEqual(['existing-fact', 'remote-existing'])
    expect(registryBodies(target.root).map(body => body.id).sort()).toEqual(['existing', 'incoming-a', 'incoming-b'])
  })

  it('retains unlocked published additions even when rollback registry reconstruction fails and converges on retry', async () => {
    const source = packRoot('pack-889-double-fault-src', [
      { id: 'incoming-a', name: 'Incoming Alpha', description: 'Alpha notes', insights: [{ id: 'a-seed', content: 'Alpha' }] },
      { id: 'incoming-b', name: 'Incoming Beta', description: 'Beta notes', insights: [{ id: 'b-seed', content: 'Beta' }] },
    ], 'incoming-a')
    const target = packRoot('pack-889-double-fault-dst', [
      { id: 'existing', name: 'Existing', insights: [{ id: 'existing-fact', content: 'Local' }] },
    ], 'existing')
    const archive = await source.manager.exportPack('memory-spaces')
    const dirA = join(target.root, 'data', 'incoming-a')
    const dbA = join(dirA, 'mnemon.db')
    const dirB = join(target.root, 'data', 'incoming-b')
    const registryPath = join(target.root, 'data', '.dsh-memory-bodies.json')

    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' })
    let additionFailed = false
    renameControl.hook = (from, to, realRename) => {
      if (to === dirB) {
        additionFailed = true
        throw eio('second addition rename')
      }
      if (additionFailed && to === registryPath) throw eio('rollback registry rename')
      realRename(from, to)
      if (to === dirA) {
        expect(externalInsert(dbA, 'cli-double-fault', 'Must survive double fault')).toBe('saved')
      }
    }

    await expect(target.manager.importPack(archive.base64, { mode: 'merge' })).rejects.toThrow(/registry update also failed/iu)

    expect(existsSync(dbA)).toBe(true)
    expect(insightIds(dbA)).toEqual(['a-seed', 'cli-double-fault'])
    expect(existsSync(dirB)).toBe(false)

    renameControl.hook = undefined
    await target.manager.importPack(archive.base64, { mode: 'merge' })

    expect(insightIds(dbA)).toEqual(['a-seed', 'cli-double-fault'])
    expect(insightIds(join(dirB, 'mnemon.db'))).toEqual(['b-seed'])
    expect(registryBodies(target.root).find(body => body.id === 'incoming-a')).toMatchObject({
      name: 'Incoming Alpha',
      description: 'Alpha notes',
    })
  })

  it.each([false, true])('keeps a pre-existing unregistered CLI store inactive when merging a same-ID space (already covered: %s)', async covered => {
    const remote = { id: 'remote-fact', content: 'Imported fact' }
    const source = packRoot('pack-889-unregistered-src', [
      { id: 'local', name: 'Remote Space', active: true, insights: [remote] },
    ])
    const target = packRoot('pack-889-unregistered-dst', [
      { id: 'existing', name: 'Existing', insights: [{ id: 'existing-fact', content: 'Local fact' }] },
    ], 'existing')
    const localDir = join(target.root, 'data', 'local')
    mkdirSync(localDir)
    const db = join(localDir, 'mnemon.db')
    writeSpace(db, { insights: [{ id: 'cli-fact', content: 'Local CLI fact' }, ...(covered ? [remote] : [])] })
    const archive = await source.manager.exportPack('memory-spaces')

    await target.manager.importPack(archive.base64, { mode: 'merge' })

    expect(insightIds(db)).toEqual(['cli-fact', 'remote-fact'])
    expect(registryBodies(target.root).find(body => body.id === 'local')).toMatchObject({ name: 'local', active: false })
    expect(readFileSync(join(target.root, 'active'), 'utf8').trim()).toBe('existing')
  })

  it('preserves a concurrently created store before publication rename and merges its insights with Pack metadata on retry', async () => {
    const source = packRoot('pack-889-race-create-src', [
      { id: 'incoming', name: 'Incoming Space', description: 'Synced notes', active: true, insights: [{ id: 'source-fact', content: 'From source' }] },
    ], 'incoming')
    const target = packRoot('pack-889-race-create-dst', [
      { id: 'existing', name: 'Existing', insights: [{ id: 'existing-fact', content: 'Local' }] },
    ], 'existing')
    const archive = await source.manager.exportPack('memory-spaces')
    const incomingDir = join(target.root, 'data', 'incoming')
    const incomingDb = join(incomingDir, 'mnemon.db')
    const registryPath = join(target.root, 'data', '.dsh-memory-bodies.json')

    let raced = false
    renameControl.hook = (from, to, realRename) => {
      realRename(from, to)
      if (!raced && to === registryPath) {
        raced = true
        mkdirSync(incomingDir, { recursive: true })
        writeSpace(incomingDb, { insights: [{ id: 'cli-raced-create', content: 'Created by CLI before rename' }] })
      }
    }

    await target.manager.importPack(archive.base64, { mode: 'merge' })

    expect(raced).toBe(true)
    expect(insightIds(incomingDb)).toEqual(['cli-raced-create', 'source-fact'])
    expect(registryBodies(target.root).find(body => body.id === 'incoming')).toMatchObject({
      name: 'Incoming Space',
      description: 'Synced notes',
      active: true,
    })
  })
})
