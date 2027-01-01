import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../../src/host/config.ts'
import { MnemonPackManager } from '../../src/host/pack.ts'
import { createStorageRoot } from '../../src/host/storage-root.ts'
import { MnemonGitSync, gitEnvironment } from '../../src/host/git-sync.ts'
import type { ProcessRunner } from '../../src/host/process.ts'
import { MnemonMachineStore } from '../../src/host/machine-identity.ts'
import { sourceFixture } from '../fixtures/sources.ts'
import { createInMemoryGitHub } from './in-memory-git.ts'
import { sqlite as nodeSqlite, writeSpace } from '../../plugins/dsh-mnemon-source-memory-spaces/tests/memory-space-db.ts'

export { nodeSqlite }
export const GONE_PID = 2 ** 22 + 12_345
export const available = true
export const now = () => new Date('2026-08-14T12:00:00.000Z')

export interface DocumentEntry {
  id: string
  title: string
  relativePath: string
  revision: number
  status: string
  contentHash: string
  filename: string
  sizeBytes: number
  updatedAt: string
  archiveSummary?: string
}

export function createGitSyncHarness() {
  const directories: string[] = []
  const releases: Array<() => Promise<void>> = []
  const gitHub = createInMemoryGitHub()

  async function git(args: string[], cwd?: string): Promise<string> {
    const result = await gitHub.runner('git', args, { timeoutMs: 60_000, env: gitEnvironment(), ...(cwd === undefined ? {} : { cwd }), label: 'git' })
    if (result.exitCode !== 0) throw new Error('git ' + args.join(' ') + ': ' + result.stderr)
    return result.stdout
  }

  function temporary(label: string): string {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-mnemon-' + label + '-'))
    directories.push(directory)
    return directory
  }

  function tickingClock(): { now: () => Date; reads: () => number } {
    let elapsed = 0
    return {
      now: () => new Date(Date.parse('2026-08-14T12:00:00.000Z') + (elapsed += 1_000)),
      reads: () => elapsed,
    }
  }

  function entriesOf(root: string): string[] {
    const path = join(root, 'runtime', 'memories.json')
    if (!existsSync(path)) return []
    return (JSON.parse(readFileSync(path, 'utf8')) as { entries: { content: string }[] }).entries.map(entry => entry.content)
  }

  function identityOf(root: string): { id: string; label: string } {
    return new MnemonMachineStore({ effectiveDataDir: () => root }).read()
  }

  async function machine(label: string, repo?: string, clock: () => Date = now, run?: ProcessRunner) {
    const root = temporary(label)
    const workspace = temporary(label + '-workspace')
    const config = resolveConfig({ storageScope: 'custom', dataDir: root, cliPath: '/fake/mnemon', syncEnabled: true })
    const runner = createStorageRoot(config)
    const sources = await sourceFixture({ dataDir: root, workspace })
    releases.push(sources.dispose)
    const packs = new MnemonPackManager(runner, config, undefined, clock)
    const sync = new MnemonGitSync(runner, config, packs, run ?? gitHub.runner, clock)
    if (repo !== undefined) sync.configure({ repoUrl: repo })
    return { root, workspace, runner, config, packs, sync, sources }
  }

  function seedSpace(root: string): void {
    const data = join(root, 'data')
    mkdirSync(join(data, 'default'), { recursive: true })
    writeSpace(join(data, 'default', 'mnemon.db'), { insights: [{ id: 'i-1', content: 'The gateway routes by model family' }] })
    const at = '2026-10-05T08:37:12.218Z'
    writeFileSync(join(data, '.dsh-memory-bodies.json'), JSON.stringify({ version: 1, bodies: [{ id: 'default', name: 'Default', description: '', active: true, createdAt: at, updatedAt: at }] }, null, 2) + '\n')
  }

  async function withEnvironment(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
    const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      await run()
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  async function withGitIdentity(name: string, email: string, run: () => Promise<void>): Promise<void> {
    const keys = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']
    const saved = keys.map(key => process.env[key])
    for (const key of keys) process.env[key] = key === 'GIT_AUTHOR_NAME' || key === 'GIT_COMMITTER_NAME' ? name : email
    try {
      await run()
    } finally {
      keys.forEach((key, index) => {
        const value = saved[index]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      })
    }
  }

  function documentsOf(root: string): DocumentEntry[] {
    const path = join(root, 'documents', 'index.json')
    if (!existsSync(path)) return []
    return (JSON.parse(readFileSync(path, 'utf8')) as { documents: DocumentEntry[] }).documents
  }

  function textOf(root: string, id: string): string {
    const document = documentsOf(root).find(entry => entry.id === id)
    if (document === undefined) throw new Error('document not found: ' + id)
    return readFileSync(join(root, document.relativePath), 'utf8')
  }

  function agreementOf(root: string): string {
    return join(root, 'state', 'sync', 'base.json')
  }

  async function editDocument(target: Awaited<ReturnType<typeof machine>>, id: string, content: string): Promise<void> {
    await target.sources.documents.read('snapshot')
    await target.sources.documents.mutate('mutate', { action: 'update', id, content }, { confirmed: true })
  }

  async function repository(label: string): Promise<string> {
    const directory = join(temporary(label), 'sync.git')
    await git(['init', '--bare', '--quiet', directory])
    return directory
  }

  async function withGitConfiguration(run: (global: string) => Promise<void>): Promise<void> {
    const global = join(temporary('sync-author-config'), 'gitconfig')
    writeFileSync(global, '')
    await withEnvironment({
      GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
      EMAIL: undefined, GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
    }, async () => run(global))
  }

  function requireCorporateAuthor(origin: string): void {
    gitHub.setPreReceiveHook(origin, (commits) => {
      for (const commit of commits) {
        if (commit.author !== 'Corporate User <employee@company.example>') {
          return `Commit author rejected by policy: ${commit.author}`
        }
      }
      return undefined
    })
  }

  async function unrelatedCommit(origin: string): Promise<string> {
    const work = join(temporary('sync-unrelated'), 'work')
    await git(['clone', '--quiet', origin, work])
    writeFileSync(join(work, 'README.md'), '# Unrelated\n')
    await git(['add', 'README.md'], work)
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'Unrelated'], work)
    await git(['push', '--quiet', 'origin', 'HEAD:refs/heads/mnemon-sync'], work)
    return work
  }

  async function cleanup(): Promise<void> {
    for (const release of releases.splice(0)) await release()
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
    gitHub.reset()
  }

  return {
    gitHub, git, temporary, tickingClock, entriesOf, identityOf, machine, seedSpace,
    withEnvironment, withGitIdentity, withGitConfiguration, documentsOf, textOf,
    agreementOf, editDocument, repository, requireCorporateAuthor, unrelatedCommit, cleanup,
  }
}
