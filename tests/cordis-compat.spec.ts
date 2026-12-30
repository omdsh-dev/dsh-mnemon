import { Context, type Component } from 'cordis'
import * as runtime from 'dsh-mnemon-source-runtime'
import type { Context as DshContext } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { installMemorySpaces } from 'dsh-mnemon-source-memory-spaces'
import { mountMemorySpaceProvider } from 'dsh-mnemon-source-memory-spaces/testing'
import native from 'dsh-mnemon-provider-mnemon-native'
import * as general from 'dsh-mnemon-strategy-general'
import { MemoryCompositionRunner } from 'dsh-mnemon/testing'
import { installMemory } from 'dsh-mnemon/extension-sdk'
import * as core from '../src/core/plugin.ts'
import * as starter from '../src/starter.ts'
import { MnemonRemoteService } from '../src/host/remote-rpc.ts'
import { extendContext } from '../src/core/cordis.ts'
import { configuredProviderNames, contextIsActive, type ProviderConfigurationHost } from '../src/host/agent-compat.ts'

vi.mock('@deepseek-ai/cordis', () => import('cordis'))

const coreComponent = core as unknown as Component.Object<Context, void>
const roots: Context[] = []
function root() {
  const ctx = new Context()
  roots.push(ctx)
  return ctx
}

afterEach(async () => {
  for (const ctx of roots.splice(0)) await ctx.fiber.dispose()
})

it('hands the declared service slot and its strategy to the next Core when the owner unloads', async () => {
  const ctx = root()
  const boot = ctx.plugin(starter as unknown as Component.Object<Context, void>)
  await boot
  expect(ctx.get('mnemonStarterReady')).toBe(true)
  const first = ctx.plugin(coreComponent)
  await first
  const original = ctx.get('mnemonMemory')
  const services: unknown[] = []
  const strategy = ctx.plugin({ inject: ['mnemonMemory'], apply(child) {
    services.push(child.get('mnemonMemory'))
    installMemory(child as unknown as DshContext, general.memoryStrategyConfiguration.create({}), { instanceId: 'general' })
  } })
  await strategy
  const second = ctx.plugin(coreComponent)
  await expect(Promise.resolve(second)).rejects.toMatchObject({ code: 'PENDING', provide: ['mnemonMemory'] })
  expect(services).toEqual([original])
  const unloading = first.dispose()
  expect(first.signal.aborted).toBe(true)
  await unloading
  await vi.waitFor(() => {
    expect(services).toHaveLength(2)
    expect(strategy.state).toBe('ACTIVE')
  })
  expect(second.state).toBe('ACTIVE')
  expect(services[1]).toBe(ctx.get('mnemonMemory'))
  expect(services[1]).not.toBe(original)
  await second.dispose()
  expect(ctx.get('mnemonMemory')).toBeUndefined()
  await boot.dispose()
  expect(ctx.get('mnemonStarterReady')).toBeUndefined()
})

it('discovers a live provider inside a scoped context and stops using disposed fibers', async () => {
  const ctx = root()
  const provider = ctx.plugin({ apply(_ctx: Context, _config: { providerName: string }) {} }, { providerName: 'custom-provider' })
  const waiting = ctx.plugin({ inject: ['unavailable'], apply(_ctx: Context, _config: { providerName: string }) {} }, { providerName: 'pending-provider' })
  await provider
  const key = Symbol('web')
  const scoped = extendContext(provider.ctx, { [key]: 'web' })
  expect(Reflect.get(scoped, key)).toBe('web')
  expect(Reflect.get(provider.ctx, key)).toBeUndefined()
  expect(scoped.fiber).toBe(provider)
  expect(contextIsActive(provider.ctx)).toBe(true)
  expect(configuredProviderNames(provider.ctx as ProviderConfigurationHost)).toEqual(['custom-provider'])
  await provider.dispose()
  expect(contextIsActive(provider.ctx)).toBe(false)
  expect(waiting.state).toBe('PENDING')
  expect(configuredProviderNames(ctx as ProviderConfigurationHost)).toEqual([])
})

