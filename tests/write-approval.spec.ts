import { describe, expect, it, vi } from 'vitest'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import type { HostAgent, HostContextShape, HostSession, ToolExecution } from '../src/host/dsh.ts'
import type { MnemonAgentRuntimeSource } from '../src/host/runtime.ts'
import { registerMemoryWriteApproval } from '../src/host/write-approval.ts'

type PreExecuteListener = (execution: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>

function createApprovalHarness(options: {
  confirmWrites?: boolean
  hostApproval?: unknown
  agentApproval?: unknown
} = {}) {
  let listener: PreExecuteListener | undefined
  const ctx = {
    get: (name: string) => (name === 'approval' ? options.hostApproval : undefined),
    on: (event: string, fn: PreExecuteListener) => {
      if (event === 'tools/pre-execute') listener = fn
      return () => { if (listener === fn) listener = undefined }
    },
  } as unknown as HostContextShape
  const runtime = {
    config: { confirmWrites: options.confirmWrites ?? true },
  } as unknown as MnemonAgentRuntimeSource
  const stop = registerMemoryWriteApproval(ctx, runtime)
  const session = {} as HostSession
  const agent = {
    id: 'agent-1',
    status: 'running',
    session,
    ctx: {
      get: (name: string) => (name === 'approval' ? options.agentApproval : undefined),
    },
  } as unknown as HostAgent

  const run = (
    name: string,
    nextDecision: PreToolDecision = { kind: 'allow' },
    overrides: Partial<ToolExecution> = {},
  ) => {
    const controller = new AbortController()
    const execution: ToolExecution = {
      name,
      agent,
      signal: controller.signal,
      ...overrides,
    }
    return listener!(execution, async () => nextDecision)
  }

  return { run, stop, session, agent, runtime }
}

describe('registerMemoryWriteApproval', () => {
  it('denies memory writes explicitly when effectivePolicy is never instead of asking (#775)', async () => {
    const effectivePolicy = vi.fn(() => 'never')
    const harness = createApprovalHarness({ hostApproval: { effectivePolicy } })
    try {
      const decision = await harness.run('mnemon_runtime_memory')
      expect(effectivePolicy).toHaveBeenCalledWith(harness.session)
      expect(decision).toEqual({
        kind: 'deny',
        reason: 'tool "mnemon_runtime_memory" cannot write memory while confirmWrites is enabled and this session\'s approval policy is "never" (approval prompts are disabled)',
      })
    } finally {
      harness.stop()
    }
  })

  it('asks for confirmation when effectivePolicy is ask', async () => {
    const harness = createApprovalHarness({ hostApproval: { effectivePolicy: () => 'ask', overrideOf: () => 'never' } })
    try {
      const decision = await harness.run('mnemon_runtime_memory')
      expect(decision.kind).toBe('ask')
    } finally {
      harness.stop()
    }
  })

  it('falls back to overrideOf when effectivePolicy is unavailable', async () => {
    const overrideOf = vi.fn(() => 'never')
    const harness = createApprovalHarness({ hostApproval: { overrideOf } })
    try {
      const decision = await harness.run('mnemon_view_action')
      expect(overrideOf).toHaveBeenCalledWith(harness.session)
      expect(decision.kind).toBe('deny')
      if (decision.kind === 'deny') {
        expect(decision.reason).toContain('mnemon_view_action')
        expect(decision.reason).toContain('confirmWrites')
        expect(decision.reason).toContain('"never"')
      }
    } finally {
      harness.stop()
    }
  })

  it('prefers the agent-scoped approval service over the host service', async () => {
    const harness = createApprovalHarness({
      hostApproval: { effectivePolicy: () => 'ask' },
      agentApproval: { effectivePolicy: () => 'never' },
    })
    try {
      const decision = await harness.run('mnemon_document_manage')
      expect(decision.kind).toBe('deny')
    } finally {
      harness.stop()
    }
  })

  it('keeps asking when no approval service is installed so DSH reports missing approval support', async () => {
    const harness = createApprovalHarness()
    try {
      const decision = await harness.run('mnemon_runtime_memory')
      expect(decision.kind).toBe('ask')
    } finally {
      harness.stop()
    }
  })

  it('preserves upstream denials, read-only tools, disabled confirmWrites, and aborted signals', async () => {
    const harness = createApprovalHarness({ hostApproval: { effectivePolicy: () => 'never' } })
    try {
      const preDenied: PreToolDecision = { kind: 'deny', reason: 'Upstream policy denial' }
      expect(await harness.run('mnemon_runtime_memory', preDenied)).toBe(preDenied)
      expect(await harness.run('mnemon_recall')).toEqual({ kind: 'allow' })

      const aborted = new AbortController()
      aborted.abort(new Error('cancelled'))
      await expect(harness.run('mnemon_runtime_memory', { kind: 'allow' }, { signal: aborted.signal })).rejects.toThrow('cancelled')

      harness.runtime.config.confirmWrites = false
      expect(await harness.run('mnemon_runtime_memory')).toEqual({ kind: 'allow' })
    } finally {
      harness.stop()
    }
  })
})
