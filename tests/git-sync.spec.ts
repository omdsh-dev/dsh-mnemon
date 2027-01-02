import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemorySpaceIdentity } from 'dsh-mnemon-source-memory-spaces/space-identity'
import { unzipSync, zipSync } from 'fflate'
import { resolveConfig } from '../src/host/config.ts'
import { MnemonPackManager } from '../src/host/pack.ts'
import { createStorageRoot } from '../src/host/storage-root.ts'
import { MnemonGitSync, gitEnvironment, remoteIssueOf, unpack } from '../src/host/git-sync.ts'
import type { MnemonGitHubAuth } from '../src/host/github-auth.ts'
import { defaultMachineLabel } from '../src/host/machine-identity.ts'
import { type ProcessRunner } from '../src/host/process.ts'
import { writeSpace } from '../plugins/dsh-mnemon-source-memory-spaces/tests/memory-space-db.ts'
import { GONE_PID, available, createGitSyncHarness, nodeSqlite, now, type DocumentEntry } from './helpers/git-sync-harness.ts'

const {
  gitHub, git, temporary, tickingClock, entriesOf, identityOf, machine, seedSpace,
  withEnvironment, withGitIdentity, withGitConfiguration, documentsOf, textOf,
  agreementOf, editDocument, repository, requireCorporateAuthor, unrelatedCommit, cleanup,
} = createGitSyncHarness()

afterEach(cleanup)

