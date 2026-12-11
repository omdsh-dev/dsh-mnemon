import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'
import type { HostAgent, HostContextShape } from '../src/host/dsh.ts'
import { MnemonLifecycle } from '../src/host/lifecycle.ts'
import { MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { registerTools } from '../src/host/tools.ts'
import { compositionFixture } from './fixtures/composition.ts'
import { JsonlSessionPersistence } from './helpers/dsh-plugins.ts'
import { dsh021, loadTools, loadWorkingDirectory, requireDsh } from './helpers/installed-dsh.ts'
import { ReviewAdapter } from './helpers/review-adapter.ts'

const spawn = await import(requireDsh.resolve('@deepseek-ai/dsh-subagent-spawn-in-process'))
const ptc = await import(requireDsh.resolve('@deepseek-ai/dsh-ptc-runtime-node'))
const ptcServices = await Promise.all(['dsh-fs-local', 'dsh-subprocess-local', 'dsh-sandbox-local', 'dsh-sandbox-policy']
  .map(name => import(requireDsh.resolve(`@deepseek-ai/${name}`))))

describe('PTC idle review on installed DSH', () => {
  it.each([false, true])('recovers a PTC idle review after an accidental direct mnemon_document_search call (silent=%s, issue 811)', async silent => {
    const f = await compositionFixture()
    f.config.idleReview.provider = 'spawn'
    f.config.idleReview.silent = silent
    const ctx = new Context()
    let stop: (() => void) | undefined
    const childReceipts: Array<{ name: string | undefined; isError: boolean }> = []
    let childStep = 0
    let sawPtcPrompt = false
    let sawDirectCallRecovery = false
    try {
      await ctx.plugin(LlmRuntime)
      if (SessionStore !== undefined) {
        await ctx.plugin(SessionStore)
      } else {
        await ctx.plugin((await import(requireDsh.resolve('@deepseek-ai/dsh-session-store'))).default)
        await ctx.plugin((await import(requireDsh.resolve('@deepseek-ai/dsh-session-data-persisted'))).default)
      }
      await ctx.plugin(JsonlSessionPersistence, { root: join(f.root, 'sessions'), compression: 'none' })
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      for (const [index, service] of ptcServices.entries()) {
        await ctx.plugin(service.default, index === 0 ? { cwd: f.workspace } : index === 3 ? { mode: 'read-only', workspaceRoot: f.workspace } : {})
      }
      await ctx.plugin(ptc.default)
      const selectPtc = await loadTools(ctx, !dsh021 ? 'both' : 'native')
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
      await loadWorkingDirectory(ctx)
      await ctx.plugin(SubagentRuntime)
      await ctx.plugin(spawn, { providerName: 'spawn' })
      ctx.llm.registerAdapter(['mock'], new ReviewAdapter(options => {
        if (options.sessionId === 'parent') return 'Checkpoint ready for idle review.'
        const system = options.system ?? JSON.stringify(options.messages.filter(message => message.role === 'system'))
        const requestId = system.match(/requestId `([^`]+)`/u)?.[1]
        if (system.includes('await tools.mnemon_document_search') && system.includes('await tools.mnemon_subagent_result')) {
          sawPtcPrompt = true
        }
        const step = childStep++
        if (step === 0) {
          return { name: 'mnemon_document_search', args: { query: 'sqlite checkpoint', limit: 1 } }
        }
        const messagesText = JSON.stringify(options.messages)
        if (messagesText.includes('Direct calls to mnemon_document_search are rejected in PTC mode')) sawDirectCallRecovery = true
        if (step === 1 && !sawDirectCallRecovery) return 'No instructions for recovering the direct call.'
        if (step === 1) {
          return {
            name: 'run_code',
            args: {
              description: 'Search existing documents via PTC after recovery hint',
              code: 'await tools.mnemon_document_search({ query: "sqlite checkpoint", limit: 1 })',
            },
          }
        }
        if (step !== 2) return 'Result submission did not finish the review.'
        return {
          name: 'run_code',
          args: {
            description: 'Submit idle review result via PTC',
            code: `await tools.mnemon_subagent_result(${JSON.stringify({
              requestId,
              result: { summary: 'Recovered via run_code.', action: 'skipped', memoryBodyIds: [], documentIds: [] },
            })})`,
          },
        }
      }))
      ctx.on('agent/created', async ({ agent }) => {
        if (agent.id !== 'parent') await selectPtc(agent.ctx)
      })
      ctx.on('tools/result', (execution, result) => {
        if (execution.agent?.id !== 'parent') {
          childReceipts.push({ name: execution.name, isError: result.isError })
        }
      })
      const host = ctx as unknown as HostContextShape
      const coordinator = new MnemonSubagentCoordinator(host.subagents, f.live, host)
      const lifecycle = new MnemonLifecycle(host, coordinator, f.config, f.live)
      registerTools(host, f.live, coordinator, f.extensions)
      stop = lifecycle.start()
      const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' }, { cwd: f.workspace })
      await selectPtc(parent.ctx)
      parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Keep checkpoints in SQLite.' }], source: { kind: 'user' } }))
      await parent.whenIdle()
      const reviewed = await coordinator.review(parent as unknown as HostAgent, new AbortController().signal, silent ? () => {} : undefined)
      expect(reviewed).toMatchObject({ delegated: true, action: 'skipped', summary: 'Recovered via run_code.' })
      expect(sawPtcPrompt).toBe(true)
      expect(sawDirectCallRecovery).toBe(true)
      expect(childReceipts).toContainEqual({ name: 'mnemon_document_search', isError: true })
      expect(childReceipts).toContainEqual({ name: 'mnemon_document_search', isError: false })
      expect(childReceipts).toContainEqual({ name: 'mnemon_subagent_result', isError: false })
    } finally {
      stop?.()
      await ctx.fiber.dispose()
      await f.dispose()
    }
  }, 20_000)

  it.each([false, true])('probes PTC review admission via run_code and recovers a direct mnemon_subagent_result call (silent=%s, issue 818)', async silent => {
    const f = await compositionFixture()
    f.config.idleReview.provider = 'spawn'
    f.config.idleReview.silent = silent
    const ctx = new Context()
    let stop: (() => void) | undefined
    const parentReceipts: Array<{ name: string | undefined; isError: boolean }> = []
    const childReceipts: Array<{ name: string | undefined; isError: boolean }> = []
    let childStep = 0
    let sawResultRecovery = false
    try {
      await ctx.plugin(LlmRuntime)
      if (SessionStore !== undefined) {
        await ctx.plugin(SessionStore)
      } else {
        await ctx.plugin((await import(requireDsh.resolve('@deepseek-ai/dsh-session-store'))).default)
        await ctx.plugin((await import(requireDsh.resolve('@deepseek-ai/dsh-session-data-persisted'))).default)
      }
      await ctx.plugin(JsonlSessionPersistence, { root: join(f.root, 'sessions'), compression: 'none' })
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      for (const [index, service] of ptcServices.entries()) {
        await ctx.plugin(service.default, index === 0 ? { cwd: f.workspace } : index === 3 ? { mode: 'read-only', workspaceRoot: f.workspace } : {})
      }
      const selectPtc = await loadTools(ctx, !dsh021 ? 'both' : 'native')
      await ctx.plugin(ptc.default)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
      await loadWorkingDirectory(ctx)
      await ctx.plugin(SubagentRuntime)
      await ctx.plugin(spawn, { providerName: 'spawn' })
      ctx.llm.registerAdapter(['mock'], new ReviewAdapter(options => {
        if (options.sessionId === 'parent') return 'Checkpoint ready for direct-result PTC test.'
        const system = options.system ?? JSON.stringify(options.messages.filter(message => message.role === 'system'))
        const requestId = system.match(/requestId `([^`]+)`/u)?.[1]
        const step = childStep++
        if (step === 0) {
          return {
            name: 'mnemon_subagent_result',
            args: {
              requestId,
              result: { summary: 'Attempted direct callback.', action: 'skipped', memoryBodyIds: [], documentIds: [] },
            },
          }
        }
        const messagesText = JSON.stringify(options.messages)
        if (messagesText.includes('await tools.mnemon_subagent_result({ requestId, result })')) sawResultRecovery = true
        if (step !== 1 || !sawResultRecovery) return 'Missing PTC result recovery guidance.'
        return {
          name: 'run_code',
          args: {
            description: 'Submit idle review result via PTC after direct-call rejection',
            code: `await tools.mnemon_subagent_result(${JSON.stringify({
              requestId,
              result: { summary: 'Delivered via run_code.', action: 'skipped', memoryBodyIds: [], documentIds: [] },
            })})`,
          },
        }
      }))
      ctx.on('agent/created', async ({ agent }) => {
        if (agent.id !== 'parent') await selectPtc(agent.ctx)
      })
      ctx.on('tools/result', (execution, result) => {
        const target = execution.agent?.id === 'parent' ? parentReceipts : childReceipts
        target.push({ name: execution.name, isError: result.isError })
      })
      const host = ctx as unknown as HostContextShape
      const coordinator = new MnemonSubagentCoordinator(host.subagents, f.live, host)
      const lifecycle = new MnemonLifecycle(host, coordinator, f.config, f.live)
      registerTools(host, f.live, coordinator, f.extensions)
      stop = lifecycle.start()
      const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' }, { cwd: f.workspace })
      await selectPtc(parent.ctx)
      parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Keep checkpoints in SQLite.' }], source: { kind: 'user' } }))
      await parent.whenIdle()
      expect(parentReceipts.filter(receipt => receipt.name === 'mnemon_subagent_result' && receipt.isError)).toEqual([])
      expect(parentReceipts).toContainEqual({ name: 'mnemon_subagent_result', isError: false })
      const reviewed = await coordinator.review(parent as unknown as HostAgent, new AbortController().signal, silent ? () => {} : undefined)
      expect(reviewed).toMatchObject({ delegated: true, action: 'skipped', summary: 'Delivered via run_code.' })
      expect(sawResultRecovery).toBe(true)
      expect(childReceipts).toContainEqual({ name: 'mnemon_subagent_result', isError: true })
      expect(childReceipts).toContainEqual({ name: 'mnemon_subagent_result', isError: false })
    } finally {
      stop?.()
      await ctx.fiber.dispose()
      await f.dispose()
    }
  }, 20_000)
})
