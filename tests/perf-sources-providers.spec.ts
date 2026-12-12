import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ioCounters = vi.hoisted(() => ({
  active: false,
  readFile: 0,
  writeFile: 0,
  statCalls: 0,
  openCalls: 0,
  sha256: 0,
  yamlParse: 0,
  subprocess: 0,
  reset() {
    this.readFile = 0
    this.writeFile = 0
    this.statCalls = 0
    this.openCalls = 0
    this.sha256 = 0
    this.yamlParse = 0
    this.subprocess = 0
  },
}))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (ioCounters.active) ioCounters.readFile += 1
      return actual.readFileSync(...args)
    }) as typeof actual.readFileSync,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      if (ioCounters.active) ioCounters.readFile += 1
      return actual.readSync(...args)
    }) as typeof actual.readSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (ioCounters.active) ioCounters.writeFile += 1
      return actual.writeFileSync(...args)
    }) as typeof actual.writeFileSync,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      if (ioCounters.active) ioCounters.writeFile += 1
      return actual.writeSync(...args)
    }) as typeof actual.writeSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      if (ioCounters.active) ioCounters.statCalls += 1
      return actual.statSync(...args)
    }) as typeof actual.statSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      if (ioCounters.active) ioCounters.statCalls += 1
      return actual.lstatSync(...args)
    }) as typeof actual.lstatSync,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
      if (ioCounters.active) ioCounters.statCalls += 1
      return actual.fstatSync(...args)
    }) as typeof actual.fstatSync,
    existsSync: ((...args: Parameters<typeof actual.existsSync>) => {
      if (ioCounters.active) ioCounters.statCalls += 1
      return actual.existsSync(...args)
    }) as typeof actual.existsSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      if (ioCounters.active) ioCounters.openCalls += 1
      return actual.openSync(...args)
    }) as typeof actual.openSync,
  }
})

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    createHash: ((...args: Parameters<typeof actual.createHash>) => {
      if (ioCounters.active) ioCounters.sha256 += 1
      return actual.createHash(...args)
    }) as typeof actual.createHash,
  }
})

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      if (ioCounters.active) ioCounters.subprocess += 1
      return actual.execFileSync(...args)
    }) as typeof actual.execFileSync,
  }
})

vi.mock('yaml', async importOriginal => {
  const actual = await importOriginal<typeof import('yaml')>()
  return {
    ...actual,
    parse: ((...args: Parameters<typeof actual.parse>) => {
      if (ioCounters.active) ioCounters.yamlParse += 1
      return actual.parse(...args)
    }) as typeof actual.parse,
  }
})

import { DEFAULT_MEMORY_VIEW_BUDGET } from 'dsh-mnemon/contracts'
import { RuntimeMemoryController } from '../plugins/dsh-mnemon-source-runtime/src/controller.ts'
import { createRuntimeMemorySource } from '../plugins/dsh-mnemon-source-runtime/src/source.ts'
import { resolveGitBranch } from '../plugins/dsh-mnemon-source-runtime/src/git-branch.ts'
import type { RuntimeMemoryEntry } from '../plugins/dsh-mnemon-source-runtime/src/contracts.ts'
import { DocumentController } from '../plugins/dsh-mnemon-source-documents/src/controller.ts'
import { SkillsService } from '../plugins/dsh-mnemon-source-skills/src/service.ts'
import { HolographicProvider } from '../plugins/dsh-mnemon-provider-holographic/src/driver.ts'
import { descriptor as holographicDescriptor } from '../plugins/dsh-mnemon-provider-holographic/src/descriptor.ts'
import { HindsightProvider } from '../plugins/dsh-mnemon-provider-hindsight/src/driver.ts'
import { descriptor as hindsightDescriptor } from '../plugins/dsh-mnemon-provider-hindsight/src/descriptor.ts'
import { createMemorySpaceProviderFixture } from '../plugins/dsh-mnemon-source-memory-spaces/src/testing.ts'
import { createRunner } from '../plugins/dsh-mnemon-source-memory-spaces/src/runner.ts'
import { resolveMemorySpacesConfig } from '../plugins/dsh-mnemon-source-memory-spaces/src/config.ts'
import { createRegistry, createService } from '../plugins/dsh-mnemon-source-memory-spaces/tests/providers.ts'
import { MemoryProviderAdapterRegistry } from '../plugins/dsh-mnemon-source-memory-spaces/src/providers/registry.ts'
import { NORMALIZED_RELEVANCE_SCORE } from '../plugins/dsh-mnemon-source-memory-spaces/src/providers/adapter.ts'

