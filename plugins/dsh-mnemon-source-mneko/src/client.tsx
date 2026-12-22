import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import {
  installMemorySourceUI,
  MemorySourcePageFrame,
  PageHeader,
  type MemorySourcePageProps,
  type MemorySourceUIContext,
} from 'dsh-mnemon/client'

export const DEFAULT_MNEKO_RELEASE_URL = 'https://github.com/mnemon-dev/mneko-release/releases' as const
export const DEFAULT_MNEKO_RUNTIME_VERSION = 'v1.0.0' as const

export interface MnekoTopic {
  id: string
  seq?: number
  title: string
  summary?: string
  domain?: string
  updatedAt?: string
  threads: number
}

export interface MnekoTopicsIndex {
  online: boolean
  topics: MnekoTopic[]
  total?: number
}

export interface MnekoBridgeStatus {
  online: boolean
  effectiveEnabled?: boolean
  startupFailed?: boolean
  appInstalled?: boolean
  appVersion?: string
  appPath?: string
  platform?: string
  arch?: string
  version?: string
  embedUrl?: string
  runtimeFile?: string
  canAutoStart?: boolean
  canInstallRuntime?: boolean
  installingRuntime?: boolean
  releaseUrl?: string
  runtimeVersion?: string
  managed?: boolean
  error?: string
}

export interface MnekoDesktopUpdateInfo {
  appInstalled: boolean
  appPath?: string
  currentVersion?: string
  latestVersion: string
  latestTag: string
  updateAvailable: boolean
  canAutoInstall: boolean
  assetName?: string
  downloadUrl?: string
  releaseUrl: string
  platform: string
  arch: string
}

type PluginEntry = { entryId: string; moduleName: string; enabled: boolean; readOnlyReason?: string }
type PluginResult<T> = { ok: true; value: T } | { ok: false }
type RpcReply<T = unknown> = { ok: boolean; value?: T; error?: { code?: string; message?: string } }

export interface MnekoSourceClientContext extends MemorySourceUIContext {
  remote?: {
    pluginManager?: {
      listPlugins(): Promise<PluginResult<PluginEntry[]>>
      setPluginEnabled(entryId: string, enabled: boolean): Promise<PluginResult<{ application: string }>>
    }
  }
  workspaces: {
    list: {
      subscribe(listener: () => void): () => void
      getSnapshot(): { items: readonly { workspaceId: unknown; path: string }[] }
    }
  }
  conversation?: {
    input?: {
      requestDraftInitialization?(binding: object, opts: { prompt: string; whenDraftExists: 'append' }): string
      for?(ctx: unknown): { state: { getSnapshot(): { draft: string } }; focus?(): void } | undefined
    }
  }
  sessions?: { binding?(id: string): { ctx: unknown } | undefined }
  connection: { rpc: { call(channel: string, method: string, input: object, signal?: AbortSignal): Promise<RpcReply> } }
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect?(setup: () => () => void): void
}

const CORDIS_ISOLATE = Symbol.for('cordis.isolate')
const WATCHED_OPTIONAL_SERVICES = new Set(['remote', 'remote.pluginManager', 'conversation', 'sessions'])

type PluginManagerLike = NonNullable<NonNullable<MnekoSourceClientContext['remote']>['pluginManager']>

interface ServiceSignalStore {
  getSnapshot(): number
  subscribe(listener: () => void): () => void
}

const NOOP_SERVICE_SIGNAL: ServiceSignalStore = {
  getSnapshot: () => 0,
  subscribe: () => () => {},
}

function getOptionalService<T>(host: MnekoSourceClientContext, name: string): T | undefined {
  if (typeof host.get === 'function') {
    const value = host.get(name) as T | undefined
    if (value !== undefined) return value
    if (CORDIS_ISOLATE in (host as object)) {
      return Object.prototype.hasOwnProperty.call(host, name)
        ? ((host as unknown as Record<string, unknown>)[name] as T | undefined)
        : undefined
    }
  }
  return (host as unknown as Record<string, unknown>)[name] as T | undefined
}

function resolvePluginManager(host: MnekoSourceClientContext): PluginManagerLike | undefined {
  if (typeof host.get === 'function') {
    const direct = host.get('remote.pluginManager') as PluginManagerLike | undefined
    if (direct) return direct
    const reflectProps = (host as unknown as { reflect?: { props?: Record<string, unknown> } }).reflect?.props
    if (reflectProps && 'remote.pluginManager' in reflectProps) return undefined
    const remote = host.get('remote') as { pluginManager?: PluginManagerLike } | undefined
    if (remote) return remote.pluginManager
    if (CORDIS_ISOLATE in (host as object)) {
      return Object.prototype.hasOwnProperty.call(host, 'remote')
        ? (host as unknown as { remote?: { pluginManager?: PluginManagerLike } }).remote?.pluginManager
        : undefined
    }
  }
  return host.remote?.pluginManager
}

function safeReleaseUrl(candidate?: string): string {
  const trimmed = candidate?.trim()
  if (!trimmed) return DEFAULT_MNEKO_RELEASE_URL
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : DEFAULT_MNEKO_RELEASE_URL
  } catch {
    return DEFAULT_MNEKO_RELEASE_URL
  }
}

