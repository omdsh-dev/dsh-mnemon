import { describe, expect, it, vi } from 'vitest'
import {
  ANY_MEMORY_SOURCE_ROLE,
  ANY_MEMORY_STRATEGY,
  COMPOSABLE_MEMORY_API_VERSION,
  DEFAULT_MEMORY_VIEW_BUDGET,
  type ComposableMemoryView,
  type MemoryAvailableSource,
  type MemorySourceDefinition,
  type MemoryStrategyContribution,
  type MemoryViewRequest,
} from '../src/core/contracts/index.ts'
import {
  canonicalMemoryJson,
  defineMemoryPlugin,
  defineMemorySource,
  defineMemoryStrategy,
  defineMemoryStrategyExtension,
  jsonClone,
} from '../src/core/definitions.ts'
import { MemoryCompositionGeneration } from '../src/core/composition.ts'
import { MemoryGenerationHost } from '../src/core/generation.ts'
import { MemoryContributionRegistry } from '../src/core/registry.ts'
import { MemoryRuntime } from '../src/core/runtime.ts'
import { readSource, SourceReadFailure } from '../src/core/source-calls.ts'
import { ComposableMemoryTurnManager, createMemoryWake } from '../src/core/turns.ts'
import { createAutoCaptureExtension } from 'dsh-mnemon-strategy-auto-capture'
import { DEFAULT_THREE_TIER_VIEW_STRATEGY } from 'dsh-mnemon-strategy-default-three-tier'
import { createThreeTierTurn } from '../plugins/dsh-mnemon-strategy-default-three-tier/src/retrieval.ts'
import { createGeneralStrategy } from 'dsh-mnemon-strategy-general'
import { createScopedExtension } from 'dsh-mnemon-strategy-scoped'

const SIZES = [1, 10, 100] as const

function countIndexedReads<T>(items: T[], counter: { reads: number }): T[] {
  return new Proxy(items, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/u.test(prop)) counter.reads += 1
      return Reflect.get(target, prop, receiver)
    },
  })
}

function countPropertyReads<T extends object>(items: readonly T[], key: keyof T, counter: { reads: number }): T[] {
  return items.map(item => new Proxy(item, {
    get(target, prop, receiver) {
      if (prop === key) counter.reads += 1
      return Reflect.get(target, prop, receiver)
    },
  }))
}

function createBenchSourceDefinition(index: number, role = 'working-context'): MemorySourceDefinition {
  const typeId = `perf-src-${index}`
  return defineMemorySource({
    manifest: {
      apiVersion: COMPOSABLE_MEMORY_API_VERSION,
      kind: 'source',
      typeId,
      packageName: `dsh-mnemon-source-${typeId}`,
      role,
      capabilities: ['project', 'search', 'read', 'write'],
      consistency: 'exact-snapshot',
      routes: [
        {
          id: 'search',
          description: `Search route ${index}`,
          capability: 'search',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              mode: { type: 'string', enum: ['fast', 'exact', 'deep'] },
            },
            required: ['query'],
            additionalProperties: false,
          },
          maxCalls: 8,
          maxResults: 10,
          maxCharacters: 4_000,
        },
        {
          id: 'inspect',
          description: `Inspect route ${index}`,
          capability: 'read',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
          maxCalls: 4,
        },
      ],
      actions: [
        {
          id: 'remember',
          description: `Remember action ${index}`,
          capability: 'write',
          inputSchema: {
            type: 'object',
            properties: { content: { type: 'string' } },
            required: ['content'],
            additionalProperties: false,
          },
        },
      ],
    },
    create: context => ({
      facts: () => ({
        sourceInstanceKey: context.sourceInstanceKey,
        sourceTypeId: typeId,
        role,
        availability: 'ready',
        revision: `rev-${index}`,
        capabilities: ['project', 'search', 'read', 'write'],
        routeIds: ['search', 'inspect'],
        actionIds: ['remember'],
        hints: { activeCount: 2, archivableCount: 1 },
      }),
      project: request => ({
        fragments: request.includeProjection ? [{
          id: `${context.sourceInstanceKey}/fragment`,
          sourceInstanceKey: context.sourceInstanceKey,
          mode: request.mode,
          text: `Projected content ${index}`.slice(0, request.maxCharacters),
          revision: `rev-${index}`,
          provenance: { sourceTypeId: typeId },
        }] : [],
        readGrant: {
          id: `${context.sourceInstanceKey}/grant`,
          sourceInstanceKey: context.sourceInstanceKey,
          schema: 'perf/grant-v1',
          value: { scopeId: `scope-${index}` },
          revision: `rev-${index}`,
          consistency: 'exact-snapshot',
        },
        presentation: {
          visibleItems: 1,
          totalItems: 2,
          items: [{ id: `item-${index}`, title: `Item ${index}`, excerpt: `Excerpt ${index}` }],
        },
      }),
      query: request => ({
        id: `ev-${index}`,
        viewId: request.view.id,
        routeId: request.route.id,
        sourceInstanceKey: context.sourceInstanceKey,
        observedAt: '2026-10-03T00:00:00.000Z',
        items: [{ id: `hit-${index}`, text: `Evidence ${index}`, provenance: { idx: index } }],
        truncated: false,
      }),
      mutate: request => ({
        id: `rcpt-${index}`,
        viewId: request.view.id,
        offerId: request.offer.id,
        sourceInstanceKey: context.sourceInstanceKey,
        status: 'succeeded',
        completion: 'committed',
        committedAt: '2026-10-03T00:00:00.000Z',
        revision: `rev-${index}-next`,
      }),
    }),
  })
}