it('binds the remote API to the Web owner and keeps management opt-in', async () => {
  const ctx = root()
  const read = vi.fn(async () => ({ ok: true as const, value: 'healthy' }))
  const write = vi.fn()
  const web = ctx.plugin({ apply(child) {
    new MnemonRemoteService(child as unknown as DshContext, {
      read, activation: read, write, pack: write, sync: write, review: write,
      settings: read, view: read, viewWrite: write, management: false,
    })
  } })
  await web
  await vi.waitFor(() => expect(ctx.get('mnemonRemote')).toBeDefined())
  const remote = ctx.get('mnemonRemote') as MnemonRemoteService
  expect(remote.typertRemote.namespace).toBe('dshMnemon')
  const signal = new AbortController().signal
  await expect(remote.read('status-summary', {}, signal)).resolves.toEqual({ ok: true, value: 'healthy' })
  await expect(remote.write('remember', {}, signal)).resolves.toMatchObject({ ok: false })
  expect(write).not.toHaveBeenCalled()
  await web.dispose()
  expect(ctx.get('mnemonRemote')).toBeUndefined()
})

it('mounts the first SDK entry immediately and releases its identity for a second mount', async () => {
  const runner = new MemoryCompositionRunner()
  try {
    const entry = { instanceId: 'general', config: {} }
    const stop = await runner.mount(general, entry)
    expect(runner.context.get('mnemonMemory')).toBeDefined()
    await stop()
    await runner.mount(general, entry)
  } finally {
    await runner.dispose()
  }
  expect(runner.context.get('mnemonMemory')).toBeUndefined()
})

it('waits for asynchronous Memory Space providers and releases them with their source', async () => {
  const stopped = vi.fn()
  const provider: typeof native = {
    ...native,
    async apply(ctx, host, config) {
      await Promise.resolve()
      ctx.effect(() => stopped)
      await native.apply(ctx, host, config)
    },
  }
  const runner = new MemoryCompositionRunner()
  try {
    const stop = await runner.mount({
      inject: ['mnemonMemory'],
      apply: ctx => installMemorySpaces(ctx, [{ instanceId: native.id, module: provider, config: undefined }]),
    }, { instanceId: 'spaces' })
    expect(stopped).not.toHaveBeenCalled()
    await stop()
    expect(stopped).toHaveBeenCalledOnce()
  } finally { await runner.dispose() }

  const child = await mountMemorySpaceProvider(provider, { config: undefined })
  expect(child.registered).toBe(true)
  await child.dispose()
  expect(child.registered).toBe(false)
})

it('rejects an invalid Runtime limit before applying the Source', async () => {
  const runner = new MemoryCompositionRunner()
  const apply = vi.fn(runtime.apply)
  try {
    await expect(runner.mount({ ...runtime, apply }, {
      instanceId: 'runtime', config: { memoryLimitBytes: -1 },
    })).rejects.toThrow(/memoryLimitBytes/)
    expect(apply).not.toHaveBeenCalled()
  } finally { await runner.dispose() }
})

it('rolls back a partially loaded provider set and allows the same Entry to retry', async () => {
  const runner = new MemoryCompositionRunner()
  const released = vi.fn()
  const good = { instanceId: native.id, config: undefined, module: {
    ...native, apply(ctx, host, config) {
      ctx.effect(() => released)
      return native.apply(ctx, host, config)
    },
  } satisfies typeof native }
  const failed = { instanceId: 'broken', config: undefined, module: {
    id: 'broken', async apply() { throw new Error('provider startup failed') },
  } }
  const entry = { instanceId: 'spaces' }
  try {
    await expect(runner.mount({
      inject: ['mnemonMemory'], apply: ctx => installMemorySpaces(ctx, [good, failed]),
    }, entry)).rejects.toThrow('provider startup failed')
    expect(released).toHaveBeenCalledOnce()
    await runner.mount({ inject: ['mnemonMemory'], apply: ctx => installMemorySpaces(ctx, [good]) }, entry)
  } finally { await runner.dispose() }
  expect(released).toHaveBeenCalledTimes(2)
})
