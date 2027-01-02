import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientSettingsScope, Config, SkillsConfig } from "../host/protocol.ts"
import type { MnemonClientContext } from "./dsh-context.ts"
import type { MnemonTranslate } from './locales.ts'
import { localeFallbackChain } from './localized-text.ts'
import { MnemonWorkbench, type MnemonWorkspaceSelection } from './MnemonWorkbench.tsx'
import type { MNEMON_SOURCE_PAGE_SLOT, MemorySourcePageDirectory } from './source-pages.tsx'
import type { MNEMON_COMPONENT_STATUS_SLOT } from './component-ui.tsx'
import type { MnemonBetterSidebarSeat } from './better-sidebar-seat.ts'
import type { MnemonNativeSidebarSeat } from './native-sidebar-seat.ts'
import type { MnemonActionSeat } from './action-seat.ts'
import type { MnemonChangeSignal } from './change-signal.ts'
import { MnemonWorkspaceController, useWorkspaceOpen } from './workspace-controller.ts'
import { useMnemonSessionId, type MnemonSessionBinding } from './session-binding.ts'
import css from './MnemonWorkspace.module.css'
import { MemoryComposerToggle, type MemoryComposer } from './memory-composer.tsx'
import { isImeComposing, OPEN_MENU_SELECTOR } from './ime.ts'
import { createRafCoalescer } from './shared/dom-seat.ts'

const OPEN_OVERLAY_SELECTOR = `[role="dialog"], [role="alertdialog"], ${OPEN_MENU_SELECTOR}`

const ACTIVE_ATTR = 'data-dsh-mnemon-active'
const TASKBOARD_ACTIVE_ATTR = 'data-dsh-taskboard-active'
const SSH_ACTIVE_ATTR = 'data-dsh-ssh-active'
const ACTIVATE_EVENT = 'dsh-panel-activate'
const SIDEBAR_CONTEXT_SELECTOR = '[data-dsh-taskboard-entry], [data-dsh-ssh-entry], [class*="sessionRow"], [class*="projectRow"], [class*="searchResultRow"], [class*="searchResultWorkspace"], [class*="newSession"]'

function resolveWorkspaceColumn(): HTMLElement | undefined {
  return document.querySelector<HTMLElement>('[data-pane="conversation"]')
    ?? document.querySelector<HTMLElement>('.dshDesktopConversationSurface')
    ?? document.querySelector<HTMLElement>('[class*="centerCol"]')
    ?? undefined
}

function normalizePath(value: string): string {
  return value.replace(/[\\/]+$/u, '')
}

interface MnemonWorkspaceNavigation {
  open(): void
  close(): void
}

interface MnemonWorkspaceHostProps {
  connection: MnemonClientContext['connection']
  settingsScope: ClientSettingsScope<Config>
  sessions: MnemonClientContext['sessions']
  workspaces: MnemonClientContext['workspaces']
  currentSession: MnemonSessionBinding
  localeRuntime: MnemonClientContext['locale']
  sourcePageDirectory: MemorySourcePageDirectory
  navigation?: MnemonWorkspaceNavigation
  configuration?: MnemonActionSeat
  componentChanges?: MnemonChangeSignal
  t: MnemonTranslate
  sessionId?: string | undefined
  cwd?: string
  active?: boolean
  titleBar?: boolean
  renderSlot?: PropsRenderSlots<typeof MNEMON_SOURCE_PAGE_SLOT | typeof MNEMON_COMPONENT_STATUS_SLOT>['renderSlot']
  focus?: { sourceTypeId: string; title: string }
  skillsScope?: ClientSettingsScope<SkillsConfig>
  skillsPanel?: { subscribe(listener: () => void): () => void; getSnapshot(): boolean }
}

const NO_SKILLS_PANEL = { subscribe: () => () => {}, getSnapshot: () => false }
const SKILLS_APART = ['skills'] as const

