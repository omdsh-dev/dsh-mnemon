// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MnemonClient } from '../src/client/api.ts'
import { ComponentOptions } from '../src/client/component-options.tsx'
import { translateEn } from '../src/client/locales.ts'
import { MnemonPackSection } from '../src/client/MnemonPackSection.tsx'
import { MnemonReviewSection } from '../src/client/MnemonReviewSection.tsx'
import { MnemonSaveAction } from '../src/client/MnemonSaveAction.tsx'
import { MnemonSettingsCard } from '../src/client/MnemonSettingsCard.tsx'
import { AdvancedSettings } from '../src/client/MnemonSyncAdvancedSettings.tsx'
import { GitHubConnect } from '../src/client/MnemonSyncGitHubConnect.tsx'
import { RepositoryPicker } from '../src/client/MnemonSyncRepositoryPicker.tsx'
import { MnemonSyncSection } from '../src/client/MnemonSyncSection.tsx'
import { MnemonTurnTail } from '../src/client/MnemonTurnTail.tsx'
import { I18nContext } from '../src/client/page-kit.tsx'
import { useLive, useStaged } from '../src/client/settings-panel.tsx'
import { MnemonSettingsTabSeat } from '../src/client/settings-tab-seat.ts'
import { SkillsSettings } from '../src/client/skills-settings.tsx'
import { SkillTurnTail } from '../src/client/SkillTurnTail.tsx'
import { VersionDialog } from '../src/client/VersionDialog.tsx'
import type { ClientConnectionHandle } from '../src/host/dsh.ts'
import type { Config, MnemonReviewEntry, MnemonReviewLedgerView, MnemonSyncGitHubRepository, MnemonSyncStatus, SkillsConfig, VersionComponentStatus } from '../src/host/protocol.ts'
import type { MemoryPluginEntryView } from '../src/host/view-protocol.ts'
import { liveSettingsScope, readySnapshot, settingsScope } from './helpers/settings-scope.ts'
import { hoverTooltip, installHoverMatchMedia, unhoverTooltip } from './helpers/tooltip-hover.ts'

installHoverMatchMedia()
globalThis.ResizeObserver ??= class {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element): void { this.callback([{ target, borderBoxSize: [{ inlineSize: 0, blockSize: 0 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver) }
  unobserve(): void {}; disconnect(): void {}
} as unknown as typeof ResizeObserver
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void
  return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej }), resolve, reject }
}
const localeSnap = { active: 'en' as const, locales: [], revision: 0 }
const localeRuntime = { getSnapshot: () => localeSnap, subscribe: () => () => {} }
const SYNC_BASE_STATUS: MnemonSyncStatus = {
  enabled: true, configured: true, configPath: '/data/state/sync-git.json', mirrorPath: '/data/state/sync/git',
  config: { enabled: true, repoUrl: 'https://github.com/alice/mnemon-vault.git', branch: 'mnemon-sync', subdir: 'mnemon/', hasToken: false, credentialSource: 'none', authorName: 'dsh-mnemon sync', authorEmail: 'mnemon@localhost', autoBackupMinutes: 0 },
  machine: { id: 'machine-1', label: 'studio.local', createdAt: '2026-08-01T00:00:00.000Z' }, machineLabel: { source: 'hostname', hostname: 'studio.local' },
  git: { available: true, required: '2.20', version: '2.45.0' }, remote: { reachable: true, branchExists: true, commit: 'abcdef1234567890' },
}
const makeReviewEntry = (id: string, title: string): MnemonReviewEntry => ({
  id, title, summary: title, status: 'pending', createdAt: '2026-08-14T10:00:00.000Z', updatedAt: '2026-08-14T10:00:00.000Z',
  machine: { id: 'm1', label: 'Mac A' }, foreignMachines: [], opinions: [],
  operations: [{ kind: 'runtime-add', target: 'memory', content: `Fact ${id}`, importance: 'normal', reason: 'New' }],
})
const makeOptionEntry = (entryId: string, config: Record<string, string | number>, fields: MemoryPluginEntryView['fields']): MemoryPluginEntryView => ({
  entryId, packageName: `pkg-${entryId}`, typeId: entryId, roles: ['strategy-extension'], label: { en: entryId, 'zh-CN': entryId }, description: { en: 'desc', 'zh-CN': 'desc' },
  enabled: true, active: true, writable: true, provides: [], requires: [], requiredBy: [], config, fields,
})
const SAVE_READY_STATUS = {
  writeEnabled: true, commandFound: true, lifecycle: { taskAgentAvailable: true }, memoryBodies: [], providerServices: [],
  memorySystem: { configuration: { layers: { runtime: { enabled: true }, 'memory-spaces': { enabled: true } } }, sources: [{ sourceInstanceKey: 'runtime/default', sourceTypeId: 'runtime' }, { sourceInstanceKey: 'memory-spaces/default', sourceTypeId: 'memory-spaces' }] },
}

