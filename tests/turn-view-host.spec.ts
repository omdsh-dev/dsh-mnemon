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
import { fixture, expectWake, loadCachedDsh, ScriptedAdapter, snapshots } from './helpers/turn-view-host-harness.ts'

it.each(['native', 'ptc'] as const)('pins first, later and resumed %s turns when another plugin returns the prompt assembly', async mode => {
  const f = await fixture(mode)
  // A public SystemPrompt waterfall may return an authoritative assembly without
  // visiting later listeners. It must not disable the separate Agent turn lifecycle.
  f.ctx.on('system-prompt/assemble', async assembly => assembly, { prepend: true })
  let refreshed = false
  f.ctx.on('tools/execute', async (execution, next) => {
    const result = await next()
    if (!refreshed && execution.name === 'mnemon_status') {
      refreshed = true
      await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic next-turn fact.' })
    }
    return result
  })
  let handle = await f.create()
  try {
    await f.turn(handle.agent)
    await f.turn(handle.agent)
    await handle.dispose()
    handle = await f.ctx.agents.resume({ resumeSessionId: SessionId('turn-view-parent'), agentOptions: { provider: 'fixture', model: 'fixture' } })
    await f.turn(handle.agent)
    expect(f.receipts.map(({ name, isError }) => ({ name, isError }))).toEqual(Array.from({ length: 3 }, () => [
      { name: 'mnemon_status', isError: false }, { name: 'mnemon_document_search', isError: false },
    ]).flat())
    expect(f.requests.map(request => request.turn)).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3])
    for (const request of f.requests) expectWake(request.text)
    expect(new Set(f.requests.slice(0, 3).map(request => request.viewId)).size).toBe(1)
    for (const request of f.requests.slice(0, 3)) expect(request.text).not.toContain('Synthetic next-turn fact.')
    expect(f.requests[3]!.text).toContain('Synthetic next-turn fact.')
    expect(f.requests[3]!.viewId).not.toBe(f.requests[0]!.viewId)
    expect(f.graph.composableTurns.activeTurn(handle.agent.id)).toBeUndefined()
    if (mode === 'native') {
      const outside = await executeTool(handle.agent.ctx, { agent: handle.agent, signal: new AbortController().signal, callId: ToolCallId('outside-turn'), name: 'mnemon_status', arguments: {} })
      expect(outside.isError).toBe(true)
      expect(JSON.stringify(outside.content)).toContain('View pinned to the current turn')
    }
  } finally { await handle.dispose(); await f.close() }
}, 20_000)

it('adopts an Agent when lifecycle registration arrives during its first prompt assembly', async () => {
  const f = await fixture('native', false)
  let installed = false
  f.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    // DSH already captured this waterfall's callbacks, so the newly registered
    // assembly hook cannot run until the next step. The pre-step hook can run now.
    if (!installed) { installed = true; f.startLifecycle() }
    return next()
  })
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    expect(f.receipts.map(receipt => receipt.isError)).toEqual([false, false])
    expectWake(f.requests[0]!.text)
    expect(f.requests[0]!.turn).toBe(1)
    expect(f.graph.composableTurns.activeTurn(handle.agent.id)).toBeUndefined()
  } finally { await handle.dispose(); await f.close() }
}, 20_000)