describe('Core JSON single-pass cloning and canonical memoization', () => {
  it('scales linearly without structuredClone or redundant localeCompare across n=1, 10, 100 and memoizes frozen canonical JSON in O(1)', () => {
    const freezeCounts: number[] = []
    for (const n of SIZES) {
      const payload = {
        items: Array.from({ length: n }, (_, i) => ({
          id: `record-${i}`,
          zeta: i,
          alpha: `text-${i}`,
          meta: { nestedKeyB: true, nestedKeyA: [1, 2, i] },
        })),
      }
      let freezes = 0
      let clones = 0
      let compares = 0
      const freezeOrig = Object.freeze
      const freezeSpy = vi.spyOn(Object, 'freeze').mockImplementation(((v: unknown) => {
        freezes += 1
        return freezeOrig(v)
      }) as typeof Object.freeze)
      const scOrig = globalThis.structuredClone
      const scSpy = vi.spyOn(globalThis, 'structuredClone').mockImplementation(<T>(v: T) => {
        clones += 1
        return scOrig(v)
      })
      const lcOrig = String.prototype.localeCompare
      const lcSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, that: string) {
        compares += 1
        return lcOrig.call(this, that)
      })
      let frozenPayload: typeof payload
      try {
        frozenPayload = jsonClone(payload, 'perf')
      } finally {
        freezeSpy.mockRestore()
        scSpy.mockRestore()
        lcSpy.mockRestore()
      }
      expect(clones).toBe(0)
      expect(compares).toBe(0)
      expect(freezes).toBe(3 * n + 2)
      freezeCounts.push(freezes)

      const firstCanonical = canonicalMemoryJson(frozenPayload)
      let cachedOps = 0
      const lcSpy2 = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, that: string) {
        cachedOps += 1
        return lcOrig.call(this, that)
      })
      const strOrig = JSON.stringify
      const strSpy = vi.spyOn(JSON, 'stringify').mockImplementation(((v: unknown) => {
        cachedOps += 1
        return strOrig(v)
      }) as typeof JSON.stringify)
      try {
        expect(canonicalMemoryJson(frozenPayload)).toBe(firstCanonical)
      } finally {
        lcSpy2.mockRestore()
        strSpy.mockRestore()
      }
      expect(cachedOps).toBe(0)
    }
    expect(freezeCounts[2]!).toBeLessThanOrEqual(freezeCounts[1]! * 10)
  })

  it('enforces depth limits on embedded frozen subtrees and preserves __proto__ own data properties safely', () => {
    let depth48: unknown = { leaf: 'ok' }
    for (let i = 0; i < 47; i++) depth48 = { nested: depth48 }
    const frozen48 = jsonClone(depth48, 'depth-test')
    expect(jsonClone(frozen48, 'depth-test')).toBe(frozen48)
    expect(() => jsonClone({ extra: frozen48 }, 'depth-test')).toThrow('depth-test is nested too deeply')
    expect(() => canonicalMemoryJson({ extra: frozen48 }, 'depth-test')).toThrow('depth-test is nested too deeply')

    const protoCarrier = JSON.parse('{"__proto__":{"polluted":true},"normal":1}') as Record<string, unknown>
    const cloned = jsonClone(protoCarrier, 'proto-test')
    expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype)
    expect(Object.hasOwn(cloned, '__proto__')).toBe(true)
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
    expect(canonicalMemoryJson(cloned)).toBe('{"__proto__":{"polluted":true},"normal":1}')
    expect(canonicalMemoryJson(-0)).toBe('0')
  })
})