describe.skipIf(!available)('Mnemon Git sync', { timeout: 90_000 }, () => {
  it('converges overflowing MEMORY unions without turning archival into deletion (#468)', async () => {
    const origin = await repository('overflow-remote')
    const left = await machine('overflow-left', origin)
    const right = await machine('overflow-right', origin)
    const shared = 'shared-' + 's'.repeat(3993)
    const low = 'local-' + 'l'.repeat(3994)
    const critical = 'remote-' + 'r'.repeat(3993)
    await left.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: shared, importance: 'normal' }, { confirmed: true })
    await left.sync.push()
    await right.sync.pull()
    await right.sources.runtime.read('snapshot')
    await left.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: low, importance: 'low' }, { confirmed: true })
    await right.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: critical, importance: 'critical' }, { confirmed: true })
    await right.sync.push()
    const result = await left.sync.push()
    expect(result.merged?.runtime).toMatchObject({ added: 1, held: 0, archived: 1 })
    expect(entriesOf(left.root)).toEqual([shared, critical])
    expect(left.packs.tombstones().tombstones).toEqual([])
    const archive = join(left.root, 'runtime', 'archived', 'import-overflow')
    expect(JSON.parse(readFileSync(join(archive, readdirSync(archive)[0]!), 'utf8')).entries[0].content).toBe(low)
    await right.sync.push()
    expect(entriesOf(right.root)).toEqual(entriesOf(left.root))
    await left.sync.push() // Records this publisher's existing machine identity.
    expect((await left.sync.push()).committed).toBe(false)
    expect(readdirSync(archive)).toHaveLength(1)
    await left.sources.runtime.read('snapshot')
    await left.sources.runtime.mutate('mutate', { action: 'remove', target: 'memory', oldText: shared }, { confirmed: true })
    await left.sync.push()
    expect(left.packs.tombstones().tombstones).toHaveLength(1)
  })

  it('reports Git, the configuration and the remote before anything is pushed', async () => {
    const origin = await repository('sync-status-remote')
    const machineA = await machine('sync-status', origin)
    const status = await machineA.sync.status()
    expect(status.git).toMatchObject({ available: true })
    expect(status.configured).toBe(true)
    expect(status.remote).toEqual({ reachable: true, branchExists: false })
    expect(status.config.hasToken).toBe(false)
    expect(JSON.stringify(status)).not.toContain('ghp_')
    expect((await machineA.sync.status()).lastCommit).toBeUndefined()
  })

  it('refuses every direction while no repository is configured', async () => {
    const machineA = await machine('sync-unconfigured')
    await expect(machineA.sync.push()).rejects.toThrow('no sync repository is configured')
    await expect(machineA.sync.preview()).rejects.toThrow('no sync repository is configured')
    await expect(machineA.sync.pull()).rejects.toThrow('no sync repository is configured')
    await expect(machineA.sync.status()).resolves.toMatchObject({ configured: false, remote: { reachable: false, branchExists: false } })
  })

  it('publishes the full pack as readable files on the configured branch', async () => {
    const origin = await repository('sync-push-remote')
    const machineA = await machine('sync-push', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })

    const pushed = await machineA.sync.push({ message: 'Sync memory' })
    expect(pushed).toMatchObject({ branch: 'mnemon-sync', subdir: 'mnemon/', committed: true, pushed: true, message: 'Sync memory' })
    expect(pushed.commit).toMatch(/^[0-9a-f]{40}$/u)
    expect(pushed.summary.map(entry => entry.component)).toEqual(['runtime', 'documents', 'memory-spaces'])
    expect(await git(['show', 'mnemon-sync:mnemon/manifest.json'], origin)).toContain('"mnemonpack"')
    expect(await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], origin)).toContain('Prefer concise answers')
    expect(await git(['show', 'mnemon-sync:mnemon/checksums.json'], origin)).toContain('"sha256"')

    // The mirror is a disposable work tree, never the storage root.
    expect(existsSync(join(machineA.root, '.git'))).toBe(false)
    expect(existsSync(join(machineA.root, 'state', 'sync', 'git', '.git'))).toBe(true)
    expect(await git(['status', '--porcelain'], join(machineA.root, 'state', 'sync', 'git'))).toBe('')
  })

  it('commits under the identity of this machine when the author is blank', async () => {
    // A blank author leaves the commit to the identity Git resolves on its own, and a
    // machine without one cannot commit at all. CI configures none, so the case brings
    // its own instead of reading whatever machine happens to run the suite.
    await withGitIdentity('Test Machine', 'machine@localhost', async () => {
      const identity = (await git(['var', 'GIT_AUTHOR_IDENT'])).trim()
      const expected = identity.slice(0, identity.indexOf('>') + 1)
      expect(expected).toContain('machine@localhost')
      const origin = await repository('sync-author-remote')
      const machineA = await machine('sync-author', origin)
      const cleared = await machineA.sync.configure({ authorName: '', authorEmail: '' })
      expect(cleared).toMatchObject({ authorName: '', authorEmail: '', branch: 'mnemon-sync', subdir: 'mnemon/' })

      const pushed = await machineA.sync.push({ message: 'Sync without an author' })
      expect(pushed).toMatchObject({ committed: true, pushed: true })
      expect(await git(['log', '-1', '--format=%an <%ae>', 'mnemon-sync'], origin)).toBe(expected + '\n')
    })
  })

  it.each(['fresh', 'saved default'] as const)('uses configured Git identity for %s settings on an author-validating remote (#539)', async (kind) => {
    await withGitConfiguration(async (global) => {
      await git(['config', '--file', global, 'user.name', 'Corporate User'])
      await git(['config', '--file', global, 'user.email', 'employee@company.example'])
      const origin = await repository('sync-author-policy-remote')
      requireCorporateAuthor(origin)
      const machineA = await machine('sync-author-policy', origin)
      if (kind === 'saved default') {
        // v0.5.38 wrote this pair even when the user only supplied a repository.
        const path = machineA.sync.settings().path()
        const saved = JSON.parse(readFileSync(path, 'utf8'))
        writeFileSync(path, JSON.stringify({ ...saved, authorName: 'dsh-mnemon sync', authorEmail: 'mnemon@localhost' }))
      }
      const pushed = await machineA.sync.push({ message: 'Approved identity' })
      expect(pushed, pushed.reason).toMatchObject({ committed: true, pushed: true })
      expect(await git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', 'mnemon-sync'], origin))
        .toBe('Corporate User <employee@company.example>|Corporate User <employee@company.example>\n')
    })
  })

  it.each(['local', 'include', 'conditional include', 'worktree'] as const)('resolves the sync mirror identity through Git %s configuration (#539)', async (kind) => {
    await withGitConfiguration(async (global) => {
      await git(['config', '--file', global, 'user.name', 'Global User'])
      await git(['config', '--file', global, 'user.email', 'global@example.com'])
      const origin = await repository('sync-author-scope-remote')
      const machineA = await machine('sync-author-scope', origin)
      const mirror = machineA.sync.settings().mirror()
      await git(['init', '--quiet', mirror])
      await git(['config', 'mnemon.origin', origin], mirror)
      if (kind === 'include' || kind === 'conditional include') {
        const included = join(mirror, '.git', 'identity.config')
        await git(['config', '--file', included, 'user.name', 'Mirror User'])
        await git(['config', '--file', included, 'user.email', 'mirror@example.com'])
        if (kind === 'include') await git(['config', 'include.path', 'identity.config'], mirror)
        else {
          const gitdir = (await git(['rev-parse', '--absolute-git-dir'], mirror)).trim()
          await git(['config', '--file', global, 'includeIf.gitdir:' + gitdir + '.path', included])
        }
      } else {
        if (kind === 'worktree') await git(['config', 'extensions.worktreeConfig', 'true'], mirror)
        const scope = kind === 'worktree' ? '--worktree' : '--local'
        await git(['config', scope, 'user.name', 'Mirror User'], mirror)
        await git(['config', scope, 'user.email', 'mirror@example.com'], mirror)
      }
      expect(await machineA.sync.push({ message: 'Mirror identity' })).toMatchObject({ pushed: true })
      expect(await git(['log', '-1', '--format=%an <%ae>', 'mnemon-sync'], origin)).toBe('Mirror User <mirror@example.com>\n')
    })
  })

  it('keeps explicit sync author fields ahead of Git configuration and inherited author variables (#539)', async () => {
    await withGitConfiguration(async (global) => {
      await git(['config', '--file', global, 'user.name', 'Global User'])
      await git(['config', '--file', global, 'user.email', 'global@example.com'])
      await withGitIdentity('Environment User', 'environment@example.com', async () => {
        const origin = await repository('sync-author-explicit-remote')
        const machineA = await machine('sync-author-explicit', origin)
        // One field matching the old default is still part of an explicit custom pair.
        await machineA.sync.configure({ authorName: 'dsh-mnemon sync', authorEmail: 'approved@example.com' })
        expect(await machineA.sync.push({ message: 'Explicit identity' })).toMatchObject({ pushed: true })
        expect(await git(['log', '-1', '--format=%an <%ae>', 'mnemon-sync'], origin)).toBe('dsh-mnemon sync <approved@example.com>\n')
        expect(machineA.sync.settings().read()).toMatchObject({ authorName: 'dsh-mnemon sync', authorEmail: 'approved@example.com' })
      })
    })
  })

  it.each([false, true])('recovers an author-rejected local commit with published history=%s without rewriting remote history (#539)', async (published) => {
    await withGitConfiguration(async (global) => {
      const origin = await repository('sync-author-recovery-remote')
      const machineA = await machine('sync-author-recovery', origin)
      let original: string | undefined
      if (published) {
        await machineA.sync.configure({ authorName: 'Corporate User', authorEmail: 'employee@company.example' })
        original = (await machineA.sync.push({ message: 'Published history' })).commit
        await machineA.sync.configure({ authorName: 'dsh-mnemon sync', authorEmail: 'mnemon@localhost' })
      }
      requireCorporateAuthor(origin)
      await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Keep this pending memory', importance: 'normal' }, { confirmed: true })
      const rejected = await machineA.sync.push({ message: 'Pending memory' })
      expect(rejected).toMatchObject({ committed: true, pushed: false })
      expect(rejected.reason).toContain('Commit author rejected by policy: dsh-mnemon sync <mnemon@localhost>')
      expect(rejected.reason).not.toContain('no token')
      expect(rejected.reason).toContain('Sync > Advanced')
      await git(['config', '--file', global, 'user.name', 'Corporate User'])
      await git(['config', '--file', global, 'user.email', 'employee@company.example'])
      const recovered = await machineA.sync.push({ message: 'Recovered memory' })
      expect(recovered, recovered.reason).toMatchObject({ committed: true, pushed: true })
      expect(await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], origin)).toContain('Keep this pending memory')
      expect((await git(['rev-list', '--count', 'mnemon-sync'], origin)).trim()).toBe(published ? '2' : '1')
      if (original !== undefined) expect((await git(['rev-parse', 'mnemon-sync^'], origin)).trim()).toBe(original)
    })
  })

  it('records the channel on the manifest without breaking the Mnemon Pack reader', async () => {
    const origin = await repository('sync-manifest-remote')
    const machineA = await machine('sync-manifest', origin)
    await machineA.sync.push({ message: 'First' })
    const manifest = JSON.parse(await git(['show', 'mnemon-sync:mnemon/manifest.json'], origin))
    expect(manifest).toMatchObject({ format: 'mnemonpack', version: 1, scope: 'full', sync: { channel: 'git', branch: 'mnemon-sync', subdir: 'mnemon/' } })
    expect(manifest.sync.pushedAt).toBe('2026-08-14T12:00:00.000Z')
    expect(manifest.components).toEqual(['runtime', 'documents', 'memory-spaces'])
  })

  it('does not commit a second time when the payload has not changed', async () => {
    const origin = await repository('sync-idempotent-remote')
    const clock = tickingClock()
    const machineA = await machine('sync-idempotent', origin, clock.now)
    const first = await machineA.sync.push({ message: 'First' })
    const published = await git(['show', 'mnemon-sync:mnemon/manifest.json'], origin)
    const readsBeforeSecond = clock.reads()
    const second = await machineA.sync.push({ message: 'Second' })
    expect(first).toMatchObject({ committed: true, pushed: true })
    expect(second).toMatchObject({ committed: false, pushed: false, commit: first.commit, reason: 'the branch already holds this payload' })
    expect((await git(['rev-list', '--count', 'mnemon-sync'], origin)).trim()).toBe('1')
    // The second export really carried a later exportedAt and pushedAt; only
    // those two fields differ, and a timestamp alone is not a payload change.
    expect(clock.reads()).toBeGreaterThan(readsBeforeSecond)
    expect(await git(['show', 'mnemon-sync:mnemon/manifest.json'], origin)).toBe(published)
    expect(await git(['status', '--porcelain'], join(machineA.root, 'state', 'sync', 'git'))).toBe('')
  })

  it('does not commit a second time when this machine really holds an entry', async () => {
    // The first export stamps every entry this machine wrote with its origin, and a stamp taken
    // from the export clock would rewrite the payload on the next run. The entry is what makes
    // that path reachable, so the empty-root case above cannot catch it.
    const origin = await repository('sync-idempotent-entry-remote')
    const clock = tickingClock()
    const machineA = await machine('sync-idempotent-entry', origin, clock.now)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })
    const first = await machineA.sync.push({ message: 'First' })
    const published = await git(['show', 'mnemon-sync:mnemon/payload/runtime/memories.json'], origin)
    const second = await machineA.sync.push({ message: 'Second' })

    expect(first).toMatchObject({ committed: true, pushed: true })
    expect(published).toContain('Prefer concise answers')
    expect(second).toMatchObject({ committed: false, pushed: false, commit: first.commit, reason: 'the branch already holds this payload' })
    expect((await git(['rev-list', '--count', 'mnemon-sync'], origin)).trim()).toBe('1')
    expect(await git(['show', 'mnemon-sync:mnemon/payload/runtime/memories.json'], origin)).toBe(published)
  })

  it('pulls the branch into a second machine as the second machine would', async () => {
    const origin = await repository('sync-pull-remote')
    const machineA = await machine('sync-pull-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefers table output', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish' })

    const machineB = await machine('sync-pull-b', origin)
    const preview = await machineB.sync.preview()
    expect(preview).toMatchObject({ branch: 'mnemon-sync', subdir: 'mnemon/', pushedAt: '2026-08-14T12:00:00.000Z' })
    expect(preview.manifest.scope).toBe('full')
    expect(preview.components.map(entry => entry.component)).toEqual(['runtime', 'documents', 'memory-spaces'])
    // The published profile differs from the empty one this machine holds.
    expect(preview.components.find(entry => entry.component === 'runtime')).toMatchObject({ changed: true, items: 1 })
    expect(preview.files.changed).toBeGreaterThan(0)
    expect(preview.expandedBytes).toBeGreaterThan(0)

    const pulled = await machineB.sync.pull({ mode: 'merge' })
    expect(pulled).toMatchObject({ imported: true, mode: 'merge', components: ['runtime', 'documents', 'memory-spaces'] })
    expect(readFileSync(join(machineB.root, 'runtime', 'USER.md'), 'utf8')).toContain('Prefers table output')

    // The pulled payload is the same pack the ZIP path would have produced.
    const exported = await machineB.packs.exportPack('full')
    expect(unzipSync(Buffer.from(exported.base64, 'base64'))['payload/runtime/USER.md']).toBeDefined()
  })

  it('reports what differs without importing anything on preview', async () => {
    const origin = await repository('sync-preview-remote')
    const machineA = await machine('sync-preview-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Published profile', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish' })

    const machineB = await machine('sync-preview-b', origin)
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: 'Local only note', importance: 'normal' }, { confirmed: true })
    const preview = await machineB.sync.preview()
    expect(preview.files.total).toBeGreaterThan(0)
    expect(preview.files.changed).toBeGreaterThan(0)
    expect(preview.components.find(entry => entry.component === 'runtime')?.changed).toBe(true)
    // A preview never touches the local payload.
    expect(readFileSync(join(machineB.root, 'runtime', 'USER.md'), 'utf8')).not.toContain('Published profile')
  })

  it('lists the branch history as backups, each named by the manifest it carries', async () => {
    const origin = await repository('sync-backups-remote')
    const machineA = await machine('sync-backups-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })
    const first = await machineA.sync.push({ message: 'Publish from A' })

    // A branch that holds nothing is an empty history, not a failure.
    const emptyOrigin = await repository('sync-backups-empty-remote')
    const empty = await machine('sync-backups-empty', emptyOrigin)
    expect(await empty.sync.backups()).toMatchObject({ branch: 'mnemon-sync', subdir: 'mnemon/', commits: [], truncated: false })

    const machineB = await machine('sync-backups-b', origin)
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: 'Table output note', importance: 'normal' }, { confirmed: true })
    const second = await machineB.sync.push({ message: 'Publish from B' })

    const identityA = identityOf(machineA.root)
    const identityB = identityOf(machineB.root)
    const history = await machineB.sync.backups()
    expect(history.repoUrl).toBe(origin)
    expect(history.truncated).toBe(false)
    expect(history.commits.map(entry => entry.commit)).toEqual([second.commit, first.commit])
    // The newest commit is the one this machine just wrote; the older one is A's.
    expect(history.commits[0]).toMatchObject({ message: 'Publish from B', machine: { id: identityB.id, label: identityB.label } })
    expect(history.commits[1]).toMatchObject({ message: 'Publish from A', machine: { id: identityA.id, label: identityA.label } })
    expect(history.commits[1]!.components.map(entry => entry.component)).toEqual(['runtime', 'documents', 'memory-spaces'])
    expect(history.commits[1]!.components.find(entry => entry.component === 'runtime')).toMatchObject({ items: 1 })
    expect(history.commits[1]!.committedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)

    // The history is a window, and the window says when it was cut short.
    const one = await machineB.sync.backups({ limit: 1 })
    expect(one.commits).toHaveLength(1)
    expect(one.truncated).toBe(true)
    expect((await machineB.sync.backups({ limit: 0 })).commits).toHaveLength(1)

    // Reading the history moves neither the branch nor the reader's payload. The
    // reader is a third machine that has never pushed, so nothing has folded into it.
    const tip = (await git(['rev-parse', 'mnemon-sync'], origin)).trim()
    const reader = await machine('sync-backups-reader', origin)
    await reader.sync.backups()
    expect((await git(['rev-parse', 'mnemon-sync'], origin)).trim()).toBe(tip)
    const held = join(reader.root, 'runtime', 'USER.md')
    expect(existsSync(held) ? readFileSync(held, 'utf8') : '').not.toContain('Prefer concise answers')
  })

  it('reports which memories are only here and which are only on the branch', async () => {
    const origin = await repository('sync-diff-remote')
    const machineA = await machine('sync-diff-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish from A' })

    const machineB = await machine('sync-diff-b', origin)
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: 'Local only note', importance: 'critical' }, { confirmed: true })
    const identityA = identityOf(machineA.root)
    const identityB = identityOf(machineB.root)

    const apart = await machineB.sync.diff()
    expect(apart).toMatchObject({ repoUrl: origin, branch: 'mnemon-sync', subdir: 'mnemon/', shared: 0, truncated: false })
    expect(apart.commit).toMatch(/^[0-9a-f]{40}$/u)
    expect(apart.local).toMatchObject({ entries: 1, machine: { id: identityB.id } })
    expect(apart.remote).toMatchObject({ entries: 1, machine: { id: identityA.id, label: identityA.label } })
    expect(apart.localOnly.map(entry => entry.content)).toEqual(['Local only note'])
    expect(apart.localOnly[0]).toMatchObject({ target: 'memory', importance: 'critical' })
    expect(apart.remoteOnly.map(entry => entry.content)).toEqual(['Prefer concise answers'])
    expect(apart.remoteOnly[0]!.origin).toMatchObject({ machine: identityA.id, label: identityA.label })
    expect(apart.remoteTombstones).toEqual([])
    // Two texts about different subjects are two memories, not one subject written twice.
    expect(apart.conflicts).toEqual([])
    // Reading a difference never imports anything.
    expect(readFileSync(join(machineB.root, 'runtime', 'USER.md'), 'utf8')).not.toContain('Prefer concise answers')

    // Importing the branch does not change the branch: it still holds A's entry alone,
    // while this machine now holds both.
    await machineB.sync.pull({ mode: 'merge' })
    const imported = await machineB.sync.diff()
    expect(imported, 'after pull').toMatchObject({ shared: 1, localOnly: [{ content: 'Local only note' }], remoteOnly: [] })
    expect(imported.local.entries).toBe(2)
    expect(imported.remote.entries).toBe(1)

    // Publishing is what makes the branch hold both machines' memories.
    await machineB.sync.push({ message: 'Publish from B' })
    const merged = await machineB.sync.diff()
    expect(merged, 'after push').toMatchObject({ shared: 2, localOnly: [], remoteOnly: [] })
    expect(merged.local.entries).toBe(2)
    expect(merged.remote.entries).toBe(2)

    // Without a repository there is no difference to read, and it says so.
    const loose = await machine('sync-diff-unconfigured')
    await expect(loose.sync.diff()).rejects.toThrow('no sync repository is configured')
    await expect(loose.sync.backups()).rejects.toThrow('no sync repository is configured')
  })

  it('finds the subjects both sides wrote differently and leaves the rest alone', async () => {
    const origin = await repository('sync-conflict-remote')
    const machineA = await machine('sync-conflict-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers in every reply', importance: 'normal' }, { confirmed: true })
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: 'Deploy on Fridays', importance: 'critical' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish from A' })

    const identityA = identityOf(machineA.root)

    const machineB = await machine('sync-conflict-b', origin)
    // The same preference, written another way, plus a memory only this side holds.
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers for all replies', importance: 'normal' }, { confirmed: true })
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: 'Local only note', importance: 'critical' }, { confirmed: true })

    const apart = await machineB.sync.diff()
    // One subject is stated twice, so keeping both would record one answer twice.
    expect(apart.conflicts).toHaveLength(1)
    const conflict = apart.conflicts[0]!
    expect(conflict.target).toBe('user')
    expect(conflict.local).toMatchObject({ target: 'user', content: 'Prefer concise answers for all replies' })
    expect(conflict.remote).toMatchObject({ target: 'user', content: 'Prefer concise answers in every reply' })
    // The branch's side carries the stamp of the machine that published it.
    expect(conflict.remote.origin).toMatchObject({ machine: identityA.id, label: identityA.label })
    // Alike enough to be the same subject, and not the same text: this is exactly the
    // pair a person has to decide about, so it is also what the difference sorts on.
    expect(conflict.similarity).toBeGreaterThanOrEqual(0.6)
    expect(conflict.similarity).toBeLessThan(1)
    // A conflict is found among the entries that only one side holds: the pair above is
    // reported as a conflict, and the two memories about other subjects stay additions,
    // which is exactly the distinction the panel draws.
    expect(apart.localOnly.map(entry => entry.content)).toEqual(['Prefer concise answers for all replies', 'Local only note'])
    expect(apart.remoteOnly.map(entry => entry.content)).toEqual(['Prefer concise answers in every reply', 'Deploy on Fridays'])
    expect(apart.conflicts.map(entry => entry.local.content)).toEqual(['Prefer concise answers for all replies'])
    expect(apart.shared).toBe(0)
    expect(apart.truncated).toBe(false)
    // Reporting a conflict reads both sides and moves neither.
    expect(entriesOf(machineB.root)).not.toContain('Prefer concise answers in every reply')
    expect(entriesOf(machineA.root)).not.toContain('Prefer concise answers for all replies')
  })

  it('counts only the removals this machine has not applied yet', async () => {
    // The Source stamps an entry with the real clock, and a deletion only hides an entry
    // written no later than it. A clock ahead of the fixture's writes is what makes the
    // deletion a deletion instead of a re-publication.
    const ahead = () => new Date('2030-01-01T00:00:00.000Z')
    const origin = await repository('sync-diff-removal-remote')
    const machineA = await machine('sync-diff-removal-a', origin, ahead)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish from A' })

    const machineB = await machine('sync-diff-removal-b', origin, ahead)
    await machineB.sync.pull({ mode: 'merge' })

    // A deletes what it published, so the branch carries a removal as well as its entries.
    // Publishing is what records the deletion: the branch still holds the entry, so a push
    // that folded it in first would restore it and report no removal at all.
    await machineA.sources.runtime.mutate('mutate', { action: 'remove', target: 'user', oldText: 'Prefer concise answers' }, { confirmed: true })
    const removal = await machineA.sync.push({ message: 'Delete on A' })
    expect(removal.committed, 'the deletion is a new commit').toBe(true)
    expect(removal.merged?.tombstones).toBe(0)
    expect(entriesOf(machineA.root)).toEqual([])

    // B has not read that commit: the removal is one this machine has not applied.
    const unread = await machineB.sync.diff()
    expect(unread.remoteTombstones.map(tombstone => tombstone.target)).toEqual(['user'])
    expect(unread.remote.entries).toBe(0)

    // Reading the branch applies the removal. Tombstones only ever grow, so the branch
    // still carries it; what changes is that this machine now holds it too, and a removal
    // both sides hold is not something left to reconcile.
    await machineB.sync.pull({ mode: 'merge' })
    const applied = await machineB.sync.diff()
    expect(applied.remoteTombstones).toEqual([])
    expect(applied.local.entries).toBe(0)
    expect(applied.remote.entries).toBe(0)
  })

  it('fails hard and imports nothing when a payload file does not match its checksum', async () => {
    const origin = await repository('sync-tamper-remote')
    const machineA = await machine('sync-tamper-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Published profile', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish' })

    const clone = join(temporary('sync-tamper-clone'), 'work')
    await git(['clone', '--quiet', '--branch', 'mnemon-sync', origin, clone])
    const profile = join(clone, 'mnemon', 'payload', 'runtime', 'USER.md')
    writeFileSync(profile, readFileSync(profile, 'utf8') + '\nTampered\n')
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-am', 'Tamper'], clone)
    await git(['push', '--quiet', 'origin', 'mnemon-sync'], clone)

    const machineB = await machine('sync-tamper-b', origin)
    await expect(machineB.sync.preview()).rejects.toThrow('failed its checksum: payload/runtime/USER.md')
    await expect(machineB.sync.pull({ mode: 'merge' })).rejects.toThrow('failed its checksum: payload/runtime/USER.md')
    // The remote payload never reaches the local payload: the fixture's own
    // profile survives and the published entry is absent.
    expect(readFileSync(join(machineB.root, 'runtime', 'USER.md'), 'utf8')).not.toContain('Published profile')
    expect(readFileSync(join(machineB.root, 'runtime', 'memories.json'), 'utf8')).not.toContain('Published profile')
  })

  /**
   * The state the reported store was left in: one document's digest carries a stray character.
   * A first push is the dangerous one, because the import check that guards every later push
   * has nothing to read yet, so the bad payload would go straight to the branch and lock the
   * channel behind it.
   */
  it('refuses a first push whose document digest is not a sha256', async () => {
    const origin = await repository('sync-index-shape-remote')
    const machineA = await machine('sync-index-shape', origin)
    await machineA.sources.documents.mutate('mutate', { action: 'create', title: 'Hermes image generation', content: '# Hermes\n\nDirect upstream call.' }, { confirmed: true })
    const indexPath = join(machineA.root, 'documents', 'index.json')
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { documents: Array<{ contentHash: string }> }
    index.documents[0]!.contentHash += '6'
    writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)

    await expect(machineA.sync.push({ message: 'First push' })).rejects.toThrow('Documents index records a content hash that is not a sha256 digest')
    // The branch is where the damage would have landed, and nothing reached it.
    expect((await git(['branch', '--list', 'mnemon-sync'], origin)).trim()).toBe('')
    expect(await git(['status', '--porcelain'], join(machineA.root, 'state', 'sync', 'git'))).toBe('')
  })

  /**
   * Sixty-four lowercase hex characters, so the shape check reads it as a digest and only a
   * comparison against the body can tell that it is not this document's.
   */
  it('refuses a first push whose document digest does not match its body', async () => {
    const origin = await repository('sync-index-value-remote')
    const machineA = await machine('sync-index-value', origin)
    await machineA.sources.documents.mutate('mutate', { action: 'create', title: 'Hermes image generation', content: '# Hermes\n\nDirect upstream call.' }, { confirmed: true })
    const indexPath = join(machineA.root, 'documents', 'index.json')
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { documents: Array<{ contentHash: string }> }
    index.documents[0]!.contentHash = '0'.repeat(64)
    writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)

    await expect(machineA.sync.push({ message: 'First push' })).rejects.toThrow('Documents payload content hash does not match')
    expect((await git(['branch', '--list', 'mnemon-sync'], origin)).trim()).toBe('')
    expect(await git(['status', '--porcelain'], join(machineA.root, 'state', 'sync', 'git'))).toBe('')
  })

  it.skipIf(nodeSqlite === undefined)('reads the payload the branch holds, not files the mirror does not track (#396)', async () => {
    const origin = await repository('sync-untracked-remote')
    const machineA = await machine('sync-untracked', origin)
    seedSpace(machineA.root)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Published profile', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish' })
    const mirror = join(machineA.root, 'state', 'sync', 'git')
    expect(await git(['ls-tree', '-r', '--name-only', 'mnemon-sync'], origin)).toContain('mnemon/payload/data/default/mnemon.db')
    // SQLite leaves -wal and -shm beside a database something opened in place, and Git
    // tracks neither, here ignores them even. A reset keeps such files, so every later sync
    // read them as payload and failed until someone deleted them by hand.
    writeFileSync(join(mirror, '.git', 'info', 'exclude'), '*-shm\n*-wal\n')
    writeFileSync(join(mirror, 'notes.txt'), 'outside the sync directory')
    const stray = [join('mnemon', 'payload', 'data', 'default', 'mnemon.db-shm'), join('mnemon', 'payload', 'data', 'default', 'mnemon.db-wal'),
      join('mnemon', 'payload', 'runtime', 'scratch', 'left-over.json')]
    for (const path of stray) {
      mkdirSync(join(mirror, path, '..'), { recursive: true })
      writeFileSync(join(mirror, path), 'not part of the payload')
    }
    await expect(machineA.sync.preview()).resolves.toMatchObject({ commit: expect.stringMatching(/^[0-9a-f]{40}$/u) })
    for (const path of stray) expect(existsSync(join(mirror, path))).toBe(false)
    expect(existsSync(join(mirror, 'mnemon', 'payload', 'data', 'default', 'mnemon.db'))).toBe(true)
    for (const path of stray) {
      mkdirSync(join(mirror, path, '..'), { recursive: true })
      writeFileSync(join(mirror, path), 'not part of the payload')
    }
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Second profile entry', importance: 'normal' }, { confirmed: true })
    await expect(machineA.sync.push({ message: 'Publish again' })).resolves.toMatchObject({ committed: true, pushed: true })
    expect(await git(['status', '--porcelain'], mirror)).toBe('?? notes.txt\n')
    const published = await git(['ls-tree', '-r', '--name-only', 'mnemon-sync'], origin)
    expect(published).toContain('mnemon/payload/runtime/USER.md')
    expect(published).not.toMatch(/-shm|-wal|left-over/u)
    expect(await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], origin)).toContain('Second profile entry')
    // Only the sync directory is brought back to the branch.
    expect(readFileSync(join(mirror, 'notes.txt'), 'utf8')).toBe('outside the sync directory')
  })

  it.skipIf(nodeSqlite === undefined)('publishes payload files the ignore rules on this machine match, and syncs again (#396)', async () => {
    const origin = await repository('sync-ignored-remote')
    const machineA = await machine('sync-ignored-a', origin)
    seedSpace(machineA.root)
    // A global ignore file, as many machines have one, that matches every Memory Space database.
    const home = temporary('sync-ignored-home')
    writeFileSync(join(home, 'ignore'), '*.db\n')
    writeFileSync(join(home, 'gitconfig'), '[core]\n\texcludesFile = ' + join(home, 'ignore') + '\n')
    await withEnvironment({ GIT_CONFIG_GLOBAL: join(home, 'gitconfig') }, async () => {
      await machineA.sync.push({ message: 'Publish' })
      expect(await git(['ls-tree', '-r', '--name-only', 'mnemon-sync'], origin)).toContain('mnemon/payload/data/default/mnemon.db')
      await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Second profile entry', importance: 'normal' }, { confirmed: true })
      await expect(machineA.sync.push({ message: 'Publish again' })).resolves.toMatchObject({ committed: true, pushed: true })
      const machineB = await machine('sync-ignored-b', origin)
      await expect(machineB.sync.pull({ mode: 'merge' })).resolves.toBeDefined()
      expect(existsSync(join(machineB.root, 'data', 'default', 'mnemon.db'))).toBe(true)
    })
  })

  it('reports an empty remote instead of importing an empty payload', async () => {
    const origin = await repository('sync-empty-remote')
    const machineA = await machine('sync-empty', origin)
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '--allow-empty', '-m', 'Unrelated'], await unrelatedCommit(origin))
    await expect(machineA.sync.preview()).rejects.toThrow('holds no Mnemon payload')
    await expect(machineA.sync.pull({ mode: 'merge' })).rejects.toThrow('holds no Mnemon payload')
  })

  it('folds the branch into this machine before publishing, so no machine overwrites another', async () => {
    const origin = await repository('sync-merge-remote')
    const machineA = await machine('sync-merge-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'Publish from A' })

    const machineB = await machine('sync-merge-b', origin)
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefers table output', importance: 'normal' }, { confirmed: true })
    const pushed = await machineB.sync.push({ message: 'Publish from B' })

    expect(pushed.merged).toMatchObject({ components: ['runtime', 'documents', 'memory-spaces'] })
    expect(pushed.merged?.commit).toMatch(/^[0-9a-f]{40}$/u)
    // The merge lands locally first, so the machine that pushes keeps both entries too.
    expect(readFileSync(join(machineB.root, 'runtime', 'USER.md'), 'utf8')).toContain('Prefer concise answers')
    // And the published payload holds both machines' entries, not only the newest push.
    const published = await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], origin)
    expect(published).toContain('Prefer concise answers')
    expect(published).toContain('Prefers table output')
  })

  it('reports the identity of this machine on every status', async () => {
    const machineA = await machine('sync-machine-identity')
    const status = await machineA.sync.status()
    const stored = JSON.parse(readFileSync(join(machineA.root, 'state', 'machine.json'), 'utf8')) as { version: number; id: string; label: string; createdAt: string }

    expect(stored.version).toBe(1)
    expect(status.machine).toEqual({ id: stored.id, label: stored.label, createdAt: stored.createdAt })
    expect(stored.id).toMatch(/^[0-9a-f-]{36}$/u)
    expect(stored.label.length).toBeGreaterThan(0)
  })

  it('publishes the name a person gives this machine, and goes back to the host name', async () => {
    const origin = await repository('sync-machine-name-remote')
    const machineA = await machine('sync-machine-name-a', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'memory', content: 'Named machine note', importance: 'normal' }, { confirmed: true })

    // The name is kept with the identity; the channel settings stay as they were.
    expect((await machineA.sync.configure({ machineLabel: 'Studio' })).repoUrl).toBe(origin)
    const status = await machineA.sync.status()
    expect(status.machine?.label).toBe('Studio')
    expect(status.machineLabel).toEqual({ source: 'custom', hostname: defaultMachineLabel() })
    const first = await machineA.sync.push({ message: 'Publish as Studio' })
    expect((await machineA.sync.backups()).commits[0]).toMatchObject({ commit: first.commit, machine: { label: 'Studio' } })

    // A refused name changes nothing else the same request carried.
    await expect(machineA.sync.configure({ branch: 'elsewhere', machineLabel: 'two\nlines' })).rejects.toThrow(/machine name/u)
    const unchanged = await machineA.sync.status()
    expect(unchanged.config.branch).toBe('mnemon-sync')
    expect(unchanged.machine?.label).toBe('Studio')

    // Back to the host name: the next sync records the new name in a version of its own.
    await machineA.sync.configure({ machineLabel: null })
    expect((await machineA.sync.status()).machineLabel?.source).toBe('hostname')
    const second = await machineA.sync.push({ message: 'Publish under the host name' })
    expect(second.committed).toBe(true)
    expect((await machineA.sync.backups()).commits[0]).toMatchObject({ commit: second.commit, machine: { label: defaultMachineLabel() } })
  })

  it('drives Git with an environment that cannot relocate the repository', async () => {
    // The harness shims export GIT_DIR for their own PATH bookkeeping; Git reads
    // the same variable as the repository location, so a push launched from such
    // a shell would fail with "fatal: Invalid path" before writing anything.
    const sanitized = gitEnvironment({
      PATH: 'C:\\Windows',
      GIT_DIR: 'C:\\tools\\git\\cmd',
      git_work_tree: 'C:\\elsewhere',
      GIT_INDEX_FILE: 'C:\\tmp\\index',
      SystemRoot: 'C:\\Windows',
    })
    expect(sanitized).toEqual({ PATH: 'C:\\Windows', SystemRoot: 'C:\\Windows', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })

    const origin = await repository('sync-environment-remote')
    const machineA = await machine('sync-environment', origin)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Survives a polluted environment', importance: 'normal' }, { confirmed: true })
    const pushed = await machineA.sync.push({ message: 'Sanitized environment' })
    expect(pushed).toMatchObject({ committed: true, pushed: true })
    expect(await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], origin)).toContain('Survives a polluted environment')
  })

  it('never waits on a prompt a person would have to answer', () => {
    // No terminal is watched on the Host: a missing credential has to fail, not hang a push.
    expect(gitEnvironment({ PATH: '/bin', GIT_TERMINAL_PROMPT: '1' })).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
    // Nor does it change how Git reads the paths it is given.
    expect(gitEnvironment({ PATH: '/bin', GIT_LITERAL_PATHSPECS: '1', GIT_ICASE_PATHSPECS: '1' })).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' })
  })

  it('offers the GitHub sign-in to github.com and to no other host', async () => {
    const calls: string[][] = []
    const run: ProcessRunner = async (_command, args) => {
      calls.push([...args])
      return args.includes('--version') ? { stdout: 'git version 2.50.0\n', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 }
    }
    const root = temporary('sync-grant')
    const config = resolveConfig({ storageScope: 'custom', dataDir: root, cliPath: '/fake/mnemon', syncEnabled: true })
    const runner = createStorageRoot(config)
    const sync = new MnemonGitSync(runner, config, new MnemonPackManager(runner, config), run)
    sync.useGitHubAuth({ grant: async () => ({ version: 1, accessToken: 'gho_test', login: 'octocat', savedAt: now().toISOString() }) } as unknown as MnemonGitHubAuth)
    const handedToken = () => calls.filter(args => args.includes('ls-remote')).map(args => args.some(arg => arg.startsWith('credential.helper=store')))

    await sync.configure({ repoUrl: 'https://git.example.com/team/memory.git' })
    expect((await sync.status()).config.credentialSource).toBe('none')
    expect(handedToken()).toEqual([false])

    calls.length = 0
    await sync.configure({ repoUrl: 'https://github.com/octocat/memory.git' })
    expect((await sync.status()).config.credentialSource).toBe('github')
    expect(handedToken()).toEqual([true])
  })

  it('refuses a payload directory that a symbolic link in the mirror leads out of it', async () => {
    const origin = await repository('sync-link-remote')
    // The branch exists, so the mirror is brought to its tip rather than started afresh,
    // which would clear everything the branch does not hold, the link included.
    await (await machine('sync-link-other', origin)).sync.push({ message: 'Existing branch' })
    const machineA = await machine('sync-link', origin)
    await machineA.sync.configure({ subdir: 'nested/mnemon/' })
    const outside = temporary('sync-link-outside')
    writeFileSync(join(outside, 'canary.txt'), 'outside the mirror\n')
    // A mirror of this very repository, with a link where a payload parent should be.
    const mirror = join(machineA.root, 'state', 'sync', 'git')
    mkdirSync(mirror, { recursive: true })
    await git(['init', '--quiet', mirror])
    await git(['config', 'mnemon.origin', origin], mirror)
    symlinkSync(outside, join(mirror, 'nested'))

    await expect(machineA.sync.push({ message: 'Through a link' })).rejects.toThrow('crosses a symbolic link')
    expect(readFileSync(join(outside, 'canary.txt'), 'utf8')).toBe('outside the mirror\n')
    expect(readdirSync(outside)).toEqual(['canary.txt'])

    // A mirror that names no repository, as an older build left it, is rebuilt rather
    // than trusted, and the link goes with it without following it.
    await git(['config', '--unset', 'mnemon.origin'], mirror)
    await expect(machineA.sync.push({ message: 'Into a rebuilt mirror' })).resolves.toMatchObject({ pushed: true })
    expect(lstatSync(join(mirror, 'nested')).isSymbolicLink()).toBe(false)
    expect(readdirSync(outside)).toEqual(['canary.txt'])
  })

  it('checks a symbolic link a branch holds out as a plain file', async () => {
    const origin = await repository('sync-branch-link-remote')
    const outside = temporary('sync-branch-link-outside')
    writeFileSync(join(outside, 'canary.txt'), 'outside the mirror\n')
    // Someone with write access to the branch commits a link where the payload's parent goes.
    const author = temporary('sync-branch-link-author')
    await git(['init', '--quiet', '--initial-branch=mnemon-sync', author])
    symlinkSync(outside, join(author, 'nested'))
    await git(['add', 'nested'], author)
    await git(['-c', 'user.name=Writer', '-c', 'user.email=writer@example.com', 'commit', '--quiet', '-m', 'Link'], author)
    await git(['push', '--quiet', origin, 'mnemon-sync'], author)

    const machineA = await machine('sync-branch-link', origin)
    await machineA.sync.configure({ subdir: 'nested/mnemon/' })
    await expect(machineA.sync.push({ message: 'Into the branch link' })).rejects.toThrow()
    expect(lstatSync(join(machineA.root, 'state', 'sync', 'git', 'nested')).isSymbolicLink()).toBe(false)
    expect(readdirSync(outside)).toEqual(['canary.txt'])
  })

  it('collects the loose objects each push writes into one pack', async () => {
    const origin = await repository('sync-compaction-remote')
    const machineA = await machine('sync-compaction', origin)
    const mirror = join(machineA.root, 'state', 'sync', 'git')
    const loose = async (): Promise<number> => Number(/^count:s*(d+)$/mu.exec(await git(['count-objects', '-v'], mirror))?.[1] ?? '0')

    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'First memory', importance: 'normal' }, { confirmed: true })
    const first = await machineA.sync.push({ message: 'First' })
    // Every push writes a whole new payload, so the mirror starts out holding loose
    // objects: without a repack the mirror keeps a full copy of every generation.
    expect(first.compaction?.loose).toBeGreaterThan(0)
    expect(await loose()).toBe(0)
    expect(first.compaction?.packed).toBeGreaterThan(0)
    expect(first.compaction?.warning).toBeUndefined()
    // The pack holds the whole history, so it is not smaller than the one loose
    // generation it replaced; what the figures state is that nothing is loose and
    // that a clone fetches the pack, not the objects the push wrote.
    expect(first.compaction!.packedBytes).toBeGreaterThan(0)

    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Second memory', importance: 'normal' }, { confirmed: true })
    const second = await machineA.sync.push({ message: 'Second' })
    expect(second.compaction?.loose).toBeGreaterThan(0)
    expect(await loose()).toBe(0)
    // A clone still receives the whole history, so the repack must not have dropped any of it.
    const clone = join(temporary('sync-compaction-clone'), 'clone')
    await git(['clone', '--quiet', '--branch', 'mnemon-sync', origin, clone])
    expect(readFileSync(join(clone, 'mnemon', 'payload', 'runtime', 'USER.md'), 'utf8')).toContain('Second memory')
  })

  it('answers a profile that never switched sync on without touching Git', async () => {
    const origin = await repository('sync-off-remote')
    const switchedOn = await machine('sync-off', origin)
    // Nothing was ever configured on this profile, so even the repository above is
    // absent: what the status reports must be about the switch alone.
    const off = resolveConfig({ storageScope: 'custom', dataDir: switchedOn.root, cliPath: '/fake/mnemon', syncEnabled: false })
    const sync = new MnemonGitSync(switchedOn.runner, off, switchedOn.packs, gitHub.runner, now)
    sync.configure({ repoUrl: origin })

    const status = await sync.status()
    // Off is not a failure and not a probe: the saved configuration is answered,
    // and the fields that would only exist because Git ran say so.
    expect(status).toMatchObject({ enabled: false, configured: true, git: { available: false }, remote: { reachable: false, branchExists: false } })
    expect(status.machine).toBeUndefined()
    expect(status.lastCommit).toBeUndefined()
    expect(status.autoBackup).toBeUndefined()
    // A disabled channel leaves no trace on disk: the mirror is what a Git run creates.
    expect(existsSync(join(switchedOn.root, 'state', 'sync', 'git'))).toBe(false)
    // Switching it on is the whole difference: the same root now reports Git and the remote.
    const on = resolveConfig({ storageScope: 'custom', dataDir: switchedOn.root, cliPath: '/fake/mnemon', syncEnabled: true })
    const enabled = await new MnemonGitSync(switchedOn.runner, on, switchedOn.packs, gitHub.runner, now).status()
    expect(enabled).toMatchObject({ enabled: true, git: { available: true }, remote: { reachable: true, branchExists: false } })
  })

  it('creates the branch on the first push and honours a nested directory', async () => {
    const origin = await repository('sync-branch-remote')
    const machineA = await machine('sync-branch', origin)
    machineA.sync.configure({ branch: 'memory/user', subdir: '/nested/mnemon' })
    const pushed = await machineA.sync.push({ message: 'Nested' })
    expect(pushed).toMatchObject({ branch: 'memory/user', subdir: 'nested/mnemon/' })
    expect(await git(['show', 'memory/user:nested/mnemon/manifest.json'], origin)).toContain('"mnemonpack"')
    expect((await git(['branch', '--list'], origin)).trim()).toBe('memory/user')
  })

  it('starts a new history in another repository instead of publishing the old one there', async () => {
    const first = await repository('sync-switch-first')
    const second = await repository('sync-switch-second')
    const machineA = await machine('sync-switch', first)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Written for the first repository', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'First repository' })

    await machineA.sync.configure({ repoUrl: second })
    const pushed = await machineA.sync.push({ message: 'Second repository' })
    expect(pushed).toMatchObject({ committed: true, pushed: true })
    // The second repository holds one root commit; the first one's history stays where it was.
    expect((await git(['rev-list', '--count', 'mnemon-sync'], second)).trim()).toBe('1')
    expect((await git(['log', '--format=%s', 'mnemon-sync'], second)).trim()).toBe('Second repository')
  })

  it('starts over when the remote branch was deleted, rather than publishing what it held', async () => {
    const origin = await repository('sync-deleted-remote')
    const machineA = await machine('sync-deleted', origin)
    await machineA.sync.push({ message: 'Before the deletion' })
    await git(['update-ref', '-d', 'refs/heads/mnemon-sync'], origin)

    const pushed = await machineA.sync.push({ message: 'After the deletion' })
    expect(pushed).toMatchObject({ committed: true, pushed: true })
    expect((await git(['log', '--format=%s', 'mnemon-sync'], origin)).trim()).toBe('After the deletion')
  })

  it.each(['missing origin', 'partial mirror', 'different repository'] as const)('rebuilds a read-only Git mirror after %s without losing memory', async reason => {
    const first = await repository('read-only-first')
    const second = await repository('read-only-second')
    const machineA = await machine('read-only-sync', first)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Synthetic retained preference', importance: 'normal' }, { confirmed: true })
    await machineA.sync.push({ message: 'First repository history' })
    const mirror = join(machineA.root, 'state', 'sync', 'git')
    await git(['gc', '--prune=now'], mirror)
    const packs = join(mirror, '.git', 'objects', 'pack')
    expect(readdirSync(packs).some(name => name.endsWith('.pack'))).toBe(true)
    for (const name of readdirSync(packs)) chmodSync(join(packs, name), 0o444)
    if (reason === 'missing origin') await git(['config', '--unset', 'mnemon.origin'], mirror)
    if (reason === 'partial mirror') renameSync(join(mirror, '.git'), join(mirror, 'incomplete-git'))
    if (reason === 'different repository') await machineA.sync.configure({ repoUrl: second })
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Synthetic recovered update', importance: 'normal' }, { confirmed: true })
    const result = await machineA.sync.push({ message: 'Recovered sync' })
    expect(result.pushed).toBe(true)
    expect(readFileSync(join(machineA.root, 'runtime', 'USER.md'), 'utf8')).toContain('Synthetic retained preference')
    const destination = reason === 'different repository' ? second : first
    expect(await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], destination)).toContain('Synthetic retained preference')
    if (reason === 'different repository') {
      expect((await git(['rev-list', '--count', 'mnemon-sync'], second)).trim()).toBe('1')
      expect(await git(['log', '--format=%s', 'mnemon-sync'], second)).not.toContain('First repository history')
    }
  })

  it('folds in a branch that moved during the push and publishes again', async () => {
    const origin = await repository('sync-race-remote')
    const machineB = await machine('sync-race-b', origin)
    await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'B wrote this first', importance: 'normal' }, { confirmed: true })
    await machineB.sync.push({ message: 'B first' })

    // Machine A's Git pushes only after B published again, as a machine racing it would.
    let raced = false
    const racing: ProcessRunner = async (command, args, options) => {
      if (!raced && args.includes('push')) {
        raced = true
        await machineB.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'B wrote this during the race', importance: 'normal' }, { confirmed: true })
        await machineB.sync.push({ message: 'B during the race' })
      }
      return gitHub.runner(command, args, options)
    }
    const machineA = await machine('sync-race-a', origin, now, racing)
    await machineA.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'A wrote this', importance: 'normal' }, { confirmed: true })
    const pushed = await machineA.sync.push({ message: 'A after the race' })

    expect(raced).toBe(true)
    expect(pushed).toMatchObject({ committed: true, pushed: true })
    expect(pushed.failure).toBeUndefined()
    // Both attempts merged one of B's entries, and the answer counts both.
    expect(pushed.merged?.runtime?.added).toBe(2)
    const published = await git(['show', 'mnemon-sync:mnemon/payload/runtime/USER.md'], origin)
    expect(published).toContain('B wrote this during the race')
    expect(published).toContain('A wrote this')
  })

  it('takes over a lock its owner left behind and removes the token files it left', async () => {
    const origin = await repository('sync-stale-remote')
    const machineA = await machine('sync-stale', origin)
    const state = join(machineA.root, 'state')
    // A Host that stopped mid-push: its lock and its one-command credential file remain.
    mkdirSync(join(state, '.sync.lock'), { recursive: true })
    writeFileSync(join(state, '.sync.lock', 'owner.json'), JSON.stringify({ pid: GONE_PID, startedAt: '2026-08-14T11:00:00.000Z' }))
    const stale = join(state, '.credentials.' + String(GONE_PID) + '.1.tmp')
    const live = join(state, '.credentials.' + String(process.pid) + '.99.tmp')
    writeFileSync(stale, 'https://x-access-token:stale@example.com\n')
    writeFileSync(live, 'in use\n')

    await expect(machineA.sync.push({ message: 'After a stale lock' })).resolves.toMatchObject({ pushed: true })
    expect(existsSync(join(state, '.sync.lock'))).toBe(false)
    expect(existsSync(stale)).toBe(false)
    // A file this very process may still be using is left alone.
    expect(existsSync(live)).toBe(true)

    // A lock an older build left without an owner record is taken over once no run could still hold it.
    mkdirSync(join(state, '.sync.lock'))
    const past = new Date(Date.now() - 20 * 60_000)
    utimesSync(join(state, '.sync.lock'), past, past)
    await expect(machineA.sync.push({ message: 'After an ownerless lock' })).resolves.toMatchObject({ committed: false })
  })

  it('names what kept a remote out of reach', async () => {
    const machineA = await machine('sync-missing', join(temporary('sync-missing-parent'), 'absent.git'))
    const status = await machineA.sync.status()
    expect(status.remote).toMatchObject({ reachable: false, issue: 'not-found' })
    await expect(machineA.sync.push({ message: 'Nowhere' })).rejects.toMatchObject({ reason: 'remote-not-found' })
    await expect(machineA.sync.preview()).rejects.toMatchObject({ reason: 'remote-not-found' })
  })

  it('commits under the channel identity on a machine that has none', async () => {
    const empty = join(temporary('sync-no-identity-config'), 'gitconfig')
    writeFileSync(empty, '')
    await withEnvironment({
      GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', EMAIL: undefined,
      GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
    }, async () => {
      const origin = await repository('sync-no-identity-remote')
      const machineA = await machine('sync-no-identity', origin)
      await machineA.sync.configure({ authorName: '', authorEmail: '' })
      const pushed = await machineA.sync.push({ message: 'No identity here' })
      expect(pushed).toMatchObject({ committed: true, pushed: true })
      expect(await git(['log', '-1', '--format=%an <%ae>', 'mnemon-sync'], origin)).toBe('dsh-mnemon sync <mnemon@localhost>\n')
    })
  })

  it('remembers the last sync and forgets it for another repository', async () => {
    const origin = await repository('sync-last-run-remote')
    const machineA = await machine('sync-last-run', origin)
    expect((await machineA.sync.status()).lastRun).toBeUndefined()

    const pushed = await machineA.sync.push({ message: 'Remembered' })
    expect((await machineA.sync.status()).lastRun).toEqual({ at: now().toISOString(), kind: 'sync', commit: pushed.commit, pushed: true })
    await machineA.sync.pull()
    expect((await machineA.sync.status()).lastRun).toMatchObject({ kind: 'merge', commit: pushed.commit, pushed: false, added: 0 })

    await machineA.sync.configure({ repoUrl: await repository('sync-last-run-other') })
    expect((await machineA.sync.status()).lastRun).toBeUndefined()
  })

  it('counts payload files, not the manifest a read stamps anew', async () => {
    const origin = await repository('sync-preview-files-remote')
    const machineA = await machine('sync-preview-files', origin, tickingClock().now)
    await machineA.sync.push({ message: 'Published' })

    const preview = await machineA.sync.preview()
    expect(preview.components.every(component => !component.changed)).toBe(true)
    expect(preview.files).toMatchObject({ changed: 0, added: 0, removed: 0 })
  })

  it('forgets a saved token when the repository moves to another host', async () => {
    const machineA = await machine('sync-token-host')
    expect(await machineA.sync.configure({ repoUrl: 'https://git.example.com/me/memory.git', token: 'token-for-example' })).toMatchObject({ hasToken: true, credentialSource: 'token' })
    // Another repository on the same host keeps it.
    expect(await machineA.sync.configure({ repoUrl: 'https://git.example.com/me/other.git' })).toMatchObject({ hasToken: true })
    // Another host does not receive it.
    expect(await machineA.sync.configure({ repoUrl: 'https://github.com/me/memory.git' })).toMatchObject({ hasToken: false, credentialSource: 'none' })
    expect(readFileSync(join(machineA.root, 'state', 'sync-git.json'), 'utf8')).not.toContain('token-for-example')
    // A token that comes with the move is the one kept.
    expect(await machineA.sync.configure({ repoUrl: 'https://git.example.com/me/memory.git', token: 'token-again' })).toMatchObject({ hasToken: true })
  })

  it('gives the status probe 20 seconds and an operation the full Git timeout', async () => {
    const timeouts: Array<{ command: string; timeoutMs: number }> = []
    const recording: ProcessRunner = async (command, args, options) => {
      const name = ['ls-remote', 'push', 'fetch'].find(candidate => args.includes(candidate))
      if (name !== undefined) timeouts.push({ command: name, timeoutMs: options.timeoutMs })
      return gitHub.runner(command, args, options)
    }
    const origin = await repository('sync-timeout-remote')
    const machineA = await machine('sync-timeout', origin, now, recording)
    await machineA.sync.status()
    expect(timeouts).toEqual([{ command: 'ls-remote', timeoutMs: 20_000 }])
    timeouts.length = 0
    await machineA.sync.push({ message: 'Timed' })
    expect(timeouts.every(entry => entry.timeoutMs === 120_000)).toBe(true)
    expect(timeouts.map(entry => entry.command)).toContain('push')
  })

  it('initializes the mirror without the option Git 2.28 introduced', async () => {
    const calls: string[][] = []
    const recording: ProcessRunner = async (command, args, options) => {
      calls.push([...args])
      return gitHub.runner(command, args, options)
    }
    const origin = await repository('sync-init-remote')
    const machineA = await machine('sync-init', origin, now, recording)
    await machineA.sync.push({ message: 'Initialized' })

    const init = calls.find(args => args.includes('init'))
    expect(init).toBeDefined()
    expect(init?.some(argument => argument.startsWith('--initial-branch'))).toBe(false)
    expect((await git(['branch', '--list'], origin)).trim()).toBe('mnemon-sync')
  })
})

