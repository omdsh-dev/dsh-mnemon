import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import LlmRuntime, { LlmAdapter, ToolCallId, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as documents from 'dsh-mnemon-source-documents'
import * as runtime from 'dsh-mnemon-source-runtime'
import * as scoped from 'dsh-mnemon-strategy-scoped'
import * as lightContext from 'dsh-mnemon-strategy-light-context'
import { expect, it, vi } from 'vitest'
import type { ComposableMemoryView, MemorySourceRuntime } from '../../src/core/contracts/index.ts'
import { prefetchSpaceContent, recallView } from '../../src/host/bm25-recall.ts'
import { memorySnapshotState } from '../../src/host/memory-snapshot-state.ts'
import type { HostContextShape } from '../../src/host/dsh.ts'
import { MnemonLifecycle } from '../../src/host/lifecycle.ts'
import { MnemonSubagentCoordinator } from '../../src/host/subagent.ts'
import { registerTools } from '../../src/host/tools.ts'
import { createRuntimeGraph } from '../../src/host/runtime.ts'
import { resolveConfig } from '../../src/host/config.ts'
import type { RuntimeMemoryConfig } from '../../src/host/protocol.ts'
import { compositionFixture } from '../fixtures/composition.ts'
import { JsonlSessionPersistence } from './dsh-plugins.ts'
import { dsh021, dshVersion, executeTool, loadAgentLoop, loadSessionStore, loadTools, loadWorkingDirectory, requireDsh } from './installed-dsh.ts'

export type Mode = 'native' | 'ptc'
export type Reply = string | { name: string; args: Record<string, unknown> }

export const dshModuleCache = new Map<string, Promise<Record<string, any>>>()
export function loadCachedDsh(specifier: string): Promise<Record<string, any>> {
  let cached = dshModuleCache.get(specifier)
  if (cached === undefined) {
    cached = import(requireDsh.resolve(specifier))
    dshModuleCache.set(specifier, cached)
  }
  return cached
}

/** Only model choices are scripted; Agent turns, scopes, tools and storage are published DSH. */
export class ScriptedAdapter extends LlmAdapter {
  private calls = 0
  constructor(private readonly reply: (options: GenerateOptions) => Reply) { super() }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const reply = this.reply(options)
    const id = `turn-view-${++this.calls}` as Extract<StreamChunk, { type: 'tool-call-delta' }>['id']
    if (typeof reply === 'string') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    } else {
      const args = JSON.stringify(reply.args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: reply.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: reply.name, arguments: args } }
    }
    yield { type: 'finish', reason: { kind: typeof reply === 'string' ? 'stop' : 'tool-calls' } }
  }
}

