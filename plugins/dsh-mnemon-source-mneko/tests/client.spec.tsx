// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Load the installed Core's actual DSH browser artifact so standalone artifact checks use public exports only.
vi.mock('dsh-mnemon/client', async () => {
  const { createRequire } = await import('node:module')
  const { loadMemoryClientArtifact } = await import('dsh-mnemon/testing')
  return loadMemoryClientArtifact<Record<string, unknown>>(createRequire(import.meta.url).resolve('dsh-mnemon/client'), {
    react: await vi.importActual('react'),
    'react/jsx-runtime': await vi.importActual('react/jsx-runtime'),
    'react-dom': await vi.importActual('react-dom'),
    '@deepseek-ai/dsh-client-ui-primitives': await vi.importActual('@deepseek-ai/dsh-client-ui-primitives'),
  })
})

import { Context, Service } from '@deepseek-ai/cordis'
import { apply, DEFAULT_MNEKO_RELEASE_URL, inject, type MnekoSourceClientContext, type MnekoTopic } from '../src/client.tsx'
import type { MemorySourcePageProps } from 'dsh-mnemon/client'

const topic: MnekoTopic = {
  id: 'v51',
  seq: 51,
  title: 'View Architecture',
  summary: 'private summary',
  threads: 20,
}

const topicsReply = (topics: MnekoTopic[]) => ({
  ok: true,
  value: { online: true, topics, total: topics.length },
})

const statusReply = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  value: {
    online: true,
    effectiveEnabled: true,
    startupFailed: false,
    appInstalled: true,
    appVersion: '1.0.0',
    version: '1.0.0',
    canAutoStart: true,
    canInstallRuntime: false,
    installingRuntime: false,
    releaseUrl: DEFAULT_MNEKO_RELEASE_URL,
    runtimeVersion: 'v1.0.0',
    platform: 'darwin',
    arch: 'arm64',
    ...overrides,
  },
})

const receive = vi.fn((event: Event) => event.preventDefault())

beforeEach(() => {
  window.addEventListener('dsh-mneko:open', receive)
})

afterEach(() => {
  cleanup()
  window.removeEventListener('dsh-mneko:open', receive)
  vi.clearAllMocks()
})

function defaultRpc(topics: MnekoTopic[] = [topic]) {
  return vi.fn(async (_channel: string, method: string) => {
    if (method === 'topics') return topicsReply(topics)
    if (method === 'status') return statusReply()
    if (method === 'model-offer') return { ok: true, value: false }
    if (method === 'check-app-update') {
      return {
        ok: true,
        value: {
          appInstalled: true,
          currentVersion: '1.0.0',
          latestVersion: '1.0.0',
          latestTag: 'v1.0.0',
          updateAvailable: false,
          canAutoInstall: true,
          assetName: 'Mneko-v1.0.0-darwin-arm64.dmg',
          releaseUrl: DEFAULT_MNEKO_RELEASE_URL,
          platform: 'darwin',
          arch: 'arm64',
        },
      }
    }
    return { ok: false }
  })
}

function mount({
  manager,
  workspaceId = 'loc-7',
  call = defaultRpc(),
}: {
  manager?: NonNullable<MnekoSourceClientContext['remote']>['pluginManager']
  workspaceId?: string
  call?: MnekoSourceClientContext['connection']['rpc']['call']
} = {}) {
  const binding = { ctx: {} }
  const list = { items: [{ workspaceId: 'loc-7', path: '/work/example' }] }
  let Page: React.ComponentType<MemorySourcePageProps> | undefined
  let registeredOrder: number | undefined
  let draft = 'My draft'
  const append = vi.fn((_binding: object, { prompt }: { prompt: string }) => {
    draft += '\n' + prompt
    return 'applied'
  })
  const exit = vi.fn()

  apply({
    ...(manager ? { remote: { pluginManager: manager } } : {}),
    locale: { bind: () => (key: string) => key } as unknown as MnekoSourceClientContext['locale'],
    slots: {
      inject: (_slot, setup) => setup(),
      register: (opts, component) => {
        expect(opts.id).toBe('mneko/topics')
        registeredOrder = opts.order
        Page = component as React.ComponentType<MemorySourcePageProps>
        return () => {}
      },
    },
    effect: setup => { setup() },
    workspaces: { list: { getSnapshot: () => list, subscribe: () => () => {} } },
    sessions: { binding: () => binding },
    conversation: {
      input: {
        requestDraftInitialization: append,
        for: () => ({ state: { getSnapshot: () => ({ draft }) } }),
      },
    },
    connection: { rpc: { call } },
  })

  expect(Page).toBeDefined()
  expect(registeredOrder).toBe(50)
  const ResolvedPage = Page!
  const props: MemorySourcePageProps = {
    sourceTypeId: 'mneko',
    sourceInstanceKey: 'mnemon-source-mneko',
    sourceInstances: [],
    sessionId: 's1',
    workspaceId,
    locale: 'zh-CN',
    onReturnToConversation: exit,
  }
  const rendered = render(<ResolvedPage {...props} />)
  return {
    call,
    append,
    exit,
    binding,
    update: (patch: Partial<MemorySourcePageProps>) => rendered.rerender(<ResolvedPage {...props} {...patch} />),
  }
}

