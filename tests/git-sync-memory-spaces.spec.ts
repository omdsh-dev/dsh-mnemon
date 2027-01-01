import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemorySpaceIdentity } from 'dsh-mnemon-source-memory-spaces/space-identity'
import { writeSpace } from '../plugins/dsh-mnemon-source-memory-spaces/tests/memory-space-db.ts'
import { available, createGitSyncHarness, nodeSqlite } from './helpers/git-sync-harness.ts'

const { git, machine, seedSpace, repository, cleanup } = createGitSyncHarness()
afterEach(cleanup)

describe.skipIf(!available)('Mnemon Git sync (Memory Spaces)', { timeout: 90_000 }, () => {
  it.skipIf(nodeSqlite === undefined)('propagates a forgotten Memory Space insight and keeps merging later additions (#881)', async () => {
    const origin = await repository('sync-space-forget-remote')
    const machineA = await machine('sync-space-forget-a', origin)
    const machineB = await machine('sync-space-forget-b', origin)
    const demoDir = (root: string) => join(root, 'data', 'demo')
    const demoDb = (root: string) => join(demoDir(root), 'mnemon.db')
    const at = '2026-10-05T08:37:12.218Z'
    mkdirSync(demoDir(machineA.root), { recursive: true })
    writeSpace(demoDb(machineA.root), {
      insights: [
        { id: 'i-port', content: 'port 8080' },
        { id: 'i-cache', content: 'cache ten minutes' },
      ],
      edges: [['i-port', 'i-cache'], ['i-cache', 'i-port']],
    })
    writeFileSync(join(machineA.root, 'data', '.dsh-memory-bodies.json'), JSON.stringify({
      version: 1,
      bodies: [{ id: 'demo', name: 'demo', description: '', active: true, createdAt: at, updatedAt: at }],
    }, null, 2) + '\n')

    await machineA.sync.push({ message: 'Initial demo space' })
    await machineB.sync.push({ message: 'Sync B initial' })

    const mutateDb = (root: string, fn: (db: InstanceType<NonNullable<typeof nodeSqlite>['DatabaseSync']>) => void) => {
      const db = new nodeSqlite!.DatabaseSync(demoDb(root))
      try {
        fn(db)
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {
        db.close()
      }
    }
    const insertFact = (root: string, id: string, content: string, linkTo?: string) => mutateDb(root, db => {
      db.prepare(`INSERT INTO insights (id, content, category, importance, tags, entities, source, access_count, stored_at, created_at, updated_at, deleted_at, last_accessed_at, embedding, effective_importance)
        VALUES (?, ?, 'fact', 3, '[]', '[]', 'user', 0, ?, ?, ?, NULL, NULL, NULL, 0.6)`).run(id, content, at, at, at)
      if (linkTo !== undefined) db.prepare("INSERT INTO edges VALUES (?, ?, 'temporal', 1.0, '{}', ?)").run(linkTo, id, at)
    })

    insertFact(machineB.root, 'i-control', 'control fact', 'i-cache')
    await machineB.sync.push({ message: 'Control fact on B' })
    await machineA.sync.push({ message: 'Control fact reaches A' })

    mutateDb(machineA.root, db => {
      db.prepare("UPDATE insights SET deleted_at = '2026-10-06T00:00:00Z', updated_at = '2026-10-06T00:00:00Z' WHERE id = 'i-port'").run()
      db.prepare("DELETE FROM edges WHERE source_id = 'i-port' OR target_id = 'i-port'").run()
    })
    await machineA.sync.push({ message: 'Forget port 8080 on A' })
    await machineB.sync.push({ message: 'Sync forget to B' })

    insertFact(machineB.root, 'i-from-b', 'new fact from B', 'i-control')
    insertFact(machineA.root, 'i-from-a', 'new fact from A', 'i-control')
    await machineA.sync.push({ message: 'Round 1 A' })
    await machineB.sync.push({ message: 'Round 1 B' })
    await machineA.sync.push({ message: 'Round 2 A' })

    for (const host of [machineA, machineB]) {
      const bodies = (JSON.parse(readFileSync(join(host.root, 'data', '.dsh-memory-bodies.json'), 'utf8')) as { bodies: Array<{ id: string; active: boolean }> }).bodies
      expect(bodies.map(body => ({ id: body.id, active: body.active }))).toEqual([{ id: 'demo', active: true }])
      const db = new nodeSqlite!.DatabaseSync(demoDb(host.root), { readOnly: true })
      try {
        expect(db.prepare('SELECT content FROM insights WHERE deleted_at IS NULL ORDER BY content').all()).toEqual([
          { content: 'cache ten minutes' },
          { content: 'control fact' },
          { content: 'new fact from A' },
          { content: 'new fact from B' },
        ])
        expect(db.prepare('SELECT id FROM insights WHERE deleted_at IS NOT NULL ORDER BY id').all()).toEqual([{ id: 'i-port' }])
        expect(db.prepare("SELECT source_id, target_id FROM edges WHERE source_id = 'i-port' OR target_id = 'i-port'").all()).toEqual([])
      } finally {
        db.close()
      }
    }
  })

  describe.skipIf(nodeSqlite === undefined)('deleted Memory Spaces (#905)', () => {
    const at = '2026-10-05T08:37:12.218Z'
    const registryOf = (root: string) => join(root, 'data', '.dsh-memory-bodies.json')
    const databaseOf = (root: string, id: string) => join(root, 'data', id, 'mnemon.db')
    const spacesOf = (root: string) => readdirSync(join(root, 'data'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    const registeredOf = (root: string) => (JSON.parse(readFileSync(registryOf(root), 'utf8')) as { bodies: Array<{ id: string }> }).bodies.map(body => body.id).sort()
    const publishedOf = async (origin: string) => (await git(['ls-tree', '-r', '--name-only', 'mnemon-sync'], origin)).split('\n')
      .flatMap(path => /payload\/data\/([^/]+)\/mnemon\.db$/u.exec(path)?.[1] ?? []).sort()
    const seed = (root: string, spaces: Record<string, string>) => {
      for (const id of Object.keys(spaces)) {
        mkdirSync(join(root, 'data', id), { recursive: true })
        writeSpace(databaseOf(root, id), { insights: [{ id: 'i-' + id, content: 'Fact in ' + id }] })
      }
      writeFileSync(registryOf(root), JSON.stringify({ version: 1, bodies: Object.entries(spaces).map(([id, name]) => ({ id, name, description: '', active: true, createdAt: at, updatedAt: at })) }) + '\n')
    }
    const remove = (root: string, id: string) => {
      rmSync(join(root, 'data', id), { recursive: true })
      const { bodies } = JSON.parse(readFileSync(registryOf(root), 'utf8')) as { bodies: Array<{ id: string }> }
      writeFileSync(registryOf(root), JSON.stringify({ version: 1, bodies: bodies.filter(body => body.id !== id) }) + '\n')
    }
    const change = (root: string, id: string, sql: string) => {
      const database = new nodeSqlite!.DatabaseSync(databaseOf(root, id))
      try {
        database.exec(sql)
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {
        database.close()
      }
    }
    const pair = async (label: string) => {
      const origin = await repository(label + '-remote')
      const machineA = await machine(label + '-a', origin)
      const machineB = await machine(label + '-b', origin)
      seed(machineA.root, { keep: 'Keep', gone: 'Gone' })
      await machineA.sync.push()
      await machineB.sync.push()
      expect(spacesOf(machineB.root)).toEqual(['gone', 'keep'])
      return { origin, machineA, machineB }
    }

    it('stay deleted on this machine and leave the branch', async () => {
      const { origin, machineA } = await pair('sync-space-deleted')
      remove(machineA.root, 'gone')
      await machineA.sync.pull()
      expect(spacesOf(machineA.root)).toEqual(['keep'])
      await expect(machineA.sync.push()).resolves.toMatchObject({ pushed: true })
      await expect(machineA.sync.push()).resolves.toMatchObject({ committed: false })
      expect(spacesOf(machineA.root)).toEqual(['keep'])
      expect(await publishedOf(origin)).toEqual(['keep'])
    })

    it('are deleted on a machine that only read them since the last sync', async () => {
      const { origin, machineA, machineB } = await pair('sync-space-deleted-read')
      writeFileSync(join(machineB.root, 'active'), 'gone\n')
      change(machineB.root, 'gone', 'UPDATE insights SET access_count = access_count + 1')
      remove(machineA.root, 'gone')
      await machineA.sync.push()
      await machineB.sync.push()
      expect(spacesOf(machineB.root)).toEqual(['keep'])
      expect(registeredOf(machineB.root)).toEqual(['keep'])
      expect(readFileSync(join(machineB.root, 'active'), 'utf8').trim()).toBe('keep')
      await machineA.sync.push()
      expect(spacesOf(machineA.root)).toEqual(['keep'])
      expect(await publishedOf(origin)).toEqual(['keep'])
    })

    it.each(['before', 'after'] as const)('come back when another machine changed them %s the deletion was published', async order => {
      const { machineA, machineB } = await pair('sync-space-deleted-changed-' + order)
      change(machineB.root, 'gone', `INSERT INTO insights (id, content, category, importance, tags, entities, source, access_count, stored_at, created_at, updated_at, effective_importance)
        VALUES ('i-new', 'Added on B', 'fact', 3, '[]', '[]', 'user', 0, '${at}', '${at}', '${at}', 0.6)`)
      remove(machineA.root, 'gone')
      const hosts = order === 'before' ? [machineB, machineA] : [machineA, machineB, machineA]
      for (const host of hosts) await host.sync.push()
      for (const host of [machineA, machineB]) {
        expect(spacesOf(host.root)).toEqual(['gone', 'keep'])
        const database = new nodeSqlite!.DatabaseSync(databaseOf(host.root, 'gone'), { readOnly: true })
        try {
          expect(database.prepare('SELECT content FROM insights ORDER BY id').all()).toEqual([{ content: 'Fact in gone' }, { content: 'Added on B' }])
        } finally {
          database.close()
        }
      }
    })

    it.each(['renamed', 'described'] as const)('stay on a machine that %s them', async edit => {
      const { machineA, machineB } = await pair('sync-space-deleted-' + edit)
      const registry = JSON.parse(readFileSync(registryOf(machineB.root), 'utf8')) as { bodies: Array<{ id: string; name: string; description: string }> }
      Object.assign(registry.bodies.find(body => body.id === 'gone')!, edit === 'renamed' ? { name: 'Important' } : { description: 'Important' })
      writeFileSync(registryOf(machineB.root), JSON.stringify(registry) + '\n')
      remove(machineA.root, 'gone')
      await machineA.sync.push()
      await machineB.sync.push()
      expect(spacesOf(machineB.root)).toEqual(['gone', 'keep'])
    })

    it('preserve files that were never part of the synced database', async () => {
      const { machineA, machineB } = await pair('sync-space-local-backup')
      const backup = databaseOf(machineB.root, 'gone') + '.bak'
      writeFileSync(backup, 'local backup')
      remove(machineA.root, 'gone')
      await machineA.sync.push()
      await machineB.sync.pull()
      expect(readFileSync(backup, 'utf8')).toBe('local backup')
      expect(registeredOf(machineB.root)).toContain('gone')
    })

    it('keep a space renamed between planning and applying the removal', async () => {
      const { machineA, machineB } = await pair('sync-space-concurrent-rename')
      remove(machineA.root, 'gone')
      await machineA.sync.push()
      const path = registryOf(machineB.root)
      const dispose = MemorySpaceIdentity.prototype.dispose
      const probe = vi.spyOn(MemorySpaceIdentity.prototype, 'dispose').mockImplementationOnce(function (this: MemorySpaceIdentity) {
        dispose.call(this)
        writeFileSync(path, readFileSync(path, 'utf8').replace('"Gone"', '"Renamed"'))
      })
      try {
        await machineB.sync.pull({ components: ['memory-spaces'] })
      } finally { probe.mockRestore() }
      expect(readFileSync(path, 'utf8')).toContain('"Renamed"')
      expect(spacesOf(machineB.root)).toContain('gone')
    })

    it('are not inferred from lost or replaced data', async () => {
      const { origin, machineA, machineB } = await pair('sync-space-lost')
      const backup = await machineA.packs.exportPack('full')
      rmSync(join(machineA.root, 'data', 'gone'), { recursive: true })
      await machineA.sync.push()
      expect(spacesOf(machineA.root)).toEqual(['gone', 'keep'])

      rmSync(join(machineA.root, 'data'), { recursive: true })
      seed(machineA.root, { default: 'default' })
      await machineA.sync.push()
      expect(spacesOf(machineA.root)).toEqual(['default', 'gone', 'keep'])

      seed(machineB.root, { fresh: 'Fresh' })
      await machineB.sync.push()
      await machineA.sync.push()
      await machineA.packs.importPack(backup.base64, { mode: 'replace' })
      expect(spacesOf(machineA.root)).toEqual(['gone', 'keep'])
      await machineA.sync.push()
      expect(spacesOf(machineA.root)).toEqual(['default', 'fresh', 'gone', 'keep'])
      expect(await publishedOf(origin)).toEqual(['default', 'fresh', 'gone', 'keep'])
    })

    it.each(['pack merge', 'missing registry'] as const)('are not inferred from a lost space after a %s', async cause => {
      const { origin, machineA, machineB } = await pair('sync-space-lost-' + cause.replace(' ', '-'))
      rmSync(join(machineA.root, 'data', 'gone'), { recursive: true })
      if (cause === 'pack merge') {
        const other = await machine('sync-space-lost-other')
        seed(other.root, { other: 'Other' })
        await machineA.packs.importPack((await other.packs.exportPack('full')).base64, { mode: 'merge' })
        expect(registeredOf(machineA.root)).toEqual(['keep', 'other'])
      } else {
        rmSync(registryOf(machineA.root))
      }
      await machineA.sync.push()
      await machineB.sync.push()
      for (const host of [machineA, machineB]) expect(spacesOf(host.root)).toContain('gone')
      expect(await publishedOf(origin)).toContain('gone')
    })

    it('follow what a pull last agreed on', async () => {
      const { machineA, machineB } = await pair('sync-space-deleted-pull')
      const backup = await machineB.packs.exportPack('full')
      remove(machineA.root, 'gone')
      await machineA.sync.push()
      await machineB.sync.pull()
      expect(spacesOf(machineB.root)).toEqual(['keep'])
      await machineA.packs.importPack(backup.base64, { mode: 'merge' })
      await machineA.sync.push()
      await machineB.sync.push()
      await machineA.sync.push()
      for (const host of [machineA, machineB]) expect(spacesOf(host.root)).toEqual(['gone', 'keep'])
    })

    it('never leave a machine without a space', async () => {
      const { machineA, machineB } = await pair('sync-space-deleted-last')
      remove(machineA.root, 'gone')
      remove(machineB.root, 'keep')
      for (const host of [machineA, machineB, machineA]) await host.sync.push()
      for (const host of [machineA, machineB]) expect(spacesOf(host.root)).toEqual(['gone'])
    })

    it('are restored on request, and when every local space is missing', async () => {
      const { origin, machineA } = await pair('sync-space-deleted-restore')
      remove(machineA.root, 'gone')
      await machineA.sync.pull({ revive: true })
      expect(spacesOf(machineA.root)).toEqual(['gone', 'keep'])
      rmSync(join(machineA.root, 'data'), { recursive: true })
      await machineA.sync.push()
      expect(spacesOf(machineA.root)).toEqual(['gone', 'keep'])
      expect(await publishedOf(origin)).toEqual(['gone', 'keep'])
    })

    it('do not take a space of the same name with them', async () => {
      const { machineA, machineB } = await pair('sync-space-deleted-name')
      remove(machineA.root, 'gone')
      const { bodies } = JSON.parse(readFileSync(registryOf(machineA.root), 'utf8')) as { bodies: unknown[] }
      mkdirSync(join(machineA.root, 'data', 'twin'))
      writeSpace(databaseOf(machineA.root, 'twin'), { insights: [{ id: 'i-gone', content: 'Fact in gone' }] })
      writeFileSync(registryOf(machineA.root), JSON.stringify({ version: 1, bodies: [...bodies, { id: 'twin', name: 'Gone', description: '', active: true, createdAt: at, updatedAt: at }] }) + '\n')
      await machineA.sync.push()
      await machineB.sync.push()
      expect(spacesOf(machineB.root)).toEqual(['gone', 'keep'])
    })

    it('are not taken for deletions on a machine that never held them', async () => {
      const { origin, machineA } = await pair('sync-space-deleted-new')
      const machineC = await machine('sync-space-deleted-new-c', origin)
      seed(machineC.root, { own: 'Own' })
      await machineC.sync.push()
      await machineA.sync.push()
      expect(spacesOf(machineC.root)).toEqual(['gone', 'keep', 'own'])
      expect(spacesOf(machineA.root)).toEqual(['gone', 'keep', 'own'])
    })
  })

  it.skipIf(nodeSqlite === undefined)('preserves concurrent external SQLite writes across repeated Git sync pushes (#882)', async () => {
    const origin = await repository('sync-concurrent-cli-remote')
    const host = await machine('sync-concurrent-cli-host', origin)
    const at = '2026-10-05T08:37:12.218Z'
    const seedInsights = Array.from({ length: 20 }, (_, index) => ({ id: `seed-${index}`, content: `Seed ${index} ${'y'.repeat(200)}` }))
    const dataDir = join(host.root, 'data')
    rmSync(dataDir, { recursive: true, force: true })
    mkdirSync(dataDir, { recursive: true })
    const bodies = Array.from({ length: 10 }, (_, index) => {
      const id = `space-${index}`
      mkdirSync(join(dataDir, id), { recursive: true })
      writeSpace(join(dataDir, id, 'mnemon.db'), { insights: seedInsights })
      return { id, name: `Space ${index}`, description: '', active: true, createdAt: at, updatedAt: at }
    })
    writeFileSync(join(dataDir, '.dsh-memory-bodies.json'), JSON.stringify({ version: 1, bodies }, null, 2) + '\n')
    await host.sync.push({ message: 'Initial seed' })

    const stopFlag = new Int32Array(new SharedArrayBuffer(4))
    const confirmed: Array<{ spaceId: string; id: string }> = []
    const worker = new Worker(`
      const { workerData, parentPort } = require('node:worker_threads')
      const { join } = require('node:path')
      const sqlite = process.getBuiltinModule('node:sqlite')
      const stop = new Int32Array(workerData.stop)
      const at = '2026-10-06T00:00:00Z'
      const sql = "INSERT INTO insights (id, content, category, importance, tags, entities, source, access_count, stored_at, created_at, updated_at, deleted_at, last_accessed_at, embedding, effective_importance) VALUES (?, ?, 'fact', 3, '[]', '[]', 'user', 0, ?, ?, ?, NULL, NULL, NULL, 0.6)"
      let seq = 0
      while (Atomics.load(stop, 0) === 0) {
        const spaceId = 'space-' + String(seq % 4)
        const id = 'sync-probe-' + String(seq)
        seq += 1
        let db
        try {
          db = new sqlite.DatabaseSync(join(workerData.dataDir, spaceId, 'mnemon.db'))
          db.exec('PRAGMA busy_timeout = 200')
          db.prepare(sql).run(id, 'probe ' + id, at, at, at)
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
          parentPort.postMessage({ spaceId, id })
        } catch {}
        finally {
          try { db?.close() } catch {}
        }
      }
    `, { eval: true, workerData: { dataDir, stop: stopFlag.buffer } })
    worker.on('message', (entry: { spaceId: string; id: string }) => { confirmed.push(entry) })
    const exited = new Promise<void>(resolve => worker.once('exit', () => resolve()))
    try {
      for (let round = 0; round < 5; round += 1) {
        try {
          await host.sync.push({ message: `Sync round ${round}` })
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('is busy')) throw error
        }
      }
    } finally {
      Atomics.store(stopFlag, 0, 1)
      await exited
    }

    expect(confirmed.length).toBeGreaterThan(0)
    const presentBySpace = new Map<string, Set<string>>()
    for (let index = 0; index < 4; index += 1) {
      const id = `space-${index}`
      const db = new nodeSqlite!.DatabaseSync(join(dataDir, id, 'mnemon.db'), { readOnly: true })
      try {
        presentBySpace.set(id, new Set((db.prepare('SELECT id FROM insights').all() as Array<{ id: string }>).map(row => row.id)))
      } finally {
        db.close()
      }
    }
    const missing = confirmed.filter(entry => !presentBySpace.get(entry.spaceId)!.has(entry.id))
    expect(missing).toEqual([])
  }, 30_000)

})
