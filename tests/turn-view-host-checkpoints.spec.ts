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

const supportsSnapshotCompaction = ['0.2.1-rc.5', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.1-alpha.2'].includes(dshVersion)

// snapshots is imported from harness where needed; keep local alias cleanly.

it.runIf(supportsSnapshotCompaction)('appends corrections and deletion to an empty snapshot without changing the full request prefix', async () => {
  const f = await fixture('native', true, undefined, true)
  const handle = await f.create()
  const memory = f.graph.source('runtime')
  try {
    await f.turn(handle.agent)
    const generation = handle.agent.session.surface.contentGeneration
    let fact = 'Synthetic turn-view retained fact.'
    for (let revision = 1; revision <= 5; revision++) {
      const before = f.requests.at(-1)!
      const nextRequest = f.requests.length
      const correction = `Synthetic corrected fact ${revision}.`
      await memory.mutate('mutate', { action: 'replace', target: 'memory', oldText: fact, content: correction })
      fact = correction
      await f.turn(handle.agent)
      const corrected = f.requests[nextRequest]!
      expect(corrected.messages.slice(0, before.messages.length)).toEqual(before.messages)
      expect(corrected.tools).toEqual(before.tools)
      expect(snapshots(corrected.messages)).toHaveLength(revision + 1)
      expect(JSON.stringify(snapshots(corrected.messages).at(-1)?.content)).toContain(correction)
    }

    const beforeDelete = f.requests.at(-1)!
    const nextRequest = f.requests.length
    await memory.mutate('mutate', { action: 'remove', target: 'memory', oldText: fact })
    await f.turn(handle.agent)
    const deleted = f.requests[nextRequest]!
    expect(deleted.messages.slice(0, beforeDelete.messages.length)).toEqual(beforeDelete.messages)
    expect(deleted.tools).toEqual(beforeDelete.tools)
    expect(snapshots(deleted.messages)).toHaveLength(7)
    expect(JSON.stringify(snapshots(deleted.messages).at(-1)?.content)).toContain('<runtime-memory-file name=\\"MEMORY.md\\">\\n(empty)')
    expect(handle.agent.session.surface.contentGeneration).toBe(generation)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon')).toHaveLength(0)
  } finally { await handle.dispose(); await f.close() }
})

it.runIf(supportsSnapshotCompaction)('filters Runtime before a manual checkpoint even before the correction was appended', async () => {
  const f = await fixture('native', true, undefined, true)
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', {
      action: 'replace', target: 'memory', oldText: 'Synthetic turn-view retained fact.', content: 'Synthetic corrected before compaction.',
    })
    const result = await f.compactionContext.compaction.compactNow(handle.agent, new AbortController().signal)
    expect(result).not.toBeNull()
    const summaryRequests = f.requests.filter(request => request.purpose === 'compaction')
    expect(summaryRequests).toHaveLength(1)
    expect(summaryRequests[0]!.text).not.toContain('Synthetic turn-view retained fact.')
    expect(summaryRequests[0]!.text).not.toContain('Synthetic corrected before compaction.')
    expect(summaryRequests[0]!.text).toContain('Read synthetic memory status and documents.')
    expect(summaryRequests[0]!.text).toContain('MNEMON VIEW TOOLS')
    await f.turn(handle.agent)
    const after = f.requests.at(-1)!
    expect(snapshots(after.messages)).toHaveLength(1)
    expect(after.text).toContain('Synthetic corrected before compaction.')
    expect(after.text).not.toContain('Synthetic turn-view retained fact.')
    expect(handle.agent.session.snapshotEvents().some(event =>
      event.type === 'user/message' && JSON.stringify(event.data.content).includes('Synthetic turn-view retained fact.'))).toBe(true)
  } finally { await handle.dispose(); await f.close() }
})

it.runIf(supportsSnapshotCompaction)('retires an entry whose scope changes even on the same Git branch', async () => {
  const f = await fixture('native', true, undefined, true)
  execFileSync('git', ['init', '--quiet', '-b', 'main', f.workspace])
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', {
      action: 'replace', target: 'memory', oldText: 'Synthetic turn-view retained fact.',
      content: 'Synthetic turn-view retained fact.', branches: ['restricted'],
    })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      expect(request.text).not.toContain('Synthetic turn-view retained fact.')
      expect(snapshots(request.messages)).toHaveLength(1)
    }
  } finally { await handle.dispose(); await f.close() }
})