describe('Mneko Memory System page', () => {
  it('renders native PageHeader, scopes by workspace path, and opens the selected topic in the right sidebar', async () => {
    const { call, append, exit } = mount()
    expect(screen.getByRole('heading', { name: 'Mneko' })).toBeTruthy()
    fireEvent.click(await screen.findByText('View Architecture'))
    expect(call).toHaveBeenCalledWith('/mneko-rpc', 'topics', { workspace: '/work/example' }, expect.anything())
    expect((receive.mock.calls[0]![0] as CustomEvent).detail.viewId).toBe('v51')
    expect(exit).toHaveBeenCalledOnce()
    expect(append).not.toHaveBeenCalled()
    expect(screen.getByText('20 条脉络')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '在右侧栏打开' }))
    expect((receive.mock.calls[1]![0] as CustomEvent).detail.viewId).toBeUndefined()
    expect(exit).toHaveBeenCalledTimes(2)
  })

  it('appends a citation reference once without the summary, retaining the original draft', async () => {
    const { append, binding } = mount()
    const quote = await screen.findByRole('button', { name: '引用' })
    fireEvent.click(quote)
    fireEvent.click(quote)
    expect(append).toHaveBeenCalledExactlyOnceWith(binding, {
      prompt: '参考 Mneko #51「View Architecture」',
      whenDraftExists: 'append',
    })
  })

  it('never falls back to all topics on an unknown workspace, and ignores stale replies', async () => {
    let resolveStale!: (value: unknown) => void
    const pending = new Promise(done => { resolveStale = done })
    let firstTopics = true
    const call = vi.fn((_channel: string, method: string, _input: object, _signal?: AbortSignal) => {
      if (method === 'status') return Promise.resolve(statusReply())
      if (method === 'model-offer') return Promise.resolve({ ok: true, value: false })
      if (method === 'topics') {
        if (firstTopics) {
          firstTopics = false
          return pending as Promise<{ ok: boolean; value: unknown }>
        }
        return Promise.resolve(topicsReply([{ ...topic, title: 'New Topic' }]))
      }
      return Promise.resolve({ ok: false })
    })

    const view = mount({ workspaceId: 'unknown', call })
    expect(call).not.toHaveBeenCalled()

    view.update({ workspaceId: 'loc-7' })
    await waitFor(() => expect(call).toHaveBeenCalledWith('/mneko-rpc', 'topics', { workspace: '/work/example' }, expect.anything()))
    const firstSignal = call.mock.calls.find(([, method]) => method === 'topics')![3]!

    fireEvent.click(await screen.findByText('全部'))
    await screen.findByText('New Topic')
    expect(firstSignal.aborted).toBe(true)
    const secondTopicsCall = call.mock.calls.filter(([, method]) => method === 'topics')[1]!
    expect(secondTopicsCall[2]).toEqual({})

    resolveStale(topicsReply([topic]))
    await pending
    expect(screen.queryByText('View Architecture')).toBeNull()

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '#52' } })
    expect(screen.queryByText('New Topic')).toBeNull()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '#51' } })
    expect(screen.getByText('New Topic')).toBeTruthy()
  })

  it('keeps /mneko-rpc idle when explicitly disabled via the top switch and removes topics when disconnected', async () => {
    const manager = {
      listPlugins: vi.fn().mockResolvedValue({
        ok: true as const,
        value: [{ moduleName: 'dsh-mneko', entryId: 'mneko', enabled: false }],
      }),
      setPluginEnabled: vi.fn().mockResolvedValue({
        ok: true as const,
        value: { application: 'applied' },
      }),
    }
    const call = defaultRpc()
    mount({ manager, call })

    const toggle = await screen.findByRole('switch', { name: '在 DSH 中使用 Mneko' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(call).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    await screen.findByText('View Architecture')
    expect(manager.setPluginEnabled).toHaveBeenCalledWith('mneko', true)

    const callsAfterEnable = call.mock.calls.length
    expect(callsAfterEnable).toBeGreaterThan(0)

    fireEvent.click(toggle)
    await waitFor(() => expect(screen.queryByText('View Architecture')).toBeNull())
    expect(manager.setPluginEnabled).toHaveBeenLastCalledWith('mneko', false)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(call.mock.calls.length).toBe(callsAfterEnable)
  })

  it('renders switch as closed when default startup fails (Mneko Desktop missing) and supports one-click desktop app install', async () => {
    let installed = false
    let failOnce = true
    let finishInstall!: (value: { ok: boolean; value: unknown }) => void
    const manager = {
      listPlugins: vi.fn().mockResolvedValue({
        ok: true as const,
        value: [{ moduleName: 'dsh-mneko', entryId: 'mneko', enabled: true }],
      }),
      setPluginEnabled: vi.fn().mockResolvedValue({
        ok: true as const,
        value: { application: 'applied' },
      }),
    }
    const call = vi.fn(async (_channel: string, method: string, input: object) => {
      if (method === 'status') {
        return statusReply({
          online: installed,
          effectiveEnabled: installed,
          startupFailed: !installed,
          appInstalled: installed,
          canAutoStart: installed,
          canInstallRuntime: !installed,
        })
      }
      if (method === 'topics') {
        return installed ? topicsReply([topic]) : { ok: true, value: { online: false, topics: [] } }
      }
      if (method === 'check-app-update') {
        return {
          ok: true,
          value: {
            appInstalled: installed,
            ...(installed ? { currentVersion: '1.0.0' } : {}),
            latestVersion: '1.0.0',
            latestTag: 'v1.0.0',
            updateAvailable: false,
            canAutoInstall: true,
            assetName: 'Mneko-v1.0.0-darwin-arm64.dmg',
            releaseUrl: DEFAULT_MNEKO_RELEASE_URL,
            platform: 'darwin',
            arch: 'arm64',
          },
        }
      }
      if (method === 'install-app') {
        expect(input).toMatchObject({ confirmed: true })
        if (failOnce) {
          failOnce = false
          return { ok: false, error: { code: 'checksum-mismatch', message: '安装包校验失败，已拒绝安装。' } }
        }
        return await new Promise<{ ok: boolean; value: unknown }>(resolve => { finishInstall = resolve })
      }
      if (method === 'model-offer') return { ok: true, value: false }
      return { ok: false }
    })

    mount({ manager, call })
    const installBtn = await screen.findByRole('button', { name: '安装并启动' })
    expect(screen.getByRole('button', { name: '重新检测' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    const toggle = await screen.findByRole('switch', { name: '在 DSH 中使用 Mneko' })
    // Even though dsh-mneko ships enabled by default, fail-closed status renders switch as OFF
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
    expect(screen.queryByRole('button', { name: '在右侧栏打开' })).toBeNull()

    fireEvent.click(installBtn)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('安装包校验失败')

    fireEvent.click(screen.getByRole('button', { name: '安装并启动' }))
    const installingBtn = await screen.findByRole('button', { name: '正在安装并启动…' })
    expect((installingBtn as HTMLButtonElement).disabled).toBe(true)

    installed = true
    finishInstall(statusReply({ online: true, appInstalled: true, appVersion: '1.0.0' }))
    await screen.findByText('View Architecture')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('checks Mneko Desktop version and performs one-click desktop app update when a newer release exists', async () => {
    let currentVersion = '1.0.0'
    const call = vi.fn(async (_channel: string, method: string, input: object) => {
      if (method === 'status') return statusReply({ appVersion: currentVersion, version: currentVersion })
      if (method === 'topics') return topicsReply([topic])
      if (method === 'model-offer') return { ok: true, value: false }
      if (method === 'check-app-update') {
        return {
          ok: true,
          value: {
            appInstalled: true,
            currentVersion,
            latestVersion: '1.1.0',
            latestTag: 'v1.1.0',
            updateAvailable: currentVersion !== '1.1.0',
            canAutoInstall: true,
            assetName: 'Mneko-v1.1.0-darwin-arm64.dmg',
            releaseUrl: DEFAULT_MNEKO_RELEASE_URL,
            platform: 'darwin',
            arch: 'arm64',
          },
        }
      }
      if (method === 'install-app') {
        expect(input).toMatchObject({ confirmed: true })
        currentVersion = '1.1.0'
        return statusReply({ online: true, appInstalled: true, appVersion: '1.1.0', version: '1.1.0' })
      }
      return { ok: false }
    })

    mount({ call })
    await screen.findByText('View Architecture')
    expect(screen.getByText('v1.0.0')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
    const updateBtn = await screen.findByRole('button', { name: '更新至 v1.1.0' })
    fireEvent.click(updateBtn)

    await waitFor(() => expect(screen.getByText('v1.1.0')).toBeTruthy())
    expect(screen.getByText(/已是最新版本（v1\.1\.0）/)).toBeTruthy()
  })

  it('offers one-click DeepSeek API key onboarding when model-offer returns true', async () => {
    let authorized = false
    const call = vi.fn(async (_channel: string, method: string, input: object) => {
      if (method === 'topics') return topicsReply([topic])
      if (method === 'status') return statusReply()
      if (method === 'model-offer') return { ok: true, value: !authorized }
      if (method === 'use-deepseek') {
        expect(input).toEqual({ confirmed: true })
        authorized = true
        return { ok: true, value: true }
      }
      return { ok: false }
    })

    mount({ call })
    const authButton = await screen.findByRole('button', { name: '一键授权配置' })
    fireEvent.click(authButton)
    await waitFor(() => expect(screen.queryByTestId('mnemon-mneko-model-offer')).toBeNull())
    expect(call).toHaveBeenCalledWith('/mneko-rpc', 'use-deepseek', { confirmed: true })
  })

  it('mounts cleanly inside a real @deepseek-ai/cordis Context in browser-only profile without remote, conversation, or sessions', async () => {
    expect(inject).toEqual(['slots', 'connection', 'locale', 'workspaces'])
    const ctx = new Context()
    const cordisErrors: unknown[] = []
    ;(ctx as unknown as { on(event: string, fn: (err: unknown) => void): () => void }).on('internal/error', err => {
      cordisErrors.push(err)
    })

    let Page: React.ComponentType<MemorySourcePageProps> | undefined
    let registeredOpts: Record<string, unknown> | undefined
    const list = { items: [{ workspaceId: 'loc-7', path: '/work/example' }] }
    const call = defaultRpc()

    ctx.provide('locale', { bind: () => (key: string) => key })
    ctx.provide('slots', {
      inject: (_slot: string, setup: () => () => void) => setup(),
      register: (opts: Record<string, unknown>, component: React.ComponentType<MemorySourcePageProps>) => {
        registeredOpts = opts
        Page = component
        return () => {}
      },
    })
    ctx.provide('workspaces', { list: { getSnapshot: () => list, subscribe: () => () => {} } })
    ctx.provide('connection', { rpc: { call } })

    try {
      const fiber = ctx.plugin({ name: 'dsh-mnemon-source-mneko/client', inject, apply: apply as unknown as (c: Context) => void })
      await fiber
      expect(cordisErrors).toEqual([])
      expect(Page).toBeDefined()
      expect(registeredOpts).toMatchObject({ id: 'mneko/topics', order: 50, label: 'Mneko' })

      const ResolvedPage = Page!
      render(
        <ResolvedPage
          sourceTypeId="mneko"
          sourceInstanceKey="mnemon-source-mneko"
          sourceInstances={[]}
          sessionId="s1"
          workspaceId="loc-7"
          locale="zh-CN"
        />,
      )

      expect(await screen.findByText('View Architecture')).toBeTruthy()
      expect(screen.queryByRole('switch', { name: '在 DSH 中使用 Mneko' })).toBeNull()
      expect(screen.queryByRole('button', { name: '引用' })).toBeNull()
      expect(cordisErrors).toEqual([])
      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resolves traced remote.pluginManager, conversation, and sessions inside a real @deepseek-ai/cordis Context without Proxy errors', async () => {
    const ctx = new Context()
    const cordisErrors: unknown[] = []
    ;(ctx as unknown as { on(event: string, fn: (err: unknown) => void): () => void }).on('internal/error', err => {
      cordisErrors.push(err)
    })

    let Page: React.ComponentType<MemorySourcePageProps> | undefined
    const list = { items: [{ workspaceId: 'loc-7', path: '/work/example' }] }
    const call = defaultRpc()
    const binding = { ctx: {} }
    let draft = 'Existing draft'
    const append = vi.fn((_binding: object, { prompt }: { prompt: string }) => {
      draft += '\n' + prompt
      return 'applied'
    })
    const listPlugins = vi.fn().mockResolvedValue({
      ok: true as const,
      value: [{ moduleName: 'dsh-mneko', entryId: 'mneko', enabled: true }],
    })
    const setPluginEnabled = vi.fn().mockResolvedValue({
      ok: true as const,
      value: { application: 'applied' },
    })

    class MockClientRemoteService extends Service {
      constructor(c: Context) {
        super(c, 'remote')
      }
    }
    class MockPluginManagerRemoteService extends Service {
      listPlugins = listPlugins
      setPluginEnabled = setPluginEnabled
      constructor(c: Context) {
        super(c, 'remote.pluginManager')
      }
    }

    ctx.provide('locale', { bind: () => (key: string) => key })
    ctx.provide('slots', {
      inject: (_slot: string, setup: () => () => void) => setup(),
      register: (_opts: Record<string, unknown>, component: React.ComponentType<MemorySourcePageProps>) => {
        Page = component
        return () => {}
      },
    })
    ctx.provide('workspaces', { list: { getSnapshot: () => list, subscribe: () => () => {} } })
    ctx.provide('connection', { rpc: { call } })

    try {
      await ctx.plugin(MockClientRemoteService)
      const fiber = ctx.plugin({ name: 'dsh-mnemon-source-mneko/client', inject, apply: apply as unknown as (c: Context) => void })
      await fiber
      expect(Page).toBeDefined()

      const ResolvedPage = Page!
      render(
        <ResolvedPage
          sourceTypeId="mneko"
          sourceInstanceKey="mnemon-source-mneko"
          sourceInstances={[]}
          sessionId="s1"
          workspaceId="loc-7"
          locale="zh-CN"
        />,
      )

      expect(await screen.findByText('View Architecture')).toBeTruthy()
      expect(cordisErrors).toEqual([])

      const pmFiber = ctx.plugin(MockPluginManagerRemoteService)
      await pmFiber
      ctx.provide('sessions', { binding: () => binding })
      ctx.provide('conversation', {
        input: {
          requestDraftInitialization: append,
          for: () => ({ state: { getSnapshot: () => ({ draft }) } }),
        },
      })

      const toggle = await screen.findByRole('switch', { name: '在 DSH 中使用 Mneko' })
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      const quoteBtn = await screen.findByRole('button', { name: '引用' })
      fireEvent.click(quoteBtn)
      expect(append).toHaveBeenCalledExactlyOnceWith(binding, {
        prompt: '参考 Mneko #51「View Architecture」',
        whenDraftExists: 'append',
      })

      await pmFiber.dispose()
      await waitFor(() => expect(screen.queryByRole('switch', { name: '在 DSH 中使用 Mneko' })).toBeNull())
      expect(cordisErrors).toEqual([])

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
