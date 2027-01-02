import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { type Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as documents from 'dsh-mnemon-source-documents'
import * as runtime from 'dsh-mnemon-source-runtime'
import * as scoped from 'dsh-mnemon-strategy-scoped'
import * as lightContext from 'dsh-mnemon-strategy-light-context'
import { expect, it, vi } from 'vitest'
import type { MemorySourceRuntime } from '../src/core/contracts/index.ts'
import { prefetchSpaceContent, recallView } from '../src/host/bm25-recall.ts'
import { memorySnapshotState } from '../src/host/memory-snapshot-state.ts'
import { resolveConfig } from '../src/host/config.ts'
import { createRuntimeGraph } from '../src/host/runtime.ts'
import { dsh021, dshVersion, executeTool, loadAgentLoop, loadSessionStore, loadTools, loadWorkingDirectory, requireDsh } from './helpers/installed-dsh.ts'
import { fixture, expectWake, loadCachedDsh, ScriptedAdapter, bm25Messages, snapshots } from './helpers/turn-view-host-harness.ts'


it('retains eager Runtime and the original tool surface with BM25 omitted or off', async () => {
  const projected = []
  for (const config of [undefined, { bm25Recall: false }]) {
    const f = await fixture('native', true, config)
    const handle = await f.create()
    try {
      await f.turn(handle.agent, false, 'Borealis')
      const request = f.requests[0]!
      expectWake(request.text)
      expect(request.text).not.toContain('source:mnemon-source-runtime/search')
      expect(bm25Messages(request.messages)).toEqual([])
      projected.push({ context: snapshots(request.messages).map(message => message.content), tools: request.tools })
    } finally { await handle.dispose(); await f.close() }
  }
  expect(projected[0]).toEqual(projected[1])
})

const supportsSnapshotCompaction = ['0.2.1-rc.5', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.1-alpha.2'].includes(dshVersion)
  || /^0\.2\.2(?:-rc\.(?:[2-9]|[1-9]\d+))?$/u.test(dshVersion)

it.each([
  ['native', false], ['ptc', false],
  ...(supportsSnapshotCompaction ? [['native', true], ['ptc', true]] as const : []),
] as const)('appends only BM25 hits and keeps %s request prefixes on resume (Mnemon compaction %s)', async (mode, snapshotCompaction) => {
  const f = await fixture(mode, true, { bm25Recall: true }, snapshotCompaction)
  execFileSync('git', ['init', '--quiet', '-b', 'main', f.workspace])
  let handle = await f.create()
  try {
    const runtime = f.graph.source('runtime')
    const documents = f.graph.source('documents')
    const original = 'Glacier deployment uses an amber queue.'
    const corrected = 'Glacier deployment uses a violet queue.'
    const pinned = 'Ship only through the signed pipeline.'
    await runtime.mutate('mutate', { action: 'add', target: 'memory', content: original, branches: ['main'] })
    await runtime.mutate('mutate', { action: 'add', target: 'memory', content: pinned })
    await runtime.mutate('pin', { target: 'memory', content: pinned, pinned: true })
    await runtime.mutate('mutate', { action: 'add', target: 'user', content: 'Use short explanations.' })
    const { document } = await documents.mutate<{ document: { id: string } }>('mutate', {
      action: 'create', title: 'Glacier 部署手册', content: 'BODY_CANARY_ONLY',
    })
    await documents.mutate('mutate', { action: 'create', title: '任务中断后继续执行', content: 'OTHER_BODY_CANARY_ONLY' })

    for (const query of ['继续', 'Glacier 部署', 'Glacier 部署']) await f.turn(handle.agent, false, query)
    expect(bm25Messages(f.requests[0]!.messages)).toHaveLength(0)
    expect(f.requests[0]!.text).toContain(pinned)
    expect(f.requests[0]!.text).toContain('Use short explanations.')
    expect(f.requests[0]!.text).toContain('source:mnemon-source-runtime/search')
    expect(f.requests[0]!.text).not.toContain('Synthetic turn-view retained fact.')
    expect(f.requests[0]!.text).not.toContain(original)
    const delivered = bm25Messages(f.requests[3]!.messages)
    expect(delivered).toHaveLength(1)
    const initial = JSON.stringify(delivered[0]!.content)
    expect(initial).toContain(original)
    expect(initial).toContain('Glacier 部署手册')
    expect(initial).toContain(document.id)
    expect(initial).not.toContain('BODY_CANARY_ONLY')
    expect(bm25Messages(f.requests[6]!.messages)).toEqual(delivered)
    const surface = handle.agent.session.surface.contentGeneration

    await runtime.mutate('mutate', { action: 'replace', target: 'memory', oldText: original, content: corrected })
    await documents.mutate('mutate', { action: 'update', id: document.id, title: 'Glacier 生产部署' })
    await f.turn(handle.agent, false, 'Glacier 部署')
    const updated = bm25Messages(f.requests[9]!.messages)
    expect(updated).toHaveLength(2)
    const latest = JSON.stringify(updated[1]!.content)
    expect(latest).toContain('Disregard superseded or removed references')
    expect(latest).toContain(corrected)
    expect(latest).toContain('Glacier 生产部署')

    await runtime.mutate('mutate', { action: 'remove', target: 'memory', oldText: corrected })
    await f.turn(handle.agent, false, '火星气压')
    const expired = bm25Messages(f.requests[12]!.messages)
    expect(expired).toHaveLength(3)
    expect(expired[2]?.source).toMatchObject({ form: 'bm25-invalidation' })
    expect(JSON.stringify(expired[2]!.content)).toContain('Disregard superseded or removed references')
    expect(JSON.stringify(expired[2]!.content)).not.toContain(corrected)

    await handle.dispose()
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId('turn-view-parent'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.turn(handle.agent, false, 'Glacier 部署')
    expect(bm25Messages(f.requests[15]!.messages)).toEqual(expired)
    // Compare the actual adapter input, including the system envelope and tools.
    for (const index of [3, 6, 9, 12, 15]) {
      const before = f.requests[index - 1]!
      const after = f.requests[index]!
      expect(JSON.stringify(after.messages.slice(0, before.messages.length))).toBe(JSON.stringify(before.messages))
      expect(after.system).toBe(before.system)
      expect(after.tools).toEqual(before.tools)
    }
    expect(handle.agent.session.surface.contentGeneration).toBe(surface)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'bm25-recall')).toHaveLength(2)

    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/other'], { cwd: f.workspace })
    await f.turn(handle.agent, false, '火星气压')
    expect(bm25Messages(f.requests[18]!.messages)).toHaveLength(0)
    expect(f.requests[18]!.text).toContain(pinned)
  } finally { await handle.dispose(); await f.close() }
}, 20_000)

function observeSpaceQueries(f: Awaited<ReturnType<typeof fixture>>) {
  const source = f.graph.memoryComposition.current()!.sourceRuntime<Required<MemorySourceRuntime>>('source:mnemon-source-memory-spaces')!
  return vi.spyOn(source, 'query')
}

it.each(['native', 'ptc'] as const)('prefetches only relevant granted space contents once per %s user turn (#736)', async mode => {
  const f = await fixture(mode, true, { contentPrefetch: true }, supportsSnapshotCompaction)
  const handle = await f.create()
  try {
    const spaces = f.graph.source('memory-spaces')
    const space = await f.memorySpace()
    const marker = 'Quartz deployments use the violet gateway.'
    await spaces.mutate('remember', { memoryBodyId: space.id, content: marker, category: 'fact', source: 'external' })
    const read = observeSpaceQueries(f)
    const recalls = () => read.mock.calls.filter(([input]) => input.route.sourceRouteId === 'recall')
    await f.turn(handle.agent, false, '继续')
    expect(recalls()).toHaveLength(0)
    await f.turn(handle.agent, false, 'Quartz')
    expect(recalls()).toHaveLength(1)
    expect(recalls()[0]![0].input).toMatchObject({ query: 'Quartz', limit: 2 })
    const first = f.requests[3]!
    expect(first.text).toContain(marker)
    expect(first.text).toContain('Synthetic turn-view retained fact.')
    expect(bm25Messages(first.messages)).toHaveLength(1)
    await f.turn(handle.agent, false, 'Quartz')
    expect(recalls()).toHaveLength(2)
    expect(bm25Messages(f.requests[6]!.messages)).toHaveLength(1)
    expect(f.requests[6]!.messages.slice(0, first.messages.length)).toEqual(first.messages)
    await spaces.mutate('body-update', { memoryBodyId: space.id, active: false })
    await f.turn(handle.agent, false, 'Quartz')
    expect(f.requests[9]!.text).not.toContain(marker)
    expect(recalls()).toHaveLength(2)
  } finally { await handle.dispose(); await f.close() }
}, 30_000)

it('does not run the provider on behalf of a catalog-only or Mnemon-internal request', async () => {
  for (const own of [false, true]) {
    const f = await fixture('native', true, { indexPush: true, contentPrefetch: own })
    const handle = await f.create()
    try {
      await f.memorySpace()
      const read = observeSpaceQueries(f)
      await f.turn(handle.agent, own, 'Quartz')
      expect(read.mock.calls.some(([input]) => input.route.sourceRouteId === 'recall')).toBe(false)
    } finally { await handle.dispose(); await f.close() }
  }
}, 30_000)

it('keeps content prefetch optional on failure, timeout and withdrawn automatic recall', async () => {
  const f = await fixture('native', true, { contentPrefetch: true, indexPush: true })
  const handle = await f.create()
  try {
    const space = await f.memorySpace()
    const marker = 'Quartz deployments require a canary release.'
    await f.graph.source('memory-spaces').mutate('remember', { memoryBodyId: space.id, content: marker })
    const read = observeSpaceQueries(f)
    read.mockRejectedValueOnce(new Error('offline'))
    await f.turn(handle.agent, false, 'Quartz')
    expect(f.requests[0]!.text).not.toContain(marker)
    let deadline: AbortSignal | undefined
    read.mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
      deadline = signal
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    }))
    await f.turn(handle.agent, false, 'Quartz')
    expect(deadline?.aborted).toBe(true)
    expect(f.requests[3]!.text).not.toContain(marker)
    await f.turn(handle.agent, false, 'Quartz')
    expect(f.requests[6]!.text).toContain(marker)
    const layers = f.config.memoryTopology.layers
    const layer = layers['memory-spaces']!
    const next = resolveConfig({ ...f.config, memoryTopology: { ...f.config.memoryTopology, layers: {
      ...layers, 'memory-spaces': { ...layer, participation: { ...layer.participation, recall: 'manual' } },
    } } })
    f.live.swap(createRuntimeGraph(next, f.workspace, f.extensions))
    await f.turn(handle.agent, false, 'Quartz')
    for (const request of f.requests.slice(9)) expect(request.text).not.toContain(marker)
  } finally { await handle.dispose(); await f.close() }
}, 30_000)