it.runIf(supportsSnapshotCompaction)('restores the current Runtime snapshot when compaction lands during request routing', async () => {
  const f = await fixture('native', true, undefined, true)
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    const session = handle.agent.session
    const snapshotSeq = session.surface.nodes.find(seq => {
      const event = session.eventAt(seq)
      return event?.type === 'user/message' && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'memory-snapshot'
    })!
    const lastReply = session.surface.nodes.findLast(seq => session.eventAt(seq)?.type === 'assistant/message')!
    let compacted = false
    f.ctx.on('agent/request', async (request, next) => {
      const route = await next()
      if (!compacted && request.agent === handle.agent) {
        compacted = true
        await f.compactionContext.compaction.compactRegion(snapshotSeq, lastReply, handle.agent, request.signal)
      }
      return route
    })
    await f.turn(handle.agent)
    const summary = f.requests.find(request => request.purpose === 'compaction')!
    expect(summary.text).not.toContain('Synthetic turn-view retained fact.')
    const after = f.requests.filter(request => request.purpose !== 'compaction').slice(3)
    for (const request of after) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).toContain('Synthetic turn-view retained fact.')
    }
    expect(session.surface.nodes).not.toContain(snapshotSeq)
  } finally { await handle.dispose(); await f.close() }
})

it.runIf(supportsSnapshotCompaction)('filters eager and BM25 memory together before a manual checkpoint', async () => {
  const f = await fixture('native', true, { bm25Recall: true }, true)
  const handle = await f.create()
  try {
    const runtime = f.graph.source('runtime')
    const old = 'Comet runs on the amber queue.'
    const removed = 'Comet uses the secret cobalt queue.'
    const corrected = 'Comet runs on the violet queue.'
    const profile = 'Prefer the synthetic profile setting.'
    await runtime.mutate('mutate', { action: 'add', target: 'user', content: profile })
    await runtime.mutate('mutate', { action: 'add', target: 'memory', content: old })
    await runtime.mutate('mutate', { action: 'add', target: 'memory', content: removed })
    await f.turn(handle.agent, false, 'Comet')
    await f.turn(handle.agent, false, 'Read synthetic memory status and documents.')
    expect(f.requests[0]!.text).toContain(old)
    expect(f.requests[0]!.text).toContain(removed)
    expect(f.requests[0]!.text).toContain(profile)
    await runtime.mutate('mutate', { action: 'replace', target: 'memory', oldText: old, content: corrected })
    await runtime.mutate('mutate', { action: 'remove', target: 'memory', oldText: removed })

    expect(await f.compactionContext.compaction.compactNow(handle.agent, new AbortController().signal)).not.toBeNull()
    const summary = f.requests.find(request => request.purpose === 'compaction')!
    const summaryInput = JSON.stringify(summary.messages)
    for (const fact of [old, removed, corrected, profile]) expect(summaryInput).not.toContain(fact)
    expect(bm25Messages(summary.messages)).toHaveLength(0)
    expect(summary.text).toContain('Read synthetic memory status and documents.')
    expect(summary.text).toContain('MNEMON VIEW TOOLS')

    await f.turn(handle.agent, false, 'Comet')
    const after = f.requests.at(-1)!
    expect(after.text).toContain(corrected)
    expect(after.text).toContain(profile)
    expect(after.text).not.toContain(old)
    expect(after.text).not.toContain(removed)
    expect(snapshots(after.messages)).toHaveLength(1)
  } finally { await handle.dispose(); await f.close() }
})

for (const revoke of [false, true]) {
  it.runIf(supportsSnapshotCompaction)(`revalidates both memory projections during request compaction (revoke: ${revoke})`, async () => {
    const f = await fixture('native', true, { bm25Recall: true }, true)
    const handle = await f.create()
    try {
      const runtime = f.graph.source('runtime')
      const hit = 'Kepler uses the synthetic quartz queue.'
      const profile = 'Use the synthetic Kepler profile.'
      await runtime.mutate('mutate', { action: 'add', target: 'user', content: profile })
      await runtime.mutate('mutate', { action: 'add', target: 'memory', content: hit })
      await f.turn(handle.agent, false, 'Kepler')
      expect(f.requests[0]!.text).toContain(hit)
      expect(f.requests[0]!.text).toContain(profile)
      const session = handle.agent.session
      const start = session.surface.nodes.find(seq => {
        const event = session.eventAt(seq)
        return event?.type === 'user/message' && event.data.source.kind === 'dsh-mnemon'
          && event.data.source.form === 'memory-snapshot'
      })!
      const end = session.surface.nodes.findLast(seq => session.eventAt(seq)?.type === 'assistant/message')!

      let compacted = false
      const stop = f.ctx.on('agent/request', async (request, next) => {
        const route = await next()
        if (!compacted && request.agent === handle.agent) {
          compacted = true
          if (revoke) {
            const topology = f.config.memoryTopology
            const layer = topology.layers.runtime!
            const config = resolveConfig({ ...f.config, memoryTopology: { ...topology, layers: { ...topology.layers,
              runtime: { ...layer, participation: { ...layer.participation, projection: 'off', recall: 'off' } } } } })
            f.live.swap(createRuntimeGraph(config, f.workspace, f.extensions))
          }
          expect(await f.compactionContext.compaction.compactRegion(start, end, handle.agent, request.signal)).not.toBeNull()
        }
        return route
      })
      try { await f.turn(handle.agent, false, 'Kepler') } finally { stop() }
      const summary = f.requests.find(request => request.purpose === 'compaction')!
      expect(JSON.stringify(summary.messages)).not.toContain(hit)
      expect(JSON.stringify(summary.messages)).not.toContain(profile)
      const after = f.requests.slice(3).filter(request => request.purpose !== 'compaction')
      expect(after.length).toBeGreaterThan(0)
      for (const request of after) {
        expect(request.text.includes(hit)).toBe(!revoke)
        expect(request.text.includes(profile)).toBe(!revoke)
      }
      if (revoke) {
        await f.turn(handle.agent, false, 'Kepler')
        expect(f.requests.at(-1)!.text).not.toContain(hit)
        expect(f.requests.at(-1)!.text).not.toContain(profile)
      }
    } finally { await handle.dispose(); await f.close() }
  })
}

