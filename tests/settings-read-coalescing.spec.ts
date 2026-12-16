import { Context, type Fiber } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/client/index.ts'
import { MnemonClient } from '../src/client/api.ts'
import { MnemonSettingsScope } from '../src/client/settings.ts'
import { Config, InteractionConfig, SkillsConfig } from '../src/host/config.ts'
import type { HostContextShape, HostSettingsService } from '../src/host/dsh.ts'
import {
  DEFAULT_SKILLS_CONFIG,
  MNEMON_SETTINGS_CHANNEL,
  MNEMON_SETTINGS_NAMESPACE,
  MNEMON_SKILLS_SETTINGS_NAMESPACE,
  MNEMON_UI_SETTINGS_NAMESPACE,
  type ClientConnectionHandle,
  type Config as MnemonConfig,
  type InteractionConfig as MnemonInteractionConfig,
  type SettingsOperation,
} from '../src/host/protocol.ts'
import { MnemonRemoteService } from '../src/host/remote-rpc.ts'
import { createSettingsHandler } from '../src/host/settings.ts'
import { ProfileMnemonSettings } from '../src/host/settings-service.ts'

type Descriptor = ReturnType<HostSettingsService['describe']>[number]
type Entry = { id: string; options: { id: string; config: Record<string, unknown> } }

const roots: Context[] = []
const disposers: Array<() => void> = []

afterEach(async () => {
  for (const stop of disposers.splice(0).reverse()) stop()
  for (const root of roots.splice(0).reverse()) await root.fiber.dispose()
  vi.restoreAllMocks()
})

function redact(input: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(input)
  const embedding = copy.embedding as Record<string, unknown> | undefined
  if (embedding !== undefined && 'apiKey' in embedding) embedding.apiKey = '[redacted]'
  return copy
}

async function hostSettingsFixture(initial: Record<string, unknown> = {}) {
  const root = new Context()
  roots.push(root)
  const state = {
    revision: 0,
    value: { ...Config(initial) } as Record<string, unknown>,
    base: { ...Config({}) } as Record<string, unknown>,
    user: structuredClone(initial) as Record<string, unknown>,
  }
  const entry: Entry = { id: 'include:mnemon', options: { id: 'mnemon', config: state.user } }
  const forms = {
    writable: true,
    configure: vi.fn(() => vi.fn()),
    describe: vi.fn((options?: { redactSecrets?: boolean }): Descriptor[] => [{
      ns: entry.options.id,
      revision: state.revision,
      applies: 'live',
      value: options?.redactSecrets ? redact(state.value) : state.value,
      base: options?.redactSecrets ? redact(state.base) : state.base,
      user: options?.redactSecrets ? redact(state.user) : state.user,
    }]),
    mutate: vi.fn(async (_namespace: string, _ops: SettingsOperation[]) => {
      state.revision += 1
    }),
  }
  root.provide('settings', forms)
  root.provide('configEditor', { entries: () => [entry] })
  let settings!: ProfileMnemonSettings
  let fiber!: Fiber
  await root.plugin({
    inject: ['settings'],
    apply(ctx: Context) {
      fiber = ctx.fiber
      Object.assign(fiber, { entry })
      fiber.config = state.value
      settings = new ProfileMnemonSettings(ctx as unknown as HostContextShape, state.value)
      settings.register(MNEMON_SETTINGS_NAMESPACE, Config, { applies: 'live' })
      settings.register(MNEMON_UI_SETTINGS_NAMESPACE, InteractionConfig, { base: { turnBar: true, saveAction: true }, applies: 'live' })
      settings.register(MNEMON_SKILLS_SETTINGS_NAMESPACE, SkillsConfig, { base: { ...DEFAULT_SKILLS_CONFIG }, applies: 'live' })
    },
  })
  return { root, settings, forms, state, handler: createSettingsHandler(settings) }
}