describe('client settings, sync, review & chat surface agility', () => {
  it('guards useStaged double-submit, revert-to-clean sync, post-apply normalization, auto-dismiss timers, and useLive unmount safety', async () => {
    const firstWrite = deferred<void>(), write = vi.fn(() => firstWrite.promise)
    const { result } = renderHook(({ value }) => useStaged(value, write), { initialProps: { value: { limit: '10' } } })
    act(() => result.current.edit({ limit: '20' }))
    let p1!: Promise<void>, p2!: Promise<void>
    act(() => { p1 = result.current.apply(); p2 = result.current.apply() })
    expect(write).toHaveBeenCalledTimes(1)
    act(() => result.current.edit({ limit: '30' }))
    await act(async () => { firstWrite.resolve(); await Promise.all([p1, p2]) })
    expect(result.current.draft).toEqual({ limit: '30' }); expect(result.current.dirty).toBe(true); expect(result.current.applied).toBe(false)

    let external = { timeZone: 'UTC', limit: '512' }, rerenderNorm!: (p: { value: typeof external }) => void
    const normHook = renderHook(({ value }) => useStaged(value, async draft => {
      external = { timeZone: draft.timeZone.trim(), limit: String(Number(draft.limit.trim())) }; rerenderNorm({ value: external })
    }), { initialProps: { value: external } })
    rerenderNorm = normHook.rerender
    act(() => normHook.result.current.edit({ timeZone: 'PST' })); expect(normHook.result.current.dirty).toBe(true)
    act(() => normHook.result.current.edit({ timeZone: 'UTC' })); expect(normHook.result.current.dirty).toBe(false)
    normHook.rerender({ value: { timeZone: 'Europe/Berlin', limit: '512' } }); expect(normHook.result.current.draft.timeZone).toBe('Europe/Berlin')
    for (const input of [{ timeZone: '  Asia/Shanghai  ', limit: '01024' }, { timeZone: '  Asia/Shanghai  ', limit: '1024' }]) {
      act(() => normHook.result.current.edit(input)); expect(normHook.result.current.dirty).toBe(true)
      await act(async () => { await normHook.result.current.apply() })
      expect(normHook.result.current.draft).toEqual({ timeZone: 'Asia/Shanghai', limit: '1024' })
      expect(normHook.result.current.dirty).toBe(false); expect(normHook.result.current.applied).toBe(true)
    }
    normHook.unmount()

    vi.useFakeTimers()
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    const timerHook = renderHook(() => useStaged({ count: '1' }, async () => {}))
    act(() => timerHook.result.current.edit({ count: '2' })); await act(async () => { await timerHook.result.current.apply() })
    expect(timerHook.result.current.applied).toBe(true)
    act(() => { vi.advanceTimersByTime(4_000) }); expect(timerHook.result.current.applied).toBe(false)
    act(() => timerHook.result.current.edit({ count: '3' })); await act(async () => { await timerHook.result.current.apply() })
    timerHook.unmount(); expect(clearSpy).toHaveBeenCalled()
    vi.useRealTimers()

    const liveWait = deferred<void>()
    const liveHook = renderHook(() => useLive(false, () => liveWait.promise))
    act(() => liveHook.result.current.set(true))
    expect(liveHook.result.current.value).toBe(true); expect(liveHook.result.current.saving).toBe(true)
    liveHook.unmount(); await act(async () => { liveWait.reject(new Error('late')); await Promise.resolve() })
  })

  it('handles MnemonSettingsCard tab seat, ComponentOptions entry swaps, SkillsSettings independent model slots & VersionDialog copy timer', async () => {
    const tabSeat = new MnemonSettingsTabSeat(), mutate = vi.fn(async () => {}), parentKey = vi.fn()
    const card = render(<div onKeyDown={parentKey}><MnemonSettingsCard scope={liveSettingsScope<Config>(readySnapshot({ storageScope: 'custom', dataDir: '/data/original' }), mutate)} settingsTab={tabSeat} language="en" t={translateEn} /></div>)
    act(() => tabSeat.choose('storage'))
    const dirInput = screen.getByLabelText(translateEn('config.dataDirectory'), { selector: 'input#mnemon-data-directory' }) as HTMLInputElement
    fireEvent.change(dirInput, { target: { value: '/data/draft' } }); fireEvent.keyDown(dirInput, { key: 'Escape' })
    expect(dirInput.value).toBe('/data/original'); expect(parentKey).not.toHaveBeenCalled()
    fireEvent.change(dirInput, { target: { value: '/data/committed' } }); fireEvent.keyDown(dirInput, { key: 'Enter' })
    await waitFor(() => expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['dataDir'], value: '/data/committed' }])); card.unmount()

    const onApply = vi.fn(async () => true)
    const maxField = { key: 'maxItems', label: { en: 'Max Items', 'zh-CN': 'Max Items' }, input: 'number' as const, defaultValue: 5, minimum: 1, maximum: 50 }
    const prefixField = { key: 'prefix', label: { en: 'Prefix', 'zh-CN': 'Prefix' }, input: 'text' as const, defaultValue: 'note:' }
    const opts = render(<ComponentOptions entry={makeOptionEntry('ext-a', { maxItems: 10 }, [maxField])} name="A" dashboard={{ sources: [], entries: [] }} language="en" t={translateEn} disabled={false} pending={false} onApply={onApply} />)
    const maxInput = screen.getByLabelText('Max Items') as HTMLInputElement
    fireEvent.change(maxInput, { target: { value: '25' } }); fireEvent.keyDown(maxInput, { key: 'Escape' }); expect(maxInput.value).toBe('10')
    fireEvent.change(maxInput, { target: { value: '30' } }); fireEvent.keyDown(maxInput, { key: 'Enter' }); expect(onApply).toHaveBeenCalledWith({ maxItems: 30 })
    opts.rerender(<ComponentOptions entry={makeOptionEntry('ext-b', { maxItems: 15 }, [maxField, prefixField])} name="B" dashboard={{ sources: [], entries: [] }} language="en" t={translateEn} disabled={false} pending={false} onApply={onApply} />)
    expect((screen.getByLabelText('Max Items') as HTMLInputElement).value).toBe('15'); expect((screen.getByLabelText('Prefix') as HTMLInputElement).value).toBe('note:'); opts.unmount()

    const draftSave = deferred<{ ok: true; value: { revision: string; value: Record<string, unknown> } }>(), runSave = deferred<{ ok: true; value: { revision: string; value: Record<string, unknown> } }>()
    const skillsConn = {
      isLoopback: true,
      rpc: { call: vi.fn(async (_ch: string, ep: string, payload: Record<string, unknown> = {}) => {
        if (ep === 'task-agent-models') return { ok: true as const, value: { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }, { id: 'reasoner', name: 'Reasoner' }] }], failures: [] } }
        if (ep === 'source-management-catalog') return { ok: true as const, value: { sources: [{ sourceInstanceKey: 'skills/default', sourceTypeId: 'skills', revision: 'r1' }] } }
        if (ep === 'source-management-read') return { ok: true as const, value: { revision: 'r1', value: payload.operation === 'market' ? { registries: [] } : { draftModel: null, runModel: null } } }
        if (ep === 'source-management-mutate' && payload.operation === 'draft-preference') return (payload.input as { slot: string }).slot === 'draft' ? draftSave.promise : runSave.promise
        return { ok: true as const, value: {} }
      }) },
    } as unknown as ClientConnectionHandle
    const sk = render(<SkillsSettings scope={liveSettingsScope<SkillsConfig>(readySnapshot({}))} page={{ component: { packageName: 'dsh-mnemon-source-skills', label: 'Skills', enabled: true }, writable: true, language: 'en', section: 'market' }} connection={skillsConn} t={translateEn} />)
    const marketInput = (await screen.findByPlaceholderText(translateEn('skills.marketAddPlaceholder'))) as HTMLInputElement
    fireEvent.change(marketInput, { target: { value: 'https://skills.example/index.json' } }); fireEvent.keyDown(marketInput, { key: 'Escape' }); expect(marketInput.value).toBe('')
    const draftBtn = (await screen.findByRole('button', { name: new RegExp(translateEn('skills.draftModel')) })) as HTMLButtonElement
    const runBtn = screen.getByRole('button', { name: new RegExp(translateEn('skills.runModel')) }) as HTMLButtonElement
    fireEvent.click(draftBtn); fireEvent.click(await screen.findByRole('menuitem', { name: 'DeepSeek / Chat' }))
    expect(draftBtn.disabled).toBe(true); expect(runBtn.disabled).toBe(false)
    fireEvent.click(runBtn); fireEvent.click(await screen.findByRole('menuitem', { name: 'DeepSeek / Reasoner' }))
    await act(async () => { draftSave.reject(new Error('quota')); runSave.resolve({ ok: true, value: { revision: 'r2', value: { runModel: { provider: 'deepseek', model: 'reasoner' } } } }); await Promise.resolve() })
    await waitFor(() => expect(!draftBtn.disabled && !runBtn.disabled).toBe(true))
    expect(draftBtn.textContent).toContain(translateEn('skills.modelAuto')); expect(runBtn.textContent).toContain('DeepSeek / Reasoner'); sk.unmount()

    vi.useFakeTimers()
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText: vi.fn(async () => {}) } } }))
    const cli: VersionComponentStatus = { id: 'mnemon', name: 'Mnemon CLI', current: '0.2.8', latest: '0.2.9', installMode: 'npm', outdated: true, updateSupported: true, updateHint: 'npm' }
    const vd = render(<I18nContext.Provider value={translateEn}><VersionDialog client={{ versions: vi.fn(async () => ({ checkedAt: '2026-09-06T08:00:00Z', components: [cli] })), updateVersion: vi.fn() } as unknown as MnemonClient} writeEnabled onClose={vi.fn()} onRefreshStatus={vi.fn()} /></I18nContext.Provider>)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    const copyBtn = screen.getByRole('button', { name: translateEn('versions.copyCommand', { command: 'mnemon update' }) })
    await act(async () => { fireEvent.click(copyBtn); await Promise.resolve() }); expect(copyBtn.textContent).toBe(translateEn('versions.copied'))
    act(() => { vi.advanceTimersByTime(2_000) }); expect(copyBtn.textContent).toBe(translateEn('versions.copy')); vd.unmount()
  })

  it('guards Sync RepositoryPicker, GitHubConnect, MnemonSyncSection client-switch, AddressConnect, AdvancedSettings & Review drafts', async () => {
    const aliceLoad = deferred<{ repositories: MnemonSyncGitHubRepository[] }>()
    const bobRepos: MnemonSyncGitHubRepository[] = [
      { fullName: 'bob/public-notes', owner: 'bob', name: 'public-notes', url: 'https://github.com/bob/public-notes.git', defaultBranch: 'main', private: false, push: true },
      { fullName: 'bob/private-vault', owner: 'bob', name: 'private-vault', url: 'https://github.com/bob/private-vault.git', defaultBranch: 'main', private: true, push: true },
    ]
    let repoCalls = 0
    const onChoose = vi.fn(async () => {}), onCreate = vi.fn(async () => {})
    const pickerClient = { githubRepositories: vi.fn(() => (++repoCalls === 1 ? aliceLoad.promise : Promise.resolve({ repositories: bobRepos }))) } as unknown as MnemonClient
    const picker = render(<RepositoryPicker client={pickerClient} login="alice" current={undefined} disabled={false} creating={false} t={translateEn} onChoose={onChoose} onCreate={onCreate} onSignInAgain={vi.fn()} />)
    const search = screen.getByRole('searchbox', { name: translateEn('config.syncRepositorySearch') }) as HTMLInputElement
    fireEvent.change(search, { target: { value: 'alice-filter' } })
    picker.rerender(<RepositoryPicker client={pickerClient} login="bob" current={undefined} disabled={false} creating={false} t={translateEn} onChoose={onChoose} onCreate={onCreate} onSignInAgain={vi.fn()} />)
    expect(search.value).toBe(''); expect(await screen.findByText('bob/private-vault')).toBeTruthy()
    await act(async () => { aliceLoad.resolve({ repositories: [{ fullName: 'alice/stale', owner: 'alice', name: 'stale', url: 'https://github.com/alice/stale.git', defaultBranch: 'main', private: true, push: true }] }); await Promise.resolve() })
    expect(screen.queryByText('alice/stale')).toBeNull()

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const opt1 = screen.getByRole('button', { name: /bob\/public-notes/ }), opt2 = screen.getByRole('button', { name: /bob\/private-vault/ })
    expect(document.activeElement).toBe(opt1)
    const list = screen.getByRole('list', { name: translateEn('config.syncRepositoryLabel') })
    fireEvent.keyDown(list, { key: 'ArrowDown' }); expect(document.activeElement).toBe(opt2)
    fireEvent.keyDown(list, { key: 'ArrowUp' }); expect(document.activeElement).toBe(opt1)
    fireEvent.keyDown(list, { key: 'ArrowUp' }); expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: 'vault' } }); fireEvent.keyDown(search, { key: 'Enter' }); expect(onCreate).not.toHaveBeenCalled()
    fireEvent.change(search, { target: { value: 'private-vault' } }); fireEvent.keyDown(search, { key: 'Enter' }); expect(onChoose).toHaveBeenCalledWith(bobRepos[1])
    fireEvent.keyDown(search, { key: 'Escape' }); expect(search.value).toBe('')
    fireEvent.change(search, { target: { value: 'fresh-backup' } }); fireEvent.keyDown(search, { key: 'Enter' }); expect(onCreate).toHaveBeenCalledWith('fresh-backup'); picker.unmount()

    const ghStart = vi.fn()
    const gh = render(<GitHubConnect client={{ githubRepositories: vi.fn(async () => { throw Object.assign(new Error('expired'), { reason: 'github-unauthorized' }) }), githubSignOut: vi.fn(async () => { throw new Error('keychain locked') }), githubStart: ghStart } as unknown as MnemonClient} status={SYNC_BASE_STATUS} github={{ available: true, signedIn: true, writable: true, login: 'alice' }} disabled={false} cancellable={false} t={translateEn} onGitHub={vi.fn()} onReadGitHub={vi.fn(async () => {})} onRefresh={vi.fn(async () => {})} onCancel={vi.fn()} onConnected={vi.fn(async () => {})} />)
    fireEvent.click(await screen.findByRole('button', { name: translateEn('config.syncGitHubSignInAgain') }))
    expect(await screen.findByText('keychain locked')).toBeTruthy(); expect(ghStart).not.toHaveBeenCalled(); gh.unmount()

    const pushA = deferred<{ committed: boolean; pushed: boolean; commit: string }>()
    const { repoUrl: _drop, ...unconnectedCfg } = SYNC_BASE_STATUS.config
    const configureA = vi.fn(async () => ({ ...SYNC_BASE_STATUS.config, credentialSource: 'token' as const, hasToken: true }))
    const clientA = { syncStatus: vi.fn(async () => SYNC_BASE_STATUS), githubStatus: vi.fn(async () => ({ available: false, signedIn: false, writable: false })), pushSync: vi.fn(() => pushA.promise), configureSync: configureA } as unknown as MnemonClient
    const clientB = { syncStatus: vi.fn(async () => ({ ...SYNC_BASE_STATUS, configured: false, config: unconnectedCfg })), githubStatus: vi.fn(async () => ({ available: false, signedIn: false, writable: false })), configureSync: vi.fn(async () => unconnectedCfg) } as unknown as MnemonClient
    const parentKey = vi.fn()
    const syncView = render(<div onKeyDown={parentKey}><MnemonSyncSection client={clientA} disabled={false} enabled onEnabled={vi.fn()} t={translateEn} /></div>)
    fireEvent.click(await screen.findByRole('button', { name: translateEn('config.syncChange') }))
    const tokIn = screen.getByLabelText(translateEn('config.syncToken'))
    fireEvent.change(tokIn, { target: { value: 'ghp_123' } }); fireEvent.keyDown(tokIn, { key: 'Enter' })
    await waitFor(() => expect(configureA).toHaveBeenCalledWith({ repoUrl: 'https://github.com/alice/mnemon-vault.git', token: 'ghp_123' }))
    fireEvent.click(await screen.findByRole('button', { name: translateEn('config.syncDisconnect') })); expect(screen.getByText(translateEn('config.syncDisconnectTitle'))).toBeTruthy()
    syncView.rerender(<div onKeyDown={parentKey}><MnemonSyncSection client={clientA} disabled={false} enabled={false} onEnabled={vi.fn()} t={translateEn} /></div>)
    expect(screen.queryByText(translateEn('config.syncDisconnectTitle'))).toBeNull()

    syncView.rerender(<div onKeyDown={parentKey}><MnemonSyncSection client={clientA} disabled={false} enabled onEnabled={vi.fn()} t={translateEn} /></div>)
    fireEvent.click(await screen.findByRole('button', { name: translateEn('config.syncDisconnect') }))
    syncView.rerender(<div onKeyDown={parentKey}><MnemonSyncSection client={clientB} disabled={false} enabled onEnabled={vi.fn()} t={translateEn} /></div>)
    expect(screen.queryByText(translateEn('config.syncDisconnectTitle'))).toBeNull(); expect(screen.queryByText('alice/mnemon-vault')).toBeNull()
    const urlInput = (await screen.findByLabelText(translateEn('config.syncRepoUrl'))) as HTMLInputElement
    fireEvent.change(urlInput, { target: { value: 'https://git.example.test/v.git' } })
    fireEvent.keyDown(urlInput, { key: 'Escape', isComposing: false, keyCode: 229 }); expect(urlInput.value).toBe('https://git.example.test/v.git')
    parentKey.mockClear()
    fireEvent.keyDown(urlInput, { key: 'Escape' }); expect(urlInput.value).toBe(''); expect(parentKey).not.toHaveBeenCalled()
    fireEvent.keyDown(urlInput, { key: 'Escape' }); expect(parentKey).toHaveBeenCalledTimes(1)
    syncView.rerender(<div onKeyDown={parentKey}><MnemonSyncSection disabled={false} enabled onEnabled={vi.fn()} t={translateEn} /></div>)
    expect(screen.getByText(translateEn('config.syncUnavailable'))).toBeTruthy()
    await act(async () => { pushA.resolve({ committed: true, pushed: true, commit: '12345678' }); await Promise.resolve() }); syncView.unmount()

    const delayedStatus = deferred<MnemonSyncStatus>()
    const raceClient = { syncStatus: vi.fn(() => delayedStatus.promise), githubStatus: vi.fn(async () => ({ available: false, signedIn: false, writable: false })), configureSync: vi.fn(async () => unconnectedCfg) } as unknown as MnemonClient
    const raceBox = document.createElement('div'); document.body.append(raceBox)
    const raceView = render(<MnemonSyncSection client={raceClient} disabled={false} enabled onEnabled={vi.fn()} t={translateEn} />, { container: raceBox })
    const observedInput = new Promise<HTMLInputElement>(resolve => {
      const obs = new MutationObserver(() => {
        const el = raceBox.querySelector<HTMLInputElement>(`input[aria-label="${translateEn('config.syncRepoUrl')}"]`)
        if (el !== null) { obs.disconnect(); resolve(el) }
      })
      obs.observe(raceBox, { childList: true, subtree: true })
    })
    setTimeout(() => delayedStatus.resolve({ ...SYNC_BASE_STATUS, configured: false, config: unconnectedCfg }), 5)
    const fastInput = await observedInput
    fireEvent.change(fastInput, { target: { value: 'github.com/owner/repo' } })
    expect(fastInput.value).toBe('github.com/owner/repo')
    expect(screen.getByText(translateEn('config.syncRepoUrlInvalid'))).toBeTruthy()
    raceView.unmount(); raceBox.remove()

    const adv = render(<AdvancedSettings client={{ configureSync: vi.fn(async () => SYNC_BASE_STATUS.config) } as unknown as MnemonClient} status={SYNC_BASE_STATUS} disabled={false} t={translateEn} onSaved={vi.fn(async () => {})} />)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(translateEn('config.syncAdvanced')) }))
    const branchIn = screen.getByLabelText(translateEn('config.syncBranch')) as HTMLInputElement
    fireEvent.change(branchIn, { target: { value: 'draft' } }); fireEvent.keyDown(branchIn, { key: 'Escape' }); expect(branchIn.value).toBe('mnemon-sync')
    fireEvent.change(branchIn, { target: { value: 'v2' } }); fireEvent.keyDown(branchIn, { key: 'Enter' })
    expect(await screen.findByText(translateEn('config.syncAdvancedSaved'))).toBeTruthy()
    fireEvent.change(branchIn, { target: { value: 'v3' } }); expect(screen.queryByText(translateEn('config.syncAdvancedSaved'))).toBeNull(); adv.unmount()

    const opWait = deferred<void>(), reviewOpinion = vi.fn(() => opWait.promise)
    const ledger: MnemonReviewLedgerView = { path: '/ledger.json', pending: 2, entries: [makeReviewEntry('rev-1', 'First'), makeReviewEntry('rev-2', 'Second')] }
    const rev = render(<MnemonReviewSection client={{ reviewLedger: vi.fn(async () => ledger), reviewOpinion } as unknown as MnemonClient} disabled={false} t={translateEn} />)
    fireEvent.click((await screen.findAllByRole('button', { name: translateEn('review.expand') }))[0]!)
    fireEvent.change(screen.getByPlaceholderText(translateEn('review.opinionPlaceholder')), { target: { value: 'Draft 1' } })
    const secondCard = screen.getByText('Second').closest('div[data-status]') as HTMLElement
    fireEvent.click(within(secondCard).getByRole('button', { name: translateEn('review.expand') }))
    const secondInput = within(secondCard).getByPlaceholderText(translateEn('review.opinionPlaceholder')) as HTMLInputElement
    expect(secondInput.value).toBe('')
    fireEvent.change(secondInput, { target: { value: 'Approve 2' } }); fireEvent.keyDown(secondInput, { key: 'Enter' }); fireEvent.keyDown(secondInput, { key: 'Enter' })
    expect(reviewOpinion).toHaveBeenCalledTimes(1); expect(reviewOpinion).toHaveBeenCalledWith('rev-2', 'Approve 2')
    await act(async () => { opWait.resolve(); await Promise.resolve() }); rev.unmount()
  })

  it('handles SaveAction background badges, TurnTail Escape/turn-switch, SkillTurnTail LRU eviction, scroll tooltips & IME keyCode 229', async () => {
    const superviseWait = deferred<{ ok: true; value: { action: string; summary: string } }>(), turn2Load = deferred<{ ok: true; value: { cursor: number; activities: unknown[] } }>()
    let turnFetch = 0
    const call = vi.fn(async (_ch: string, ep: string) => {
      if (ep === 'status') return { ok: true as const, value: SAVE_READY_STATUS }
      if (ep === 'assistant-message') return { ok: true as const, value: { messageId: 'msg-1', text: 'Remember workspace rules' } }
      if (ep === 'supervise') return superviseWait.promise
      if (ep === 'turn-activities') return ++turnFetch === 1 ? { ok: true as const, value: { cursor: 1, activities: [{ turn: 1, count: 1, names: ['mnemon_runtime_memory'], recalls: 1, writes: 0, documentSearches: 0, inspections: 0, failures: 0, retrieved: [{ callId: 'c1', toolName: 'mnemon_runtime_memory', sourceTypeId: 'runtime', operationId: 'read', items: [{ id: 'i1', title: 'Turn 1 item' }] }] }] } } : turn2Load.promise
      return { ok: true as const, value: {} }
    })
    const conn = { rpc: { call }, isLoopback: true } as unknown as ClientConnectionHandle
    const scrollBox = document.createElement('div'); document.body.append(scrollBox)
    const chat = render(<div>
      <MnemonSaveAction messageId="msg-1" sessionId="s-1" connection={conn} settingsScope={settingsScope<Config>(readySnapshot({}))} localeRuntime={localeRuntime} t={translateEn} />
      <MnemonTurnTail turn={{ turn: 1, status: 'closed' }} seq={1} openFile={vi.fn()} sessionId="s-1" connection={conn} localeRuntime={localeRuntime} t={translateEn} />
    </div>, { container: scrollBox })

    const saveTrigger = screen.getByRole('button', { name: translateEn('saveAction.button') })
    hoverTooltip(saveTrigger); expect(screen.getByRole('tooltip').getAttribute('data-portal')).toBe('true')
    fireEvent.scroll(scrollBox); expect(screen.queryByRole('tooltip')).toBeNull(); unhoverTooltip(saveTrigger)

    fireEvent.click(saveTrigger)
    const textarea = await screen.findByLabelText(translateEn('saveAction.candidate'))
    await waitFor(() => expect((screen.getByRole('button', { name: translateEn('saveAction.submit') }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 229 }); expect(call.mock.calls.some(([, ep]) => ep === 'supervise')).toBe(false)
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(call).toHaveBeenCalledWith(expect.any(String), 'supervise', expect.any(Object)))
    fireEvent.click(screen.getAllByRole('button', { name: translateEn('saveAction.close') }).at(-1)!); expect(saveTrigger.getAttribute('data-status')).toBe('pending')
    await act(async () => { superviseWait.resolve({ ok: true, value: { action: 'stored', summary: 'Saved to workspace' } }); await Promise.resolve() })
    await waitFor(() => expect(saveTrigger.getAttribute('data-status')).toBe('done'))
    fireEvent.click(saveTrigger); expect(saveTrigger.getAttribute('data-status')).toBeNull(); expect(await screen.findByText('Saved to workspace')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: translateEn('saveAction.close') }).at(-1)!)

    const bar = await screen.findByRole('button', { name: new RegExp(translateEn('turnTail.label')) })
    fireEvent.click(bar)
    const toolChip = await screen.findByRole('button', { name: /^Open the Memory page for/u })
    hoverTooltip(toolChip); expect(screen.getByRole('tooltip').textContent).toBe('mnemon_runtime_memory')
    fireEvent.scroll(scrollBox); expect(screen.queryByRole('tooltip')).toBeNull(); unhoverTooltip(toolChip)
    const itemBtn = screen.getByRole('button', { name: 'Turn 1 item' })
    fireEvent.keyDown(itemBtn, { key: 'Escape', isComposing: false, keyCode: 229 }); expect(bar.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(itemBtn, { key: 'Escape' }); expect(bar.getAttribute('aria-expanded')).toBe('false'); expect(document.activeElement).toBe(bar)
    fireEvent.click(bar); expect(await screen.findByRole('button', { name: 'Turn 1 item' })).toBeTruthy()
    chat.rerender(<div><MnemonTurnTail turn={{ turn: 2, status: 'closed' }} seq={2} openFile={vi.fn()} sessionId="s-1" connection={conn} localeRuntime={localeRuntime} t={translateEn} /></div>)
    expect(screen.queryByRole('button', { name: 'Turn 1 item' })).toBeNull()
    await act(async () => { turn2Load.resolve({ ok: true, value: { cursor: 2, activities: [] } }); await Promise.resolve() })
    chat.unmount(); scrollBox.remove()

    vi.useFakeTimers()
    const evict0 = deferred<{ ok: true; value: { available: boolean; turns: unknown[]; reviews: unknown[] } }>()
    const skillCall = vi.fn(async (_c: string, _e: string, p: { sessionId?: string }) => p.sessionId === 'evict-0' ? evict0.promise : ({ ok: true as const, value: { available: true, turns: [{ turn: 1, skills: [{ name: 'git-commit', by: 'agent' }] }], reviews: [] } }))
    const skillConn = { rpc: { call: skillCall }, isLoopback: true } as unknown as ClientConnectionHandle
    const v0 = render(<SkillTurnTail turn={{ turn: 1, status: 'closed' }} seq={1} sessionId="evict-0" connection={skillConn} localeRuntime={localeRuntime} t={translateEn} />)
    await act(async () => { vi.advanceTimersByTime(20); await Promise.resolve() })
    const others = Array.from({ length: 33 }, (_, i) => render(<SkillTurnTail turn={{ turn: 1, status: 'closed' }} seq={1} sessionId={`evict-${i + 1}`} connection={skillConn} localeRuntime={localeRuntime} t={translateEn} />))
    await act(async () => { vi.advanceTimersByTime(20); evict0.resolve({ ok: true, value: { available: true, turns: [], reviews: [{ turn: 1, state: 'reviewing', suggestions: [] }] } }); await Promise.resolve() })
    await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve() })
    expect(skillCall.mock.calls.filter(([, , p]) => (p as { sessionId?: string }).sessionId === 'evict-0')).toHaveLength(1)
    v0.unmount(); for (const v of others) v.unmount()
    vi.useRealTimers()

    const imeKey = (el: Element, key: 'Escape' | 'Enter') => fireEvent.keyDown(el, { key, isComposing: false, keyCode: 229 })
    const seat = new MnemonSettingsTabSeat(); seat.choose('storage')
    const stMut = vi.fn(async () => {}), optMut = vi.fn(async () => true), repoChoose = vi.fn(async () => {}), syncCfg = vi.fn(async () => SYNC_BASE_STATUS.config), revOp = vi.fn(async () => {}), recFn = vi.fn(async () => ({ action: 'none' as const, operations: 0 }))
    const skCall = vi.fn(async (_c: string, ep: string, p: Record<string, unknown> = {}) => {
      if (ep === 'task-agent-models') return { ok: true as const, value: { groups: [], failures: [] } }
      if (ep === 'source-management-catalog') return { ok: true as const, value: { sources: [{ sourceInstanceKey: 'skills/default', sourceTypeId: 'skills', revision: 'r1' }] } }
      if (ep === 'source-management-read') return { ok: true as const, value: { revision: 'r1', value: p.operation === 'market' ? { registries: [] } : { draftModel: null, runModel: null } } }
      return { ok: true as const, value: {} }
    })
    const imeView = render(<div>
      <MnemonSettingsCard scope={liveSettingsScope<Config>(readySnapshot({ storageScope: 'custom', dataDir: '/base' }), stMut)} settingsTab={seat} language="en" t={translateEn} />
      <ComponentOptions entry={makeOptionEntry('ime-ext', { prefix: 'init' }, [{ key: 'prefix', label: { en: 'IME Prefix', 'zh-CN': 'IME Prefix' }, input: 'text', defaultValue: 'init' }])} name="IME" dashboard={{ sources: [], entries: [] }} language="en" t={translateEn} disabled={false} pending={false} onApply={optMut} />
      <SkillsSettings scope={liveSettingsScope<SkillsConfig>(readySnapshot({}))} page={{ component: { packageName: 'dsh-mnemon-source-skills', label: 'Skills', enabled: true }, writable: true, language: 'en', section: 'market' }} connection={{ rpc: { call: skCall }, isLoopback: true } as unknown as ClientConnectionHandle} t={translateEn} />
      <RepositoryPicker client={{ githubRepositories: vi.fn(async () => ({ repositories: [{ fullName: 'alice/notes', owner: 'alice', name: 'notes', url: 'https://github.com/alice/notes.git', defaultBranch: 'main', private: true, push: true }] })) } as unknown as MnemonClient} login="alice" current={undefined} disabled={false} creating={false} t={translateEn} onChoose={repoChoose} onCreate={vi.fn(async () => {})} onSignInAgain={vi.fn()} />
      <AdvancedSettings client={{ configureSync: syncCfg } as unknown as MnemonClient} status={SYNC_BASE_STATUS} disabled={false} t={translateEn} onSaved={vi.fn(async () => {})} />
      <MnemonReviewSection client={{ reviewLedger: vi.fn(async () => ({ path: '/l', pending: 1, entries: [makeReviewEntry('r-ime', 'IME Rev')] })), reviewOpinion: revOp, reconcile: recFn } as unknown as MnemonClient} disabled={false} t={translateEn} />
      <MnemonPackSection client={{ inspectPack: vi.fn(async () => ({ fileName: 'backup.zip', archiveBytes: 256, manifest: { format: 'dsh-mnemon-pack', version: 1, exportedAt: '2026-09-01T00:00:00Z', components: ['runtime'], summary: [{ component: 'runtime', items: 2 }] } })) } as unknown as MnemonClient} target={{ scope: 'global', root: '/data' }} t={translateEn} />
    </div>)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(translateEn('config.syncAdvanced')) }))
    fireEvent.click(await screen.findByRole('button', { name: translateEn('review.expand') }))
    const repoOpt = await screen.findByRole('button', { name: /alice\/notes/ })
    const mktIn = (await screen.findByPlaceholderText(translateEn('skills.marketAddPlaceholder'))) as HTMLInputElement

    for (const [el, draft] of [
      [screen.getByLabelText(translateEn('config.dataDirectory'), { selector: 'input#mnemon-data-directory' }), '/ime-dir'],
      [screen.getByLabelText('IME Prefix'), 'ime-prefix'],
      [mktIn, 'https://skills.example/ime.json'],
      [screen.getByRole('searchbox', { name: translateEn('config.syncRepositorySearch') }), 'notes'],
      [screen.getByLabelText(translateEn('config.syncBranch')), 'ime-branch'],
      [screen.getByPlaceholderText(translateEn('review.opinionPlaceholder')), 'ime-opinion'],
      [screen.getByLabelText(translateEn('review.guidanceLabel')), 'ime-guidance'],
    ] as Array<[HTMLInputElement, string]>) {
      fireEvent.change(el, { target: { value: draft } })
      imeKey(el, 'Escape'); expect(el.value).toBe(draft); imeKey(el, 'Enter')
    }
    expect(stMut).not.toHaveBeenCalled(); expect(optMut).not.toHaveBeenCalled(); expect(repoChoose).not.toHaveBeenCalled()
    expect(syncCfg).not.toHaveBeenCalled(); expect(revOp).not.toHaveBeenCalled(); expect(recFn).not.toHaveBeenCalled()
    expect(skCall.mock.calls.some(([, ep]) => ep === 'source-management-mutate')).toBe(false)

    repoOpt.focus()
    imeKey(screen.getByRole('list', { name: translateEn('config.syncRepositoryLabel') }), 'Escape')
    expect(document.activeElement).toBe(repoOpt)

    const zip = new File([new Uint8Array([80, 75, 5, 6, ...new Array(18).fill(0)])], 'backup.zip', { type: 'application/zip' })
    fireEvent.change(screen.getAllByLabelText(translateEn('config.packChooseZip')).at(-1)!, { target: { files: [zip] } })
    const importBar = (await screen.findByText('backup.zip')).closest('[role="status"]')!
    imeKey(importBar, 'Escape'); expect(screen.getByText('backup.zip')).toBeTruthy()
    fireEvent.keyDown(importBar, { key: 'Escape' }); expect(screen.queryByText('backup.zip')).toBeNull()
    imeView.unmount()
  })

  it('preserves every existing CSS class selector in MnemonSidebarView.module.css', () => {
    const cssSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/client/MnemonSidebarView.module.css'), 'utf8')
    for (const cls of 'shell masthead brand headerActions statusCluster workspacePicker workspaceMismatch topNavigation nav modalBackdrop modal modalWide canvas memoryWorkspace memoryNavigation memoryTabs memoryWriteButton pageHeader itemActionButton itemEditAction itemDangerAction'.split(' ')) {
      expect(cssSource).toMatch(new RegExp(`\\.${cls}\\b`))
    }
  })
})