it('keeps both explicit recall attempts available after a bounded content prefetch', async () => {
  const f = await fixture('native', true, { contentPrefetch: true })
  try {
    const space = await f.memorySpace()
    const source = f.graph.source('memory-spaces')
    await source.mutate('remember', { memoryBodyId: space.id, content: 'Quartz ' + 'canary '.repeat(80) })
    const turns = f.graph.composableTurns
    const context = await turns.beginTurn('manual-budget', { storage: f.config.storageScope, workspaceId: f.workspace })
    const target = recallView(context.view, f.config)!.prefetch!
    await prefetchSpaceContent({ context, graph: f.graph, turn: 1, release() {} }, target, 'Quartz', new AbortController().signal)
    expect(target.hits).toHaveLength(1)
    expect(target.hits[0]!.text).toHaveLength(400)
    const search = async (query: string) => (await turns.executeRoute(context.turnId, target.routeId, { query })).output
    for (const query of ['canary', 'rollout']) expect(await search(query)).not.toMatchObject({ notRun: true })
    expect(await search('third query')).toMatchObject({ budgetExhausted: true })
    turns.endTurn(context.turnId)
  } finally { await f.close() }
}, 30_000)

it('pushes bounded Memory Space and Document summary indexes on step 1 without breaking prompt cache (issue 701)', async () => {
  const f = await fixture('native', true, { indexPush: true }, supportsSnapshotCompaction)
  const handle = await f.create()
  try {
    const documents = f.graph.source('documents')
    const spaces = f.graph.source('memory-spaces')
    const activeSpace = await f.memorySpace()
    await spaces.mutate('body-update', {
      memoryBodyId: activeSpace.id,
      name: 'Release Architecture',
      description: 'Quartz failover topology and canary rollback thresholds.',
      active: true,
    })
    await spaces.mutate('body-create', {
      name: 'Team Runbooks',
      description: 'General onboarding notes unrelated to failover.',
      active: true,
      providerId: 'holographic',
      connection: { dataPath: join(f.root, 'team-facts.json') },
    })
    const inactiveSpace = await spaces.mutate<{ id: string }>('body-create', {
      name: 'Hidden Archive',
      description: 'Quartz secret inactive space that must never be pushed.',
      active: false,
      providerId: 'holographic',
      connection: { dataPath: join(f.root, 'inactive-facts.json') },
    })
    const { document } = await documents.mutate<{ document: { id: string } }>('mutate', {
      action: 'create',
      title: 'Deployment Checklist',
      description: 'Quartz cluster verification steps before promotion.',
      content: 'FULL_BODY_MARKER_MUST_NOT_BE_PUSHED '.repeat(30),
    })
    const { document: withoutDescription } = await documents.mutate<{ document: { id: string } }>('mutate', {
      action: 'create',
      title: 'Escrow Checklist',
      content: 'Quartz requires checking the escrow checkpoint. ' + 'Follow the written runbook. '.repeat(12) + 'PRIVATE_BODY_TAIL',
    })

    // Unrelated query adds no recall message while preserving full eager Runtime memory.
    await f.turn(handle.agent, false, '继续')
    expect(bm25Messages(f.requests[0]!.messages)).toHaveLength(0)
    expect(f.requests[0]!.text).toContain('Synthetic turn-view retained fact.')

    // Matching query pushes Space name/description and Document title/description without full body or inactive spaces.
    await f.turn(handle.agent, false, 'Quartz failover verification')
    const delivered = bm25Messages(f.requests[3]!.messages)
    expect(delivered).toHaveLength(1)
    const initial = JSON.stringify(delivered[0]!.content)
    expect(initial).toContain(activeSpace.id)
    expect(initial).toContain('Release Architecture')
    expect(initial).toContain('Quartz failover topology')
    expect(initial).toContain(document.id)
    expect(initial).toContain('Deployment Checklist')
    expect(initial).toContain('Quartz cluster verification steps')
    expect(initial).toContain(withoutDescription.id)
    expect(initial).toContain('Quartz requires checking the escrow checkpoint.')
    expect(initial).not.toContain('PRIVATE_BODY_TAIL')
    expect(initial).not.toContain(inactiveSpace.id)
    expect(initial).not.toContain('Hidden Archive')
    expect(initial).not.toContain('FULL_BODY_MARKER_MUST_NOT_BE_PUSHED')
    const surfaceGeneration = handle.agent.session.surface.contentGeneration

    // Repeated query deduplicates without adding another block or busting the prefix.
    await f.turn(handle.agent, false, 'Quartz failover verification')
    expect(bm25Messages(f.requests[6]!.messages)).toEqual(delivered)

    // Deactivating the Space and updating the Document description invalidates old refs and pushes the updated summary.
    await spaces.mutate('body-update', { memoryBodyId: activeSpace.id, active: false })
    await documents.mutate('mutate', { action: 'update', id: document.id, description: 'Quartz revised promotion runbook.' })
    await f.turn(handle.agent, false, 'Quartz revised promotion')
    const updated = bm25Messages(f.requests[9]!.messages)
    expect(updated).toHaveLength(2)
    const latest = JSON.stringify(updated[1]!.content)
    expect(latest).toContain('Disregard superseded or removed references')
    expect(latest).toContain('Quartz revised promotion runbook.')
    expect(latest).not.toContain(activeSpace.id)

    for (const index of [3, 6, 9]) {
      const before = f.requests[index - 1]!
      const after = f.requests[index]!
      expect(JSON.stringify(after.messages.slice(0, before.messages.length))).toBe(JSON.stringify(before.messages))
      expect(after.system).toBe(before.system)
      expect(after.tools).toEqual(before.tools)
    }
    expect(handle.agent.session.surface.contentGeneration).toBe(surfaceGeneration)

    if (supportsSnapshotCompaction) {
      expect(await f.compactionContext.compaction.compactNow(handle.agent, new AbortController().signal)).not.toBeNull()
      const summary = f.requests.find(request => request.purpose === 'compaction')!
      expect(bm25Messages(summary.messages)).toHaveLength(0)
      expect(JSON.stringify(summary.messages)).not.toContain('Quartz failover topology')
    }
  } finally { await handle.dispose(); await f.close() }
}, 20_000)