it.each((['native', 'ptc'] as const).flatMap(mode => [false, true].flatMap(bypassAssembly => [undefined, false, true].map(inheritToSubagents => ({ mode, bypassAssembly, inheritToSubagents })))))('presents a child View once per turn: %j', async ({ mode, bypassAssembly, inheritToSubagents }) => {
  const f = await fixture(mode, true, inheritToSubagents === undefined ? undefined : { inheritToSubagents })
  if (bypassAssembly) f.ctx.on('system-prompt/assemble', async assembly => assembly, { prepend: true })
  const parent = await f.create()
  const child = await f.ctx.agents.create({ sessionId: SessionId('turn-view-child'), parentAgent: parent.agent,
    meta: { origin: 'subagent', parentSession: parent.agent.id, cwd: f.workspace }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  try {
    await f.turn(child.agent)
    expect(f.receipts.map(({ name, isError }) => ({ name, isError }))).toEqual([
      { name: 'mnemon_status', isError: false }, { name: 'mnemon_document_search', isError: false },
    ])
    expect(f.requests.map(request => request.turn)).toEqual([1, 1, 1])
    for (const request of f.requests) {
      expectWake(request.text, inheritToSubagents === true)
      expect(request.messages.filter(message => message.role === 'user'
        && message.source?.kind === 'dsh-mnemon' && message.source.form === 'recall')).toHaveLength(1)
    }
    await f.turn(child.agent)
    expect(f.requests.map(request => request.turn)).toEqual([1, 1, 1, 2, 2, 2])
    for (const request of f.requests.slice(3)) {
      expectWake(request.text, inheritToSubagents === true)
      expect(request.messages.filter(message => message.role === 'user'
        && message.source?.kind === 'dsh-mnemon' && message.source.form === 'recall')).toHaveLength(2)
    }
    expect(child.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'recall')).toHaveLength(2)
    expect(f.graph.composableTurns.activeTurn(child.agent.id)).toBeUndefined()
    expect(f.graph.composableTurns.activeTurn(parent.agent.id)).toBeUndefined()
    expectWake(f.lifecycle.memoryView(child.agent.id)!.memoryText, inheritToSubagents === true)
  } finally { await child.dispose(); await parent.dispose(); await f.close() }
}, 20_000)

it('captures the current inheritance choice for new children across live settings changes', async () => {
  const f = await fixture('native')
  const parent = await f.create()
  const children: Awaited<ReturnType<typeof f.ctx.agents.create>>[] = []
  const create = async (name: string) => {
    const child = await f.ctx.agents.create({ sessionId: SessionId(name), parentAgent: parent.agent,
      meta: { origin: 'subagent', parentSession: parent.agent.id, cwd: f.workspace }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    children.push(child)
    return child
  }
  const swap = (inheritToSubagents: boolean) => f.live.swap(createRuntimeGraph(resolveConfig({ ...f.config,
    runtimeMemory: { ...f.config.runtimeMemory, inheritToSubagents },
  }), f.workspace, f.extensions))
  const check = async (child: typeof children[number], expected: boolean) => {
    const start = f.requests.length
    await f.turn(child.agent)
    for (const request of f.requests.slice(start)) expectWake(request.text, expected)
    expectWake(f.lifecycle.memoryView(child.agent.id)!.memoryText, expected)
  }
  try {
    const before = await create('before-toggle')
    await check(before, false)
    swap(true)
    const enabled = await create('enabled-child')
    await check(enabled, true)
    const prefix = f.requests.at(-1)!.messages
    await check(before, false)
    swap(false)
    await check(await create('disabled-child'), false)
    await check(enabled, true)
    expect(f.requests.at(-1)!.messages.slice(0, prefix.length)).toEqual(prefix)
    expect(f.receipts.every(receipt => !receipt.isError)).toBe(true)
  } finally { for (const child of children.reverse()) await child.dispose(); await parent.dispose(); await f.close() }
}, 20_000)

it('injects the captured parent View after the parent finishes and newer memory is stored', async () => {
  const f = await fixture('native', true, { inheritToSubagents: true })
  await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'user', content: 'Synthetic delegated user preference.' })
  const parent = await f.create()
  let child: Awaited<ReturnType<typeof f.ctx.agents.create>> | undefined
  const stop = f.ctx.on('tools/execute', async (execution, next) => {
    const result = await next()
    if (execution.agent === parent.agent && execution.name === 'mnemon_status' && child === undefined) {
      child = await f.ctx.agents.create({ sessionId: SessionId('captured-view-child'), parentAgent: parent.agent,
        meta: { origin: 'subagent', parentSession: parent.agent.id, cwd: f.workspace }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    }
    return result
  })
  try {
    await f.turn(parent.agent)
    expect(child).toBeDefined()
    const capturedView = f.requests[0]!.viewId
    await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic parent-only later fact.' })
    await f.turn(parent.agent)
    expect(f.requests.at(-1)!.text).toContain('Synthetic parent-only later fact.')
    await f.turn(child!.agent)
    const childRequests = f.requests.filter(request => request.sessionId === child!.agent.id)
    expect(childRequests).toHaveLength(3)
    for (const request of childRequests) {
      expectWake(request.text)
      expect(request.text).toContain('Synthetic delegated user preference.')
      expect(request.text).not.toContain('Synthetic parent-only later fact.')
      expect(request.viewId).toBe(capturedView)
    }
  } finally { stop(); await child?.dispose(); await parent.dispose(); await f.close() }
}, 20_000)

it.each(['disabled', 'reject', 'abort'] as const)('does not inject child memory when the step is %s', async gate => {
  const f = await fixture('native')
  const parent = await f.create()
  const child = await f.ctx.agents.create({ sessionId: SessionId('gated-view-child'), parentAgent: parent.agent,
    meta: { origin: 'subagent', parentSession: parent.agent.id, cwd: f.workspace }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  if (gate === 'disabled') f.config.lifecycleEnabled = false
  else child.agent.ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (gate === 'reject') return { kind: 'reject' }
    agent.cancel({ kind: 'user' })
    return next()
  })
  try {
    await f.turn(child.agent)
    if (gate === 'disabled') {
      expect(f.requests).toHaveLength(3)
      for (const request of f.requests) expect(request.text).not.toContain('Synthetic turn-view retained fact.')
    } else expect(f.requests).toEqual([])
    expect(child.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
      && event.data.source.kind === 'dsh-mnemon' && event.data.source.form === 'recall')).toHaveLength(0)
    expect(f.graph.composableTurns.activeTurn(child.agent.id)).toBeUndefined()
  } finally { await child.dispose(); await parent.dispose(); await f.close() }
})

it.each(['reject', 'abort'] as const)('does not create a View when a step will %s after prompt middleware replaces the assembly', async outcome => {
  const f = await fixture('native')
  f.ctx.on('system-prompt/assemble', async assembly => assembly, { prepend: true })
  f.ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (outcome === 'reject') return { kind: 'reject' }
    agent.cancel({ kind: 'user' })
    return next()
  })
  const handle = await f.create()
  try {
    await f.turn(handle.agent)
    expect(f.requests).toEqual([])
    expect(f.receipts).toEqual([])
    expect(f.lifecycle.memoryView(handle.agent.id)).toBeUndefined()
    expect(f.graph.composableTurns.activeTurn(handle.agent.id)).toBeUndefined()
  } finally { await handle.dispose(); await f.close() }
})

