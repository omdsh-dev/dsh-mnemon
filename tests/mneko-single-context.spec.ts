import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryCompositionRunner, type MemoryTestTurn } from 'dsh-mnemon/testing'
import * as runtimeSource from 'dsh-mnemon-source-runtime'
import * as spacesSource from 'dsh-mnemon-source-memory-spaces'
import * as mnekoSource from 'dsh-mnemon-source-mneko'
import * as threeTier from 'dsh-mnemon-strategy-default-three-tier'
import * as general from 'dsh-mnemon-strategy-general'
import { resolveConfig } from '../src/host/config.ts'
import type { HostContextShape } from '../src/host/dsh.ts'
import { GUIDANCE_SECTION_NAME, registerGuidance, ROUTING_GUIDANCE, STRATEGY_SECTION_NAME } from '../src/host/guidance.ts'
import { hasMnekoWakeMessage, isActiveMnekoMemoryInjector, MNEKO_CONTEXT_OWNED_MESSAGE } from '../src/host/mneko-context.ts'
import { cleanupLifecycleDirectories, completeDurableTurns, fixture, userMessage } from './fixtures/lifecycle.ts'

afterAll(cleanupLifecycleDirectories)
afterEach(() => vi.useRealTimers())

function lifecycleCtx(value: ReturnType<typeof fixture>): HostContextShape {
  return (value.lifecycle as unknown as { ctx: HostContextShape }).ctx
}