it.runIf(supportsSnapshotCompaction)('excludes a revoked View from compaction before another turn begins', async () => {
  const f = await fixture('native', true, undefined, true)
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.turn(handle.agent)
    const next = resolveConfig({ ...f.config, memoryTopology: { ...f.config.memoryTopology,
      layers: { ...f.config.memoryTopology.layers, runtime: { ...f.config.memoryTopology.layers.runtime,
        participation: { ...f.config.memoryTopology.layers.runtime!.participation, projection: 'off' } } } } })
    f.live.swap(createRuntimeGraph(next, f.workspace, f.extensions))
    expect(await f.compactionContext.compaction.compactNow(handle.agent, new AbortController().signal)).not.toBeNull()
    const summary = f.requests.find(request => request.purpose === 'compaction')!
    expect(summary.text).not.toContain('Synthetic turn-view retained fact.')
    expect(summary.text).toContain('Read synthetic memory status and documents.')
    await f.turn(handle.agent)
    expect(f.requests.at(-1)!.text).not.toContain('Synthetic turn-view retained fact.')
  } finally { await handle.dispose(); await f.close() }
})

it('immediately checkpoints corrected and deleted facts while preserving their audit', async () => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic removable fact.' })
    await f.turn(handle.agent)
    expect(snapshots(f.requests.at(-1)!.messages)).toHaveLength(2)
    await f.graph.source('runtime').mutate('mutate', { action: 'replace', target: 'memory', oldText: 'Synthetic turn-view retained fact.', content: 'Synthetic corrected fact.' })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(6)) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).not.toContain('Synthetic turn-view retained fact.')
      expect(request.text).toContain('Synthetic corrected fact.')
    }
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic removable fact.' })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(9)) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).not.toContain('Synthetic removable fact.')
    }
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'memory-snapshot')).toHaveLength(4)
  } finally { await handle.dispose(); await f.close() }
})

it('appends age annotations without changing the preceding model request', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-08-12T08:00:00.000Z'))
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    const generation = handle.agent.session.surface.contentGeneration
    vi.setSystemTime(new Date('2026-08-13T08:00:00.000Z'))
    await f.turn(handle.agent)
    expect(snapshots(f.requests[3]!.messages)).toHaveLength(2)
    expect(f.requests[3]!.messages.slice(0, f.requests[2]!.messages.length)).toEqual(f.requests[2]!.messages)
    expect(handle.agent.session.surface.contentGeneration).toBe(generation)
    expect(f.requests[3]!.text).toContain('created=1d')
  } finally { await handle.dispose(); await f.close(); vi.useRealTimers() }
})

it.each(['native', 'ptc'] as const)('preserves the %s prefix only for growth of the bound document set (#826)', async mode => {
  const f = await fixture(mode)
  const handle = await f.create()
  try {
    const documents = f.graph.source('documents')
    await f.turn(handle.agent)
    const before = f.requests.at(-1)!.messages
    const original = snapshots(before)[0]!
    const view = f.views.at(-1)!
    const prior = memorySnapshotState(view)!
    const generation = f.graph.memoryComposition.generation(view.runtimeGeneration)!
    const route = view.routes.find(route => route.sourceRouteId === 'search' && route.sourceInstanceKey === 'source:mnemon-source-documents')!
    await documents.mutate('mutate', { action: 'create', title: 'Glacier operations', content: 'Glacier document.' })
    expect((await generation.executeRoute(view, route.id, { query: 'glacier' })).items).toEqual([])
    await f.turn(handle.agent)
    expect(memorySnapshotState(f.views.at(-1)!)!.boundary).not.toBe(prior.boundary)
    expect(snapshots(f.requests[3]!.messages)[0]!.content).toEqual(original.content)
    expect(f.requests[3]!.messages.slice(0, before.length)).toEqual(before)
    await f.turn(handle.agent)
    expect(snapshots(f.requests.at(-1)!.messages)).toEqual([original])
    const { document } = await documents.mutate<{ document: { id: string } }>('mutate', {
      action: 'create', title: 'Synthetic glacier operations', content: 'Synthetic glacier document.',
    })
    await f.turn(handle.agent)
    expect(f.receipts.filter(r => r.name === 'mnemon_document_search').at(-1)?.text).toContain('Synthetic glacier operations')
    expect(snapshots(f.requests.at(-1)!.messages)).toEqual([original])
    await documents.mutate('archive', { id: document.id })
    await f.turn(handle.agent)
    expect(snapshots(f.requests.at(-1)!.messages)[0]!.id).not.toBe(original.id)
    expect(f.receipts.filter(r => r.name === 'mnemon_document_search').at(-1)?.text).not.toContain('Synthetic glacier operations')
  } finally { await handle.dispose(); await f.close() }
}, 20_000)