describe('Contribution registry and runtime incremental scaling', () => {
  it('installs, snapshots, and uninstalls n=1, 10, 100 plugins without quadratic snapshot rebuilds', () => {
    const workBySize: number[] = []
    for (const n of SIZES) {
      const defs = Array.from({ length: n }, (_, i) => ({
        source: createBenchSourceDefinition(i, i % 3 === 0 ? 'working-context' : i % 3 === 1 ? 'narrative' : 'durable-evidence'),
        plugin: defineMemoryPlugin({
          packageName: `dsh-mnemon-source-perf-src-${i}`,
          label: { en: `Source ${i}`, 'zh-CN': `源 ${i}` },
          description: { en: `Description ${i}`, 'zh-CN': `描述 ${i}` },
          roles: ['source'],
          provides: [{ id: `source.perf.${i}` }],
        }),
      }))
      let ops = 0
      const freezeOrig = Object.freeze
      const freezeSpy = vi.spyOn(Object, 'freeze').mockImplementation(((v: unknown) => {
        ops += 1
        return freezeOrig(v)
      }) as typeof Object.freeze)
      const lcOrig = String.prototype.localeCompare
      const lcSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, that: string) {
        ops += 1
        return lcOrig.call(this, that)
      })
      try {
        const runtime = new MemoryRuntime()
        const releases: Array<() => void> = []
        for (let i = 0; i < n; i++) {
          releases.push(runtime.service.installContributions(
            { plugin: defs[i]!.plugin, sources: [defs[i]!.source] },
            { instanceId: `entry-${i}` },
          ))
        }
        const firstSnap = runtime.contributionSnapshot()
        for (let i = 1; i < n; i++) {
          expect(runtime.contributionSnapshot()).toBe(firstSnap)
        }
        for (let i = releases.length - 1; i >= 0; i--) releases[i]!()
        expect(runtime.contributionSnapshot().sources).toHaveLength(0)
      } finally {
        freezeSpy.mockRestore()
        lcSpy.mockRestore()
      }
      workBySize.push(ops)
    }
    expect(workBySize[1]!).toBeLessThan(120)
    expect(workBySize[2]!).toBeLessThan(1_500)
    expect(workBySize[2]!).toBeLessThanOrEqual(workBySize[1]! * 20)
  })

  it('rolls back slot collisions atomically and rejects orphaned plugin descriptors', () => {
    const registry = new MemoryContributionRegistry()
    const makeExt = (typeId: string, strategyTypeId: string, slot: string) => ({
      kind: 'strategy-extension' as const,
      instanceKey: `strategy-extension:${typeId}`,
      provenance: { packageName: `dsh-mnemon-strategy-${typeId}`, entryId: typeId },
      definition: defineMemoryStrategyExtension({
        manifest: {
          apiVersion: COMPOSABLE_MEMORY_API_VERSION,
          kind: 'strategy-extension',
          typeId,
          packageName: `dsh-mnemon-strategy-${typeId}`,
          strategyTypeId,
          slot,
          deterministic: true,
        },
        contribute: () => ({ maxProjectionCharacters: 512 }),
      }),
    })
    registry.install({ strategyExtensions: [makeExt('specific', 'general', 'projection')] })
    expect(() => registry.install({ strategyExtensions: [makeExt('wildcard', ANY_MEMORY_STRATEGY, 'projection')] }))
      .toThrow('slot conflict: */projection (strategy-extension:specific, strategy-extension:wildcard)')
    expect(registry.snapshot().strategyExtensions?.map(e => e.instanceKey)).toEqual(['strategy-extension:specific'])

    const sourceDef = createBenchSourceDefinition(999)
    const pluginDesc = defineMemoryPlugin({
      packageName: sourceDef.manifest.packageName,
      label: { en: 'Orphan test', 'zh-CN': '孤立测试' },
      description: { en: 'Orphan test', 'zh-CN': '孤立测试' },
      roles: ['source'],
      provides: [{ id: 'source.orphan' }],
    })
    const releaseSourceOnly = registry.install({
      sources: [{ kind: 'source', instanceKey: 'source:shared-1', provenance: { packageName: sourceDef.manifest.packageName, entryId: 'shared' }, definition: sourceDef }],
    })
    const releasePluginAndSecond = registry.install({
      sources: [{ kind: 'source', instanceKey: 'source:shared-2', provenance: { packageName: sourceDef.manifest.packageName, entryId: 'shared' }, definition: sourceDef }],
      plugins: [{ kind: 'plugin', instanceKey: 'plugin:shared', provenance: { packageName: sourceDef.manifest.packageName, entryId: 'shared' }, descriptor: pluginDesc }],
    })
    releaseSourceOnly()
    expect(registry.snapshot().plugins).toHaveLength(1)
    releasePluginAndSecond()
    expect(registry.snapshot().plugins).toBeUndefined()
  })
})