describe('Mneko single-context coordination & zero-View Source isolation', () => {
  it('detects active dsh-mneko memory injectors in the Cordis Loader while ignoring disabled or non-injecting entries', () => {
    const loaderWith = (entries: unknown[]) => ({
      get: (name: string) => (name === 'loader' ? { entries: () => entries } : undefined),
    })

    expect(isActiveMnekoMemoryInjector(undefined)).toBe(false)
    expect(isActiveMnekoMemoryInjector({ get: () => undefined })).toBe(false)

    // Default cordis.patch.yml state: dsh-mneko disabled
    expect(isActiveMnekoMemoryInjector(loaderWith([
      { disabled: true, options: { id: 'mneko', name: 'dsh-mneko', disabled: true } },
    ]))).toBe(false)

    // Enabled dsh-mneko with default config (injectMemory defaults to true)
    expect(isActiveMnekoMemoryInjector(loaderWith([
      { disabled: false, options: { id: 'mneko', name: 'dsh-mneko', disabled: false }, fiber: { uid: 42 } },
    ]))).toBe(true)

    expect(isActiveMnekoMemoryInjector(loaderWith([
      { disabled: false, options: { name: 'dsh-mneko' }, fiber: { id: 42, isDisposed: true } },
    ]))).toBe(false)

    // Enabled dsh-mneko inside a disabled ancestor group
    expect(isActiveMnekoMemoryInjector(loaderWith([
      {
        disabled: false,
        options: { id: 'mneko', name: 'dsh-mneko' },
        parent: { ctx: { fiber: { entry: { disabled: true, options: { id: 'mnemon-bundle', name: 'dsh-mnemon/bundle' } } } } },
      },
    ]))).toBe(false)

    // Enabled dsh-mneko with injectMemory: false (panel-only mode)
    expect(isActiveMnekoMemoryInjector(loaderWith([
      {
        disabled: false,
        options: { id: 'mneko', name: 'dsh-mneko', config: { injectMemory: false } },
        fiber: { uid: 7, config: { injectMemory: false } },
      },
    ]))).toBe(false)

    // Enabled dsh-mneko with config.enabled: false
    expect(isActiveMnekoMemoryInjector(loaderWith([
      {
        disabled: false,
        options: { id: 'mneko', name: 'dsh-mneko', config: { enabled: false } },
        fiber: { uid: 8, config: { enabled: false } },
      },
    ]))).toBe(false)

    // Enabled dsh-mneko whose automatic local startup failed closed
    expect(isActiveMnekoMemoryInjector(loaderWith([
      {
        disabled: false,
        options: { id: 'mneko', name: 'dsh-mneko' },
        fiber: { uid: 9 },
        [Symbol.for('dsh-mneko.runtime-state')]: { effectiveEnabled: false, startupFailed: true },
      },
    ]))).toBe(false)

    expect(hasMnekoWakeMessage([userMessage('hello')])).toBe(false)
    expect(hasMnekoWakeMessage([
      userMessage('hello'),
      { id: 'w1', role: 'user', content: [{ type: 'text', text: 'You are awake.' }], source: { kind: 'dsh-mneko', form: 'wake-session' } },
    ])).toBe(true)
  })

  it('yields Mnemon root-turn wake, system prompt sections, and idle review when dsh-mneko is enabled, and restores cleanly when disabled', async () => {
    vi.useFakeTimers()
    let mnekoEnabled = false
    let mnekoInjectMemory = true

    const config = resolveConfig({ recallMode: 'guided', writebackMode: 'guided', idleReviewMs: 5_000 })
    const value = fixture(config)
    const ctx = lifecycleCtx(value)
    const baseGet = ctx.get as (name: string) => unknown
    vi.mocked(ctx.get).mockImplementation((name: string) => {
      if (name === 'loader') {
        return {
          entries: () => [{
            disabled: !mnekoEnabled,
            options: { id: 'mneko', name: 'dsh-mneko', disabled: !mnekoEnabled, config: { injectMemory: mnekoInjectMemory } },
            fiber: { uid: mnekoEnabled ? 11 : null, config: { injectMemory: mnekoInjectMemory } },
          }],
        }
      }
      return baseGet(name)
    })

    let registeredRoutingSection: ((context?: { agent?: unknown }) => string) | undefined
    registerGuidance(
      {
        ...ctx,
        inject: (_deps: string[], fn: (subCtx: unknown) => void) => fn({
          get: (name: string) => name === 'systemPrompt'
            ? { section: (def: { name: string; text: (context?: { agent?: unknown }) => string }) => { if (def.name === GUIDANCE_SECTION_NAME) registeredRoutingSection = def.text } }
            : undefined,
        }),
      } as never,
      config,
    )

    value.agentSections.push(
      { name: GUIDANCE_SECTION_NAME, order: 74, text: () => ROUTING_GUIDANCE },
      { name: STRATEGY_SECTION_NAME, order: 75, text: () => 'layered strategy' },
      { name: 'mneko:routing', order: 70, text: () => '## Mneko\nTrust boundary' },
    )

    try {
      // 1. Default mode (dsh-mneko disabled): full Mnemon wake + routing guidance
      expect(registeredRoutingSection?.()).toBe(ROUTING_GUIDANCE)
      const turn1 = await value.preStep([userMessage('Check default mode')], 1)
      expect(turn1.kind).toBe('enter')
      if (turn1.kind === 'enter') {
        expect(turn1.messages.filter(m => m.source.kind === 'dsh-mnemon').length).toBeGreaterThan(0)
      }

      // 2. Enable dsh-mneko (injectMemory = true): Mnemon yields turn wake, prompt sections, and idle review
      mnekoEnabled = true
      expect(registeredRoutingSection?.()).toBe('')
      const turn2 = await value.preStep([userMessage('Please remember this architecture note while Mneko owns context: ' + 'y'.repeat(120))], 2)
      expect(turn2.kind).toBe('enter')
      if (turn2.kind === 'enter') {
        expect(turn2.messages.filter(m => m.source.kind === 'dsh-mnemon')).toEqual([])
      }

      const assembledWhileMnekoActive = await value.assemblePrompt(2)
      expect(assembledWhileMnekoActive.sections.some(s => s.name === 'mneko:routing')).toBe(true)
      expect(assembledWhileMnekoActive.sections.some(s => s.name === GUIDANCE_SECTION_NAME)).toBe(false)
      expect(assembledWhileMnekoActive.sections.some(s => s.name === STRATEGY_SECTION_NAME)).toBe(false)

      await completeDurableTurns(value, 3, 4)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(value.coordinator.review).not.toHaveBeenCalled()

      // 3. Keep dsh-mneko enabled for sidebar UI, but set injectMemory = false: Mnemon resumes context ownership
      mnekoInjectMemory = false
      expect(registeredRoutingSection?.()).toBe(ROUTING_GUIDANCE)
      const turn5 = await value.preStep([userMessage('Check panel-only Mneko mode')], 5)
      expect(turn5.kind).toBe('enter')
      if (turn5.kind === 'enter') {
        expect(turn5.messages.some(m => m.source.kind === 'dsh-mnemon')).toBe(true)
      }

      // 4. Disable dsh-mneko completely: normal Mnemon operation continues
      mnekoEnabled = false
      mnekoInjectMemory = true
      expect(registeredRoutingSection?.()).toBe(ROUTING_GUIDANCE)
    } finally {
      value.stop()
    }
  })

  it('restricts mnemon_* tools on user agents while dsh-mneko owns session memory and unrestricts on disable', () => {
    let mnekoEnabled = false
    let loaderInitListener: (() => void) | undefined
    const unrestrict = vi.fn()
    const restrict = vi.fn(() => unrestrict)
    let guardFn: ((exec: { name?: string }) => string | undefined) | undefined

    const value = fixture()
    const ctx = lifecycleCtx(value)
    const baseGet = ctx.get as (name: string) => unknown
    vi.mocked(ctx.get).mockImplementation((name: string) => {
      if (name === 'loader') {
        return {
          entries: () => [{
            disabled: !mnekoEnabled,
            options: { id: 'mneko', name: 'dsh-mneko', disabled: !mnekoEnabled },
            fiber: { uid: mnekoEnabled ? 5 : null },
          }],
        }
      }
      return baseGet(name)
    })

    const onCalls = vi.mocked(ctx.on).mock.calls as Array<[string, (...args: unknown[]) => unknown]>
    for (const [event, fn] of onCalls) {
      if (event === 'loader/entry-init') loaderInitListener = fn as () => void
    }
    const toolsChanged = onCalls.find(([event]) => event === 'tools/change')?.[1] as (() => void) | undefined
    const agentCreated = onCalls.find(([event]) => event === 'agent/created')?.[1] as ((payload: { agent: unknown; source: string }) => void) | undefined

    const agent2 = {
      ...value.agent,
      id: 'session-2',
      ctx: {
        ...value.agent.ctx,
        tools: {
          restrict,
          guard: (fn: (exec: { name?: string }) => string | undefined) => {
            guardFn = fn
            return () => { guardFn = undefined }
          },
        },
      },
    }
    agentCreated?.({ agent: agent2, source: 'startup' })

    try {
      expect(restrict).not.toHaveBeenCalled()
      expect(guardFn?.({ name: 'mnemon_recall' })).toBeUndefined()

      mnekoEnabled = true
      loaderInitListener?.()
      expect(restrict).toHaveBeenCalledOnce()
      expect(restrict).toHaveBeenCalledWith({ deny: expect.arrayContaining(['mnemon_recall', 'mnemon_runtime_memory', 'mnemon_view_route']) })
      expect(guardFn?.({ name: 'mnemon_recall' })).toBe(MNEKO_CONTEXT_OWNED_MESSAGE)
      expect(guardFn?.({ name: 'mneko_recall' })).toBeUndefined()

      mnekoEnabled = false
      toolsChanged?.()
      expect(unrestrict).toHaveBeenCalledOnce()
      expect(guardFn?.({ name: 'mnemon_recall' })).toBeUndefined()
    } finally {
      value.stop()
    }
  })

  it('contributes zero fragments, routes, or actions to both Layered and General strategies when dsh-mnemon-source-mneko is mounted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mneko-zero-view-'))
    const turns: MemoryTestTurn[] = []
    try {
      for (const strategyTypeId of ['default-three-tier', 'general'] as const) {
        const runner = new MemoryCompositionRunner({ strategyTypeId })
        try {
          if (strategyTypeId === 'default-three-tier') {
            await runner.mount(threeTier, { instanceId: 'strategy' })
          } else {
            await runner.mount(general, { instanceId: 'strategy' })
          }
          await runner.mount(runtimeSource, { instanceId: 'runtime', config: { dataDir: join(dir, `${strategyTypeId}-rt`) } })
          await runner.mount(spacesSource, {
            instanceId: 'spaces',
            config: {
              dataDir: join(dir, `${strategyTypeId}-sp`),
              providers: [{ use: 'dsh-mnemon-provider-holographic', instanceId: 'local' }],
            },
          })
          await runner.mount(mnekoSource, { instanceId: 'mneko' })

          expect(runner.inspect().evaluation.state).toBe('ready')
          const management = await runner.managementClient('source:mneko')
          expect((await management.read('status')).value).toEqual({ localOnly: true })

          const turn = await runner.beginTurn()
          turns.push(turn)
          expect(turn.view.projection.filter(p => p.sourceInstanceKey === 'source:mneko')).toEqual([])
          expect(turn.view.routes.filter(r => r.sourceInstanceKey === 'source:mneko')).toEqual([])
          expect(turn.view.actionOffers.filter(a => a.sourceInstanceKey === 'source:mneko')).toEqual([])
          turn.release()
        } finally {
          await runner.dispose()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