function useHiddenSourceTypes(panel: MnemonWorkspaceHostProps['skillsPanel']): readonly string[] | undefined {
  const seat = panel ?? NO_SKILLS_PANEL
  const subscribe = useCallback((listener: () => void) => seat.subscribe(listener), [seat])
  const getSnapshot = useCallback(() => seat.getSnapshot(), [seat])
  const apart = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return apart ? SKILLS_APART : undefined
}

interface MnemonBuiltinWorkspaceHostProps extends Pick<MnemonWorkspaceHostProps,
  'connection' | 'settingsScope' | 'localeRuntime' | 'sourcePageDirectory' | 'configuration' | 'componentChanges' | 'renderSlot' | 't' | 'skillsScope' | 'skillsPanel'> {
  sessionId: string
  composer?: MemoryComposer
}

export function MnemonBuiltinWorkspaceHost(props: MnemonBuiltinWorkspaceHostProps): JSX.Element {
  useEffect(() => props.composer?.mount(props.sessionId), [props.composer, props.sessionId])
  const subscribeLocale = useCallback((listener: () => void) => props.localeRuntime.subscribe(listener), [props.localeRuntime])
  const getLocale = useCallback(() => props.localeRuntime.getSnapshot(), [props.localeRuntime])
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale)
  const localeFallbacks = useMemo(() => localeFallbackChain(locale), [locale])
  const hiddenSourceTypes = useHiddenSourceTypes(props.skillsPanel)
  return <MnemonWorkbench
    connection={props.connection}
    settingsScope={props.settingsScope}
    sessionId={props.sessionId}
    {...(hiddenSourceTypes === undefined ? {} : { hiddenSourceTypes })}
    {...(props.skillsScope === undefined ? {} : { skillsScope: props.skillsScope })}
    surface="builtin"
    headerActions={props.composer === undefined ? undefined : <MemoryComposerToggle composer={props.composer} t={props.t} />}
    t={props.t}
    locale={locale.active}
    localeFallbacks={localeFallbacks}
    sourcePageDirectory={props.sourcePageDirectory}
    {...(props.configuration === undefined ? {} : { configuration: props.configuration })}
    {...(props.componentChanges === undefined ? {} : { componentChanges: props.componentChanges })}
    {...(props.renderSlot === undefined ? {} : { renderSlot: props.renderSlot })}
  />
}

interface NormalizedWorkspaceOption {
  id: string
  normalizedPath: string
  title: string
  path: string
}

function sameWorkspaceOptions(left: readonly NormalizedWorkspaceOption[], right: ReadonlyArray<{ workspaceId: string | number; title: string; path: string }>): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const prev = left[index]!
    const next = right[index]!
    if (prev.id !== String(next.workspaceId) || prev.title !== next.title || prev.path !== next.path) return false
  }
  return true
}