interface WorkCounts {
  readFile: number
  writeFile: number
  statCalls: number
  openCalls: number
  sha256: number
  yamlParse: number
  subprocess: number
  jsonParse: number
  jsonStringify: number
  byteLengthCalls: number
  dateParse: number
  localeLower: number
}

const FIXED_DATE = new Date('2026-10-03T00:00:00.000Z')
const fixedClock = () => FIXED_DATE
const temporaryRoots: string[] = []

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temporaryRoots.push(dir)
  return dir
}

afterEach(() => {
  ioCounters.active = false
  vi.restoreAllMocks()
  for (const dir of temporaryRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function measureWork<T>(operation: () => T | Promise<T>): Promise<{ result: T; work: WorkCounts }> {
  let jsonParse = 0
  let jsonStringify = 0
  let byteLengthCalls = 0
  let dateParse = 0
  let localeLower = 0

  const originalParse = JSON.parse
  const originalStringify = JSON.stringify
  const originalByteLength = Buffer.byteLength
  const originalDateParse = Date.parse
  const originalLocaleLower = String.prototype.toLocaleLowerCase

  const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation(((...args: Parameters<typeof JSON.parse>) => {
    jsonParse += 1
    return originalParse(...args)
  }) as typeof JSON.parse)
  const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation(((...args: Parameters<typeof JSON.stringify>) => {
    jsonStringify += 1
    return originalStringify(...args)
  }) as typeof JSON.stringify)
  const byteLengthSpy = vi.spyOn(Buffer, 'byteLength').mockImplementation(((
    value: string | NodeJS.ArrayBufferView | ArrayBuffer | SharedArrayBuffer,
    encoding?: BufferEncoding,
  ) => {
    byteLengthCalls += 1
    return originalByteLength(value, encoding)
  }) as typeof Buffer.byteLength)
  const dateParseSpy = vi.spyOn(Date, 'parse').mockImplementation(((value: string) => {
    dateParse += 1
    return originalDateParse(value)
  }) as typeof Date.parse)
  const localeLowerSpy = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (
    this: string,
    locales?: Intl.LocalesArgument,
  ) {
    localeLower += 1
    return originalLocaleLower.call(this, locales)
  })

  ioCounters.reset()
  ioCounters.active = true
  try {
    const result = await operation()
    return {
      result,
      work: {
        readFile: ioCounters.readFile,
        writeFile: ioCounters.writeFile,
        statCalls: ioCounters.statCalls,
        openCalls: ioCounters.openCalls,
        sha256: ioCounters.sha256,
        yamlParse: ioCounters.yamlParse,
        subprocess: ioCounters.subprocess,
        jsonParse,
        jsonStringify,
        byteLengthCalls,
        dateParse,
        localeLower,
      },
    }
  } finally {
    ioCounters.active = false
    parseSpy.mockRestore()
    stringifySpy.mockRestore()
    byteLengthSpy.mockRestore()
    dateParseSpy.mockRestore()
    localeLowerSpy.mockRestore()
  }
}

describe('Runtime Source structural complexity and cache invalidation', () => {
  it.each([1, 10, 100])('eliminates redundant disk reads, locks, hashes, and subprocesses at N=%i', async n => {
    const directory = createTempDir(`perf-runtime-${n}-`)
    const nonGitWorkspace = join(directory, 'non-git-workspace')
    mkdirSync(nonGitWorkspace, { recursive: true })

    const branchMeasured = await measureWork(() => resolveGitBranch(nonGitWorkspace))
    expect(branchMeasured.result).toBeUndefined()
    expect(branchMeasured.work.subprocess).toBe(0)

    const controller = new RuntimeMemoryController(
      { effectiveDataDir: () => directory },
      fixedClock,
      { memory: 1_048_576, user: 1_048_576 },
    )
    const entries: RuntimeMemoryEntry[] = Array.from({ length: n }, (_, index) => ({
      content: `Synthetic runtime fact ${index} for branch projection`,
      target: 'memory',
      importance: index % 3 === 0 ? 'critical' : index % 3 === 1 ? 'normal' : 'low',
      created_at: FIXED_DATE.toISOString(),
      updated_at: FIXED_DATE.toISOString(),
      branches: ['main'],
    }))
    const seed = JSON.stringify({
      version: 1,
      entries: [...entries, { ...entries[0]!, content: 'remove sentinel entry' }],
    })
    writeFileSync(controller.sourcePath, seed)

    const initialSnapshot = controller.snapshot()
    controller.contextProjection('main')

    const warmSnapshot = await measureWork(() => controller.snapshot())
    expect(warmSnapshot.result.entries).toHaveLength(n + 1)
    expect(warmSnapshot.work.readFile).toBe(0)
    expect(warmSnapshot.work.jsonParse).toBe(0)
    expect(warmSnapshot.work.jsonStringify).toBe(0)
    expect(warmSnapshot.work.sha256).toBe(0)

    const warmProjection = await measureWork(() => controller.contextProjection('main'))
    expect(warmProjection.result.entries).toHaveLength(n + 1)
    expect(warmProjection.work.readFile).toBe(0)
    expect(warmProjection.work.openCalls).toBe(0)
    expect(warmProjection.work.jsonParse).toBe(0)
    expect(warmProjection.work.jsonStringify).toBe(0)
    expect(warmProjection.work.sha256).toBe(0)
    expect(warmProjection.work.dateParse).toBe(0)

    const source = createRuntimeMemorySource({
      dataDir: directory,
      memoryLimitBytes: 1_048_576,
      userLimitBytes: 1_048_576,
    }).create({
      sourceInstanceKey: 'source:runtime',
      provenance: { packageName: 'dsh-mnemon-source-runtime', entryId: 'runtime' },
    })
    const runTurn = async () => {
      const scope = { storage: 'custom' as const, workspaceId: nonGitWorkspace }
      const facts = await source.facts({ scope, scenario: 'agent.root-turn', budget: DEFAULT_MEMORY_VIEW_BUDGET })
      return await source.project({
        scope,
        sourceInstanceKey: 'source:runtime',
        expectedRevision: facts.revision,
        includeProjection: true,
        mode: 'eager',
        maxCharacters: 65_536,
      })
    }
    await runTurn()
    const warmTurn = await measureWork(runTurn)
    expect(warmTurn.work.subprocess).toBe(0)
    expect(warmTurn.work.readFile).toBe(0)
    expect(warmTurn.work.openCalls).toBe(0)
    expect(warmTurn.work.sha256).toBe(0)
    expect(warmTurn.work.jsonStringify).toBe(0)
    expect(warmTurn.work.dateParse).toBe(0)

    writeFileSync(controller.sourcePath, seed)
    const compacted = await measureWork(() =>
      controller.compactAndMutate(
        initialSnapshot.revision,
        { action: 'remove', target: 'memory', oldText: 'remove sentinel entry' },
        entries,
      ),
    )
    expect(compacted.result.entryCount).toBe(n)
    expect(compacted.work.byteLengthCalls).toBeLessThanOrEqual(n + 2)
    expect(compacted.work.jsonStringify).toBeLessThanOrEqual(4)
  })

  it('invalidates caches on external source rewrites, repairs damaged projections, and rejects corrupt JSON', async () => {
    const directory = createTempDir('perf-runtime-invalidation-')
    const controller = new RuntimeMemoryController({ effectiveDataDir: () => directory }, fixedClock)
    await controller.mutate({ action: 'add', target: 'memory', content: 'Initial committed memory' })
    const before = controller.snapshot()

    writeFileSync(
      controller.sourcePath,
      JSON.stringify({
        version: 1,
        entries: [{
          content: 'Externally rewritten memory',
          target: 'memory',
          importance: 'critical',
          created_at: FIXED_DATE.toISOString(),
          updated_at: FIXED_DATE.toISOString(),
        }],
      }),
    )
    const afterRewrite = controller.snapshot()
    expect(afterRewrite.revision).not.toBe(before.revision)
    expect(afterRewrite.entries.map(entry => entry.content)).toEqual(['Externally rewritten memory'])

    writeFileSync(controller.memoryPath, 'corrupted external projection\n')
    const projected = controller.contextProjection()
    expect(projected.text).toContain('Externally rewritten memory')
    expect(readFileSync(controller.memoryPath, 'utf8')).toBe('Externally rewritten memory\n')

    writeFileSync(controller.sourcePath, '{damaged-json')
    expect(() => controller.snapshot()).toThrow(/unreadable/u)
  })
})

describe('Documents Source structural complexity and cache invalidation', () => {
  it.each([1, 10, 100])('serves warm catalog and search without re-reading or re-hashing N=%i files', async n => {
    const directory = createTempDir(`perf-documents-${n}-`)
    const controller = new DocumentController(directory, 16 * 1024 * 1024, fixedClock)
    for (let index = 0; index < n; index += 1) {
      await controller.mutate({
        action: 'create',
        title: `Storage ${index}`,
        description: 'Synthetic architecture summary',
        content: `${'## Storage schema durable query. '.repeat(32)} Record ${index}`,
      })
    }

    controller.catalog()
    const warmCatalog = await measureWork(() => controller.catalog())
    expect(warmCatalog.result.total).toBe(n)
    expect(warmCatalog.work.readFile).toBe(0)
    expect(warmCatalog.work.jsonParse).toBe(0)
    expect(warmCatalog.work.sha256).toBe(0)

    await controller.search('storage schema', { limit: 10 })
    const warmSearch = await measureWork(() => controller.search('storage schema', { limit: 10 }))
    expect(warmSearch.result.results.length).toBe(Math.min(10, n))
    expect(warmSearch.work.readFile).toBe(0)
    expect(warmSearch.work.writeFile).toBe(0)
    expect(warmSearch.work.sha256).toBe(0)
    expect(warmSearch.work.jsonParse).toBe(0)
    expect(warmSearch.work.dateParse).toBe(0)
    expect(warmSearch.work.localeLower).toBeLessThanOrEqual(2)
  })

  it('observes external document edits, mtime-restored rewrites, missing files, directories, and corrupt index', async () => {
    const directory = createTempDir('perf-documents-invalidation-')
    const controller = new DocumentController(directory, 16 * 1024 * 1024, fixedClock)
    const first = await controller.mutate({ action: 'create', title: 'Doc Alpha', content: 'Original story alpha.' })
    const second = await controller.mutate({ action: 'create', title: 'Doc Beta', content: 'Original story beta.' })
    await controller.search('story')

    const firstPath = join(controller.workspaceRoot, first.document.relativePath)
    const originalMarkdown = readFileSync(firstPath, 'utf8')
    const statBefore = statSync(firstPath)
    const sameLengthEdit = originalMarkdown.replace('Original story alpha.', 'Modified story alpha.')
    writeFileSync(firstPath, sameLengthEdit)
    utimesSync(firstPath, statBefore.atime, statBefore.mtime)

    const updatedSearch = await controller.search('Modified')
    expect(updatedSearch.results.map(item => item.id)).toEqual([first.document.id])

    const secondPath = join(controller.workspaceRoot, second.document.relativePath)
    rmSync(secondPath)
    const missingSkipped = await controller.search('story')
    expect(missingSkipped.results.map(item => item.id)).toEqual([first.document.id])

    mkdirSync(secondPath)
    await expect(controller.search('story')).rejects.toThrow()
    rmSync(secondPath, { recursive: true, force: true })

    writeFileSync(controller.indexPath, '{corrupt')
    expect(() => controller.catalog()).toThrow()
  })
})

describe('Skills Source structural complexity and cache invalidation', () => {
  it.each([1, 10, 100])('consolidates catalogView, overview, suggestions, and marketView linearly at N=%i', async n => {
    const directory = createTempDir(`perf-skills-${n}-`)
    const dshHome = join(directory, 'dsh-home')
    const agentsHome = join(directory, 'agents-home')
    const workspace = join(directory, 'project')
    mkdirSync(join(workspace, '.git'), { recursive: true })

    for (let index = 0; index < n; index += 1) {
      const skillDir = join(dshHome, 'skills', `skill-${index}`)
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: skill-${index}\ndescription: Skill ${index} description.\n---\n\n# skill-${index}\n`,
      )
    }

    const service = new SkillsService(join(directory, 'data'), { dshHome, agentsHome }, fixedClock)
    service.store.saveLedger({
      version: 1,
      generation: 1,
      suggestions: Array.from({ length: n }, (_, index) => ({
        id: `sug-${index}`,
        skillName: `skill-${index}`,
        skillKey: `user-dsh:skill-${index}`,
        action: 'update' as const,
        summary: `Improve skill ${index}`,
        confidence: 0.9,
        signals: ['correction' as const],
        evidence: [{ trajectoryId: `traj-${index}`, steps: [1, 2] }],
        sourceSessionId: `sess-${index}`,
        reviewId: `rev-${index}`,
        status: 'pending' as const,
        createdAt: FIXED_DATE.toISOString(),
        updatedAt: '2099-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
      })),
      drafts: [],
      reviews: [],
      versions: [],
      trajectories: Array.from({ length: n }, (_, index) => ({
        id: `traj-${index}`,
        sessionId: `sess-${index}`,
        startedAt: FIXED_DATE.toISOString(),
        endedAt: FIXED_DATE.toISOString(),
        stats: { turns: 2, userCharacters: 80, toolCalls: 1, toolFailures: 0, uniqueTools: 1, skills: [`skill-${index}`] },
        annotationCount: 1,
        signals: ['correction' as const],
        suggestionIds: [`sug-${index}`],
        caseIds: [`case-${index}`],
        reviewId: `rev-${index}`,
        outcome: 'suggested' as const,
        pinned: false,
        createdAt: FIXED_DATE.toISOString(),
      })),
      installs: Array.from({ length: n }, (_, index) => ({
        skillKey: `user-dsh:skill-${index}`,
        registryId: 'custom-reg',
        name: `skill-${index}`,
        version: '1.0.0',
        source: { type: 'github' as const, repo: 'org/repo', path: `skills/skill-${index}` },
        hash: 'abc',
        files: 1,
        installedAt: FIXED_DATE.toISOString(),
      })),
    })
    service.store.writeEvals({
      version: 1,
      cases: Array.from({ length: n }, (_, index) => ({
        id: `case-${index}`,
        skillName: `skill-${index}`,
        title: `Case ${index}`,
        prompt: `Prompt ${index}`,
        checks: [{ id: `chk-${index}`, text: 'Check', must: true }],
        origin: { kind: 'manual' as const },
        enabled: true,
        createdAt: FIXED_DATE.toISOString(),
        updatedAt: FIXED_DATE.toISOString(),
      })),
      runs: Array.from({ length: n }, (_, index) => ({
        id: `run-${index}`,
        skillName: `skill-${index}`,
        target: { kind: 'current' as const, skillKey: `user-dsh:skill-${index}`, hash: 'abc' },
        status: 'completed' as const,
        progress: { done: 1, total: 1 },
        caseIds: [`case-${index}`],
        casesHash: 'cases-hash',
        results: [],
        passRate: 1,
        score: 0.9,
        startedAt: FIXED_DATE.toISOString(),
        finishedAt: FIXED_DATE.toISOString(),
      })),
    })
    service.store.saveRegistries([{ id: 'custom-reg', kind: 'catalog', location: 'https://example.com/reg.json', enabled: true, builtin: false }])
    service.store.saveRegistryCache('custom-reg', {
      fetchedAt: FIXED_DATE.toISOString(),
      registry: {
        version: 1,
        id: 'custom-reg',
        name: 'Custom',
        skills: Array.from({ length: n }, (_, index) => ({
          name: `skill-${index}`,
          description: `Market ${index}`,
          version: '1.0.0',
          source: { type: 'github' as const, repo: 'org/repo', path: `skills/skill-${index}` },
        })),
      },
    })

    service.catalogView(workspace)
    service.overview(workspace)
    service.suggestions()
    service.marketView(workspace)

    const warmCatalog = await measureWork(() => service.catalogView(workspace))
    expect(warmCatalog.result.skills).toHaveLength(n)
    expect(warmCatalog.work.readFile).toBe(0)
    expect(warmCatalog.work.yamlParse).toBe(0)
    expect(warmCatalog.work.sha256).toBe(0)
    expect(warmCatalog.work.jsonParse).toBe(0)

    const warmOverview = await measureWork(() => service.overview(workspace))
    expect(warmOverview.result.counts.skills).toBe(n)
    expect(warmOverview.work.readFile).toBe(0)
    expect(warmOverview.work.yamlParse).toBe(0)
    expect(warmOverview.work.jsonParse).toBe(0)

    const warmSuggestions = await measureWork(() => service.suggestions())
    expect(warmSuggestions.result).toHaveLength(n)
    expect(warmSuggestions.work.readFile).toBe(0)
    expect(warmSuggestions.work.jsonParse).toBe(0)

    const warmMarket = await measureWork(() => service.marketView(workspace))
    expect(warmMarket.result.items.length).toBeGreaterThanOrEqual(n)
    expect(warmMarket.work.readFile).toBe(0)
    expect(warmMarket.work.yamlParse).toBe(0)
    expect(warmMarket.work.jsonParse).toBe(0)
  })

  it('invalidates cached skill parses and ledger state when disk files are rewritten or damaged', () => {
    const directory = createTempDir('perf-skills-invalidation-')
    const dshHome = join(directory, 'dsh-home')
    const skillPath = join(dshHome, 'skills', 'alpha', 'SKILL.md')
    mkdirSync(join(dshHome, 'skills', 'alpha'), { recursive: true })
    writeFileSync(skillPath, '---\nname: alpha\ndescription: First description.\n---\n\n# alpha\n')

    const service = new SkillsService(join(directory, 'data'), { dshHome, agentsHome: join(directory, 'agents') }, fixedClock)
    expect(service.catalogView(undefined).skills[0]?.description).toBe('First description.')

    writeFileSync(skillPath, '---\nname: alpha\ndescription: Externally updated description.\n---\n\n# alpha\n')
    expect(service.catalogView(undefined).skills[0]?.description).toBe('Externally updated description.')

    writeFileSync(skillPath, '---\nname: INVALID NAME!\ndescription: Broken.\n---\n')
    const broken = service.catalogView(undefined)
    expect(broken.skills).toHaveLength(0)
    expect(broken.problems).toHaveLength(1)

    service.store.saveLedger({
      version: 1,
      generation: 1,
      suggestions: [],
      drafts: [],
      reviews: [],
      versions: [],
      trajectories: [],
      installs: [],
    })
    expect(service.suggestions()).toEqual([])
    writeFileSync(join(directory, 'data', 'skills', 'ledger.json'), '{broken')
    expect(() => service.suggestions()).toThrow(/unreadable/u)
  })
})

describe('Memory Spaces & Providers structural complexity and cache invalidation', () => {
  it.each([1, 10, 100])('scales discovery, recall, batch writes, Holographic, and Hindsight BFS linearly at N=%i', async n => {
    const directory = createTempDir(`perf-spaces-${n}-`)

    const holoPath = join(directory, 'holographic.json')
    const holoFixture = createMemorySpaceProviderFixture(holographicDescriptor, { dataPath: holoPath }, { dataDir: directory })
    const holoProvider = new HolographicProvider(holoFixture.authority)
    const facts = Array.from({ length: n }, (_, index) => ({
      id: `fact-${index}`,
      content: `Storage schema ${index} durable decision`,
      category: 'fact',
      tags: ['storage'],
      entities: [`Entity${index % 5}`],
      trustScore: 0.8,
      createdAt: FIXED_DATE.toISOString(),
      updatedAt: FIXED_DATE.toISOString(),
    }))
    writeFileSync(holoPath, JSON.stringify({ version: 1, facts }))

    await holoProvider.search(holoFixture.body, { query: 'storage schema', limit: 10 })
    const warmHoloSearch = await measureWork(() => holoProvider.search(holoFixture.body, { query: 'storage schema', limit: 10 }))
    expect(warmHoloSearch.result.results.length).toBe(Math.min(10, n))
    expect(warmHoloSearch.work.readFile).toBe(0)
    expect(warmHoloSearch.work.jsonParse).toBe(0)
    expect(warmHoloSearch.work.localeLower).toBeLessThanOrEqual(2)

    const warmHoloRelated = await measureWork(() => holoProvider.related(holoFixture.body, 'fact-0', 2))
    expect(warmHoloRelated.work.readFile).toBe(0)
    expect(warmHoloRelated.work.jsonParse).toBe(0)
    expect(warmHoloRelated.work.localeLower).toBeLessThanOrEqual(1)

    const hsFixture = createMemorySpaceProviderFixture(
      hindsightDescriptor,
      { endpoint: 'https://hindsight.example', bankId: 'bank-1', budget: 'mid' },
      { dataDir: directory },
    )
    const hsPayload = JSON.stringify({
      nodes: Array.from({ length: n }, (_, index) => ({ data: { id: `hs-${index}`, text: `Node ${index}` } })),
      edges: Array.from({ length: n }, (_, index) => ({
        data: { source: `hs-${index}`, target: `hs-${(index + 1) % n}`, linkType: 'semantic' },
      })),
    })
    let edgeVisits = 0
    const hsProvider = new HindsightProvider(hsFixture.authority, {
      fetch: async () => new Response(hsPayload, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    })
    const originalGraph = hsProvider.graph.bind(hsProvider)
    hsProvider.graph = async (body, signal) => {
      const snapshot = await originalGraph(body, signal)
      return {
        ...snapshot,
        edges: snapshot.edges.map(edge => {
          const sourceId = edge.sourceId
          const wrapped = { ...edge }
          Object.defineProperty(wrapped, 'sourceId', {
            enumerable: true,
            get() {
              edgeVisits += 1
              return sourceId
            },
          })
          return wrapped
        }),
      }
    }
    await hsProvider.related(hsFixture.body, 'hs-0', 4)
    expect(edgeVisits).toBe(n)

    const config = resolveMemorySpacesConfig({
      dataDir: join(directory, 'spaces'),
      cliPath: join(directory, 'missing-cli'),
      writeEnabled: true,
    })
    const runner = createRunner(config, async () => {
      throw new Error('unexpected external CLI')
    })
    const ephemeralRegistry = createRegistry(runner, false, fixedClock)
    const discovered = Array.from({ length: n }, (_, index) => ({
      externalId: `namespace-${index}`,
      name: `Space ${index}`,
      description: 'Synthetic namespace',
      connection: {},
    }))
    ephemeralRegistry.syncProviderService('holographic', {}, discovered)
    const discoveryMeasured = await measureWork(() => ephemeralRegistry.syncProviderService('holographic', {}, discovered))
    expect(discoveryMeasured.work.jsonStringify).toBe(0)
    expect(discoveryMeasured.work.dateParse).toBeLessThanOrEqual(2 * n + 2)

    const candidateRows = Array.from({ length: 30 }, (_, index) => ({
      id: `row-${index}`,
      content: `Synthetic evidence ${index}`,
      score: 0.95 - index * 0.01,
    }))
    const adapters = new MemoryProviderAdapterRegistry([{
      id: 'holographic',
      create: () => ({
        id: 'holographic',
        scoreSemantics: NORMALIZED_RELEVANCE_SCORE,
        status: async () => ({ healthy: true }),
        search: async () => ({ results: candidateRows }),
        list: async () => candidateRows,
        graph: async () => ({ nodes: [], edges: [], generatedAt: FIXED_DATE.toISOString() }),
        remember: async () => ({ action: 'skipped' }),
        rememberMany: async (_body, requests) => requests.map(() => ({ action: 'skipped' })),
      }),
    }])
    const persistentRegistry = createRegistry(runner, true, fixedClock)
    persistentRegistry.syncProviderService('holographic', {}, discovered)
    const service = createService(runner, config, persistentRegistry, undefined, adapters)
    try {
      const bodies = persistentRegistry.active()
      const annotateSpy = vi.spyOn(
        service as unknown as { annotate(insight: unknown, body: unknown): unknown },
        'annotate',
      )

      const federated = await measureWork(() => service.search({ query: 'evidence', mode: 'basic', limit: 10 }))
      expect(federated.result.results).toHaveLength(10)
      expect(federated.work.statCalls).toBeLessThanOrEqual(8)
      expect(annotateSpy).toHaveBeenCalledTimes(10)

      annotateSpy.mockClear()
      const pinned = await measureWork(() =>
        service.search({ query: 'evidence', mode: 'basic', limit: 10, memoryBodyIds: bodies.map(body => body.id) }),
      )
      expect(pinned.result.results).toHaveLength(10)
      expect(pinned.work.statCalls).toBeLessThanOrEqual(8)
      expect(annotateSpy).toHaveBeenCalledTimes(10)

      const batchRequests = Array.from({ length: n }, (_, index) => ({
        content: `Batch write ${index}`,
        memoryBodyId: bodies[index % bodies.length]!.id,
      }))
      const batchMeasured = await measureWork(() => service.rememberMany(batchRequests))
      expect(batchMeasured.result).toHaveLength(n)
      expect(batchMeasured.work.statCalls).toBeLessThanOrEqual(8)
    } finally {
      await service.dispose()
    }
  })

  it('invalidates Holographic store cache on external rewrites, deletions, and damaged JSON', async () => {
    const directory = createTempDir('perf-holographic-invalidation-')
    const dataPath = join(directory, 'holographic.json')
    const { authority, body } = createMemorySpaceProviderFixture(holographicDescriptor, { dataPath, minTrust: 0 }, { dataDir: directory })
    const provider = new HolographicProvider(authority)

    await provider.remember(body, { content: 'Original durable fact', entities: ['Alpha'] })
    expect((await provider.search(body, { query: 'Original' })).results).toHaveLength(1)

    writeFileSync(
      dataPath,
      JSON.stringify({
        version: 1,
        facts: [{
          id: 'external-1',
          content: 'Externally injected replacement fact',
          category: 'fact',
          tags: [],
          entities: ['Beta'],
          trustScore: 0.9,
          createdAt: FIXED_DATE.toISOString(),
          updatedAt: FIXED_DATE.toISOString(),
        }],
      }),
    )
    expect((await provider.search(body, { query: 'Original' })).results).toHaveLength(0)
    expect((await provider.search(body, { query: 'Externally injected' })).results[0]?.id).toBe('external-1')

    rmSync(dataPath)
    expect((await provider.search(body, { query: 'Externally injected' })).results).toEqual([])

    writeFileSync(dataPath, '{corrupt-store')
    await expect(provider.search(body, { query: 'anything' })).rejects.toThrow()
    await expect(provider.status(body)).resolves.toMatchObject({ healthy: false })
  })
})