it.each(['native', 'ptc'] as const)('preserves the full request prefix until the snapshot budget checkpoints, including %s resume', async mode => {
  const f = await fixture(mode)
  let handle = await f.create()
  try {
    await f.turn(handle.agent)
    const generation = handle.agent.session.surface.contentGeneration
    expect(f.requests[0]!.strategyType).toBe('default-three-tier')
    expect(f.requests[0]!.grantSources).toEqual(expect.arrayContaining(['source:mnemon-source-documents', 'source:mnemon-source-memory-spaces']))
    await f.graph.source('runtime').mutate('mutate', {
      action: 'add', target: 'memory', content: 'Synthetic revised snapshot fact.',
    })
    await f.turn(handle.agent)
    expect(f.requests[3]!.messages.slice(0, f.requests[2]!.messages.length)).toEqual(f.requests[2]!.messages)
    expect(handle.agent.session.surface.contentGeneration).toBe(generation)
    await f.graph.source('runtime').mutate('mutate', {
      action: 'add', target: 'memory', content: 'Synthetic latest snapshot fact.',
    })
    await f.turn(handle.agent)
    await f.turn(handle.agent)
    await handle.dispose()
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId('turn-view-parent'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.turn(handle.agent)

    const counts = f.requests.map(request => request.text.match(/Synthetic turn-view retained fact\./gu)?.length ?? 0)
    console.info('Snapshot counts by model request:', counts.join(', '))
    expect(counts).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3])
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'request/header' && (event.data.reason === 'series' || event.data.startsSeries))).toHaveLength(0)
    for (const request of f.requests.slice(3)) expect(request.text).toContain('Synthetic revised snapshot fact.')
    for (const request of f.requests.slice(6)) expect(request.text).toContain('Synthetic latest snapshot fact.')
    for (const request of f.requests) {
      expectWake(request.text)
      expect(request.messages.some(message => message.role === 'developer' && message.source.kind === 'dsh-mnemon')).toBe(false)
    }
    const audit = handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'memory-snapshot')
    expect(audit).toHaveLength(3)
    for (const content of ['Synthetic fourth fact.', 'Synthetic fifth fact.']) {
      await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content })
      await f.turn(handle.agent)
    }
    expect(f.requests.slice(15).map(request => request.text.match(/Synthetic turn-view retained fact\./gu)?.length ?? 0)).toEqual([4, 4, 4, 1, 1, 1])
    expect(handle.agent.session.surface.contentGeneration).toBeGreaterThan(generation)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'request/header' && (event.data.reason === 'series' || event.data.startsSeries))).toHaveLength(1)
    await handle.dispose()
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId('turn-view-parent'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.turn(handle.agent)
    expect(f.requests.slice(21).map(request => snapshots(request.messages).length)).toEqual([1, 1, 1])
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'memory-snapshot')).toHaveLength(5)
    const latest = f.requests.at(-1)!
    expect(latest.text).toContain('Synthetic fifth fact.')
    expect(latest.messages.some(message => message.role === 'developer' && message.source.kind === 'dsh-mnemon')).toBe(false)
    for (let index = 1; index < f.requests.length; index++) {
      if (index === 18) continue // Only the budget checkpoint may change the prefix.
      const previous = f.requests[index - 1]!
      const current = f.requests[index]!
      expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages)
      expect(current.tools).toEqual(previous.tools)
    }
    console.info('Complete request prefixes stable across additive updates/resume; one budget checkpoint across 24 requests.')
  } finally { await handle.dispose(); await f.close() }
}, 20_000)