export function MnemonWorkspaceHost(props: MnemonWorkspaceHostProps): JSX.Element {
  const subscribeLocale = useCallback((listener: () => void) => props.localeRuntime.subscribe(listener), [props.localeRuntime])
  const getLocale = useCallback(() => props.localeRuntime.getSnapshot(), [props.localeRuntime])
  const mainSessionId = useMnemonSessionId(props.currentSession)
  const sessionId = Object.hasOwn(props, 'sessionId') ? props.sessionId : mainSessionId
  const explicitCwd = props.cwd
  const subscribeSessions = useCallback((listener: () => void) => props.sessions.list.subscribe(listener), [props.sessions.list])
  const getSessionCwd = useCallback((): string | null => {
    const byId = props.sessions.list.getSnapshot().byId as Record<string, { cwd?: string } | undefined>
    if (explicitCwd !== undefined) return explicitCwd
    if (sessionId === undefined || !Object.hasOwn(byId, sessionId)) return null
    return byId[sessionId]?.cwd ?? null
  }, [explicitCwd, props.sessions.list, sessionId])
  const workspacesCache = useRef<{ raw: unknown; options: readonly NormalizedWorkspaceOption[] } | undefined>(undefined)
  const subscribeWorkspaces = useCallback((listener: () => void) => props.workspaces.list.subscribe(listener), [props.workspaces.list])
  const getWorkspaces = useCallback((): readonly NormalizedWorkspaceOption[] => {
    const snapshot = props.workspaces.list.getSnapshot()
    const cached = workspacesCache.current
    if (cached !== undefined) {
      if (Object.is(cached.raw, snapshot)) return cached.options
      if (sameWorkspaceOptions(cached.options, snapshot.items)) {
        workspacesCache.current = { raw: snapshot, options: cached.options }
        return cached.options
      }
    }
    const options = snapshot.items.map(workspace => ({
      id: String(workspace.workspaceId),
      normalizedPath: normalizePath(workspace.path),
      title: workspace.title,
      path: workspace.path,
    }))
    workspacesCache.current = { raw: snapshot, options }
    return options
  }, [props.workspaces.list])
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale)
  const localeFallbacks = useMemo(() => localeFallbackChain(locale), [locale])
  const currentCwd = useSyncExternalStore(subscribeSessions, getSessionCwd, getSessionCwd) ?? undefined
  const workspaceItems = useSyncExternalStore(subscribeWorkspaces, getWorkspaces, getWorkspaces)
  const hidden = useHiddenSourceTypes(props.skillsPanel)
  const hiddenSourceTypes = props.focus === undefined ? hidden : undefined
  const normalizedCurrentCwd = currentCwd === undefined ? undefined : normalizePath(currentCwd)
  const effectiveWorkspace = normalizedCurrentCwd === undefined
    ? undefined
    : workspaceItems.find(workspace => workspace.normalizedPath === normalizedCurrentCwd)
  const fallbackWorkspace = effectiveWorkspace ?? workspaceItems[0]
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | undefined>(() => fallbackWorkspace?.id)
  const selectedExists = selectedWorkspaceId !== undefined && workspaceItems.some(workspace => workspace.id === selectedWorkspaceId)
  const resolvedSelectedId = selectedExists ? selectedWorkspaceId : fallbackWorkspace?.id

  useEffect(() => {
    if (resolvedSelectedId !== selectedWorkspaceId) setSelectedWorkspaceId(resolvedSelectedId)
  }, [resolvedSelectedId, selectedWorkspaceId])

  const effectiveWorkspaceId = effectiveWorkspace?.id
  const alignWorkspace = useCallback(() => {
    if (effectiveWorkspaceId !== undefined) setSelectedWorkspaceId(effectiveWorkspaceId)
  }, [effectiveWorkspaceId])

  const selection = useMemo<MnemonWorkspaceSelection>(() => ({
    options: workspaceItems.map(({ id, title, path }) => ({ id, title, path })),
    ...(resolvedSelectedId === undefined ? {} : { selectedWorkspaceId: resolvedSelectedId }),
    ...(effectiveWorkspaceId === undefined ? {} : { effectiveWorkspaceId }),
    onSelect: setSelectedWorkspaceId,
    onAlign: alignWorkspace,
  }), [alignWorkspace, effectiveWorkspaceId, resolvedSelectedId, workspaceItems])

  return <MnemonWorkbench
    connection={props.connection}
    settingsScope={props.settingsScope}
    {...(sessionId === undefined ? {} : { sessionId })}
    {...(resolvedSelectedId === undefined ? {} : { workspaceId: resolvedSelectedId })}
    workspaceSelection={selection}
    active={props.active ?? true}
    titleBar={props.titleBar === true}
    t={props.t}
    locale={locale.active}
    localeFallbacks={localeFallbacks}
    sourcePageDirectory={props.sourcePageDirectory}
    {...(props.configuration === undefined ? {} : { configuration: props.configuration })}
    {...(props.componentChanges === undefined ? {} : { componentChanges: props.componentChanges })}
    {...(props.renderSlot === undefined ? {} : { renderSlot: props.renderSlot })}
    {...(props.navigation === undefined ? {} : { onClose: props.navigation.close })}
    {...(props.focus === undefined ? {} : { focus: props.focus })}
    {...(hiddenSourceTypes === undefined ? {} : { hiddenSourceTypes })}
    {...(props.skillsScope === undefined ? {} : { skillsScope: props.skillsScope })}
  />
}