function formatVersionBadge(raw?: string): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`
}

function currentTheme(): 'dark' | 'light' {
  return typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
}

function isStatusShape(value: unknown): value is MnekoBridgeStatus {
  return typeof value === 'object' && value !== null && typeof (value as { online?: unknown }).online === 'boolean'
}

function isUpdateInfoShape(value: unknown): value is MnekoDesktopUpdateInfo {
  return typeof value === 'object' && value !== null
    && typeof (value as { latestVersion?: unknown }).latestVersion === 'string'
    && typeof (value as { updateAvailable?: unknown }).updateAvailable === 'boolean'
}

function isTopicsIndexShape(value: unknown): value is MnekoTopicsIndex {
  return typeof value === 'object' && value !== null
    && typeof (value as { online?: unknown }).online === 'boolean'
    && Array.isArray((value as { topics?: unknown }).topics)
}

function isFailClosedStatus(status: MnekoBridgeStatus | undefined): boolean {
  if (!status || status.online) return false
  return status.startupFailed === true || status.effectiveEnabled === false || status.appInstalled === false
}

const css = `
.mn-mneko { display:flex; flex-direction:column; gap:16px; min-width:0; color:var(--mn-text); container-type:inline-size; }
.mn-mneko .mm-bar,.mn-mneko .mm-line,.mn-mneko .mm-actions,.mn-mneko .mm-title-row { display:flex; align-items:center; gap:10px; min-width:0; flex-wrap:wrap; }
.mn-mneko .mm-card-panel { display:flex; flex-direction:column; gap:10px; padding:14px 16px; border:1px solid var(--mn-line); border-radius:12px; background:var(--mn-layer-1, var(--mn-bg)); }
.mn-mneko .mm-setting { display:flex; justify-content:space-between; align-items:center; gap:16px; padding:14px 16px; border:1px solid var(--mn-line); border-radius:12px; background:var(--mn-layer-1, var(--mn-bg)); flex-wrap:wrap; }
.mn-mneko .mm-setting strong,.mn-mneko .mm-card-panel strong { font-size:13.5px; font-weight:600; line-height:1.45; }
.mn-mneko .mm-setting p,.mn-mneko .mm-card-panel p { margin:3px 0 0; line-height:1.6; max-width:66ch; }
.mn-mneko .mm-badge { display:inline-flex; align-items:center; padding:1px 7px; border-radius:999px; font-size:11.5px; font-weight:500; font-family:var(--mn-code); color:var(--mn-accent); background:color-mix(in srgb,var(--mn-accent) 11%,transparent); }
.mn-mneko button.mm-switch { width:36px; height:20px; flex:0 0 auto; border-radius:20px; background:color-mix(in srgb,var(--mn-muted) 45%,var(--mn-fill)); padding:3px; transition:background 140ms ease; }
.mn-mneko button.mm-switch::before { content:""; display:block; width:14px; height:14px; background:white; border-radius:50%; transition:transform 140ms ease; }
.mn-mneko button.mm-switch[aria-checked=true] { background:var(--mn-accent); }
.mn-mneko button.mm-switch[aria-checked=true]::before { transform:translateX(16px); }
.mn-mneko button.mm-switch:disabled { opacity:.55; cursor:default; }
.mn-mneko .mm-small { font-size:12px; font-weight:400; color:var(--mn-muted); font-variant-numeric:tabular-nums; }
.mn-mneko .mm-alert { font-size:12px; line-height:1.55; padding:8px 12px; border-radius:8px; color:var(--mn-danger, #c93b3b); background:color-mix(in srgb,var(--mn-danger, #c93b3b) 9%,transparent); }
.mn-mneko .mm-end { margin-inline-start:auto; }
.mn-mneko button { font-family:inherit; border:0; cursor:pointer; text-align:start; color:inherit; background:none; padding:0; }
.mn-mneko :is(button,input,a):focus-visible { outline:2px solid var(--mn-accent); outline-offset:2px; }
.mn-mneko .mm-btn-primary { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:32px; padding:0 14px; border-radius:8px; font-size:12.5px; font-weight:500; color:#fff; background:var(--mn-accent); transition:opacity 120ms ease; }
.mn-mneko .mm-btn-primary:hover:not(:disabled) { opacity:.92; }
.mn-mneko .mm-btn-primary:disabled { opacity:.6; cursor:default; }
.mn-mneko .mm-btn-secondary,.mn-mneko a.mm-ext-link { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:32px; padding:0 12px; border-radius:8px; font-size:12.5px; font-weight:500; color:var(--mn-text); background:var(--mn-fill); border:1px solid var(--mn-line); text-decoration:none; transition:background 120ms ease; }
.mn-mneko .mm-btn-secondary:hover:not(:disabled),.mn-mneko a.mm-ext-link:hover { background:var(--mn-hover); }
.mn-mneko .mm-btn-secondary:disabled { opacity:.55; cursor:default; }
.mn-mneko .mm-search { display:flex; align-items:center; gap:8px; min-width:120px; flex:1; border-radius:9px; background:var(--mn-input, var(--mn-fill)); border:1px solid var(--mn-line); padding:0 12px; color:var(--mn-muted); }
.mn-mneko input[type=search] { flex:1; font:inherit; font-size:13px; min-width:0; height:34px; margin:0; padding:0; border:0; color:var(--mn-text); background:transparent; outline:none; }
.mn-mneko .mm-search:focus-within { border-color:var(--mn-accent); box-shadow:0 0 0 1px var(--mn-accent); }
.mn-mneko button.mm-link { display:inline-flex; align-items:center; gap:6px; color:var(--mn-accent); font-size:12.5px; font-weight:500; padding:5px 8px; border-radius:7px; }
.mn-mneko button.mm-link:hover { background:var(--mn-hover); }
.mn-mneko .mm-group { display:flex; align-items:center; gap:3px; background:var(--mn-fill); border:1px solid var(--mn-line); padding:3px; border-radius:9px; }
.mn-mneko .mm-group button { font-size:12px; padding:5px 10px; color:var(--mn-muted); border-radius:7px; }
.mn-mneko .mm-group [aria-pressed=true] { background:var(--mn-bg); box-shadow:0 1px 3px #0001; color:var(--mn-text); font-weight:500; }
.mn-mneko .mm-list { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,284px),1fr)); gap:12px; }
.mn-mneko .mm-card { position:relative; display:flex; min-width:0; border:1px solid var(--mn-line); border-radius:12px; background:var(--mn-bg); transition:background 120ms,border-color 120ms; }
.mn-mneko .mm-card:hover { border-color:color-mix(in srgb,var(--mn-accent) 48%, transparent); background:color-mix(in srgb,var(--mn-accent) 3.5%,var(--mn-bg)); }
.mn-mneko .mm-open { display:flex; flex:1; width:100%; flex-direction:column; gap:6px; min-width:0; padding:14px 16px; border-radius:inherit; }
.mn-mneko .mm-card:has(.mm-quote) .mm-line { padding-inline-end:56px; box-sizing:border-box; }
.mn-mneko .mm-quote { position:absolute; inset-inline-end:10px; bottom:9px; font-size:12px; font-weight:500; border-radius:7px; padding:5px 8px; color:var(--mn-accent); }
.mn-mneko .mm-quote:hover { background:var(--mn-hover); }
.mn-mneko .mm-caption { font-size:13.5px; line-height:1.5; font-weight:600; overflow-wrap:anywhere; }
.mn-mneko .mm-summary { font-size:12.5px; color:var(--mn-muted); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; line-height:1.6; overflow-wrap:anywhere; }
.mn-mneko .mm-line { margin-top:auto; padding-top:6px; width:100%; font-size:11px; color:var(--mn-muted); gap:7px; font-variant-numeric:tabular-nums; }
.mn-mneko .mm-ref { color:var(--mn-accent); font-family:var(--mn-code); }
.mn-mneko .mm-more { font-size:12.5px; align-self:center; color:var(--mn-accent); padding:7px 16px; border-radius:8px; }
.mn-mneko .mm-more:hover { background:var(--mn-hover); }
@container(max-width:460px){.mn-mneko .mm-search{flex-basis:100%}}
`

type PageProps = MemorySourcePageProps & { host: MnekoSourceClientContext; serviceSignal?: ServiceSignalStore }

function dispatchOpenMneko(viewId: string | undefined, onReturnToConversation: (() => void) | undefined): boolean {
  const event = new CustomEvent('dsh-mneko:open', { detail: { viewId }, cancelable: true })
  if (!window.dispatchEvent(event)) {
    onReturnToConversation?.()
    return true
  }
  return false
}

function MnekoPage(props: PageProps): JSX.Element {
  const { host, locale, active, refreshKey, standalone, onReturnToConversation, serviceSignal = NOOP_SERVICE_SIGNAL } = props
  useSyncExternalStore(serviceSignal.subscribe, serviceSignal.getSnapshot, serviceSignal.getSnapshot)
  const zh = locale.startsWith('zh')
  const text = (cn: string, en: string) => zh ? cn : en
  const manager = resolvePluginManager(host)
  const [entry, setEntry] = useState<PluginEntry>()
  const [bridgeStatus, setBridgeStatus] = useState<MnekoBridgeStatus>()
  const [reloadNonce, setReloadNonce] = useState(0)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [bridgeMissing, setBridgeMissing] = useState(false)
  const generation = useRef(0)
  const failure = text('暂时无法更改连接。请在 DSH 插件中检查 Mneko。', 'Check the Mneko entry in DSH Plugins.')

  useEffect(() => {
    if (!manager || active === false) return
    let disposed = false
    const refresh = () => {
      const ticket = ++generation.current
      void manager.listPlugins().then(result => {
        if (disposed || ticket !== generation.current) return
        const matches = result.ok ? result.value.filter(row => row.moduleName === 'dsh-mneko') : []
        setEntry(matches.length === 1 ? matches[0] : undefined)
        setNotice(matches.length === 1 ? '' : failure)
      }).catch(() => {
        if (!disposed && ticket === generation.current) setNotice(failure)
      })
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      disposed = true
      window.removeEventListener('focus', refresh)
    }
  }, [manager, active, refreshKey, failure])

  const bridgeMounted = !manager || Boolean(entry?.enabled)
  const failClosed = isFailClosedStatus(bridgeStatus)
  const switchChecked = Boolean(entry?.enabled && !failClosed)
  const sidebarAvailable = bridgeMounted && !failClosed && bridgeStatus?.online !== false

  const ensureBridgePluginEnabled = useCallback(async (): Promise<boolean> => {
    if (!manager || !entry) return true
    if (entry.enabled) return true
    const result = await manager.setPluginEnabled(entry.entryId, true)
    if (!result.ok) throw new Error('toggle failed')
    if (result.value.application === 'restart-required') {
      setNotice(text('设置已保存，重启 DSH 后生效。', 'Saved. Restart DSH to apply.'))
      return false
    }
    if (result.value.application !== 'applied') throw new Error('toggle not applied')
    ++generation.current
    setEntry({ ...entry, enabled: true })
    return true
  }, [manager, entry, zh])

  const change = async () => {
    if (!entry || !manager || pending) return
    setPending(true)
    setNotice('')
    setBridgeMissing(false)
    ++generation.current
    try {
      if (switchChecked) {
        const result = await manager.setPluginEnabled(entry.entryId, false)
        if (!result.ok) throw new Error('toggle failed')
        if (result.value.application === 'restart-required') {
          setNotice(text('设置已保存，重启 DSH 后生效。', 'Saved. Restart DSH to apply.'))
          return
        }
        if (result.value.application !== 'applied') throw new Error('toggle not applied')
        ++generation.current
        setEntry({ ...entry, enabled: false })
        setBridgeStatus(undefined)
        return
      }

      if (!entry.enabled) {
        const ok = await ensureBridgePluginEnabled()
        if (!ok) return
        setReloadNonce(n => n + 1)
        return
      }

      // Entry is already mounted in fail-closed mode: try starting Mneko Desktop; keep closed if startup fails.
      const res = await host.connection.rpc.call('/mneko-rpc', 'start', { theme: currentTheme() })
      if (res.ok && isStatusShape(res.value) && res.value.online) {
        setBridgeStatus(res.value)
        setReloadNonce(n => n + 1)
      } else {
        const nextStatus = res.ok && isStatusShape(res.value) ? res.value : bridgeStatus
        if (nextStatus) setBridgeStatus(nextStatus)
        setNotice(
          nextStatus?.appInstalled === false
            ? text('未检测到本机 Mneko 桌面端，请先下载并安装桌面端。', 'Mneko Desktop is not installed. Download and install the desktop app first.')
            : (nextStatus?.error || res.error?.message || text('未能启动本机 Mneko 桌面端，已保持关闭。', 'Could not start Mneko Desktop. Kept closed.')),
        )
      }
    } catch {
      setNotice(failure)
    } finally {
      setPending(false)
    }
  }

  const clearBridgeMissing = useCallback(() => setBridgeMissing(false), [])
  const openSidebar = useCallback((viewId?: string) => {
    if (dispatchOpenMneko(viewId, onReturnToConversation)) {
      setBridgeMissing(false)
    } else {
      setBridgeMissing(true)
    }
  }, [onReturnToConversation])

  return (
    <section className="mn-mneko" data-testid="mnemon-mneko">
      <style>{css}</style>
      {standalone !== true && (
        <PageHeader
          title="Mneko"
          description={text(
            '浏览本机对话主题、在右侧栏打开视图，或将主题编号与标题引用到当前对话草稿。',
            'Browse local conversation topics, open Views in the right sidebar, or cite a topic in your conversation draft.',
          )}
          {...(sidebarAvailable ? {
            action: (
              <button type="button" className="mm-link" onClick={() => openSidebar()}>
                {text('在右侧栏打开', 'Open in right sidebar')}
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                  <rect x="1.5" y="2" width="13" height="12" rx="2.2" />
                  <path d="M10 2v12" />
                </svg>
              </button>
            ),
          } : {})}
        />
      )}
      {manager && entry && (
        <div className="mm-setting">
          <div>
            <strong>{text('在 DSH 中使用 Mneko', 'Use Mneko in DSH')}</strong>
            <p className="mm-small">
              {switchChecked
                ? text('关闭后停止接入，保留本机数据和独立应用。', 'Disconnecting keeps your data and standalone app intact.')
                : text('开启后可查看本机主题、引用原文和交办任务，并为新对话提供上下文。', 'Connect local topics, sources and tasks, and provide context for new conversations.')}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            className="mm-switch"
            aria-checked={switchChecked}
            disabled={pending || Boolean(entry.readOnlyReason)}
            aria-label={text('在 DSH 中使用 Mneko', 'Use Mneko in DSH')}
            onClick={() => void change()}
          />
        </div>
      )}
      {manager && (!entry || notice) && (
        <div className="mm-small" role="status">
          {notice || text('正在检查连接…', 'Checking connection…')}
        </div>
      )}
      {bridgeMounted && (
        <TopicsSection
          {...props}
          reloadNonce={reloadNonce}
          bridgeMissing={bridgeMissing}
          onClearBridgeMissing={clearBridgeMissing}
          onOpenSidebar={openSidebar}
          onStatusChange={setBridgeStatus}
          onEnsurePluginEnabled={ensureBridgePluginEnabled}
        />
      )}
    </section>
  )
}

interface LoadedState {
  root?: string
  index: MnekoTopicsIndex
  status?: MnekoBridgeStatus
}

function TopicsSection({
  host,
  active,
  workspaceId,
  sessionId,
  refreshKey,
  reloadNonce,
  locale,
  bridgeMissing,
  onClearBridgeMissing,
  onOpenSidebar,
  onStatusChange,
  onEnsurePluginEnabled,
}: PageProps & {
  reloadNonce: number
  bridgeMissing: boolean
  onClearBridgeMissing: () => void
  onOpenSidebar: (viewId?: string) => void
  onStatusChange: (status: MnekoBridgeStatus | undefined) => void
  onEnsurePluginEnabled: () => Promise<boolean>
}): JSX.Element {
  const workspaces = host.workspaces.list
  const list = useSyncExternalStore(fn => workspaces.subscribe(fn), () => workspaces.getSnapshot())
  const workspace = list.items.find(row => String(row.workspaceId) === workspaceId)
  const rpc = host.connection.rpc
  const zh = locale.startsWith('zh')
  const text = (cn: string, en: string) => zh ? cn : en

  const [all, setAll] = useState(false)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(12)
  const [retry, setRetry] = useState(0)
  const [data, setData] = useState<LoadedState>()
  const [draftError, setDraftError] = useState(false)
  const [starting, setStarting] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<MnekoDesktopUpdateInfo>()
  const [updateChecked, setUpdateChecked] = useState(false)
  const [updateError, setUpdateError] = useState<string>()
  const [modelOffer, setModelOffer] = useState<'hidden' | 'offer' | 'saving' | 'failed'>('hidden')
  const [modelError, setModelError] = useState<string>()

  const root = all || !workspaceId ? undefined : workspace?.path || ''
  const conversation = getOptionalService<NonNullable<MnekoSourceClientContext['conversation']>>(host, 'conversation')
  const sessions = getOptionalService<NonNullable<MnekoSourceClientContext['sessions']>>(host, 'sessions')
  const canQuote = Boolean(sessionId && conversation?.input?.requestDraftInitialization && sessions?.binding)

  useEffect(() => {
    if (active === false || root === '') return
    const ctrl = new AbortController()
    const theme = currentTheme()
    onClearBridgeMissing()
    const topicsCall = rpc.call('/mneko-rpc', 'topics', root ? { workspace: root } : {}, ctrl.signal)
      .then(res => (res.ok && isTopicsIndexShape(res.value) ? res.value : { online: false, topics: [] }))
      .catch((): MnekoTopicsIndex => ({ online: false, topics: [] }))
    const statusCall = rpc.call('/mneko-rpc', 'status', { theme }, ctrl.signal)
      .then(res => (res.ok && isStatusShape(res.value) && !Array.isArray((res.value as { topics?: unknown }).topics) ? res.value : undefined))
      .catch((): undefined => undefined)

    void Promise.all([topicsCall, statusCall]).then(([index, status]) => {
      if (ctrl.signal.aborted) return
      const effectiveOnline = index.online && status?.online !== false
      onStatusChange(status)
      setData({
        ...(root ? { root } : {}),
        index: { ...index, online: effectiveOnline },
        ...(status ? { status } : {}),
      })
    })
    return () => ctrl.abort()
  }, [rpc, root, refreshKey, reloadNonce, active, retry, onClearBridgeMissing, onStatusChange])

  const current = data?.root === root ? data : undefined
  const index = current?.index
  const status = current?.status
  const online = Boolean(index?.online && !bridgeMissing)
  const appInstalled = online || status?.appInstalled === true || (status?.appInstalled === undefined && Boolean(status?.canAutoStart))

  // Automatically probe desktop installer availability when Mneko Desktop is not installed yet.
  useEffect(() => {
    if (active === false || !status || online || appInstalled || updateInfo || checkingUpdate) return
    const ctrl = new AbortController()
    void rpc.call('/mneko-rpc', 'check-app-update', {}, ctrl.signal).then(res => {
      if (!ctrl.signal.aborted && res.ok && isUpdateInfoShape(res.value)) {
        setUpdateInfo(res.value)
      }
    }).catch(() => {})
    return () => ctrl.abort()
  }, [rpc, active, status, online, appInstalled, updateInfo, checkingUpdate])

  useEffect(() => {
    if (active === false || !online) {
      setModelOffer(prev => (prev === 'saving' ? prev : 'hidden'))
      return
    }
    const ctrl = new AbortController()
    void rpc.call('/mneko-rpc', 'model-offer', {}, ctrl.signal).then(res => {
      if (!ctrl.signal.aborted && res.ok && res.value === true) {
        setModelOffer(prev => (prev === 'hidden' ? 'offer' : prev))
      }
    }).catch(() => {})
    return () => ctrl.abort()
  }, [rpc, active, online, retry])

  const checkDesktopUpdate = async () => {
    if (checkingUpdate || installing) return
    setCheckingUpdate(true)
    setUpdateError(undefined)
    try {
      const res = await rpc.call('/mneko-rpc', 'check-app-update', {})
      if (res.ok && isUpdateInfoShape(res.value)) {
        setUpdateInfo(res.value)
        setUpdateChecked(true)
      } else {
        setUpdateError(res.error?.message || text('检查版本失败，请稍后重试。', 'Failed to check for updates.'))
      }
    } catch (err) {
      setUpdateError(err instanceof Error && err.message ? err.message : text('检查版本失败，请稍后重试。', 'Failed to check for updates.'))
    } finally {
      setCheckingUpdate(false)
    }
  }

  const authorizeDeepSeek = async () => {
    if (modelOffer === 'saving') return
    setModelOffer('saving')
    setModelError(undefined)
    try {
      const res = await rpc.call('/mneko-rpc', 'use-deepseek', { confirmed: true })
      if (res.ok && res.value === true) {
        setModelOffer('hidden')
      } else {
        setModelOffer('failed')
        setModelError(
          res.error?.message || text('未能确认配置结果，请在 Mneko 模型设置里核对。', 'Could not confirm model setup. Check Mneko model settings.'),
        )
      }
    } catch (err) {
      setModelOffer('failed')
      setModelError(
        err instanceof Error && err.message
          ? err.message
          : text('未能确认配置结果，请在 Mneko 模型设置里核对。', 'Could not confirm model setup. Check Mneko model settings.'),
      )
    }
  }

  const startLocalRuntime = async () => {
    if (starting || installing) return
    setStarting(true)
    setActionError(undefined)
    try {
      await onEnsurePluginEnabled()
      const res = await rpc.call('/mneko-rpc', 'start', { theme: currentTheme() })
      if (res.ok && isStatusShape(res.value)) {
        const nextStatus = res.value
        onStatusChange(nextStatus)
        if (nextStatus.online) {
          onClearBridgeMissing()
          setRetry(n => n + 1)
        } else {
          setData(prev => prev ? { ...prev, status: nextStatus } : { ...(root ? { root } : {}), index: { online: false, topics: [] }, status: nextStatus })
          setActionError(nextStatus.error || text('未能启动本机 Mneko 桌面端，请确认已安装 Mneko。', 'Could not start local Mneko Desktop.'))
        }
      } else {
        setActionError(res.error?.message || text('启动本机 Mneko 桌面端失败。', 'Failed to start local Mneko Desktop.'))
      }
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : text('启动本机 Mneko 桌面端失败。', 'Failed to start local Mneko Desktop.'))
    } finally {
      setStarting(false)
    }
  }

  const installOrUpdateDesktop = async () => {
    if (installing || starting || status?.installingRuntime) return
    setInstalling(true)
    setActionError(undefined)
    setUpdateError(undefined)
    try {
      await onEnsurePluginEnabled()
      const res = await rpc.call('/mneko-rpc', 'install-app', { confirmed: true, theme: currentTheme() })
      if (res.ok && isStatusShape(res.value)) {
        const nextStatus = res.value
        onStatusChange(nextStatus)
        if (nextStatus.online) {
          setUpdateInfo(prev => prev ? {
            ...prev,
            appInstalled: true,
            currentVersion: nextStatus.appVersion || nextStatus.version || prev.latestVersion,
            updateAvailable: false,
          } : undefined)
          setUpdateChecked(true)
          onClearBridgeMissing()
          setRetry(n => n + 1)
        } else {
          setData(prev => prev ? { ...prev, status: nextStatus } : { ...(root ? { root } : {}), index: { online: false, topics: [] }, status: nextStatus })
          setActionError(nextStatus.error || text('Mneko 桌面端已安装，但未能自动启动，请尝试手动打开应用。', 'Mneko Desktop installed, but did not start automatically.'))
        }
      } else {
        const msg = res.error?.message || text('下载或安装 Mneko 桌面端失败。', 'Failed to download or install Mneko Desktop.')
        setActionError(msg)
        setUpdateError(msg)
      }
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : text('下载或安装 Mneko 桌面端失败。', 'Failed to download or install Mneko Desktop.')
      setActionError(msg)
      setUpdateError(msg)
    } finally {
      setInstalling(false)
    }
  }

  const triggerRetry = () => {
    setActionError(undefined)
    setUpdateError(undefined)
    onClearBridgeMissing()
    setRetry(n => n + 1)
  }

  const quote = (view: MnekoTopic) => {
    if (!sessionId || view.seq === undefined) return
    const ref = 'Mneko #' + view.seq
    const prompt = zh ? '参考 ' + ref + '「' + view.title + '」' : 'Refer to ' + ref + ' “' + view.title + '”'
    const input = conversation?.input
    if (!input || !sessions?.binding) return setDraftError(true)
    try {
      const binding = sessions.binding(sessionId)
      if (!binding) return setDraftError(true)
      const editor = input.for?.(binding.ctx)
      const draft = editor?.state.getSnapshot().draft ?? ''
      if (!draft.includes(prompt) && input.requestDraftInitialization?.(binding, { prompt, whenDraftExists: 'append' }) !== 'applied') {
        return setDraftError(true)
      }
      setDraftError(false)
      onOpenSidebar(view.id)
      requestAnimationFrame(() => editor?.focus?.())
    } catch {
      setDraftError(true)
    }
  }

  const q = query.trim().toLowerCase()
  const rows = index?.topics.filter(row => !q || [row.title, row.summary, row.domain, row.seq === undefined ? '' : '#' + row.seq].some(s => s?.toLowerCase().includes(q))) ?? []
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
  const releaseUrl = safeReleaseUrl(updateInfo?.releaseUrl || status?.releaseUrl)
  const currentVersionBadge = formatVersionBadge(updateInfo?.currentVersion || status?.appVersion || status?.version)
  const latestVersionBadge = formatVersionBadge(updateInfo?.latestVersion || status?.runtimeVersion || DEFAULT_MNEKO_RUNTIME_VERSION)
  const isInstalling = installing || Boolean(status?.installingRuntime)
  const canAutoInstallDesktop = updateInfo ? updateInfo.canAutoInstall : true
  const platformLabel = updateInfo
    ? `${updateInfo.platform}/${updateInfo.arch}`
    : (status?.platform && status?.arch ? `${status.platform}/${status.arch}` : '')

  return (
    <div className="mn-mneko" aria-busy={!index && root !== ''}>
      {appInstalled && (
        <div className="mm-setting" data-testid="mnemon-mneko-version">
          <div>
            <div className="mm-title-row">
              <strong>{text('Mneko 桌面端', 'Mneko Desktop')}</strong>
              {currentVersionBadge && <span className="mm-badge">{currentVersionBadge}</span>}
            </div>
            <p className="mm-small">
              {updateInfo?.updateAvailable
                ? (updateInfo.canAutoInstall
                  ? (zh ? `发现新版本 v${updateInfo.latestVersion}，可一键下载覆盖更新并重启 Mneko 桌面端。` : `New version v${updateInfo.latestVersion} available. Update and restart Mneko Desktop in one click.`)
                  : (zh ? `发现新版本 v${updateInfo.latestVersion}，当前系统（${platformLabel}）请前往发布页下载更新。` : `New version v${updateInfo.latestVersion} available on the releases page for ${platformLabel}.`))
                : updateChecked && updateInfo
                  ? (zh ? `已是最新版本（v${updateInfo.latestVersion}）。` : `Up to date (v${updateInfo.latestVersion}).`)
                  : text('检查本机 Mneko 桌面客户端版本并支持一键更新。', 'Check your local Mneko Desktop version and update in one click.')}
            </p>
            {updateError && <div className="mm-alert" role="alert">{updateError}</div>}
          </div>
          <div className="mm-actions">
            {updateInfo?.updateAvailable && (
              updateInfo.canAutoInstall ? (
                <button
                  type="button"
                  className="mm-btn-primary"
                  disabled={isInstalling}
                  onClick={() => void installOrUpdateDesktop()}
                >
                  {isInstalling
                    ? text('正在更新桌面端…', 'Updating desktop app…')
                    : (zh ? `更新至 v${updateInfo.latestVersion}` : `Update to v${updateInfo.latestVersion}`)}
                </button>
              ) : (
                <a className="mm-ext-link" href={releaseUrl} target="_blank" rel="noopener noreferrer">
                  {zh ? `前往下载 v${updateInfo.latestVersion}` : `Download v${updateInfo.latestVersion}`}
                </a>
              )
            )}
            <button
              type="button"
              className="mm-btn-secondary"
              disabled={checkingUpdate || isInstalling}
              onClick={() => void checkDesktopUpdate()}
            >
              {checkingUpdate ? text('检查中…', 'Checking…') : text('检查更新', 'Check for updates')}
            </button>
          </div>
        </div>
      )}

      {online && modelOffer !== 'hidden' && (
        <div className="mm-card-panel" data-testid="mnemon-mneko-model-offer">
          <div>
            <strong>{text('使用 DSH 的 DeepSeek API Key 整理主题', 'Use DSH’s DeepSeek API Key for Mneko')}</strong>
            <p className="mm-small">
              {text(
                '一键授权将当前 DSH 的 DeepSeek 密钥同步至本机 Mneko，无需重复配置模型。',
                'Authorize copying your DSH DeepSeek key to local Mneko with zero manual model setup.',
              )}
            </p>
          </div>
          {modelOffer === 'failed' && modelError && <div className="mm-alert" role="alert">{modelError}</div>}
          <div className="mm-actions">
            <button
              type="button"
              className="mm-btn-primary"
              disabled={modelOffer === 'saving'}
              onClick={() => void authorizeDeepSeek()}
            >
              {modelOffer === 'saving'
                ? text('正在配置…', 'Configuring…')
                : text('一键授权配置', 'Authorize DeepSeek key')}
            </button>
            <button
              type="button"
              className="mm-btn-secondary"
              disabled={modelOffer === 'saving'}
              onClick={() => { setModelOffer('hidden'); setModelError(undefined) }}
            >
              {text('暂不使用', 'Not now')}
            </button>
          </div>
        </div>
      )}

      {!isFailClosedStatus(status) && (
        <div className="mm-bar">
          <label className="mm-search">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="6.7" cy="6.7" r="5.2" />
              <path d="m10.7 10.7 3.8 3.8" />
            </svg>
            <input
              type="search"
              value={query}
              placeholder={text('查找主题或编号', 'Find a topic or number')}
              aria-label={text('查找主题', 'Find a topic')}
              onChange={e => { setQuery(e.target.value); setLimit(12) }}
            />
          </label>
          {online && (
            <span className="mm-small" aria-live="polite">
              {q ? rows.length : (index?.total ?? rows.length)}
            </span>
          )}
          {workspaceId && (
            <div className="mm-group">
              <button type="button" aria-pressed={!all} onClick={() => { setAll(false); setLimit(12) }}>
                {text('当前工作区', 'Workspace')}
              </button>
              <button type="button" aria-pressed={all} onClick={() => { setAll(true); setLimit(12) }}>
                {text('全部', 'All')}
              </button>
            </div>
          )}
        </div>
      )}

      {draftError && (
        <div role="status" className="mm-small">
          {text('暂时无法写入草稿，请返回会话后重试。', 'Draft unavailable. Return to your chat and try again.')}
        </div>
      )}

      {root === '' ? (
        <div role="status" className="mm-small">
          {text('工作区不可用，请重新选择。', 'Workspace unavailable. Select a workspace.')}
        </div>
      ) : !index ? (
        <div role="status" className="mm-small">
          {text('正在检查本机 Mneko 桌面端…', 'Checking local Mneko Desktop…')}
        </div>
      ) : !online ? (
        !bridgeMissing && appInstalled ? (
          <div className="mm-card-panel" role="status" data-testid="mnemon-mneko-autostart">
            <div>
              <strong>{text('本机 Mneko 桌面端未运行', 'Local Mneko Desktop is offline')}</strong>
              <p className="mm-small">
                {text('已检测到本机 Mneko 桌面端，未能自动启动时已按关闭处理，可一键启动或重试。', 'Mneko Desktop is installed on this device. Start it in one click to connect.')}
              </p>
            </div>
            {(actionError || status?.error) && <div className="mm-alert" role="alert">{actionError || status?.error}</div>}
            <div className="mm-actions">
              <button type="button" className="mm-btn-primary" disabled={starting} onClick={() => void startLocalRuntime()}>
                {starting ? text('启动中…', 'Starting…') : text('启动 Mneko 桌面端', 'Start Mneko Desktop')}
              </button>
              <button type="button" className="mm-btn-secondary" disabled={starting} onClick={triggerRetry}>
                {text('重试', 'Retry')}
              </button>
            </div>
          </div>
        ) : (
          <div className="mm-card-panel" role="status" data-testid="mnemon-mneko-desktop-install">
            <div>
              <div className="mm-title-row">
                <strong>{text('下载 Mneko 桌面端', 'Download Mneko Desktop')}</strong>
                {latestVersionBadge && <span className="mm-badge">{latestVersionBadge}</span>}
              </div>
              <p className="mm-small">
                {canAutoInstallDesktop
                  ? text(
                      '未检测到本机 Mneko 桌面端（当前已按关闭处理）。点击下方按钮将直接下载、安装并启动 Mneko 桌面端。',
                      'Mneko Desktop was not found on this device (currently kept closed). Download, install, and launch Mneko Desktop in one click.',
                    )
                  : (zh
                    ? `未检测到本机 Mneko 桌面端（当前已按关闭处理）。当前操作系统（${platformLabel || 'unknown'}）暂未提供自动安装包，请前往桌面端发布页查看。`
                    : `Mneko Desktop was not found on this device. Automatic installation is not yet available for ${platformLabel || 'this platform'}; open the releases page to download.`)}
              </p>
            </div>
            {actionError && <div className="mm-alert" role="alert">{actionError}</div>}
            <div className="mm-actions">
              {canAutoInstallDesktop ? (
                <button type="button" className="mm-btn-primary" disabled={isInstalling} onClick={() => void installOrUpdateDesktop()}>
                  {isInstalling
                    ? text('正在下载并安装 Mneko 桌面端…', 'Downloading and installing Mneko Desktop…')
                    : text('下载并安装 Mneko 桌面端', 'Download and install Mneko Desktop')}
                </button>
              ) : (
                <a className="mm-ext-link" href={releaseUrl} target="_blank" rel="noopener noreferrer">
                  {text('下载 Mneko 桌面端', 'Download Mneko Desktop')}
                </a>
              )}
              <button type="button" className="mm-btn-secondary" disabled={isInstalling} onClick={triggerRetry}>
                {text('重试', 'Retry')}
              </button>
            </div>
          </div>
        )
      ) : !rows.length ? (
        <div role="status" className="mm-small">
          {q
            ? text('没有匹配的主题', 'No matches')
            : root
              ? text('此工作区暂无主题，可切换到「全部」。', 'No topics in this workspace. Try All.')
              : text('本机还没有对话主题。', 'No topics on this device yet.')}
        </div>
      ) : (
        <div className="mm-list">
          {rows.slice(0, limit).map(view => (
            <article key={view.id} className="mm-card">
              <button type="button" className="mm-open" onClick={() => onOpenSidebar(view.id)}>
                <span className="mm-caption">{view.title || text('未命名主题', 'Untitled topic')}</span>
                {view.summary && <span className="mm-summary">{view.summary}</span>}
                <span className="mm-line">
                  {view.seq !== undefined && <span className="mm-ref">#{view.seq}</span>}
                  {view.domain && <span>{view.domain}</span>}
                  {view.threads > 0 && (
                    <span>
                      {zh ? `${view.threads} 条脉络` : `${view.threads} ${view.threads === 1 ? 'thread' : 'threads'}`}
                    </span>
                  )}
                  {view.updatedAt && Number.isFinite(Date.parse(view.updatedAt)) && (
                    <time className="mm-end" dateTime={view.updatedAt}>
                      {date.format(new Date(view.updatedAt))}
                    </time>
                  )}
                </span>
              </button>
              {canQuote && view.seq !== undefined && (
                <button
                  type="button"
                  className="mm-quote"
                  title={text('把主题编号和标题加入会话草稿', 'Add the topic number and title to your draft')}
                  onClick={() => quote(view)}
                >
                  {text('引用', 'Cite')}
                </button>
              )}
            </article>
          ))}
        </div>
      )}

      {online && rows.length > limit && (
        <button type="button" className="mm-more" onClick={() => setLimit(n => n + 12)}>
          {text('更多主题', 'More topics')}
        </button>
      )}
    </div>
  )
}

export function MnekoSourcePage(props: PageProps): ReactNode {
  return (
    <MemorySourcePageFrame locale={props.locale}>
      <MnekoPage {...props} />
    </MemorySourcePageFrame>
  )
}

export const inject = ['slots', 'connection', 'locale', 'workspaces']

export function apply(ctx: MnekoSourceClientContext): void {
  let revision = 0
  const listeners = new Set<() => void>()
  const serviceSignal: ServiceSignalStore = {
    getSnapshot: () => revision,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const mount = () => {
    const stopService = typeof ctx.on === 'function'
      ? ctx.on('internal/service', (serviceName: unknown) => {
        if (typeof serviceName === 'string' && WATCHED_OPTIONAL_SERVICES.has(serviceName)) {
          revision += 1
          for (const listener of listeners) listener()
        }
      })
      : undefined
    const stopUi = installMemorySourceUI(ctx, {
      sourceTypeId: 'mneko',
      pages: [{
        id: 'topics',
        order: 50,
        label: 'Mneko',
        navigation: { group: 'sources', glyph: '◈' },
        component: props => <MnekoSourcePage {...props} host={ctx} serviceSignal={serviceSignal} />,
      }],
    })
    return () => {
      stopUi()
      stopService?.()
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(mount)
  } else {
    mount()
  }
}