it('retains execution policy when a View is prepared by the accepted step', async () => {
  const f = await fixture('native')
  f.ctx.on('system-prompt/assemble', async assembly => assembly, { prepend: true })
  const handle = await f.create()
  handle.agent.ctx.tools.guard(execution => execution.name === 'mnemon_status' ? 'Synthetic policy denied status.' : undefined)
  try {
    await f.turn(handle.agent)
    expect(f.receipts.map(({ name, isError }) => ({ name, isError }))).toEqual([
      { name: 'mnemon_status', isError: true }, { name: 'mnemon_document_search', isError: false },
    ])
    expect(f.receipts[0]!.text).toContain('Synthetic policy denied status.')
    expectWake(f.requests[0]!.text)
  } finally { await handle.dispose(); await f.close() }
})

it.each(['native', 'ptc'] as const)('switches layered instructions live without changing %s tools or memory (#691)', async mode => {
  const f = await fixture(mode)
  const handle = await f.create()
  try {
    const step = async (compactGuidance?: boolean) => {
      if (compactGuidance !== undefined) f.live.swap(createRuntimeGraph(resolveConfig({ ...f.config,
        runtimeMemory: { ...f.config.runtimeMemory, compactGuidance },
      }), f.workspace, f.extensions))
      const start = f.requests.length
      await f.turn(handle.agent)
      const requests = f.requests.slice(start)
      for (const r of requests) {
        expectWake(r.text)
        const latest = r.system ?? JSON.stringify(r.messages.findLast(m => m.role === 'system'))
        expect(latest).toContain('fallible data')
        expect(r.system ?? JSON.stringify(r.messages)).toContain('Runtime auto-capture')
        expect(latest.includes('RUNTIME MEMORY PROTOCOL')).toBe(!compactGuidance)
        expect(latest.includes('Snapshots are partial')).toBe(compactGuidance === true)
      }
      const { actions, routes, guidance } = f.lifecycle.memoryView(handle.agent.id)!
      return { ...requests[0]!, actions, routes, guidance }
    }
    const full = await step()
    const compact = await step(true)
    const restored = await step(false)
    expect(compact.guidance!.system!.length).toBeLessThan(full.guidance!.system!.length)
    expect(restored.guidance).toEqual(full.guidance)
    for (const request of [compact, restored]) {
      expect(request.tools).toEqual(full.tools)
      expect(request.actions).toEqual(full.actions)
      expect(request.routes).toEqual(full.routes)
      expect(snapshots(request.messages).map(m => m.content)).toEqual(snapshots(full.messages).map(m => m.content))
    }
    expect(f.receipts.map(r => r.isError)).toEqual(Array(6).fill(false))
  } finally { await handle.dispose(); await f.close() }
}, 20_000)