export function MnemonSidebarWorkspaceHost(props: MnemonWorkspaceHostProps & { controller: MnemonWorkspaceController; betterSidebarSeat?: MnemonBetterSidebarSeat; nativeSidebarSeat?: MnemonNativeSidebarSeat }): JSX.Element {
  const isOpen = useWorkspaceOpen(props.controller)
  const subscribeBetterSidebar = useCallback((listener: () => void) => props.betterSidebarSeat?.subscribe(listener) ?? (() => {}), [props.betterSidebarSeat])
  const getBetterSidebar = useCallback(() => props.betterSidebarSeat?.getSnapshot(), [props.betterSidebarSeat])
  const betterSidebar = useSyncExternalStore(subscribeBetterSidebar, getBetterSidebar, getBetterSidebar)
  const subscribeNativeSidebar = useCallback((listener: () => void) => props.nativeSidebarSeat?.subscribe(listener) ?? (() => {}), [props.nativeSidebarSeat])
  const getNativeSidebar = useCallback(() => props.nativeSidebarSeat?.getSnapshot(), [props.nativeSidebarSeat])
  const nativeSidebar = useSyncExternalStore(subscribeNativeSidebar, getNativeSidebar, getNativeSidebar)
  const [bounds, setBounds] = useState<{ left: number; top: number; width: number; height: number }>()
  useEffect(() => {
    if (!isOpen || nativeSidebar?.available) return
    let column: HTMLElement | undefined
    let previousInert = false
    const update = (): void => {
      if (column === undefined) return
      const { left, top, width, height } = column.getBoundingClientRect()
      setBounds(previous => previous?.left === left && previous.top === top && previous.width === width && previous.height === height ? previous : { left, top, width, height })
    }
    const updateCoalescer = createRafCoalescer(update)
    const scheduleUpdate = (): void => { updateCoalescer.schedule() }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleUpdate)
    const detach = (): void => {
      if (column !== undefined) {
        observer?.unobserve(column)
        column.inert = previousInert
      }
      column = undefined
    }
    const connect = (): void => {
      const next = resolveWorkspaceColumn()
      if (next !== column) {
        detach()
        column = next
        if (column !== undefined) {
          previousInert = column.inert
          column.inert = true
          observer?.observe(column)
        }
      }
      update()
    }
    const connectCoalescer = createRafCoalescer(connect)
    connect()
    const shell = new MutationObserver(() => { connectCoalescer.schedule() })
    shell.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', scheduleUpdate)
    return () => {
      connectCoalescer.cancel()
      updateCoalescer.cancel()
      shell.disconnect()
      observer?.disconnect()
      window.removeEventListener('resize', scheduleUpdate)
      detach()
    }
  }, [isOpen, props.controller, nativeSidebar?.available])
  useEffect(() => {
    if (!isOpen) return
    const escape = (event: KeyboardEvent): void => {
      if (
        event.key === 'Escape'
        && !event.defaultPrevented
        && !isImeComposing(event)
        && document.querySelector(OPEN_OVERLAY_SELECTOR) === null
      ) {
        if (props.navigation !== undefined) props.navigation.close()
        else props.controller.close()
      }
    }
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('keydown', escape) }
  }, [isOpen, props.controller, props.navigation])
  const betterSidebarView = betterSidebar === undefined ? null : createPortal(<MnemonWorkspaceHost
    connection={props.connection}
    settingsScope={props.settingsScope}
    sessions={props.sessions}
    workspaces={props.workspaces}
    currentSession={props.currentSession}
    localeRuntime={props.localeRuntime}
    sourcePageDirectory={props.sourcePageDirectory}
    {...(props.configuration === undefined ? {} : { configuration: props.configuration })}
    {...(props.componentChanges === undefined ? {} : { componentChanges: props.componentChanges })}
    {...(props.skillsScope === undefined ? {} : { skillsScope: props.skillsScope })}
    {...(props.skillsPanel === undefined ? {} : { skillsPanel: props.skillsPanel })}
    sessionId={betterSidebar.scope.sessionId}
    {...(betterSidebar.scope.cwd === undefined ? {} : { cwd: betterSidebar.scope.cwd })}
    active={betterSidebar.visible}
    t={props.t}
    {...(props.renderSlot === undefined ? {} : { renderSlot: props.renderSlot })}
  />, betterSidebar.target)
  return <>
    {betterSidebarView}
    {nativeSidebar?.target !== undefined && nativeSidebar.available && createPortal(<section data-dsh-mnemon-view className={css.nativeWorkspace} hidden={!isOpen} aria-label={props.t('tab.label')}>
      <MnemonWorkspaceHost {...props} active={isOpen} titleBar />
    </section>, nativeSidebar.target)}
    {!nativeSidebar?.available && bounds !== undefined && <section data-dsh-mnemon-view hidden={!isOpen} className={css.workspacePanel} style={{ ...bounds, display: isOpen ? undefined : 'none' }} aria-label={props.t('tab.label')}>
      <MnemonWorkspaceHost {...props} active={isOpen} />
    </section>}
  </>
}