describe('Mnemon Git sync failures', () => {
  it('states the failure kinds Git reports in its own words', () => {
    expect(remoteIssueOf("fatal: '/x.git' does not appear to be a git repository")).toBe('not-found')
    expect(remoteIssueOf("remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found")).toBe('not-found')
    expect(remoteIssueOf("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe('auth')
    expect(remoteIssueOf('git@github.com: Permission denied (publickey).')).toBe('auth')
    expect(remoteIssueOf("fatal: unable to access 'https://example.invalid/x.git/': Could not resolve host: example.invalid")).toBe('network')
    expect(remoteIssueOf('git did not respond within 20000ms')).toBe('timeout')
    expect(remoteIssueOf('fatal: something else entirely')).toBe('unknown')
  })
})

/** A branch holding a commit but no Mnemon payload. */
describe('Git sync ZIP pre-inflate validation', () => {
  // Exercise the real inflater with valid tiny archives; malicious declared sizes
  // are rejected from the central-directory metadata before any large allocation.
  function declaredSize(archive: Uint8Array, bytes: number): Uint8Array {
    const changed = archive.slice()
    const view = new DataView(changed.buffer, changed.byteOffset, changed.byteLength)
    for (let offset = 0; offset < changed.length - 46; offset++) {
      if (view.getUint32(offset, true) === 0x02014b50) {
        view.setUint32(offset + 24, bytes, true)
        return changed
      }
    }
    throw new Error('fixture central directory not found')
  }

  it.each([0, 6] as const)('preserves ordinary files and ignores safe directory entries at compression level %s', level => {
    const bytes = new Uint8Array([1, 2, 3])
    const result = unpack(zipSync({ 'payload/': new Uint8Array(), 'payload/runtime/memories.json': bytes }, { level }))
    expect(Object.keys(result)).toEqual(['payload/runtime/memories.json'])
    expect(result['payload/runtime/memories.json']).toEqual(bytes)
  })

  it.each(['../escape', '/absolute', 'a/../../escape', 'C:/absolute', 'a\\escape', 'a//b', 'a/./b', 'a\0b'])('rejects unsafe entry %s', path => {
    expect(() => unpack(zipSync({ [path]: new Uint8Array([1]) }))).toThrow('not a readable archive')
  })

  it('rejects a declared oversized entry before inflation', () => {
    const archive = zipSync({ 'payload/huge': new Uint8Array([1]) })
    expect(() => unpack(declaredSize(archive, 128 * 1024 * 1024 + 1))).toThrow('not a readable archive')
  })

  it.each([1, 1025])('rejects a stored entry whose declared size %s disagrees with the bytes copied', size => {
    const archive = zipSync({ 'payload/stored': new Uint8Array(1024) }, { level: 0 })
    expect(() => unpack(declaredSize(archive, size))).toThrow('not a readable archive')
  })

  it('rejects excess file counts even when every file is empty', () => {
    const files = Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [`payload/f${i}`, new Uint8Array()]))
    expect(() => unpack(zipSync(files))).toThrow('not a readable archive')
  })
})