describe('Composition generation synchronous fast-path and O(1) view execution dispatch', () => {
  it('composes n=1, 10, 100 synchronous Sources with zero timers or structuredClone calls and dispatches Routes/Actions in O(1)', async () => {
    for (const n of SIZES) {
      const sources = Array.from({ length: n }, (_, i) => {
        const def = createBenchSourceDefinition(i, i % 3 === 0 ? 'working-context' : i % 3 === 1 ? 'narrative' : 'durable-evidence')
        return {
          kind: 'source' as const,
          instanceKey: `source:s-${String(i).padStart(3, '0')}`,
          provenance: { packageName: def.manifest.packageName, entryId: `s-${i}` },
          definition: def,
        }
      })
      const strategy = defineMemoryStrategy({
        manifest: {
          apiVersion: COMPOSABLE_MEMORY_API_VERSION,
          kind: 'strategy',
          typeId: 'perf-all',
          packageName: 'dsh-mnemon-strategy-perf-all',
          deterministic: true,
          supportedSourceRoles: [ANY_MEMORY_SOURCE_ROLE],
          maxSources: 200,
          maxRoutes: 400,
          maxActions: 200,
          extensionSlots: ['projection'],
        },
        compose: (req, facts) => ({
          strategyTypeId: 'perf-all',
          explanation: 'Compose all sources for scaling verification.',
          guidance: { system: 'System rule', routing: 'Routing rule', reminders: { both: 'Both rule' } },
          sources: facts.map(f => ({
            sourceInstanceKey: f.sourceInstanceKey,
            required: false,
            projection: {
              mode: f.role === 'working-context' ? 'eager' as const : 'routed' as const,
              maxCharacters: Math.max(1, Math.floor(req.budget.maxProjectionCharacters / Math.max(1, facts.length))),
            },
            routeIds: [...f.routeIds],
            actionIds: [...f.actionIds],
          })),
        }),
      })
      const generation = new MemoryCompositionGeneration({
        revision: 1,
        sources,
        strategies: [{
          kind: 'strategy',
          instanceKey: 'strategy:perf-all',
          provenance: { packageName: strategy.manifest.packageName, entryId: 'perf-all' },
          definition: strategy,
        }],
      }, {
        now: () => new Date('2026-10-03T00:00:00.000Z'),
        sourceCapabilities: () => ['project', 'search', 'read', 'write'],
      })

      const request: MemoryViewRequest = {
        scope: { storage: 'workspace', workspaceId: '/perf' },
        scenario: 'agent.root-turn',
        budget: { maxProjectionCharacters: 65_536, maxRoutes: 400, maxActions: 200, maxEvidenceResults: 16, maxEvidenceCharacters: 16_384 },
      }

      try {
        const firstView = await generation.compose(request)
        let timers = 0
        let clones = 0
        const stOrig = globalThis.setTimeout
        const stSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, ms?: number) => {
          timers += 1
          return stOrig(fn as () => void, ms)
        }) as unknown as typeof setTimeout)
        const scOrig = globalThis.structuredClone
        const scSpy = vi.spyOn(globalThis, 'structuredClone').mockImplementation(<T>(v: T) => {
          clones += 1
          return scOrig(v)
        })
        let secondView: ComposableMemoryView
        try {
          secondView = await generation.compose(request)
        } finally {
          stSpy.mockRestore()
          scSpy.mockRestore()
        }
        expect(timers).toBe(0)
        expect(clones).toBe(0)
        expect(secondView.digest).toBe(firstView.digest)

        const counter = { reads: 0 }
        const instrumentedView: ComposableMemoryView = {
          ...secondView,
          routes: countIndexedReads(secondView.routes, counter) as ComposableMemoryView['routes'],
          readGrants: countIndexedReads(secondView.readGrants, counter) as ComposableMemoryView['readGrants'],
          actionOffers: countIndexedReads(secondView.actionOffers, counter) as ComposableMemoryView['actionOffers'],
        }
        await generation.executeRoute(instrumentedView, secondView.routes[0]!.id, { query: 'warm', mode: 'fast' }, undefined, request.budget, {})
        counter.reads = 0
        const execution = {}
        for (let i = 0; i < n; i++) {
          await generation.executeRoute(instrumentedView, secondView.routes[i * 2]!.id, { query: `q-${i}`, mode: 'exact' }, undefined, request.budget, execution)
          await generation.executeAction(instrumentedView, secondView.actionOffers[i]!.id, { content: `fact-${i}` }, () => true, undefined, execution)
        }
        expect(counter.reads).toBe(0)
      } finally {
        await generation.dispose()
      }
    }
  })

  it('preserves readSource async timeout, pre-aborted signal handling, and synchronous failure wrapping', async () => {
    const aborted = new AbortController()
    aborted.abort(new Error('already-cancelled'))
    await expect(readSource('source:x', 'facts', 50, () => 'never', aborted.signal)).rejects.toThrow('already-cancelled')

    const ioError = Object.assign(new Error('disk failure'), { code: 'EIO' })
    const failure = await readSource('source:x', 'project', 50, () => { throw ioError }).catch(err => err)
    expect(failure).toBeInstanceOf(SourceReadFailure)
    expect((failure as SourceReadFailure).reasonCode).toBe('EIO')

    vi.useFakeTimers()
    try {
      let innerSignal: AbortSignal | undefined
      const pending = readSource('source:slow', 'facts', 25, sig => {
        innerSignal = sig
        return new Promise(() => {})
      })
      const assertion = expect(pending).rejects.toMatchObject({ diagnostic: { code: 'source-facts-timeout' } })
      await vi.advanceTimersByTimeAsync(25)
      await assertion
      expect(innerSignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Turn wake rendering and TurnManager O(1) indexing', () => {
  it('renders createMemoryWake in exact single-pass O(P + R + A) reads across n=1, 10, 100 and handles empty routed covers', () => {
    for (const n of SIZES) {
      const projection = Array.from({ length: n }, (_, i) => ({
        id: `frag-${i}`,
        sourceInstanceKey: `source:s-${i}`,
        mode: i % 2 === 0 ? 'eager' as const : 'routed' as const,
        text: i === 1 ? '' : `Section ${i}`,
        revision: 'r1',
        provenance: { sourceTypeId: `type-${i}` },
      }))
      const routes = Array.from({ length: 2 * n }, (_, i) => ({
        id: `source:s-${Math.floor(i / 2)}/route-${i % 2}`,
        sourceInstanceKey: `source:s-${Math.floor(i / 2)}`,
        sourceRouteId: `route-${i % 2}`,
        description: `Route ${i}`,
        capability: 'search' as const,
        inputSchema: {},
        readGrantId: `grant-${Math.floor(i / 2)}`,
        maxCalls: 2,
      }))
      const actionOffers = Array.from({ length: n }, (_, i) => ({
        id: `source:s-${i}/act`,
        sourceInstanceKey: `source:s-${i}`,
        sourceActionId: 'act',
        description: `Action ${i}`,
        capability: 'write' as const,
        inputSchema: {},
      }))
      const counter = { reads: 0 }
      const view: ComposableMemoryView = {
        id: 'view:wake-perf',
        digest: 'digest',
        runtimeGeneration: 'generation:perf',
        strategyInstanceKey: 'strategy:perf',
        strategyTypeId: 'perf',
        createdAt: '2026-10-03T00:00:00.000Z',
        scope: { storage: 'custom' },
        projection: countIndexedReads(projection, counter) as ComposableMemoryView['projection'],
        routes: countIndexedReads(routes, counter) as ComposableMemoryView['routes'],
        readGrants: [],
        actionOffers: countIndexedReads(actionOffers, counter) as ComposableMemoryView['actionOffers'],
        consistency: { mode: 'exact-snapshot', sourceRevisions: {} },
        explanation: 'Wake test',
      }
      const boundRoutes: Record<string, string> = {}
      for (let i = 0; i < n; i += 2) boundRoutes[`source:s-${i}/route-0`] = `named_route_${i}`
      const wake = createMemoryWake(view, { routes: boundRoutes })
      expect(counter.reads).toBe(projection.length + routes.length + actionOffers.length)
      expect(wake.sections).toHaveLength(n)
    }

    const coverOnlyView: ComposableMemoryView = {
      id: 'view:cover',
      digest: 'cover',
      runtimeGeneration: 'generation:cover',
      strategyInstanceKey: 'strategy:cover',
      strategyTypeId: 'cover',
      createdAt: '2026-10-03T00:00:00.000Z',
      scope: { storage: 'custom' },
      projection: [{ id: 'f1', sourceInstanceKey: 'source:routed-empty', mode: 'routed', text: '', revision: 'r1' }],
      routes: [{ id: 'source:routed-empty/r', sourceInstanceKey: 'source:routed-empty', sourceRouteId: 'r', description: 'R', capability: 'read', inputSchema: {}, readGrantId: 'g', maxCalls: 1 }],
      readGrants: [],
      actionOffers: [],
      consistency: { mode: 'exact-snapshot', sourceRevisions: {} },
      explanation: 'Cover test',
    }
    expect(createMemoryWake(coverOnlyView, { routes: { 'source:routed-empty/r': 'bound_tool' } }).text).not.toContain('MNEMON VIEW ROUTES')
    expect(createMemoryWake(coverOnlyView).text).toContain('"cover":""')
  })

  it('resolves activeTurn and get(viewId) in O(1) with zero Map.values scans across n=1, 10, 100 and non-LIFO endTurn', async () => {
    for (const n of SIZES) {
      let revision = 0
      const baseDef = createBenchSourceDefinition(0)
      const dynamicSource = defineMemorySource({
        ...baseDef,
        create: ctx => {
          const runtime = baseDef.create(ctx)
          return {
            ...runtime,
            facts: (req, sig) => ({ ...(runtime.facts(req, sig) as ReturnType<typeof runtime.facts> & object), revision: `rev-${++revision}` }) as never,
          }
        },
      })
      const strategy = defineMemoryStrategy({
        manifest: {
          apiVersion: COMPOSABLE_MEMORY_API_VERSION,
          kind: 'strategy',
          typeId: 'turn-perf',
          packageName: 'dsh-mnemon-strategy-turn-perf',
          deterministic: true,
          supportedSourceRoles: ['working-context'],
          maxSources: 4,
          maxRoutes: 4,
          maxActions: 4,
        },
        compose: (_, facts) => ({
          strategyTypeId: 'turn-perf',
          explanation: 'Turn perf',
          sources: facts.map(f => ({
            sourceInstanceKey: f.sourceInstanceKey,
            projection: { mode: 'eager' as const, maxCharacters: 128 },
            routeIds: ['search'],
            actionIds: ['remember'],
          })),
        }),
      })
      const host = new MemoryGenerationHost()
      host.reconcile({
        revision: 1,
        sources: [{ kind: 'source', instanceKey: 'source:s0', provenance: { packageName: dynamicSource.manifest.packageName, entryId: 's0' }, definition: dynamicSource }],
        strategies: [{ kind: 'strategy', instanceKey: 'strategy:tp', provenance: { packageName: strategy.manifest.packageName, entryId: 'tp' }, definition: strategy }],
      })
      const manager = new ComposableMemoryTurnManager(host)
      try {
        const turns = []
        for (let i = 0; i < n; i++) {
          turns.push(await manager.beginTurn(`turn-${i}`, { storage: 'workspace', workspaceId: '/w', agentId: `agent-${i % 3}` }))
        }
        let valuesScans = 0
        const origValues = Map.prototype.values
        const valuesSpy = vi.spyOn(Map.prototype, 'values').mockImplementation(function (this: Map<unknown, unknown>) {
          valuesScans += 1
          return origValues.call(this)
        })
        try {
          for (let i = 0; i < n; i++) {
            expect(manager.get(turns[i]!.view.id)).toBe(turns[i]!.view)
            expect(manager.activeTurn(`agent-${i % 3}`)).toBeDefined()
          }
        } finally {
          valuesSpy.mockRestore()
        }
        expect(valuesScans).toBe(0)

        if (n >= 10) {
          const agent0Turns = turns.filter((_, idx) => idx % 3 === 0)
          const last = agent0Turns.at(-1)!
          const secondLast = agent0Turns.at(-2)!
          const first = agent0Turns[0]!
          const pinned = manager.pinTurn('delegated-child', { storage: 'workspace', workspaceId: '/w', agentId: 'child' }, first.view.id)
          expect(manager.activeTurn('agent-0')).toBe(last)
          manager.endTurn(first.turnId)
          expect(manager.get(first.view.id)).toBe(first.view)
          expect(manager.activeTurn('agent-0')).toBe(last)
          manager.endTurn(last.turnId)
          expect(manager.activeTurn('agent-0')).toBe(secondLast)
          manager.endTurn(pinned.turnId)
          expect(manager.get(first.view.id)).toBeUndefined()
        }
      } finally {
        manager.dispose()
        await host.dispose()
      }
    }
  })
})

describe('Strategy and extension linear single-pass scaling across n=1, 10, 100', () => {
  it('reads sourceInstanceKey exactly once per Source (n reads) in general and default-three-tier Strategies across n=1, 10, 100', () => {
    const general = createGeneralStrategy()
    const roles = ['working-context', 'narrative', 'durable-evidence'] as const
    const request: MemoryViewRequest = { scope: { storage: 'custom' }, scenario: 'turn', budget: { ...DEFAULT_MEMORY_VIEW_BUDGET } }

    for (const n of SIZES) {
      const sources: MemoryAvailableSource[] = Array.from({ length: n }, (_, i) => ({
        sourceInstanceKey: `source:st-${String(i).padStart(3, '0')}`,
        sourceTypeId: i === 0 ? 'runtime' : `st-${i}`,
        role: roles[i % 3]!,
        availability: 'ready',
        revision: 'r1',
        capabilities: ['project', 'search', 'write'],
        routeIds: ['search', 'recall'],
        actionIds: i === 0 ? ['mutate', 'remember'] : ['remember'],
        routes: [
          { id: 'search', description: 'Search', capability: 'search', inputSchema: {}, maxCalls: 2 },
          { id: 'recall', description: 'Recall', capability: 'recall', inputSchema: {}, maxCalls: 2 },
        ],
        actions: [
          ...(i === 0 ? [{ id: 'mutate', description: 'Mutate', capability: 'write' as const, inputSchema: {} }] : []),
          { id: 'remember', description: 'Remember', capability: 'write' as const, inputSchema: {} },
        ],
      }))
      const selectedKeys = sources.slice(Math.max(0, n - Math.min(n, 32))).map(s => s.sourceInstanceKey)
      const contributions: MemoryStrategyContribution[] = [
        { instanceKey: 'strategy-extension:scoped', typeId: 'scoped', slot: 'selection', value: { sourceKeys: selectedKeys, writableSourceKeys: selectedKeys } },
        { instanceKey: 'strategy-extension:light', typeId: 'light-context', slot: 'projection', value: { maxProjectionCharacters: 8_192 } },
        { instanceKey: 'strategy-extension:capture', typeId: 'auto-capture', slot: 'capture', value: { instruction: 'Capture durable fact.', actionIds: ['remember'], sourceKeys: selectedKeys } },
      ]

      const generalCounter = { reads: 0 }
      const generalSpec = general.compose(request, countPropertyReads(sources, 'sourceInstanceKey', generalCounter), contributions)
      expect(generalCounter.reads).toBe(n)
      expect(generalSpec.sources).toHaveLength(selectedKeys.length)
      expect(generalSpec.guidance?.system).toContain('MNEMON OPTIONAL AUTO CAPTURE')

      const threeTierCounter = { reads: 0 }
      const threeTierSpec = DEFAULT_THREE_TIER_VIEW_STRATEGY.compose(request, countPropertyReads(sources, 'sourceInstanceKey', threeTierCounter), contributions)
      expect(threeTierCounter.reads).toBe(n)
      expect(threeTierSpec.sources).toHaveLength(selectedKeys.length)
      expect(threeTierSpec.guidance?.system).toContain('MNEMON OPTIONAL AUTO CAPTURE')
    }
  })

  it('executes ThreeTierTurn recall, replay, and truncation checks with zero linear array includes/find or JSON.stringify across n=1, 10, 100', async () => {
    for (const n of SIZES) {
      const bodyIds = Array.from({ length: n }, (_, i) => `space-${i}`)
      const grants = Array.from({ length: n }, (_, i) => ({
        id: `grant-${i}`,
        sourceInstanceKey: `source:ms-${i}`,
        schema: 'dsh-mnemon.memory-spaces/v1',
        value: { memoryBodyIds: bodyIds },
        revision: 'r1',
        consistency: 'exact-snapshot' as const,
      }))
      const targetGrant = grants[n - 1]!
      const route = {
        id: `${targetGrant.sourceInstanceKey}/recall`,
        sourceInstanceKey: targetGrant.sourceInstanceKey,
        sourceRouteId: 'recall',
        description: 'Recall',
        capability: 'recall' as const,
        inputSchema: {},
        readGrantId: targetGrant.id,
        maxCalls: 4,
        maxResults: 20,
        maxCharacters: 16_000,
      }
      const rawItems = Array.from({ length: n }, (_, i) => ({
        id: `insight-${i}`,
        text: i === 0 ? 'x'.repeat(1_500) : `Durable evidence item ${i}`,
        score: 0.95 - i * 0.001,
        provenance: { memoryBodyId: bodyIds[i % bodyIds.length]!, relevanceTier: 'high', category: 'fact', tags: ['a', 'b'] },
      }))
      const view: ComposableMemoryView = {
        id: 'view:retrieval-perf',
        digest: 'digest',
        runtimeGeneration: 'generation:perf',
        strategyInstanceKey: 'strategy:tt',
        strategyTypeId: 'default-three-tier',
        createdAt: '2026-10-03T00:00:00.000Z',
        scope: { storage: 'custom' },
        projection: [],
        routes: [route],
        readGrants: grants,
        actionOffers: [],
        consistency: { mode: 'exact-snapshot', sourceRevisions: {} },
        explanation: 'Retrieval perf',
      }

      let linearOps = 0
      const incOrig = Array.prototype.includes
      const incSpy = vi.spyOn(Array.prototype, 'includes').mockImplementation(function (this: unknown[], el: unknown, from?: number) {
        linearOps += 1
        return incOrig.call(this, el, from as number)
      })
      const findOrig = Array.prototype.find
      const findSpy = vi.spyOn(Array.prototype, 'find').mockImplementation(function (this: unknown[], pred: (v: unknown, i: number, a: unknown[]) => unknown, arg?: unknown) {
        linearOps += 1
        return findOrig.call(this, pred, arg)
      })
      const strOrig = JSON.stringify
      const strSpy = vi.spyOn(JSON, 'stringify').mockImplementation(((v: unknown) => {
        linearOps += 1
        return strOrig(v)
      }) as typeof JSON.stringify)

      let initial!: Awaited<ReturnType<ReturnType<typeof createThreeTierTurn>['query']>>
      let replayed!: Awaited<ReturnType<ReturnType<typeof createThreeTierTurn>['query']>>
      try {
        const turn = createThreeTierTurn(view)
        initial = await turn.query(
          { route, input: { query: 'durable context', limit: 6, memoryBodyIds: bodyIds } },
          async () => ({
            id: 'ev-recall',
            viewId: view.id,
            routeId: route.id,
            sourceInstanceKey: route.sourceInstanceKey,
            observedAt: '2026-10-03T00:00:00.000Z',
            items: rawItems,
            truncated: false,
          }),
        )
        replayed = await turn.query(
          { route, input: { query: 'DURABLE CONTEXT!', limit: 6, memoryBodyIds: bodyIds } },
          async () => { throw new Error('unexpected provider read on replay') },
        )
      } finally {
        incSpy.mockRestore()
        findSpy.mockRestore()
        strSpy.mockRestore()
      }
      expect(linearOps).toBe(0)
      expect(initial.truncated).toBe(true)
      expect(replayed.items).toEqual(initial.items)
      expect(replayed.truncated).toBe(true)
    }
  })

  it('partitions scoped and auto-capture contributions without indexOf or filter passes across n=1, 10, 100', () => {
    const roles = ['durable-evidence', 'narrative', 'working-context', 'procedural'] as const
    const request: MemoryViewRequest = { scope: { storage: 'custom' }, scenario: 'turn', budget: { ...DEFAULT_MEMORY_VIEW_BUDGET } }
    const staticCapture = createAutoCaptureExtension({ sourceKeys: ['source:ext-000'] })
    const dynamicCapture = createAutoCaptureExtension()
    const staticScoped = createScopedExtension({ sourceKeys: ['source:ext-000'] })
    const dynamicScoped = createScopedExtension()

    for (const n of SIZES) {
      const sources: MemoryAvailableSource[] = Array.from({ length: n }, (_, i) => ({
        sourceInstanceKey: `source:ext-${String(n - 1 - i).padStart(3, '0')}`,
        sourceTypeId: `ext-${i}`,
        role: i < 32 ? roles[i % 4]! : 'procedural',
        availability: 'ready',
        revision: 'r1',
        capabilities: ['project', 'write'],
        routeIds: [],
        actionIds: ['remember'],
        routes: [],
        actions: [{ id: 'remember', description: 'Remember', capability: 'write', inputSchema: {} }],
      }))
      const scopedInput = sources.slice(0, Math.min(n, 32))

      let indexOfOrFilter = 0
      const idxOrig = Array.prototype.indexOf
      const idxSpy = vi.spyOn(Array.prototype, 'indexOf').mockImplementation(function (this: unknown[], el: unknown, from?: number) {
        indexOfOrFilter += 1
        return idxOrig.call(this, el, from as number)
      })
      const filterOrig = Array.prototype.filter
      const filterSpy = vi.spyOn(Array.prototype, 'filter').mockImplementation(function (this: unknown[], pred: (v: unknown, i: number, a: unknown[]) => unknown, arg?: unknown) {
        indexOfOrFilter += 1
        return filterOrig.call(this, pred, arg)
      })
      let staticCapA: unknown
      let staticCapB: unknown
      let staticScopedOut: unknown
      let capOut!: { sourceKeys: string[] }
      let scopedOut!: { sourceKeys: string[] }
      try {
        staticCapA = staticCapture.contribute(request, sources)
        staticCapB = staticCapture.contribute(request, sources)
        staticScopedOut = staticScoped.contribute(request, scopedInput)
        capOut = dynamicCapture.contribute(request, sources) as { sourceKeys: string[] }
        scopedOut = dynamicScoped.contribute(request, scopedInput) as { sourceKeys: string[] }
      } finally {
        idxSpy.mockRestore()
        filterSpy.mockRestore()
      }
      expect(indexOfOrFilter).toBe(0)
      expect(staticCapA).toEqual(staticCapB)
      expect(staticScopedOut).toEqual({ sourceKeys: ['source:ext-000'] })
      expect(capOut.sourceKeys).toEqual([...capOut.sourceKeys].sort())
      expect(scopedOut.sourceKeys).toHaveLength(scopedInput.length)
    }
  })
})