it.each(['native', 'ptc'] as const)('preserves the %s request prefix after a document search and checkpoints a body edit', async mode => {
  const f = await fixture(mode)
  const handle = await f.create()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const source = f.graph.source('documents')
    const { document } = await source.mutate<documents.DocumentMutationResult>('mutate', {
      action: 'create', title: 'Synthetic manual', content: 'Original instructions.',
    })
    vi.setSystemTime(Date.now() + 1_000)
    await f.turn(handle.agent)
    expect(f.receipts.find(r => r.name === 'mnemon_document_search')?.text).toContain('Original instructions.')
    const nextTurn = f.requests.length
    const before = f.requests.at(-1)!.messages
    const original = snapshots(before)[0]!
    await f.turn(handle.agent)
    const continued = f.requests[nextTurn]!.messages
    expect(snapshots(continued)).toEqual([original])
    expect(continued.slice(0, before.length)).toEqual(before)

    await source.mutate('mutate', { action: 'update', id: document.id, content: 'Revised instructions.' })
    const editedTurn = f.requests.length
    await f.turn(handle.agent)
    expect(snapshots(f.requests[editedTurn]!.messages)[0]!.id).not.toBe(original.id)
    expect(f.receipts.filter(r => r.name === 'mnemon_document_search').at(-1)?.text).toContain('Revised instructions.')
  } finally { vi.useRealTimers(); await handle.dispose(); await f.close() }
}, 20_000)

it('checkpoints a withdrawn ReadGrant even when the full model snapshot is identical', async () => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    const created = await f.graph.source('documents').mutate<{ document: { id: string } }>('mutate', { action: 'create', title: 'Synthetic grant', content: 'Synthetic document.' })
    await f.turn(handle.agent)
    const previous = snapshots(f.requests[0]!.messages)[0]!
    await f.graph.source('documents').mutate('archive', { id: created.document.id })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      const current = snapshots(request.messages)
      expect(current).toHaveLength(1)
      expect(current[0]!.content).toEqual(previous.content)
      expect(current[0]!.id).not.toBe(previous.id)
    }
  } finally { await handle.dispose(); await f.close() }
})

it('checkpoints a branch switch before any request can see the previous branch fact', async () => {
  const f = await fixture('native')
  execFileSync('git', ['init', '--quiet', '-b', 'main', f.workspace])
  const handle = await f.create()
  try {
    await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic main-only fact.', branches: ['main'] })
    await f.turn(handle.agent)
    expect(f.requests[0]!.text).toContain('Synthetic main-only fact.')
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/other'], { cwd: f.workspace })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).not.toContain('Synthetic main-only fact.')
      expect(request.text).toContain('Synthetic turn-view retained fact.')
    }
  } finally { await handle.dispose(); await f.close() }
})

it('checkpoints copied history on a workspace boundary even with identical visible memory', async () => {
  const f = await fixture('native')
  const handle = await f.create()
  let other: Awaited<ReturnType<typeof f.create>> | undefined
  try {
    await f.turn(handle.agent)
    const previous = snapshots(f.requests[0]!.messages)[0]!
    const workspace = join(f.root, 'other-workspace')
    mkdirSync(workspace)
    other = await f.ctx.agents.create({ sessionId: SessionId('other-workspace'), meta: { cwd: workspace }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    other.agent.session.append('user/message', previous as never, { surfaceOp: 'append' })
    await f.turn(other.agent)
    for (const request of f.requests.slice(3)) {
      const current = snapshots(request.messages)
      expect(current).toHaveLength(1)
      expect(current[0]!.content).toEqual(previous.content)
      expect(current[0]!.id).not.toBe(previous.id)
    }
  } finally { await other?.dispose(); await handle.dispose(); await f.close() }
})

it('clears revoked Runtime projection permission before requests on the new generation', async () => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    const next = resolveConfig({ ...f.config, memoryTopology: { ...f.config.memoryTopology,
      layers: { ...f.config.memoryTopology.layers, runtime: { ...f.config.memoryTopology.layers.runtime,
        participation: { ...f.config.memoryTopology.layers.runtime!.participation, projection: 'off' } } } } })
    f.live.swap(createRuntimeGraph(next, f.workspace, f.extensions))
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) expect(request.text).not.toContain('Synthetic turn-view retained fact.')
  } finally { await handle.dispose(); await f.close() }
})

