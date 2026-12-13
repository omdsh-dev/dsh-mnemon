import type { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { defineMemorySource, installMemory, type MemoryAvailableSource } from 'dsh-mnemon/extension-sdk'
import { COMPOSABLE_MEMORY_API_VERSION, type MemoryStrategyContribution, type MemoryViewRequest } from 'dsh-mnemon/contracts'
import { MemoryCompositionRunner, DEFAULT_MEMORY_VIEW_BUDGET } from 'dsh-mnemon/testing'
import * as plugin from '../src/index.ts'

const request: MemoryViewRequest = { scope: { storage: 'custom' }, scenario: 'test', budget: { ...DEFAULT_MEMORY_VIEW_BUDGET, maxProjectionCharacters: 1000 } }
const base = plugin.DEFAULT_THREE_TIER_VIEW_STRATEGY
const configured = (keys: string[]) => plugin.memoryStrategyConfiguration.create({ routedSourceKeys: keys }).strategies![0]!
const route = { id: 'open-items', description: 'List open items.', capability: 'read' as const, maxCalls: 1, inputSchema: { type: 'object' } }
const todo: MemoryAvailableSource = {
  sourceInstanceKey: 'source:todo', sourceTypeId: 'todo', role: 'checklist', availability: 'ready', revision: 'r1',
  capabilities: ['project', 'read', 'search'], routes: [route, { ...route, id: 'search', capability: 'search' }],
  routeIds: ['open-items', 'search'], actionIds: [], actions: [],
}
const tiers: MemoryAvailableSource[] = ['working-context', 'narrative', 'durable-evidence'].map(role => ({
  ...todo, role, sourceInstanceKey: 'source:' + role, sourceTypeId: role,
}))
const selection = (sourceKeys: string[]): MemoryStrategyContribution => ({
  instanceKey: 'strategy-extension:scoped', typeId: 'scoped', slot: 'selection', value: { sourceKeys },
})

it('keeps the default admission, budgets, workflows and three-tier exclusivity (#504)', () => {
  const sources = [...tiers, todo]
  const before = base.compose(request, sources)
  expect(configured([]).compose(request, sources)).toEqual(before)
  const strategy = configured(['source:todo'])
  const view = strategy.compose(request, sources)
  expect(strategy.manifest.workflows).toEqual(['idle-review', 'runtime-capacity'])
  expect(view.sources.slice(0, 3)).toEqual(before.sources)
  expect(view.sources.slice(0, 3).map(item => item.projection?.maxCharacters)).toEqual([900, 50, 50])
  expect(view.guidance).toEqual(before.guidance)
  expect(view.diagnostics ?? []).toEqual([])
  expect(view.sources[3]).toEqual({ sourceInstanceKey: 'source:todo', required: false, routeIds: ['open-items'], actionIds: [] })
  expect(() => strategy.compose(request, [...sources, { ...tiers[0]!, sourceInstanceKey: 'source:other' }])).toThrow('ambiguous')
})

it('only narrows the opt-in list through selection and never consumes an existing route slot', () => {
  const strategy = configured(['source:todo'])
  const sources = [...tiers, todo, { ...todo, sourceInstanceKey: 'source:other' }]
  const allowed = strategy.compose(request, sources, [selection(['source:todo', 'source:other'])])
  expect(allowed.sources.map(source => source.sourceInstanceKey)).toEqual(['source:todo'])
  expect(allowed.diagnostics?.[0]?.message).toContain('source:other')
  expect(strategy.compose(request, sources, [selection([])]).sources).toEqual([])
  const limited = strategy.compose({ ...request, budget: { ...request.budget, maxRoutes: 3 } }, sources)
  expect(limited.sources).toEqual(base.compose(request, tiers).sources)
  expect(limited.diagnostics?.some(item => item.code === 'route-budget-exhausted')).toBe(true)
  const capture: MemoryStrategyContribution = { instanceKey: 'strategy-extension:capture', typeId: 'capture',
    slot: 'capture', value: { instruction: 'Record task updates.', actionIds: ['save'] } }
  expect(strategy.compose(request, sources, [capture]).guidance).toEqual(base.compose(request, tiers).guidance)
})

it('excludes mutable, unavailable and non-read Sources even when explicitly selected', () => {
  const strategy = configured(['source:todo'])
  for (const patch of [
    { capabilities: ['read', 'write'] }, { capabilities: ['read', 'maintain'] }, { actionIds: ['save'] },
    { capabilities: ['search'] }, { routes: [] }, { availability: 'unavailable' },
  ] satisfies Partial<MemoryAvailableSource>[]) {
    const view = strategy.compose(request, [{ ...todo, ...patch }], [selection(['source:todo'])])
    expect(view.sources).toEqual([])
    if (patch.availability !== 'unavailable') expect(view.diagnostics?.[0]?.message).toContain('source:todo')
  }
})

it('opens only a routed read grant through Cordis and keeps the normal per-turn call limit', async () => {
  const runner = new MemoryCompositionRunner()
  try {
    await runner.mount(plugin, { instanceId: 'strategy', config: { routedSourceKeys: ['source:todo'] } })
    const source = defineMemorySource({
      manifest: { apiVersion: COMPOSABLE_MEMORY_API_VERSION, kind: 'source', typeId: 'todo', packageName: 'test-source-todo',
        role: todo.role, capabilities: todo.capabilities, routes: todo.routes, consistency: 'exact-snapshot' },
      create: context => ({
        facts: () => ({ ...todo, sourceInstanceKey: context.sourceInstanceKey }),
        project: input => {
          expect(input.includeProjection).toBe(false)
          expect(input.mode).toBe('routed')
          return { fragments: [], readGrant: { id: 'todo-grant', sourceInstanceKey: context.sourceInstanceKey, schema: 'todo/v1',
            value: {}, revision: 'r1', consistency: 'exact-snapshot' } }
        },
        query: input => ({ id: 'open-todos', viewId: input.view.id, routeId: input.route.id, sourceInstanceKey: context.sourceInstanceKey,
          observedAt: new Date().toISOString(), items: [], truncated: false }),
      }),
    })
    await runner.mount({ inject: ['mnemonMemory'], apply(ctx: Context) { installMemory(ctx, { sources: [source] }) } }, { instanceId: 'todo' })
    const turn = await runner.beginTurn()
    expect(turn.view.projection).toEqual([])
    expect(turn.view.actionOffers).toEqual([])
    expect(turn.view.routes.map(item => item.id)).toEqual(['source:todo/open-items'])
    await expect(turn.executeRoute('source:todo/open-items', {})).resolves.toMatchObject({ id: 'open-todos' })
    await expect(turn.executeRoute('source:todo/open-items', {})).rejects.toThrow()
    turn.release()
  } finally { await runner.dispose() }
})