describe('settings read coalescing and host describe efficiency (issue 849)', () => {
  it('hydrates mnemon, mnemon-ui, and mnemon-skills in one settings/get RPC even when configForms resolves during startup', async () => {
    const host = await hostSettingsFixture({
      displayMode: 'sidebar',
      conversationInteraction: { turnBar: true, saveAction: false },
      skills: { ...DEFAULT_SKILLS_CONFIG, hints: true, sidebar: true },
    })
    host.settings.describe()
    host.forms.describe.mockClear()

    const pendingGets: Array<() => void> = []
    const call = vi.fn((channel: string, endpoint: string, payload: unknown) => {
      expect(channel).toBe(MNEMON_SETTINGS_CHANNEL)
      return new Promise(resolve => {
        pendingGets.push(() => { void host.handler(endpoint, payload).then(resolve) })
      })
    })
    let formRevision: number | undefined
    const formListeners = new Set<() => void>()
    const configForms = {
      get: vi.fn(() => ({
        getSnapshot: () => ({ revision: formRevision }),
        subscribe: (listener: () => void) => {
          formListeners.add(listener)
          return () => formListeners.delete(listener)
        },
      })),
    }
    const slots: Record<string, unknown>[] = []
    const context = {
      uiSession: { adapter: { current: { getSnapshot: () => ({ key: undefined }), subscribe: () => () => {} } } },
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
      workspaces: { list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} } },
      connection: { rpc: { call }, isLoopback: true },
      get: vi.fn(() => undefined),
      on: vi.fn(() => () => {}),
      effect: vi.fn((callback: () => unknown) => {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose as () => void)
      }),
      inject: vi.fn((deps: string[], callback: (inner: Record<string, unknown>) => void) => {
        if (deps.includes('configForms')) callback({ configForms, effect: context.effect })
      }),
      layout: { selectPanel: vi.fn() },
      locale: {
        register: vi.fn(() => () => {}),
        bind: vi.fn(() => (key: string) => key),
        getSnapshot: vi.fn(() => ({ active: 'en', locales: [], revision: 0 })),
        subscribe: vi.fn(() => () => {}),
      },
      slots: {
        inject: vi.fn((_name: string, factory: () => unknown) => factory()),
        entries: vi.fn(() => []),
        subscribe: vi.fn(() => () => {}),
        register: vi.fn((options: Record<string, unknown>) => {
          slots.push(options)
          return vi.fn()
        }),
      },
    }

    apply(context)
    expect(call).toHaveBeenCalledTimes(1)

    formRevision = 0
    for (const listener of formListeners) listener()
    await Promise.resolve()
    expect(call).toHaveBeenCalledTimes(1)

    for (const finish of pendingGets.splice(0)) finish()
    const bundleEntry = slots.find(entry => entry.name === 'plugins.bundle.config')!
    const props = (bundleEntry.inject as () => {
      scope: MnemonSettingsScope<MnemonConfig>
      interactionScope: MnemonSettingsScope<MnemonInteractionConfig>
    })()

    await vi.waitFor(() => {
      expect(props.scope.getSnapshot().status).toBe('ready')
      expect(props.interactionScope.getSnapshot().status).toBe('ready')
    })

    expect(call).toHaveBeenCalledTimes(1)
    expect(host.forms.describe).toHaveBeenCalledTimes(1)
    expect(props.interactionScope.getSnapshot().value).toMatchObject({ turnBar: true, saveAction: false })
    expect(slots.some(entry => entry.id === 'dsh-mnemon/skill-tail')).toBe(true)

    host.state.revision = 1
    host.state.value = { ...host.state.value, conversationInteraction: { turnBar: false, saveAction: false } }
    formRevision = 1
    for (const listener of formListeners) listener()
    await vi.waitFor(() => expect(pendingGets.length).toBe(1))
    for (const finish of pendingGets.splice(0)) finish()
    await vi.waitFor(() => expect(props.interactionScope.getSnapshot().revision).toBe(1))
    expect(call).toHaveBeenCalledTimes(2)
    expect(props.interactionScope.getSnapshot().value).toMatchObject({ turnBar: false, saveAction: false })
  })

  it('coalesces concurrent MnemonSettingsScope.refresh calls into one RPC while keeping post-mutate reads fresh', async () => {
    let revision = 1
    const pending: Array<() => void> = []
    const call = vi.fn((_channel: string, endpoint: string) => new Promise(resolve => {
      pending.push(() => {
        if (endpoint === 'mutate') revision += 1
        resolve({ ok: true, value: { status: 'ready', value: { turnBar: true }, revision, writable: true, mode: 'host' } })
      })
    }))
    const scope = new MnemonSettingsScope<MnemonInteractionConfig>({ rpc: { call }, isLoopback: true } as ClientConnectionHandle, MNEMON_UI_SETTINGS_NAMESPACE)
    for (const finish of pending.splice(0)) finish()
    await vi.waitFor(() => expect(scope.getSnapshot().revision).toBe(1))
    call.mockClear()

    const refreshes = [scope.refresh(), scope.refresh(), scope.refresh(), scope.refresh()]
    await Promise.resolve()
    expect(call).toHaveBeenCalledTimes(1)
    for (const finish of pending.splice(0)) finish()
    await Promise.all(refreshes)
    expect(call).toHaveBeenCalledTimes(1)

    const mutation = scope.mutate([{ op: 'set', path: ['turnBar'], value: false }])
    const afterMutation = scope.refresh()
    await Promise.resolve()
    expect(call).toHaveBeenCalledTimes(2)
    for (const finish of pending.splice(0)) finish()
    await mutation
    await Promise.resolve()
    expect(call).toHaveBeenCalledTimes(3)
    for (const finish of pending.splice(0)) finish()
    await afterMutation
    expect(scope.getSnapshot().revision).toBe(2)
  })

  it('avoids redundant forms.describe scans, preserves secret redaction, and forces remote read-only on included scopes', async () => {
    const secret = 'fixture-secret-849'
    const host = await hostSettingsFixture({ embedding: { apiKey: secret } })
    host.settings.describe()
    host.forms.describe.mockClear()

    const response = await host.handler('get', {
      namespace: MNEMON_SETTINGS_NAMESPACE,
      include: [MNEMON_UI_SETTINGS_NAMESPACE, MNEMON_SKILLS_SETTINGS_NAMESPACE],
    })
    expect(host.forms.describe).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(response)).not.toContain(secret)
    expect(response).toMatchObject({
      ok: true,
      value: {
        status: 'ready',
        writable: true,
        value: { embedding: { apiKey: '', apiKeyStorage: 'legacy', apiKeyConfigured: true } },
        included: {
          [MNEMON_UI_SETTINGS_NAMESPACE]: { status: 'ready', writable: true, revision: 0 },
          [MNEMON_SKILLS_SETTINGS_NAMESPACE]: { status: 'ready', writable: true, revision: 0 },
        },
      },
    })

    const invalid = await host.handler('get', { namespace: MNEMON_SETTINGS_NAMESPACE, include: ['unknown-ns'] })
    expect(invalid).toMatchObject({ ok: false, error: { code: 'settings-rejected' } })

    const remote = new MnemonRemoteService(host.root, {
      read: vi.fn(),
      activation: vi.fn(),
      write: vi.fn(),
      pack: vi.fn(),
      sync: vi.fn(),
      review: vi.fn(),
      settings: host.handler,
      view: vi.fn(),
      viewWrite: vi.fn(),
      management: false,
    })
    const remoteRead = await remote.settings('get', {
      namespace: MNEMON_SETTINGS_NAMESPACE,
      include: [MNEMON_UI_SETTINGS_NAMESPACE, MNEMON_SKILLS_SETTINGS_NAMESPACE],
    }, new AbortController().signal)
    expect(remoteRead).toMatchObject({
      ok: true,
      value: {
        writable: false,
        included: {
          [MNEMON_UI_SETTINGS_NAMESPACE]: { writable: false },
          [MNEMON_SKILLS_SETTINGS_NAMESPACE]: { writable: false },
        },
      },
    })
  })

  it('keeps a committed UI edit when an older bundled read arrives late', async () => {
    const prior = { status: 'ready', revision: 1, value: { turnBar: true }, writable: true, mode: 'host' } as const
    const saved = { ...prior, revision: 2, value: { turnBar: false } }
    const call = vi.fn(async () => ({ ok: true, value: saved }))
    const scope = new MnemonSettingsScope({ rpc: { call }, isLoopback: true } as ClientConnectionHandle, MNEMON_UI_SETTINGS_NAMESPACE, undefined, { deferInitialRead: true })
    scope.hydrate(prior)
    await scope.mutate([{ op: 'set', path: ['turnBar'], value: false }])
    scope.hydrate(prior)
    expect(scope.getSnapshot()).toEqual(saved)
  })

  it.each([0, 5])('retries a turn whose snapshot was still at cursor %i when the same turn is revisited', async cursor => {
    const activity = { turn: 2, count: 1, names: ['mnemon_recall'], recalls: 1, writes: 0, documentSearches: 0, inspections: 0, failures: 0 }
    const call = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { cursor, activities: [] } })
      .mockResolvedValueOnce({ ok: true, value: { cursor: 10, activities: [activity] } })
    const client = new MnemonClient({ rpc: { call }, isLoopback: true } as ClientConnectionHandle, 'loading')
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now)
    expect(await client.turnActivity(2, 10)).toBeNull()
    if (cursor === 0) vi.mocked(Date.now).mockReturnValue(now + 5_000)
    expect(await client.turnActivity(2, 10)).toEqual(activity)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('does not re-fetch turn-activities per turn on a cold session returning cursor 0', async () => {
    const call = vi.fn(async () => ({ ok: true as const, value: { cursor: 0, activities: [] } }))
    const connection = { rpc: { call }, isLoopback: true } as ClientConnectionHandle
    const client = new MnemonClient(connection, 'cold-session-1')

    await Promise.all([10, 20, 30, 40, 50].map((seq, index) => client.turnActivity(index + 1, seq)))
    expect(call).toHaveBeenCalledTimes(1)

    await Promise.all([10, 20, 30, 40, 50].map((seq, index) => client.turnActivity(index + 1, seq)))
    expect(call).toHaveBeenCalledTimes(1)

    await client.turnActivity(6, 60)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('still refetches when a live session snapshot cursor lags behind a concurrently mounted turn', async () => {
    const firstResponse = Promise.withResolvers<{ ok: true; value: { cursor: number; activities: Array<{ turn: number; count: number; names: string[]; recalls: number; writes: number; documentSearches: number; inspections: number; failures: number }> } }>()
    let reads = 0
    const call = vi.fn(() => {
      reads += 1
      if (reads === 1) return firstResponse.promise
      return Promise.resolve({
        ok: true as const,
        value: {
          cursor: 10,
          activities: [
            { turn: 1, count: 1, names: ['mnemon_recall'], recalls: 1, writes: 0, documentSearches: 0, inspections: 0, failures: 0 },
            { turn: 2, count: 1, names: ['mnemon_status'], recalls: 0, writes: 0, documentSearches: 0, inspections: 1, failures: 0 },
          ],
        },
      })
    })
    const connection = { rpc: { call }, isLoopback: true } as ClientConnectionHandle
    const client = new MnemonClient(connection, 'live-session-1')

    const turn1 = client.turnActivity(1, 5)
    const turn2 = client.turnActivity(2, 10)
    firstResponse.resolve({
      ok: true,
      value: {
        cursor: 5,
        activities: [
          { turn: 1, count: 1, names: ['mnemon_recall'], recalls: 1, writes: 0, documentSearches: 0, inspections: 0, failures: 0 },
        ],
      },
    })

    const [a1, a2] = await Promise.all([turn1, turn2])
    expect(a1?.recalls).toBe(1)
    expect(a2?.inspections).toBe(1)
    expect(call).toHaveBeenCalledTimes(2)
  })
})