it.each(['disabled', 'own-request', 'no-view'] as const)('does not let the %s injection gate retain superseded snapshots', async gate => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    if (gate === 'disabled') f.config.lifecycleEnabled = false
    if (gate === 'no-view') { await f.unmountScoped(); await f.releases[3]!() }
    await f.turn(handle.agent, gate === 'own-request')
    expect(f.requests.slice(3)).toHaveLength(3)
    for (const request of f.requests.slice(3)) {
      expect(snapshots(request.messages)).toHaveLength(0)
      expect(request.text).not.toContain('Synthetic turn-view retained fact.')
    }
  } finally { await handle.dispose(); await f.close() }
})

it('does not write retirements before step/start when an empty first batch defers the request', async () => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    const stop = f.ctx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      return decision.kind === 'reject' ? decision : { kind: 'enter', messages: [] }
    })
    await f.turn(handle.agent)
    expect(f.requests).toHaveLength(3)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon')).toHaveLength(0)
    stop()
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).not.toContain('Synthetic turn-view retained fact.')
    }
  } finally { await handle.dispose(); await f.close() }
})

it.each(['reject', 'abort'] as const)('does not retire existing snapshots when a changed View will %s', async outcome => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    const stop = f.ctx.on('agent/pre-step', async ({ agent }, next) => {
      if (outcome === 'reject') return { kind: 'reject' }
      agent.cancel({ kind: 'user' })
      return next()
    })
    await f.turn(handle.agent)
    expect(f.requests).toHaveLength(3)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon')).toHaveLength(0)
    stop()
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) expect(request.text).not.toContain('Synthetic turn-view retained fact.')
  } finally { await handle.dispose(); await f.close() }
})

it.each(['earlier-normal', 'earlier-prepend', 'later-normal', 'later-prepend', 'later-scoped-prepend'] as const)('retires snapshots when %s request middleware returns without next', async priority => {
  const f = await fixture('native')
  const hook = async () => ({ provider: 'fixture', model: 'fixture' })
  let stop: (() => void) | undefined
  if (priority.startsWith('earlier')) stop = f.ctx.on('agent/request', hook, { prepend: priority === 'earlier-prepend' })
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    if (priority.startsWith('later')) {
      const ctx = priority === 'later-scoped-prepend' ? handle.agent.ctx : f.ctx
      stop = ctx.on('agent/request', hook, { prepend: priority !== 'later-normal' })
    }
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).not.toContain('Synthetic turn-view retained fact.')
    }
  } finally { stop?.(); await handle.dispose(); await f.close() }
})

it('cancels the real Host request with a visible hook failure if a retirement cannot append', async () => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    f.ctx.on('agent/request', async () => ({ provider: 'fixture', model: 'fixture' }), { prepend: true })
    const session = handle.agent.session
    const append = session.append.bind(session)
    const failing = vi.spyOn(session, 'append').mockImplementation((...args) => {
      if (args[0] === 'developer/message') throw new Error('Synthetic retirement append failure.')
      return Reflect.apply(append, session, args)
    })
    await f.turn(handle.agent)
    expect(f.requests).toHaveLength(3)
    expect(f.lifecycle.snapshot(handle.agent.id).current?.lastError).toContain('snapshot checkpoint failed')
    expect(session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data).toMatchObject({
      reason: { kind: 'aborted', reason: { kind: 'hook', reason: expect.stringContaining('snapshot checkpoint failed') } },
    })
    failing.mockRestore()
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) expect(request.text).not.toContain('Synthetic turn-view retained fact.')
  } finally { await handle.dispose(); await f.close() }
})

it.each(['cancel', 'dispose'] as const)('drops a queued checkpoint when the accepted step will %s before publication finishes', async outcome => {
  const f = await fixture('native')
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    const stop = f.ctx.on('session/event', (session, event) => {
      if (session !== handle.agent.session || event.type !== 'step/start') return
      if (outcome === 'dispose') f.stopLifecycle()
      handle.agent.cancel({ kind: 'hook', reason: 'Synthetic accepted-step cancellation.' }, { keepInbox: true })
    })
    await f.turn(handle.agent)
    expect(f.requests).toHaveLength(3)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon')).toHaveLength(0)
    stop()
    if (outcome === 'dispose') f.startLifecycle()
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) expect(request.text).not.toContain('Synthetic turn-view retained fact.')
  } finally { await handle.dispose(); await f.close() }
})

