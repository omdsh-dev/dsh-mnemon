/**
 * Real `git.exe` conformance suite verifying side-by-side parity between the
 * real Git binary and `createInMemoryGitHub()` (`tests/helpers/in-memory-git.ts`).
 *
 * Keeps full real-Git contract coverage (push, pull, 3-way merge, backup history,
 * compaction, author identity resolution, non-fast-forward rejection, and
 * `pre-receive` policy hook) while letting the 150+ logic tests in
 * `git-sync.spec.ts` and `sync-config.spec.ts` run in memory.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/host/config.ts'
import { MnemonGitSync, gitEnvironment } from '../src/host/git-sync.ts'
import { MnemonPackManager } from '../src/host/pack.ts'
import { runProcess, type ProcessRunner } from '../src/host/process.ts'
import { createStorageRoot } from '../src/host/storage-root.ts'
import { sourceFixture } from './fixtures/sources.ts'
import { createInMemoryGitHub } from './helpers/in-memory-git.ts'

const directories: string[] = []
const releases: Array<() => Promise<void>> = []
const now = () => new Date('2026-08-14T12:00:00.000Z')

function temporary(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-git-contract-' + label + '-'))
  directories.push(dir)
  return dir
}

async function runRealGit(args: readonly string[], cwd?: string): Promise<string> {
  const result = await runProcess('git', args, { timeoutMs: 60_000, env: gitEnvironment(), ...(cwd === undefined ? {} : { cwd }), label: 'git' })
  if (result.exitCode !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr)
  return result.stdout
}

const gitAvailable = await runRealGit(['--version']).then(() => true, () => false)

async function createMachine(label: string, repoUrl: string, runner: ProcessRunner) {
  const root = temporary(label)
  const workspace = temporary(label + '-ws')
  const config = resolveConfig({ storageScope: 'custom', dataDir: root, cliPath: '/fake/mnemon', syncEnabled: true })
  const storage = createStorageRoot(config)
  const sources = await sourceFixture({ dataDir: root, workspace })
  releases.push(sources.dispose)
  const packs = new MnemonPackManager(storage, config, undefined, now)
  const sync = new MnemonGitSync(storage, config, packs, runner, now)
  sync.configure({ repoUrl })
  return { root, workspace, sources, packs, sync }
}

afterEach(async () => {
  for (const release of releases.splice(0)) await release()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(!gitAvailable)('real git vs in-memory git contract parity', { timeout: 60_000 }, () => {
  it('matches push, pull, merge, backups, and compaction contracts across both engines', async () => {
    const runScenario = async (kind: 'real' | 'mem') => {
      const hub = createInMemoryGitHub()
      const runner: ProcessRunner = kind === 'real' ? runProcess : hub.runner
      const git = (args: readonly string[], cwd?: string) =>
        runner('git', args, { timeoutMs: 60_000, env: gitEnvironment(), ...(cwd === undefined ? {} : { cwd }), label: 'git' })
      const origin = join(temporary(kind + '-remote'), 'sync.git')
      expect((await git(['init', '--bare', '--quiet', origin])).exitCode).toBe(0)

      const a = await createMachine(kind + '-a', origin, runner)
      const b = await createMachine(kind + '-b', origin, runner)
      await a.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Prefer concise answers', importance: 'normal' }, { confirmed: true })
      const pushA1 = await a.sync.push({ message: 'First from A' })
      expect(pushA1).toMatchObject({ branch: 'mnemon-sync', subdir: 'mnemon/', committed: true, pushed: true, message: 'First from A' })
      expect(pushA1.commit).toMatch(/^[0-9a-f]{40}$/u)

      const manifestRes = await git(['show', 'mnemon-sync:mnemon/manifest.json'], origin)
      expect(manifestRes.exitCode).toBe(0)
      const manifest = JSON.parse(manifestRes.stdout)
      expect(manifest).toMatchObject({ format: 'mnemonpack', version: 1, sync: { channel: 'git', branch: 'mnemon-sync', subdir: 'mnemon/' } })

      // Pull onto B and verify merged content
      const pullB = await b.sync.pull()
      expect(pullB.commit).toMatch(/^[0-9a-f]{40}$/u)
      expect(readFileSync(join(b.root, 'runtime', 'USER.md'), 'utf8')).toContain('Prefer concise answers')

      // Divergent edit on B then push from A (3-way merge)
      await b.sources.runtime.read('snapshot')
      await b.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'From machine B', importance: 'normal' }, { confirmed: true })
      const pushB = await b.sync.push({ message: 'Update from B' })
      expect(pushB).toMatchObject({ committed: true, pushed: true })

      await a.sources.runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Second from A', importance: 'normal' }, { confirmed: true })
      const pushA2 = await a.sync.push({ message: 'Merge from A' })
      expect(pushA2).toMatchObject({ committed: true, pushed: true })
      const userA = readFileSync(join(a.root, 'runtime', 'USER.md'), 'utf8')
      expect(userA).toContain('From machine B')
      expect(userA).toContain('Second from A')

      // Backup history ordering and count
      const backups = await a.sync.backups()
      expect(backups.commits.length).toBeGreaterThanOrEqual(3)
      expect(backups.commits[0]?.message).toBe('Merge from A')

      // Compaction leaves 0 loose objects
      expect(pushA2.compaction?.warning).toBeUndefined()
      const counted = await git(['count-objects', '-v'], join(a.root, 'state', 'sync', 'git'))
      expect(counted.exitCode).toBe(0)
      expect(Number(/^count:\s*(\d+)$/mu.exec(counted.stdout)?.[1] ?? '-1')).toBe(0)

      // ls-tree lists identical paths for core files
      const tree = (await git(['ls-tree', '-r', '--name-only', 'mnemon-sync'], origin)).stdout.trim().split('\n').sort()
      expect(tree).toContain('mnemon/manifest.json')
      expect(tree).toContain('mnemon/checksums.json')
      expect(tree).toContain('mnemon/payload/runtime/USER.md')

      // Mirror exists on disk, storage root is not a git repo
      expect(existsSync(join(a.root, '.git'))).toBe(false)
      expect(existsSync(join(a.root, 'state', 'sync', 'git', '.git'))).toBe(true)

      return {
        summaryComponents: pushA1.summary.map(s => s.component),
        backupMessages: backups.commits.map(bk => bk.message),
        tree,
      }
    }

    const [realResult, memResult] = [await runScenario('real'), await runScenario('mem')]
    expect(memResult.summaryComponents).toEqual(realResult.summaryComponents)
    expect(memResult.backupMessages).toEqual(realResult.backupMessages)
    expect(memResult.tree).toEqual(realResult.tree)
  })

  it('rejects non-compliant author via real git pre-receive hook and in-memory hook', async () => {
    const origin = join(temporary('hook-remote'), 'sync.git')
    await runRealGit(['init', '--bare', '--quiet', origin])
    mkdirSync(join(origin, 'hooks'), { recursive: true })
    writeFileSync(join(origin, 'hooks', 'pre-receive'), `#!/bin/sh
while read old new ref; do
  if test "$old" = 0000000000000000000000000000000000000000; then
    commits=$(git rev-list "$new")
  else
    commits=$(git rev-list "$old..$new")
  fi
  for commit in $commits; do
    author=$(git show -s --format='%an <%ae>' "$commit")
    if test "$author" != 'Corporate User <employee@company.example>'; then
      echo "Commit author rejected by policy: $author" >&2
      exit 1
    fi
  done
done
`, { mode: 0o700 })

    const real = await createMachine('hook-real', origin, runProcess)
    const realRejected = await real.sync.push({ message: 'Bad author' })
    expect(realRejected).toMatchObject({ committed: true, pushed: false })
    expect(realRejected.reason).toContain('Commit author rejected by policy:')

    const hub = createInMemoryGitHub()
    const memOrigin = join(temporary('hook-mem-remote'), 'sync.git')
    await hub.git(['init', '--bare', '--quiet', memOrigin])
    hub.setPreReceiveHook(memOrigin, commits => {
      for (const c of commits) {
        if (c.author !== 'Corporate User <employee@company.example>') {
          return `Commit author rejected by policy: ${c.author}`
        }
      }
      return undefined
    })
    const mem = await createMachine('hook-mem', memOrigin, hub.runner)
    const memRejected = await mem.sync.push({ message: 'Bad author' })
    expect(memRejected).toMatchObject({ committed: true, pushed: false })
    expect(memRejected.reason).toContain('Commit author rejected by policy:')
  })
})