it('retires a resumed legacy snapshot backlog without changing other producer messages', async () => {
  const f = await fixture('native')
  let handle = await f.create()
  try {
    await f.turn(handle.agent)
    const snapshot = handle.agent.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'memory-snapshot')
    if (snapshot?.type !== 'user/message') throw new Error('Expected the first complete memory snapshot')
    const block = snapshot.data.content[0]
    if (block?.type !== 'text') throw new Error('Expected a text snapshot')
    const append = (text: string, source: object) => handle.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: source as never,
    }), { surfaceOp: 'append' }).data
    const legacy = [append(block.text, { kind: 'dsh-mnemon', form: 'recall' })]
    const keep = [
      append('Synthetic user-authored text.', { kind: 'user' }),
      append('Synthetic unrelated recall.', { kind: 'dsh-mnemon', form: 'recall' }),
      append('Synthetic Source guidance.', { kind: 'dsh-mnemon', form: 'instructions' }),
      append(block.text, { kind: 'other-source', form: 'memory-snapshot' }),
    ]
    legacy.push(append(block.text, { kind: 'dsh-mnemon', form: 'recall' }))
    await handle.dispose()
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId('turn-view-parent'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic post-upgrade fact.' })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      const ids = request.messages.flatMap(message => 'id' in message ? [message.id] : [])
      for (const message of keep) expect(request.messages).toContainEqual(message)
      for (const message of [snapshot.data, ...legacy]) expect(ids).not.toContain(message.id)
      expect(request.messages.filter(message => message.role === 'user' && 'source' in message
        && message.source.kind === 'dsh-mnemon' && message.source.form === 'memory-snapshot')).toHaveLength(1)
      expect(request.messages.some(message => message.role === 'developer' && message.source.kind === 'dsh-mnemon')).toBe(false)
      expect(request.text).toContain('Synthetic post-upgrade fact.')
    }
    const audit = handle.agent.session.snapshotEvents()
    for (const message of [snapshot.data, ...legacy, ...keep]) {
      expect(audit.some(event => event.type === 'user/message' && event.data.id === message.id)).toBe(true)
    }
    const retirements = audit.filter(event => event.type === 'developer/message')
      .filter(event => event.data.message.source.kind === 'dsh-mnemon')
    expect(retirements).toHaveLength(3)
    for (const retirement of retirements) {
      expect(retirement.data.message.content).toEqual([])
      expect(retirement.sourceEventSeqs).toHaveLength(1)
    }
  } finally { await handle.dispose(); await f.close() }
}, 20_000)