it.each(['earlier', 'later'] as const)('finishes an accepted checkpoint when an %s step observer unloads the lifecycle', async order => {
  const f = await fixture('native', false)
  const handle = await f.create()
  let armed = false
  const install = () => f.ctx.on('session/event', (session, event) => {
    if (armed && session === handle.agent.session && event.type === 'step/start') f.stopLifecycle()
  })
  let stop: (() => void) | undefined
  try {
    if (order === 'earlier') stop = install()
    f.startLifecycle()
    await f.turn(handle.agent)
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    if (order === 'later') stop = install()
    armed = true
    await f.turn(handle.agent)
    expect(f.requests.slice(3)).toHaveLength(3)
    for (const request of f.requests.slice(3)) {
      expect(snapshots(request.messages)).toHaveLength(1)
      expect(request.text).not.toContain('Synthetic turn-view retained fact.')
    }
  } finally { stop?.(); await handle.dispose(); await f.close() }
})

it.each([
  { kind: 'dsh-mnemon', form: 'recall' },
  { kind: 'plugin:dsh-mnemon', form: 'recall' },
])('retires an official light-context legacy snapshot from %j', async source => {
  const f = await fixture('native')
  await f.mount(lightContext, { instanceId: 'light-context' })
  await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic long fact. ' + 'x'.repeat(6_000) })
  let handle = await f.create()
  try {
    await f.turn(handle.agent)
    const snapshot = snapshots(f.requests[0]!.messages)[0]!
    const block = snapshot.content[0]
    if (block?.type !== 'text') throw new Error('Expected the real Source projection')
    expect(block.text).toContain('…\n\n')
    expect(block.text.split('MNEMON RUNTIME MEMORY SNAPSHOT')[1]!.match(/<\/runtime-memory-file>/gu)).toHaveLength(1)
    const legacy = createUserMessage({ source: source as never, content: [{ type: 'text', text: block.text }] })
    handle.agent.session.append('user/message', legacy, { surfaceOp: 'append' })
    const keep = [
      createUserMessage({ source: { kind: 'other-source', form: 'recall' } as never, content: legacy.content }),
      createUserMessage({ source: source as never, content: [{ type: 'text', text: 'Quoted Source passage:\n' + block.text }] }),
      createUserMessage({ source: source as never, content: [{ type: 'text', text: 'Synthetic ordinary recall…' }] }),
    ]
    for (const message of keep) handle.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await handle.dispose()
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId('turn-view-parent'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.graph.source('runtime').mutate('mutate', { action: 'remove', target: 'memory', oldText: 'Synthetic turn-view retained fact.' })
    await f.turn(handle.agent)
    for (const request of f.requests.slice(3)) {
      expect(request.messages.some(message => message.id === legacy.id)).toBe(false)
      for (const message of keep) expect(request.messages).toContainEqual(message)
      expect(JSON.stringify(snapshots(request.messages))).not.toContain('Synthetic turn-view retained fact.')
    }
    expect(handle.agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === legacy.id)).toBe(true)
  } finally { await handle.dispose(); await f.close() }
})