export function coordinateSidebarPanels(controller: MnemonWorkspaceController, close: () => void = () => controller.close()): () => void {
  let announcing = false
  const applyActive = (): void => {
    const html = document.documentElement
    if (!controller.getSnapshot().open) { html.removeAttribute(ACTIVE_ATTR); return }
    announcing = true
    try {
      document.dispatchEvent(new CustomEvent(ACTIVATE_EVENT, { detail: 'ssh' }))
      document.dispatchEvent(new CustomEvent(ACTIVATE_EVENT, { detail: 'taskboard' }))
    } finally { announcing = false }
    html.removeAttribute(TASKBOARD_ACTIVE_ATTR)
    html.removeAttribute(SSH_ACTIVE_ATTR)
    html.setAttribute(ACTIVE_ATTR, '')
    document.dispatchEvent(new CustomEvent(ACTIVATE_EVENT, { detail: 'mnemon' }))
  }
  const onActivate = (event: Event): void => {
    if (announcing || !controller.getSnapshot().open) return
    const detail = (event as CustomEvent<unknown>).detail
    if (detail === 'taskboard' || detail === 'ssh') close()
  }
  const onContext = (event: MouseEvent): void => {
    if (controller.getSnapshot().open && event.target instanceof Element && event.target.closest(SIDEBAR_CONTEXT_SELECTOR) !== null) close()
  }
  const observer = new MutationObserver(() => {
    if (!controller.getSnapshot().open) return
    const html = document.documentElement
    if (!html.hasAttribute(ACTIVE_ATTR) || html.hasAttribute(TASKBOARD_ACTIVE_ATTR) || html.hasAttribute(SSH_ACTIVE_ATTR)) close()
  })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [ACTIVE_ATTR, TASKBOARD_ACTIVE_ATTR, SSH_ACTIVE_ATTR] })
  document.addEventListener('click', onContext, true)
  document.addEventListener(ACTIVATE_EVENT, onActivate)
  const unsubscribe = controller.subscribe(applyActive)
  applyActive()
  return () => {
    unsubscribe()
    observer.disconnect()
    document.removeEventListener('click', onContext, true)
    document.removeEventListener(ACTIVATE_EVENT, onActivate)
    document.documentElement.removeAttribute(ACTIVE_ATTR)
  }
}