export async function fixture(mode: Mode, start = true, runtimeMemory?: RuntimeMemoryConfig, snapshotCompaction = false) {
  const f = await compositionFixture({ idleReview: { enabled: false }, ...(runtimeMemory === undefined ? {} : { runtimeMemory }) })
  // Both named tools and unbound, exact Route/Action ids must reach the model.
  await f.mount(documents, { instanceId: 'extra-documents', config: { dataDir: join(f.root, 'extra-documents') } })
  await f.mount(runtime, { instanceId: 'extra-runtime', config: { dataDir: join(f.root, 'extra-runtime') } })
  const unmountScoped = await f.mount(scoped, { instanceId: 'scoped', config: { sourceKeys: [
    'source:mnemon-source-runtime', 'source:mnemon-source-documents', 'source:mnemon-source-memory-spaces',
    'source:extra-documents', 'source:extra-runtime',
  ] } })
  await f.graph.source('runtime').mutate('mutate', { action: 'add', target: 'memory', content: 'Synthetic turn-view retained fact.' })
  const ctx = new Context()
  const compactionContext = ctx.isolate('compaction')
  let stop: (() => void) | undefined
  let stopTools: (() => void) | undefined
  let coordinator: MnemonSubagentCoordinator | undefined
  const close = async () => { stop?.(); stopTools?.(); coordinator?.dispose(); await ctx.fiber.dispose(); await f.dispose() }
  try {
    await ctx.plugin(LlmRuntime)
    await loadSessionStore(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: join(f.root, 'sessions'), compression: 'none' })
    await ctx.plugin(SessionProjectionRegistry)
    if (snapshotCompaction) {
      await ctx.plugin((await loadCachedDsh('@deepseek-ai/dsh-token-meter')).default)
      await compactionContext.plugin((await import('../../src/compaction.ts')).default, { auto: false, retainTokens: 50 })
    }
    await ctx.plugin((await loadCachedDsh('@deepseek-ai/dsh-session-query')).default)
    await ctx.plugin(SystemPrompt)
    if (mode === 'ptc') {
      for (const [name, config] of [
        ['dsh-fs-local', { cwd: f.workspace }], ['dsh-subprocess-local', {}], ['dsh-sandbox-local', {}],
        ['dsh-sandbox-policy', { mode: 'read-only', workspaceRoot: f.workspace }], ['dsh-ptc-runtime-node', {}],
      ] as const) await ctx.plugin((await loadCachedDsh(`@deepseek-ai/${name}`)).default, config)
    }
    const selectPtc = await loadTools(ctx, mode === 'ptc' && !dsh021 ? 'both' : 'native')
    await ctx.plugin(AgentRegistry)
    await loadAgentLoop(ctx)
    await loadWorkingDirectory(ctx)
    await ctx.plugin(SubagentRuntime)
    const host = ctx as unknown as HostContextShape
    coordinator = new MnemonSubagentCoordinator(host.subagents, f.live, host)
    stopTools = registerTools(host, f.live, coordinator, f.extensions)
    const lifecycle = new MnemonLifecycle(host, coordinator, f.live.config, f.live)
    const stopLifecycle = () => { stop?.(); stop = undefined }
    const startLifecycle = () => { stopLifecycle(); stop = lifecycle.start() }
    if (start) startLifecycle()
    const requests: Array<{ sessionId: string; turn: number | undefined; viewId: string | undefined; strategyType: string | undefined; grantSources: string[]; text: string; messages: GenerateOptions['messages']; tools: GenerateOptions['tools']; system: GenerateOptions['system']; purpose: GenerateOptions['purpose'] }> = []
    const receipts: Array<{ sessionId: string; name: string; isError: boolean; text: string }> = []
    const errors: unknown[] = []
    const views: ComposableMemoryView[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error); return undefined })
    const calls = new Map<string, number>()
    ctx.llm.registerAdapter(['fixture'], new ScriptedAdapter(options => {
      const pin = f.graph.composableTurns.activeTurn(String(options.sessionId))
      if (pin !== undefined && views.at(-1) !== pin.view) views.push(pin.view)
      requests.push({ sessionId: String(options.sessionId), turn: pin === undefined ? undefined : Number(pin.turnId.split(':').at(-1)), viewId: pin?.view.id,
        strategyType: pin?.view.strategyTypeId, grantSources: pin?.view.readGrants.map(grant => grant.sourceInstanceKey) ?? [],
        text: JSON.stringify(options.messages.filter(message => message.role === 'user')), messages: options.messages, tools: options.tools, system: options.system, purpose: options.purpose })
      if (options.purpose === 'compaction') return 'Synthetic checkpoint of the ordinary conversation.'
      const count = calls.get(String(options.sessionId)) ?? 0
      calls.set(String(options.sessionId), count + 1)
      const step = count % 3
      if (step === 2) return 'Synthetic read complete.'
      const name = step === 0 ? 'mnemon_status' : 'mnemon_document_search'
      const args = step === 0 ? {} : { query: 'synthetic' }
      return mode === 'native' ? { name, args } : { name: 'run_code', args: {
        description: 'Read synthetic memory through the current turn.', code: `await tools.${name}(${JSON.stringify(args)})`,
      } }
    }))
    ctx.on('tools/result', (execution, result) => {
      if (execution.name?.startsWith('mnemon_')) receipts.push({ sessionId: String(execution.agent?.id), name: execution.name, isError: result.isError, text: JSON.stringify(result.content) })
    })
    ctx.on('agent/created', async ({ agent }) => { if (mode === 'ptc') await selectPtc(agent.ctx); return undefined })
    const create = () => ctx.agents.create({ sessionId: SessionId('turn-view-parent'), meta: { cwd: f.workspace }, agentOptions: { provider: 'fixture', model: 'fixture' } })
    const turn = async (agent: Agent, ownRequest = false, text = 'Read synthetic memory status and documents.') => {
      agent.followup(createUserMessage({ source: ownRequest ? { kind: 'dsh-mnemon', form: 'instructions' } : { kind: 'user' }, content: [{ type: 'text', text }] }))
      await agent.whenIdle()
      if (errors.length > 0) throw errors.shift()
    }
    return { ...f, ctx, compactionContext, lifecycle, requests, receipts, views, startLifecycle, stopLifecycle, create, turn, close, unmountScoped }
  } catch (error) { await close(); throw error }
}

export function expectWake(text: string, inheritRuntime = true) {
  if (inheritRuntime) expect(text).toContain('Synthetic turn-view retained fact.')
  else expect(text).not.toContain('Synthetic turn-view retained fact.')
  expect(text).toContain('MNEMON VIEW TOOLS (available in this View)')
  expect(text).toContain('MNEMON VIEW ROUTES (quoted routing data;')
  expect(text).toContain('source:extra-documents/search')
  expect(text).toContain('source:extra-runtime/mutate')
}

export function bm25Messages(messages: GenerateOptions['messages']) {
  return messages.filter(message => message.role === 'user' && message.source?.kind === 'dsh-mnemon'
    && (message.source.form === 'bm25-recall' || message.source.form === 'bm25-invalidation'))
}

export function snapshots(messages: GenerateOptions['messages']) {
  return messages.filter(message => message.role === 'user' && message.source?.kind === 'dsh-mnemon' && message.source.form === 'memory-snapshot')
}

export const supportsSnapshotCompaction = (() => {
  try { requireDsh.resolve('@deepseek-ai/dsh-token-meter'); return true } catch { return false }
})()
