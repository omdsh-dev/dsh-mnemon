import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LlmRuntime, { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it, vi } from 'vitest'
import type { HostAgent, HostContextShape } from '../src/host/dsh.ts'
import { MnemonLifecycle } from '../src/host/lifecycle.ts'
import { IdleReviewError, MnemonSubagentCoordinator } from '../src/host/subagent.ts'
import { registerTools } from '../src/host/tools.ts'
import { compositionFixture } from './fixtures/composition.ts'
import { JsonlSessionPersistence } from './helpers/dsh-plugins.ts'
import { loadAgentLoop, loadSessionStore, loadTools, loadWorkingDirectory, requireDsh } from './helpers/installed-dsh.ts'
import { ReviewAdapter, type ReviewReply } from './helpers/review-adapter.ts'

const spawn = await import(requireDsh.resolve('@deepseek-ai/dsh-subagent-spawn-in-process'))

class HangingReviewAdapter extends LlmAdapter {
  constructor(
    private readonly onChild: (signal: AbortSignal) => Promise<void>,
  ) { super() }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.sessionId === 'parent') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Checkpoint ready.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Checkpoint ready.' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    await this.onChild(options.signal ?? new AbortController().signal)
    throw options.signal?.reason ?? new Error('aborted')
  }
}

async function setupReviewHost(
  adapter: LlmAdapter,
  overrides: Partial<{ silent: boolean; maxSteps: number; timeoutMs: number; minIntervalMs: number; maxPerSession: number }> = {},
) {
  const f = await compositionFixture({
    idleReviewMs: 5_000,
    idleReview: {
      enabled: true,
      provider: 'spawn',
      silent: overrides.silent ?? true,
      ...(overrides.minIntervalMs === undefined ? {} : { minIntervalMs: overrides.minIntervalMs }),
      ...(overrides.maxPerSession === undefined ? {} : { maxPerSession: overrides.maxPerSession }),
      ...(overrides.maxSteps === undefined ? {} : { maxSteps: overrides.maxSteps }),
      ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
    } as never,
  })
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await loadSessionStore(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(f.root, 'sessions'), compression: 'none' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await loadTools(ctx, 'native')
  await ctx.plugin(AgentRegistry)
  await loadAgentLoop(ctx)
  await loadWorkingDirectory(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(spawn, { providerName: 'spawn' })
  ctx.llm.registerAdapter(['mock'], adapter)
  const host = ctx as unknown as HostContextShape
  const coordinator = new MnemonSubagentCoordinator(host.subagents, f.live, host)
  const lifecycle = new MnemonLifecycle(host, coordinator, f.config, f.live)
  registerTools(host, f.live, coordinator, f.extensions)
  const stop = lifecycle.start()
  const { agent: parent } = await ctx.agents.create({ sessionId: SessionId('parent'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: f.workspace } })
  parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Please remember that checkpoints stay in SQLite.' }], source: { kind: 'user' } }))
  await parent.whenIdle()
  return {
    f,
    ctx,
    coordinator,
    lifecycle,
    parent: parent as unknown as HostAgent,
    async dispose() {
      stop()
      await ctx.fiber.dispose()
      await f.dispose()
    },
  }
}

describe('idle review execution bounds (issue 847)', () => {
  it.each([true, false])('aborts idle review after repeated rejected tool calls (silent=%s)', async silent => {
    let childCalls = 0
    const adapter = new ReviewAdapter((options): ReviewReply => {
      if (options.sessionId === 'parent') return 'Checkpoint recorded.'
      childCalls += 1
      if (childCalls <= 10) return { name: 'm', args: {} }
      const system = options.system ?? JSON.stringify(options.messages.filter(message => message.role === 'system'))
      const requestId = system.match(/requestId `([^`]+)`/u)?.[1]
      return {
        name: 'mnemon_subagent_result',
        args: { requestId, result: { summary: 'Unbounded loop completed.', action: 'skipped', memoryBodyIds: [], documentIds: [] } },
      }
    })
    const host = await setupReviewHost(adapter, { silent })
    try {
      await expect(
        host.coordinator.review(host.parent, new AbortController().signal, silent ? () => {} : undefined),
      ).rejects.toSatisfy((error: unknown) =>
        error instanceof IdleReviewError
        && error.review.status === 'failed'
        && /rejected tool calls/u.test(error.message)
        && error.message.includes('"m"'),
      )
      expect(childCalls).toBe(3)
    } finally {
      await host.dispose()
    }
  }, 20_000)

  it.each([true, false])('aborts idle review when interleaved rejected tool calls hit the total rejection cap (silent=%s)', async silent => {
    let childCalls = 0
    const adapter = new ReviewAdapter((options): ReviewReply => {
      if (options.sessionId === 'parent') return 'Checkpoint recorded.'
      childCalls += 1
      if (childCalls <= 16) {
        return childCalls % 2 === 1
          ? { name: 'm', args: {} }
          : { name: 'mnemon_document_search', args: { query: 'sqlite', limit: 1 } }
      }
      const system = options.system ?? JSON.stringify(options.messages.filter(message => message.role === 'system'))
      const requestId = system.match(/requestId `([^`]+)`/u)?.[1]
      return {
        name: 'mnemon_subagent_result',
        args: { requestId, result: { summary: 'Too many rejections.', action: 'skipped', memoryBodyIds: [], documentIds: [] } },
      }
    })
    const host = await setupReviewHost(adapter, { silent, maxSteps: 25 })
    try {
      await expect(
        host.coordinator.review(host.parent, new AbortController().signal, silent ? () => {} : undefined),
      ).rejects.toSatisfy((error: unknown) =>
        error instanceof IdleReviewError
        && error.review.status === 'failed'
        && /rejected tool calls/u.test(error.message),
      )
      expect(childCalls).toBe(11)
    } finally {
      await host.dispose()
    }
  }, 20_000)

  it.each([true, false])('enforces idleReview.maxSteps on repeated allowed tool calls (silent=%s)', async silent => {
    let childCalls = 0
    const adapter = new ReviewAdapter((options): ReviewReply => {
      if (options.sessionId === 'parent') return 'Checkpoint recorded.'
      childCalls += 1
      if (childCalls <= 10) return { name: 'mnemon_document_search', args: { query: `q-${childCalls}`, limit: 1 } }
      const system = options.system ?? JSON.stringify(options.messages.filter(message => message.role === 'system'))
      const requestId = system.match(/requestId `([^`]+)`/u)?.[1]
      return {
        name: 'mnemon_subagent_result',
        args: { requestId, result: { summary: 'Exceeded steps.', action: 'skipped', memoryBodyIds: [], documentIds: [] } },
      }
    })
    const host = await setupReviewHost(adapter, { silent, maxSteps: 3 })
    try {
      await expect(
        host.coordinator.review(host.parent, new AbortController().signal, silent ? () => {} : undefined),
      ).rejects.toSatisfy((error: unknown) =>
        error instanceof IdleReviewError
        && error.review.status === 'failed'
        && /maxSteps \(3\)/u.test(error.message),
      )
      expect(childCalls).toBe(3)
    } finally {
      await host.dispose()
    }
  }, 20_000)

  it.each([true, false])('aborts a stalled idle review when idleReview.timeoutMs expires (silent=%s)', async silent => {
    vi.useFakeTimers()
    try {
      let childAborted = false
      const childEntered = Promise.withResolvers<void>()
      const adapter = new HangingReviewAdapter(signal => {
        childEntered.resolve()
        return new Promise<void>(resolve => {
          if (signal.aborted) {
            childAborted = true
            resolve()
            return
          }
          signal.addEventListener('abort', () => {
            childAborted = true
            resolve()
          }, { once: true })
        })
      })
      const host = await setupReviewHost(adapter, { silent, timeoutMs: 5_000 })
      try {
        const pending = host.coordinator.review(host.parent, new AbortController().signal, silent ? () => {} : undefined)
        const settled = pending.catch(error => error)
        await childEntered.promise
        await vi.advanceTimersByTimeAsync(5_000)
        const error = await settled
        expect(error).toBeInstanceOf(IdleReviewError)
        expect((error as IdleReviewError).review.status).toBe('failed')
        expect((error as Error).message).toMatch(/timed out after 5000ms/u)
        expect(childAborted).toBe(true)
      } finally {
        await host.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  }, 20_000)

  it('records an aborted runaway review as an error and honors minIntervalMs and maxPerSession without immediate retry', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let childCalls = 0
      const adapter = new ReviewAdapter((options): ReviewReply => {
        if (options.sessionId === 'parent') return 'Checkpoint recorded.'
        childCalls += 1
        return { name: 'm', args: {} }
      })
      const host = await setupReviewHost(adapter, { silent: true, minIntervalMs: 300_000, maxPerSession: 1 })
      try {
        host.parent.followup(createUserMessage({
          content: [{ type: 'text', text: 'Please remember our deployment checklist: keep checkpoints in SQLite, validate schema versions on startup, and preserve every rollout note across upgrades.' }],
          source: { kind: 'user' },
        }))
        await (host.parent as HostAgent & { whenIdle(): Promise<void> }).whenIdle()
        expect(host.lifecycle.snapshot('parent').current?.idleReviewPending).toBe(true)
        await vi.advanceTimersByTimeAsync(5_000)
        await vi.waitFor(() => expect(host.lifecycle.snapshot('parent').current?.lastPhase).toBe('error'))
        const afterFirst = host.lifecycle.snapshot('parent').current
        expect(afterFirst).toMatchObject({
          idleReviewAttempts: 1,
          idleReviewPending: false,
          reviewRunning: false,
          lastPhase: 'error',
          lastReviewFailure: expect.objectContaining({ status: 'failed' }),
        })
        expect(afterFirst?.lastError).toMatch(/rejected tool calls/u)
        expect(afterFirst?.nextReviewAt).toBeDefined()
        expect(childCalls).toBe(3)

        await vi.advanceTimersByTimeAsync(310_000)
        host.parent.followup(createUserMessage({
          content: [{ type: 'text', text: 'Please remember another rollout rule after the interval passes so maxPerSession is checked.' }],
          source: { kind: 'user' },
        }))
        await (host.parent as HostAgent & { whenIdle(): Promise<void> }).whenIdle()
        expect(host.lifecycle.snapshot('parent').current?.idleReviewPending).toBe(false)
        await vi.advanceTimersByTimeAsync(10_000)
        expect(childCalls).toBe(3)
        expect(host.lifecycle.snapshot('parent').current?.idleReviewAttempts).toBe(1)
      } finally {
        await host.dispose()
      }
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  }, 20_000)

  it('still completes normally when rejected tool calls stay below the threshold', async () => {
    let childCalls = 0
    const adapter = new ReviewAdapter((options): ReviewReply => {
      if (options.sessionId === 'parent') return 'Checkpoint recorded.'
      childCalls += 1
      if (childCalls <= 2) return { name: 'm', args: {} }
      const system = options.system ?? JSON.stringify(options.messages.filter(message => message.role === 'system'))
      const requestId = system.match(/requestId `([^`]+)`/u)?.[1]
      return {
        name: 'mnemon_subagent_result',
        args: { requestId, result: { summary: 'Recovered after two rejections.', action: 'skipped', memoryBodyIds: [], documentIds: [] } },
      }
    })
    const host = await setupReviewHost(adapter, { silent: true })
    try {
      const result = await host.coordinator.review(host.parent, new AbortController().signal, () => {})
      expect(result).toMatchObject({ delegated: true, action: 'skipped', summary: 'Recovered after two rejections.' })
      expect(childCalls).toBe(3)
    } finally {
      await host.dispose()
    }
  }, 20_000)
})