it('freezes open-session snapshots under snapshotRefresh=session-start while new sessions and live tools see updates', async () => {
  const f = await fixture('native', true, { snapshotRefresh: 'session-start', deferLowPriority: true })
  const createNamed = (id: string) => f.ctx.agents.create({
    sessionId: SessionId(id),
    meta: { cwd: f.workspace },
    agentOptions: { provider: 'fixture', model: 'fixture' },
  })
  let sessionA = await createNamed('freeze-session-a')
  let sessionB = await createNamed('freeze-session-b')
  let sessionC: Awaited<ReturnType<typeof createNamed>> | undefined
  try {
    await f.turn(sessionA.agent)
    await f.turn(sessionB.agent)
    const initialA = f.requests.filter(request => request.sessionId === 'freeze-session-a')
    const initialB = f.requests.filter(request => request.sessionId === 'freeze-session-b')
    const generationA = sessionA.agent.session.surface.contentGeneration
    const generationB = sessionB.agent.session.surface.contentGeneration
    expect(snapshots(initialA.at(-1)!.messages)).toHaveLength(1)
    expect(snapshots(initialB.at(-1)!.messages)).toHaveLength(1)

    await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic cross-session addition.' })
    await f.graph.source('runtime').mutate('mutate', {
      action: 'replace', target: 'memory', oldText: 'Synthetic turn-view retained fact.', content: 'Synthetic replaced retained fact.',
    })
    await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic deferred low note.', importance: 'low' })

    await f.turn(sessionA.agent)
    const liveReads: string[] = []
    const stopRead = f.ctx.on('tools/execute', async (execution, next) => {
      const result = await next()
      if (execution.agent?.id === 'freeze-session-b' && execution.name === 'mnemon_status') {
        const search = await executeTool(sessionB.agent.ctx, {
          agent: sessionB.agent,
          signal: new AbortController().signal,
          callId: ToolCallId('freeze-live-runtime-search'),
          name: 'mnemon_view_route',
          arguments: { routeId: 'source:mnemon-source-runtime/search', input: { query: 'Synthetic' } },
        })
        expect(search.isError).toBe(false)
        liveReads.push(JSON.stringify(search.content))
      }
      return result
    })
    try { await f.turn(sessionB.agent) } finally { stopRead() }
    expect(liveReads).toHaveLength(1)
    expect(liveReads[0]).toContain('Synthetic cross-session addition.')
    expect(liveReads[0]).toContain('Synthetic replaced retained fact.')
    expect(liveReads[0]).toContain('Synthetic deferred low note.')
    const afterA = f.requests.filter(request => request.sessionId === 'freeze-session-a')
    const afterB = f.requests.filter(request => request.sessionId === 'freeze-session-b')
    expect(snapshots(afterA.at(-1)!.messages)).toEqual(snapshots(initialA.at(-1)!.messages))
    expect(snapshots(afterB.at(-1)!.messages)).toEqual(snapshots(initialB.at(-1)!.messages))
    expect(afterA[3]!.messages.slice(0, initialA.at(-1)!.messages.length)).toEqual(initialA.at(-1)!.messages)
    expect(afterB[3]!.messages.slice(0, initialB.at(-1)!.messages.length)).toEqual(initialB.at(-1)!.messages)
    expect(sessionA.agent.session.surface.contentGeneration).toBe(generationA)
    expect(sessionB.agent.session.surface.contentGeneration).toBe(generationB)
    expect(sessionA.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon' && event.data.message.source.form === 'memory-snapshot-retired')).toHaveLength(0)
    expect(sessionB.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon' && event.data.message.source.form === 'memory-snapshot-retired')).toHaveLength(0)

    await sessionB.dispose()
    sessionB = await f.ctx.agents.resume({ resumeSessionId: SessionId('freeze-session-b'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.turn(sessionB.agent)
    const resumedB = f.requests.filter(request => request.sessionId === 'freeze-session-b')
    expect(snapshots(resumedB.at(-1)!.messages)).toEqual(snapshots(initialB.at(-1)!.messages))

    sessionC = await createNamed('freeze-session-c')
    await f.turn(sessionC.agent)
    const initialC = f.requests.filter(request => request.sessionId === 'freeze-session-c')
    expect(snapshots(initialC.at(-1)!.messages)).toHaveLength(1)
    expect(initialC[0]!.text).toContain('Synthetic cross-session addition.')
    expect(initialC[0]!.text).toContain('Synthetic replaced retained fact.')
    expect(initialC[0]!.text).not.toContain('Synthetic turn-view retained fact.')

    f.live.swap(createRuntimeGraph(resolveConfig({
      ...f.config,
      runtimeMemory: { ...f.config.runtimeMemory, snapshotRefresh: 'on-change', deferLowPriority: true },
    }), f.workspace, f.extensions))
    await f.turn(sessionA.agent)
    const refreshedA = f.requests.filter(request => request.sessionId === 'freeze-session-a')
    expect(refreshedA.at(-1)!.text).toContain('Synthetic replaced retained fact.')
    expect(refreshedA.at(-1)!.text).toContain('Synthetic cross-session addition.')
    expect(refreshedA.at(-1)!.text).not.toContain('Synthetic turn-view retained fact.')
  } finally {
    await sessionC?.dispose()
    await sessionB.dispose()
    await sessionA.dispose()
    await f.close()
  }
}, 20_000)

it('keeps session-start frozen snapshots intact when Project Documents or Memory Spaces change while live tools see updates', async () => {
  const f = await fixture('native', true, { snapshotRefresh: 'session-start' })
  const firstSpace = await f.memorySpace()
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    const initialRequests = [...f.requests]
    const initialGeneration = handle.agent.session.surface.contentGeneration
    expect(snapshots(initialRequests.at(-1)!.messages)).toHaveLength(1)

    await f.graph.source('documents').mutate('mutate', {
      action: 'create', title: 'Synthetic idle review note', content: 'Synthetic document created after session start.',
    })
    const spaces = f.graph.source('memory-spaces')
    const secondSpace = await spaces.mutate<{ id: string }>('body-create', {
      name: 'Synthetic second space', description: 'Synthetic catalog addition.',
      providerId: 'holographic', active: true, connection: { dataPath: join(f.root, 'second-routed-facts.json') },
    })
    expect(secondSpace.id).not.toBe(firstSpace.id)
    await spaces.mutate('body-update', {
      memoryBodyId: secondSpace.id, description: 'Synthetic updated space description.',
    })

    const beforeReceipts = f.receipts.length
    await f.turn(handle.agent)
    const afterRequests = [...f.requests]
    const searchReceipt = f.receipts.slice(beforeReceipts).find(receipt => receipt.name === 'mnemon_document_search')
    expect(searchReceipt?.isError).toBe(false)
    expect(searchReceipt?.text).toContain('Synthetic idle review note')
    expect(snapshots(afterRequests.at(-1)!.messages)).toEqual(snapshots(initialRequests.at(-1)!.messages))
    expect(afterRequests[3]!.messages.slice(0, initialRequests.at(-1)!.messages.length)).toEqual(initialRequests.at(-1)!.messages)
    expect(handle.agent.session.surface.contentGeneration).toBe(initialGeneration)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon' && event.data.message.source.form === 'memory-snapshot-retired')).toHaveLength(0)

    await spaces.mutate('body-update', { memoryBodyId: firstSpace.id, active: false })
    await f.turn(handle.agent)
    const afterScopeChange = handle.agent.session.surface.contentGeneration
    expect(afterScopeChange).toBeGreaterThan(initialGeneration)

    await spaces.mutate('body-update', { memoryBodyId: secondSpace.id, active: false })
    await f.turn(handle.agent)
    expect(handle.agent.session.surface.contentGeneration).toBeGreaterThan(afterScopeChange)
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'developer/message' && event.data.message.source.kind === 'dsh-mnemon' && event.data.message.source.form === 'memory-snapshot-retired').length).toBeGreaterThan(0)
  } finally {
    await handle.dispose()
    await f.close()
  }
}, 20_000)

it.runIf(supportsSnapshotCompaction)('refreshes a frozen snapshot left in the surface by stock DSH compaction', async () => {
  const f = await fixture('native', true, { snapshotRefresh: 'session-start' })
  try {
    await f.ctx.plugin((await loadCachedDsh('@deepseek-ai/dsh-token-meter')).default)
    const { BasicCompactionEngine } = await loadCachedDsh('@deepseek-ai/dsh-compaction-basic')
    await f.compactionContext.plugin(BasicCompactionEngine, { auto: false, retainTokens: 50 })
    const handle = await f.create()
    try {
      await f.turn(handle.agent)
      await f.turn(handle.agent, false, 'Second synthetic user turn.')
      const session = handle.agent.session
      const snapshotSeq = session.surface.nodes.find(seq => {
        const event = session.eventAt(seq)
        return event?.type === 'user/message' && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'memory-snapshot'
      })!
      const laterUser = session.surface.nodes.find(seq => seq > snapshotSeq && session.eventAt(seq)?.type === 'user/message')!
      const lastReply = session.surface.nodes.findLast(seq => session.eventAt(seq)?.type === 'assistant/message')!
      await f.graph.source('runtime').mutate('mutate', { action: 'replace', target: 'memory',
        oldText: 'Synthetic turn-view retained fact.', content: 'Synthetic fact after checkpoint.' })
      let compacted = false
      const stop = f.ctx.on('agent/request', async (request, next) => {
        const route = await next()
        if (!compacted && request.agent === handle.agent) {
          compacted = true
          await f.compactionContext.compaction.compactRegion(laterUser, lastReply, handle.agent, request.signal)
          expect(session.surface.nodes).toContain(snapshotSeq)
        }
        return route
      })
      try { await f.turn(handle.agent) } finally { stop() }
      expect(compacted).toBe(true)
      const after = f.requests.at(-1)!
      expect(snapshots(after.messages)).toHaveLength(1)
      expect(after.text).toContain('Synthetic fact after checkpoint.')
      expect(after.text).not.toContain('Synthetic turn-view retained fact.')
    } finally { await handle.dispose() }
  } finally { await f.close() }
})

it.each(['native', 'ptc'] as const)('projects turn memory activity consistently across %s tool execution (#840)', async mode => {
  const f = await fixture(mode)
  await f.graph.source('documents').mutate('mutate', {
    action: 'create',
    title: 'Synthetic PTC Activity Guide',
    content: 'Synthetic guide body for turn activity verification.',
  })
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    const activity = f.lifecycle.turnActivity(handle.agent.id, 1)
    expect(activity).toMatchObject({
      turn: 1,
      count: 2,
      names: ['mnemon_status', 'mnemon_document_search'],
      recalls: 0,
      writes: 0,
      documentSearches: 1,
      inspections: 1,
      failures: 0,
    })
    if (mode === 'native' || dsh021) {
      expect(activity?.retrieved).toHaveLength(1)
      expect(activity?.retrieved[0]).toMatchObject({
        toolName: 'mnemon_document_search',
        sourceTypeId: 'documents',
        operationId: 'search',
        items: [expect.objectContaining({ title: 'Synthetic PTC Activity Guide' })],
      })
    }
    expect(f.lifecycle.turnActivities(handle.agent.id).activities).toEqual([activity])
  } finally {
    await handle.dispose()
    await f.close()
  }
}, 20_000)

