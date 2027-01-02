import { useMemoryComposerInset } from './memory-composer.tsx'
import { isWorkspaceStorageScope } from '../host/protocol.ts'
import { isDefaultSourceInstance } from '../host/protocol.ts'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { IconChevronLeftOutline14, IconRefreshOutlineRegular, IconSettingsOutlineRegular } from './ui-icons.ts'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'

import { DEFAULT_SKILLS_CONFIG, type ClientConnectionHandle, type ClientSettingsScope, type ClientSettingsSnapshot, type Config, type JsonValue, type LifecycleAgentSnapshot, type MemorySourceManagementInstance, type SkillsConfig, type StorageAreaInventory, type StorageScopeKind, type VersionRestartStatus } from "../host/protocol.ts"
import type { MemoryPluginEntryView, MemoryViewDashboard } from '../host/view-protocol.ts'
import type { MemoryCompositionStatus } from '../host/protocol.ts'
import { MnemonClient } from "./api.ts"
import { isRemoteConnection } from "./remote-rpc.ts"
import { StatusPage, storageScopeLabel, type ComponentCard, type LayerState } from './StatusPage.tsx'
import { SourceManagementPage } from './SourceManagementPage.tsx'
import { useWorkspaceStatus } from './use-workspace-status.ts'
import { useSourceCatalog } from './use-source-catalog.ts'
import { configEqual } from './view-store.ts'
import { invalidateSkillActivity } from './SkillTurnTail.tsx'
import { managedSourceTypeId, sourcePageEntryId, stoppedSourceTypeId, useWorkspaceNavigation, type Page, type SourceNavigationEntry } from './use-workspace-navigation.ts'
import { requestComponentPage } from './component-page-request.ts'
import { translateFor, type MnemonTranslate } from "./locales.ts"

import { MNEMON_SOURCE_PAGE_SLOT, type MemorySourcePageDirectory, type MemorySourcePageEntry } from "./source-pages.tsx"
import type { MnemonActionSeat } from './action-seat.ts'
import type { MnemonChangeSignal } from './change-signal.ts'
import type { MnemonDisplayMode } from '../host/protocol.ts'
import { appearanceClass } from './view-styles.ts'
import { compositionNotice } from './composition-notice.ts'
import { layerOf, sourceOf, strategyOf } from './component-model.ts'
import { componentCopy } from './component-copy.ts'
import { WorkbenchStatusContext } from './component-status.tsx'
import { useDocumentVisible } from './document-visibility.ts'
import { MNEMON_COMPONENT_STATUS_SLOT } from './component-ui.tsx'
import { Callout, Reveal, useToast } from './feedback.tsx'
import { isImeComposing } from './ime.ts'
import { MnemonTooltip } from './tooltip.tsx'
import feedbackCss from './MnemonFeedback.module.css'
import { Button, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import { SelectField } from './page-controls.tsx'
import { isRecord, jsonRecord } from './is-record.ts'
import sidebarCss from './MnemonSidebarView.module.css'
import css from "./MnemonView.module.css"
import { I18nContext, LocaleContext, LocaleFallbackContext, useT, useLocale, useLocalePreference, PageHeader, EmptyState } from "./page-kit.tsx"

interface MnemonWorkbenchProps {
  connection: ClientConnectionHandle
  settingsScope: ClientSettingsScope<Config>
  sessionId?: string
  workspaceId?: string
  workspaceSelection?: MnemonWorkspaceSelection
  surface?: MnemonDisplayMode
  active?: boolean
  titleBar?: boolean
  headerActions?: ReactNode
  t?: MnemonTranslate
  locale?: string
  localeFallbacks?: readonly string[]
  onClose?: () => void
  configuration?: MnemonActionSeat
  componentChanges?: MnemonChangeSignal
  sourcePageDirectory?: MemorySourcePageDirectory
  renderSlot?: PropsRenderSlots<typeof MNEMON_SOURCE_PAGE_SLOT | typeof MNEMON_COMPONENT_STATUS_SLOT>['renderSlot']
  focus?: { sourceTypeId: string; title: string }
  hiddenSourceTypes?: readonly string[]
  skillsScope?: ClientSettingsScope<SkillsConfig>
}

const SKILLS_SOURCE_TYPE = 'skills'
const NO_SKILLS_SNAPSHOT: ClientSettingsSnapshot<SkillsConfig> = { status: 'unavailable', writable: false, mode: 'host' }
const NO_SKILLS_SCOPE: Pick<ClientSettingsScope<SkillsConfig>, 'subscribe' | 'getSnapshot'> = { subscribe: () => () => {}, getSnapshot: () => NO_SKILLS_SNAPSHOT }

const NO_ACTION_SEAT: Pick<MnemonActionSeat, 'subscribe' | 'getSnapshot'> = { subscribe: () => () => {}, getSnapshot: () => undefined }
const NO_CHANGE_SIGNAL: Pick<MnemonChangeSignal, 'subscribe' | 'getSnapshot'> = { subscribe: () => () => {}, getSnapshot: () => 0 }

export interface MnemonWorkspaceSelection {
  options: Array<{ id: string; title: string; path: string }>
  selectedWorkspaceId?: string
  effectiveWorkspaceId?: string
  onSelect(workspaceId: string): void
  onAlign(): void
}

const EMPTY_SOURCE_PAGE_SNAPSHOT: readonly MemorySourcePageEntry[] = Object.freeze([])
const EMPTY_SOURCE_MANAGEMENT_INSTANCES: MemorySourceManagementInstance[] = []

const EMPTY_SOURCE_PAGE_DIRECTORY: MemorySourcePageDirectory = {
  getSnapshot: () => EMPTY_SOURCE_PAGE_SNAPSHOT,
  subscribe: () => () => {},
}

const CompositionStatus = memo(function CompositionStatus(props: { tone: StateDotState; label: string; strategy?: string | undefined; layers: ReadonlyArray<{ id: string; label: string; state: 'on' | 'off' | 'stopped' | 'memory-off' }>; onOpen: (() => void) | undefined }): JSX.Element {
  const t = useT()
  const summaryId = useId()
  const layerDot = (state: 'on' | 'off' | 'stopped' | 'memory-off'): StateDotState => state === 'on' ? 'done' : state === 'stopped' ? 'warning' : 'idle'
  const layerNote = (state: 'on' | 'off' | 'stopped' | 'memory-off'): string | undefined => state === 'on' ? undefined
    : t(state === 'off' ? 'layers.disabledBadge' : state === 'stopped' ? 'layers.stoppedBadge' : 'layers.memoryOffBadge')
  const anchor = <button type="button" className={css.compositionStatus} onClick={props.onOpen} disabled={props.onOpen === undefined}
    aria-label={props.strategy === undefined ? props.label : `${props.label} · ${props.strategy}`} {...(props.layers.length === 0 ? {} : { 'aria-describedby': summaryId })}>
    <StateDot state={props.tone} />
    <span>{props.label}</span>
    {props.strategy !== undefined && <span className={css.compositionStrategy}>{props.strategy}</span>}
  </button>
  if (props.layers.length === 0) return anchor
  return <span className={css.compositionStatusWrap}>
    {anchor}
    <span id={summaryId} className={css.compositionSummary} role="tooltip">
      <strong>{t('board.title')}</strong>
      {props.strategy !== undefined && <span className={feedbackCss.chip} data-state={props.tone === 'done' ? 'done' : 'warning'}><StateDot state={props.tone === 'done' ? 'done' : 'warning'} /><span className={feedbackCss.chipLabel}>{props.strategy}</span></span>}
      <span className={css.compositionLayers}>{props.layers.map(layer => <span key={layer.id} className={feedbackCss.chip} data-state={layerDot(layer.state)}>
        <StateDot state={layerDot(layer.state)} />
        <span className={feedbackCss.chipLabel}>{layer.label}</span>
        {layerNote(layer.state) !== undefined && <span className={feedbackCss.chipNote}>{layerNote(layer.state)}</span>}
      </span>)}</span>
      {props.onOpen !== undefined && <span className={css.compositionHint}>{t('header.compositionHint')}</span>}
    </span>
  </span>
})

function OrdinaryNotices(props: { remoteReadOnly: boolean; reviewPaused: LifecycleAgentSnapshot['idleReviewBlocked'] }): JSX.Element | null {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const contentsId = useId()
  const labels = [props.remoteReadOnly ? t('header.noticeRemoteReadOnly') : undefined, props.reviewPaused ? t('header.noticeIdleReview') : undefined].filter((label): label is string => label !== undefined)
  if (labels.length === 0) return null
  return <div className={css.noticeGroup} data-expanded={expanded || undefined}>
    <button type="button" className={css.noticeToggle} aria-expanded={expanded} aria-controls={contentsId} onClick={() => setExpanded(value => !value)}>
      <span>{t('header.noticeSummary', { count: labels.length, labels: labels.join(' / ') })}</span>
      <IconChevronLeftOutline14 size={14} />
    </button>
    <div id={contentsId} className={css.noticeContents}>
      {props.remoteReadOnly && <div className={css.alert} role="status">{t('workspace.remoteReadOnly')}</div>}
      {props.reviewPaused && <div className={css.alert} role="status">{t(props.reviewPaused === 'write-confirmation' ? 'status.reviewConfirmationPaused' : props.reviewPaused === 'tool-access' ? 'status.reviewToolAccessPaused' : 'status.reviewTeamPaused')}</div>}
    </div>
  </div>
}

function BackgroundWorkflowNotice(props: { workflows: MemoryCompositionStatus['workflows'] }): JSX.Element | null {
  const t = useT()
  if (props.workflows === undefined) return null
  const missing = [
    !props.workflows.idleReview ? t('status.workflowIdleReview') : undefined,
    !props.workflows.runtimeCapacity ? t('status.workflowRuntimeCapacity') : undefined,
  ].filter((label): label is string => label !== undefined)
  if (missing.length === 0) return null
  return <div className={css.alert} role="status" aria-label={t('status.workflowUnavailable')}>
    <strong>{t('status.workflowUnavailable')}</strong>
    <span>{t('status.workflowUnsupported', { workflows: missing.join(' / ') })}</span>
  </div>
}

function SourceDisabledPage(props: { title: string; onOpenConfiguration: (() => void) | undefined }): JSX.Element {
  const t = useT()
  return <div className={css.page}>
    <PageHeader title={props.title} description={t('layers.disabledDescription')} meta={t('layers.disabledBadge')} {...(props.onOpenConfiguration === undefined ? {} : { action: <button type="button" className={css.secondaryButton} onClick={props.onOpenConfiguration}>{t('common.openConfiguration')}</button> })} />
    <EmptyState glyph="⊘" title={t('layers.disabledTitle', { layer: props.title })}>{t('layers.disabledText')}</EmptyState>
  </div>
}

function SourceStoppedPage(props: { title: string; memoryOff: boolean; onOpenConfiguration: (() => void) | undefined }): JSX.Element {
  const t = useT()
  return <div className={css.page}>
    <PageHeader title={props.title} description={t(props.memoryOff ? 'layers.memoryOffDescription' : 'layers.stoppedDescription')} meta={t(props.memoryOff ? 'layers.memoryOffBadge' : 'layers.stoppedBadge')} {...(props.onOpenConfiguration === undefined ? {} : { action: <button type="button" className={css.secondaryButton} onClick={props.onOpenConfiguration}>{t('common.openConfiguration')}</button> })} />
    <EmptyState glyph="⊘" title={t(props.memoryOff ? 'layers.memoryOffTitle' : 'layers.stoppedTitle', { layer: props.title })}>{t(props.memoryOff ? 'layers.memoryOffText' : 'layers.stoppedText')}</EmptyState>
  </div>
}

const WorkspaceNavigation = memo(function WorkspaceNavigation(props: { page: Page; onSelect(page: Page): void; sourcePages: readonly SourceNavigationEntry[]; disabledTypes: ReadonlySet<string>; memoryOff: boolean }): JSX.Element {
  const t = useT()
  const navRef = useRef<HTMLDivElement | null>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const allEntries: readonly SourceNavigationEntry[] = [
    { id: 'status', page: 'status', label: t('nav.status'), detail: '', group: 'system', glyph: '⌘', primary: true },
    ...props.sourcePages,
  ]
  const entries = allEntries.filter(entry => entry.primary)
  if (tabRefs.current.length > entries.length) tabRefs.current.length = entries.length
  const selectedType = sourcePageEntryId(props.page)?.split('/')[0]
  const isActive = (item: SourceNavigationEntry): boolean =>
    props.page === item.page || selectedType !== undefined && selectedType === item.sourceTypeId
  const activeIndex = entries.findIndex(isActive)
  const tabStopIndex = activeIndex >= 0 ? activeIndex : 0

  useEffect(() => {
    const el = navRef.current
    if (el === null) return
    const syncFade = () => {
      const overflow = el.scrollWidth - el.clientWidth
      el.toggleAttribute('data-fade-left', overflow > 2 && el.scrollLeft > 2)
      el.toggleAttribute('data-fade-right', overflow > 2 && el.scrollLeft < overflow - 2)
    }
    syncFade()
    el.addEventListener('scroll', syncFade, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(syncFade)
    observer?.observe(el)
    return () => {
      el.removeEventListener('scroll', syncFade)
      observer?.disconnect()
    }
  }, [entries.length])

  useEffect(() => {
    if (activeIndex >= 0) tabRefs.current[activeIndex]?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [activeIndex])

  const onTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    if (isImeComposing(event) || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') return
    const enabledIndices = entries.map((_, i) => i).filter(i => {
      const el = tabRefs.current[i]
      return el === null || el === undefined || (!el.disabled && el.getAttribute('aria-disabled') !== 'true')
    })
    if (enabledIndices.length === 0) return
    let targetIndex: number
    if (event.key === 'Home') {
      targetIndex = enabledIndices[0]!
    } else if (event.key === 'End') {
      targetIndex = enabledIndices[enabledIndices.length - 1]!
    } else {
      const pos = enabledIndices.indexOf(index)
      const delta = event.key === 'ArrowRight' ? 1 : -1
      targetIndex = pos >= 0
        ? enabledIndices[(pos + delta + enabledIndices.length) % enabledIndices.length]!
        : enabledIndices[delta > 0 ? 0 : enabledIndices.length - 1]!
    }
    event.preventDefault()
    tabRefs.current[targetIndex]?.focus()
    const target = entries[targetIndex]
    if (target !== undefined) props.onSelect(target.page)
  }

  const button = (item: SourceNavigationEntry, index: number) => {
    const active = isActive(item)
    const disabled = item.sourceTypeId !== undefined && props.disabledTypes.has(item.sourceTypeId)
    const badge = disabled ? t('layers.disabledBadge') : item.stopped === true ? t(props.memoryOff ? 'layers.memoryOffBadge' : 'layers.stoppedBadge') : undefined
    return <button key={item.id} ref={el => { tabRefs.current[index] = el }} type="button" role="tab" tabIndex={index === tabStopIndex ? 0 : -1} aria-selected={active} data-active={active ? '' : undefined} aria-label={badge === undefined ? undefined : item.label + ' · ' + badge} data-layer-disabled={badge === undefined ? undefined : ''} onKeyDown={event => onTabKeyDown(index, event)} onClick={() => props.onSelect(item.page)}><span>{item.label}</span>{badge !== undefined && <em className={css.layerDisabledBadge}>{badge}</em>}</button>
  }
  return <div className={appearanceClass(css.topNavigation, sidebarCss.topNavigation)}>
    <div ref={navRef} className={appearanceClass(css.nav, sidebarCss.nav)} role="tablist" aria-label={t('nav.aria')}>{entries.map(button)}</div>
  </div>
})

function RestartReminder({ pending }: { pending: VersionRestartStatus }): JSX.Element {
  const t = useT()
  return pending.installed !== undefined
    ? <Callout tone="warning" title={t('versions.pendingInstalledTitle', { version: pending.installed })}>{t('versions.pendingInstalledDetail', { running: pending.running })}</Callout>
    : <Callout tone="warning" title={t('versions.pendingPackagesTitle', { names: (pending.packages ?? []).join(t('config.listSeparator')) })}>{t('versions.pendingPackagesDetail')}</Callout>
}

function configuredStorageScope(config: Config | undefined): StorageScopeKind {
  return config?.storageScope ?? (config?.dataDir?.trim() ? 'custom' : 'global')
}

const AREA_SOURCES: Readonly<Partial<Record<StorageAreaInventory['kind'], string>>> = { runtime: 'runtime', documents: 'documents', 'memory-bodies': 'memory-spaces' }

function storageAreaLabel(t: MnemonTranslate, kind: StorageAreaInventory['kind']): string {
  return t(kind === 'runtime' ? 'status.storageRuntime' : kind === 'memory-bodies' ? 'status.storageSpaces' : kind === 'documents' ? 'status.storageDocuments' : 'status.storageState')
}

export function MnemonWorkbench(props: MnemonWorkbenchProps): JSX.Element {
  const visible = useDocumentVisible()
  const active = props.active !== false && visible
  const visibleProps = useRef(props)
  if (active) visibleProps.current = props
  const language = props.locale ?? 'zh'
  const t = props.t ?? translateFor(props.localeFallbacks ?? language)
  return <I18nContext.Provider value={t}>
    <LocaleContext.Provider value={language}>
      <LocaleFallbackContext.Provider value={props.localeFallbacks}>
        <MnemonWorkspace {...visibleProps.current} active={active} />
      </LocaleFallbackContext.Provider>
    </LocaleContext.Provider>
  </I18nContext.Provider>
}

function MnemonWorkspace({ connection, settingsScope, sessionId, workspaceId, workspaceSelection, surface = 'sidebar', active = true, titleBar = false, headerActions, onClose, configuration, componentChanges, sourcePageDirectory = EMPTY_SOURCE_PAGE_DIRECTORY, renderSlot, focus, hiddenSourceTypes, skillsScope }: MnemonWorkbenchProps): JSX.Element {
  const shellRef = useRef<HTMLElement>(null)
  useMemoryComposerInset(shellRef, surface === 'builtin')
  const t = useT()
  const locale = useLocale()
  const localePreference = useLocalePreference(locale)
  const configurationSeat = configuration ?? NO_ACTION_SEAT
  const openConfiguration = useSyncExternalStore(configurationSeat.subscribe, configurationSeat.getSnapshot, configurationSeat.getSnapshot)
  const componentSignal = componentChanges ?? NO_CHANGE_SIGNAL
  const componentRevision = useSyncExternalStore(componentSignal.subscribe, componentSignal.getSnapshot, componentSignal.getSnapshot)
  const subscribeSettings = useCallback((listener: () => void) => settingsScope.subscribe(listener), [settingsScope])
  const getSettingsSnapshot = useCallback(() => settingsScope.getSnapshot(), [settingsScope])
  const liveSettingsSnapshot = useSyncExternalStore(subscribeSettings, getSettingsSnapshot, getSettingsSnapshot)
  const visibleSettings = useRef(liveSettingsSnapshot)
  if (active) visibleSettings.current = liveSettingsSnapshot
  const settingsSnapshot = visibleSettings.current
  const subscribeSourcePages = useCallback((listener: () => void) => sourcePageDirectory.subscribe(listener), [sourcePageDirectory])
  const getSourcePages = useCallback(() => sourcePageDirectory.getSnapshot(), [sourcePageDirectory])
  const allSourcePageEntries = useSyncExternalStore(subscribeSourcePages, getSourcePages, getSourcePages)
  const skillsSeat = skillsScope ?? NO_SKILLS_SCOPE
  const subscribeSkills = useCallback((listener: () => void) => skillsSeat.subscribe(listener), [skillsSeat])
  const getSkillsSnapshot = useCallback(() => skillsSeat.getSnapshot(), [skillsSeat])
  const skillsSnapshot = useSyncExternalStore(subscribeSkills, getSkillsSnapshot, getSkillsSnapshot)
  const focusType = focus?.sourceTypeId
  const hiddenKey = hiddenSourceTypes?.join('\u0000') ?? ''
  const hiddenSet = useMemo(() => new Set(hiddenSourceTypes), [hiddenKey])
  const shows = useCallback((sourceTypeId: string): boolean => focusType !== undefined ? sourceTypeId === focusType : !hiddenSet.has(sourceTypeId), [focusType, hiddenSet])
  const sourcePageEntries = useMemo(() => allSourcePageEntries.filter(entry => shows(entry.sourceTypeId)), [allSourcePageEntries, shows])
  const client = useMemo(() => new MnemonClient(connection, sessionId, workspaceId), [connection, sessionId, workspaceId])
  const taskClient = useMemo(() => surface === 'builtin' ? client : new MnemonClient(connection, undefined, workspaceId), [client, connection, surface, workspaceId])
  const connectionContext = useRef({ connection, revision: 0 })
  if (connectionContext.current.connection !== connection) connectionContext.current = { connection, revision: connectionContext.current.revision + 1 }
  const clientContextKey = `${connectionContext.current.revision}\u0000${sessionId ?? ''}\u0000${workspaceId ?? ''}`
  const storageContext = settingsSnapshot.revision === undefined ? 'loading'
    : JSON.stringify([
      settingsSnapshot.value?.storageScope ?? null,
      settingsSnapshot.value?.dataDir ?? null,
      settingsSnapshot.value?.runtimeUserScope ?? null,
      settingsSnapshot.value?.documentsScope ?? null,
      settingsSnapshot.value?.memorySpacesScope ?? null,
    ])
  const effectiveWorkspace = workspaceId ?? (surface === 'builtin' ? sessionId ?? '' : '')
  const surfaceScopeKey = `${connectionContext.current.revision}\u0000${storageContext}\u0000${effectiveWorkspace}`
  const viewContextKey = `${clientContextKey}\u0000${storageContext}`
  const workspaceToast = useToast()
  const showWorkspaceToast = workspaceToast.show
  const canvasRef = useRef<HTMLElement | null>(null)

  const resetViewportScroll = useCallback(() => {
    const canvas = canvasRef.current
    if (canvas !== null) canvas.scrollTop = 0
  }, [])
  const revealElement = useCallback((element: HTMLElement, topInset?: number) => {
    const canvas = canvasRef.current
    if (canvas === null || !canvas.contains(element)) return
    const header = topInset === undefined && canvas.hasAttribute('data-lock-page-header') ? canvas.querySelector<HTMLElement>(`.${css.pageHeader}`) : null
    const inset = topInset ?? (header === null ? 0 : header.getBoundingClientRect().height + 12)
    canvas.scrollTop = Math.max(0, canvas.scrollTop + element.getBoundingClientRect().top - canvas.getBoundingClientRect().top - inset)
  }, [])

  const { status, statusLoading, statusError, loadStatus, ensureFullStatus } = useWorkspaceStatus(client, viewContextKey, active)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [dashboardRevision, setDashboardRevision] = useState(0)
  const sourceChanged = useCallback((sourceTypeId: string) => {
    if (sourceTypeId === 'skills') invalidateSkillActivity(connection)
  }, [connection])
  const { sourceCatalogState, sourceCatalog, sourceInstances, sourceManagementClients, visibleSourcePages, managedSourceTypes: allManagedSourceTypes } = useSourceCatalog(client, taskClient, catalogRevision, viewContextKey, sourcePageEntries, active, sourceChanged, surfaceScopeKey)
  const managedSourceTypes = useMemo(() => allManagedSourceTypes.filter(([sourceTypeId]) => shows(sourceTypeId)), [allManagedSourceTypes, shows])
  const [selectedSourceInstances, setSelectedSourceInstances] = useState<Record<string, string>>({})
  const stoppedLayers = status?.memorySystem?.configuration.layers
  const stoppedTypes = useMemo(() => {
    if (sourceCatalog === null || stoppedLayers === undefined) return new Set<string>()
    const running = new Set(sourceInstances.map(source => source.sourceTypeId))
    return new Set(Object.keys(stoppedLayers).filter(id => !running.has(id) && shows(id)))
  }, [sourceCatalog, sourceInstances, stoppedLayers, shows])
  const [dashboardState, setDashboardState] = useState<{ scopeKey: string; value: MemoryViewDashboard | null }>(() => ({ scopeKey: surfaceScopeKey, value: null }))
  const dashboard = dashboardState.scopeKey === surfaceScopeKey ? dashboardState.value : null
  const dashboardClientRef = useRef(client)
  dashboardClientRef.current = client
  useEffect(() => {
    if (!active) return
    let current = true
    dashboardClientRef.current.viewDashboard().then(
      value => {
        if (!current) return
        const next = Array.isArray(value?.entries) ? value : null
        setDashboardState(previous => (
          previous.scopeKey === surfaceScopeKey && configEqual(previous.value, next)
            ? previous
            : { scopeKey: surfaceScopeKey, value: next }
        ))
      },
      () => { if (current) setDashboardState({ scopeKey: surfaceScopeKey, value: null }) },
    )
    return () => { current = false }
  }, [active, surfaceScopeKey, dashboardRevision, componentRevision])
  const sourceName = useCallback((sourceTypeId: string, fallback?: string): string => {
    const component = dashboard === null ? undefined : sourceOf(dashboard, sourceTypeId)
    return component === undefined ? fallback ?? sourceTypeId : componentCopy(component, localePreference).label
  }, [dashboard, localePreference])
  const strategyName = (typeId: string): string => {
    const component = dashboard === null ? undefined : strategyOf(dashboard, typeId)
    return component === undefined ? typeId : componentCopy(component, localePreference).label
  }
  const switchedOff = useMemo(() => {
    const entries = dashboard?.entries ?? []
    const enabled = new Set(entries.filter(entry => entry.enabled).map(layerOf))
    const managedPackages = new Set(entries.map(entry => entry.packageName))
    for (const source of dashboard?.sources ?? []) {
      if (!managedPackages.has(source.packageName)) enabled.add(source.sourceTypeId)
    }
    return new Set(entries.filter(entry => !entry.enabled).map(layerOf)
      .filter((id): id is string => id !== undefined && !enabled.has(id)))
  }, [dashboard])
  const savedLayers = settingsSnapshot.value?.memoryTopology?.layers
  const configuredLayers = status?.memorySystem?.configuration.layers
  const disabledTypes = useMemo(() => new Set([...new Set([...Object.keys(configuredLayers ?? {}), ...Object.keys(savedLayers ?? {}), ...switchedOff])]
    .filter(id => (savedLayers?.[id]?.enabled ?? configuredLayers?.[id]?.enabled) === false || switchedOff.has(id))), [configuredLayers, savedLayers, switchedOff])
  const focusPage = focusType === undefined || disabledTypes.has(focusType) ? undefined : sourcePageEntries.find(entry => entry.navigation?.primary ?? true)
  const home: Page = focusPage === undefined ? 'status' : `source:${focusPage.id}`
  const accepts = useCallback((target: string): boolean => target === 'status' ? focusType === undefined : shows(target.split('/')[0]!), [focusType, shows])
  const { page, navigationInput, openTab, sourceNavigationEntries } = useWorkspaceNavigation({
    sessionId, viewContextKey: surfaceScopeKey, resetViewportScroll, sourceCatalog, sourcePageEntries, visibleSourcePages, managedSourceTypes, stoppedTypes, disabledTypes, dashboard, sourceName, showWorkspaceToast, accepts, home,
  })
  const focused = focusType !== undefined
  const wantsFullStatus = !focused && page === 'status'
  const wantsFullStatusRef = useRef(wantsFullStatus)
  wantsFullStatusRef.current = wantsFullStatus
  const reloadStatus = useCallback(() => loadStatus(() => wantsFullStatusRef.current), [loadStatus])
  useEffect(() => { if (active) void reloadStatus() }, [active, reloadStatus])
  useEffect(() => { if (active && wantsFullStatus) ensureFullStatus() }, [active, ensureFullStatus, wantsFullStatus])

  const currentView = useRef({ active, client, viewContextKey })
  currentView.current = { active, client, viewContextKey }
  const viewMounted = useRef(true)
  useEffect(() => { viewMounted.current = true; return () => { viewMounted.current = false } }, [])
  const isBoundView = useCallback(() => viewMounted.current && currentView.current.client === client && currentView.current.viewContextKey === viewContextKey, [client, viewContextKey])
  const isCurrentView = useCallback(() => currentView.current.active && isBoundView(), [isBoundView])
  const assertCurrentView = useCallback(() => { if (!isBoundView()) throw new Error('Source page is unmounted or its view context changed') }, [isBoundView])
  const latestProviderConnectionsRef = useRef(settingsSnapshot.value?.persistenceStrategy?.providerConnections)
  latestProviderConnectionsRef.current = settingsSnapshot.value?.persistenceStrategy?.providerConnections
  const skillsEvolutionSetting = skillsSnapshot.value?.evolution ?? DEFAULT_SKILLS_CONFIG.evolution
  const memoSkillsPreferences = useMemo(() => (
    skillsScope === undefined || skillsSnapshot.status !== 'ready' ? undefined : {
      value: { evolution: skillsEvolutionSetting } as JsonValue,
      writable: skillsSnapshot.writable,
      replace: async (value: JsonValue) => {
        assertCurrentView()
        const evolution = jsonRecord(value)?.evolution
        if (typeof evolution !== 'boolean') throw new Error('Skills preferences take evolution as a boolean')
        await skillsScope.mutate([{ op: 'set', path: ['evolution'], value: evolution }])
      },
    }
  ), [assertCurrentView, skillsEvolutionSetting, skillsScope, skillsSnapshot.status, skillsSnapshot.writable])
  const rawPersistenceStrategy = settingsSnapshot.value?.persistenceStrategy
  const memoMemorySpacesPreferences = useMemo(() => ({
    value: {
      persistenceStrategy: {
        ...rawPersistenceStrategy,
        providerConnections: isRecord(rawPersistenceStrategy?.providerConnections) ? rawPersistenceStrategy.providerConnections : {},
      },
    } as unknown as JsonValue,
    writable: settingsSnapshot.writable,
    replace: async (value: JsonValue) => {
      assertCurrentView()
      const requested = jsonRecord(value)?.persistenceStrategy
      const strategy = requested === undefined ? undefined : jsonRecord(requested)
      if (strategy === undefined) throw new Error('Persistence strategy preferences must be an object')
      const connections = jsonRecord(strategy.providerConnections ?? {}) ?? {}
      const merged = { ...latestProviderConnectionsRef.current }
      for (const [id, fields] of Object.entries(connections)) merged[id] = { ...merged[id], ...jsonRecord(fields) } as NonNullable<typeof merged[string]>
      await settingsScope.mutate([{ op: 'set', path: ['persistenceStrategy'], value: { ...strategy, providerConnections: merged } }])
    },
  }), [assertCurrentView, rawPersistenceStrategy, settingsScope, settingsSnapshot.writable])
  const mutate = useCallback(() => { if (!isCurrentView()) return; setCatalogRevision(value => value + 1); void reloadStatus() }, [isCurrentView, reloadStatus])
  const refreshAll = useCallback(() => { if (!isCurrentView()) return; setCatalogRevision(value => value + 1); setDashboardRevision(value => value + 1); void reloadStatus() }, [isCurrentView, reloadStatus])
  const [refreshKey, setRefreshKey] = useState(0)
  const refreshPage = useCallback(() => { setRefreshKey(value => value + 1); refreshAll() }, [refreshAll])
  const seenComponents = useRef(componentRevision)
  useEffect(() => {
    if (!active || componentRevision === seenComponents.current) return
    seenComponents.current = componentRevision
    refreshPage()
  }, [active, componentRevision, refreshPage])
  const seenSettings = useRef({ revision: settingsSnapshot.revision, context: viewContextKey })
  useEffect(() => {
    if (!active) return
    const seen = seenSettings.current
    seenSettings.current = { revision: settingsSnapshot.revision, context: viewContextKey }
    if (seen.revision !== settingsSnapshot.revision && seen.context === viewContextKey) refreshAll()
  }, [active, settingsSnapshot.revision, viewContextKey, refreshAll])
  const activationEnabled = status?.writeEnabled === true
  const writeEnabled = activationEnabled && settingsSnapshot.status === 'ready' && settingsSnapshot.writable
  const remoteReadOnly = activationEnabled && settingsSnapshot.status === 'ready' && !settingsSnapshot.writable && isRemoteConnection(connection)
  const workspaceContext = status?.workspaceContext
  const storageMode = workspaceContext?.mode ?? status?.storage?.activeKind ?? configuredStorageScope(settingsSnapshot.value)
  const storageModeText = storageScopeLabel(t, storageMode)
  const showWorkspacePicker = (isWorkspaceStorageScope(storageMode) || workspaceContext?.workspaces?.some(workspace => workspace.participation.excluded))
    && workspaceSelection !== undefined && workspaceSelection.options.length > 0
  const workspaceDiverged = workspaceContext !== undefined && isWorkspaceStorageScope(workspaceContext.mode) && !workspaceContext.aligned
  const canAlignWorkspace = workspaceDiverged && workspaceSelection?.effectiveWorkspaceId !== undefined
  const workspaceDifference = workspaceContext === undefined
    ? ''
    : `${t('workspace.selectedRoot', { root: workspaceContext.selectedRoot })}; ${t('workspace.effectiveRoot', { root: workspaceContext.effectiveRoot })}`
  const workspaceParticipation = workspaceContext?.participation
  const excludedWorkspaceIds = new Set(workspaceContext?.workspaces?.filter(workspace => workspace.participation.excluded).map(workspace => workspace.id))
  const workspacePicker = showWorkspacePicker && <SelectField inline size="sm" className={appearanceClass(css.workspacePicker, sidebarCss.workspacePicker)} label={t('workspace.viewing')} ariaLabel={t('workspace.selectorAria')} value={workspaceSelection.selectedWorkspaceId ?? ''} options={workspaceSelection.options.map(workspace => ({ value: workspace.id, label: excludedWorkspaceIds.has(workspace.id) ? `${workspace.title} · ${t('workspace.excluded')}` : workspace.title }))} onChange={workspaceSelection.onSelect} />
  const notice = compositionNotice(status?.memorySystem, t)
  const memoryOff = status?.memorySystem !== undefined && !status.memorySystem.serving
  const composingType = status?.memorySystem?.serving === true ? status.memorySystem.strategyTypeId : undefined
  const composingLabel = composingType === undefined ? undefined : strategyName(composingType)
  const statusTone: StateDotState = status === null && statusLoading ? 'ongoing'
    : statusError !== null || notice?.tone === 'error' || status?.healthy === false && notice === undefined ? 'error'
      : notice !== undefined ? 'warning' : 'done'
  const connectionLabel = status === null && statusLoading
    ? t('header.checking')
    : notice?.tone === 'error'
      ? t('status.memoryOff')
      : status?.healthy !== true
        ? t('header.unavailable')
        : (t('header.connected'))
  const instancesByType = useMemo(() => {
    const grouped = new Map<string, MemorySourceManagementInstance[]>()
    for (const source of sourceInstances) {
      const list = grouped.get(source.sourceTypeId)
      if (list === undefined) grouped.set(source.sourceTypeId, [source])
      else list.push(source)
    }
    return grouped
  }, [sourceInstances])
  const allInstancesFor = (sourceTypeId: string): MemorySourceManagementInstance[] => instancesByType.get(sourceTypeId) ?? EMPTY_SOURCE_MANAGEMENT_INSTANCES
  const instancesFor = (sourceTypeId: string): MemorySourceManagementInstance[] => allInstancesFor(sourceTypeId)
  const renderSourceContribution = (entryId: string): ReactNode => {
    const sourceTypeId = entryId.split('/')[0]!
    const instances = instancesFor(sourceTypeId)
    const selectedKey = selectedSourceInstances[sourceTypeId]
    const selected = instances.find(instance => instance.sourceInstanceKey === selectedKey) ?? instances.find(instance => isDefaultSourceInstance(instance.sourceInstanceKey, sourceTypeId)) ?? instances[0]
    if (selected === undefined || renderSlot === undefined) return null
    if (disabledTypes.has(sourceTypeId)) return <SourceDisabledPage title={sourceName(sourceTypeId, selected.management.label)} onOpenConfiguration={openConfiguration} />
    const management = sourceManagementClients.get(selected.sourceInstanceKey)
    const skillsPreferences = sourceTypeId !== SKILLS_SOURCE_TYPE ? undefined : memoSkillsPreferences
    const openSettings = openConfiguration === undefined ? undefined : (section?: string) => { requestComponentPage(selected.packageName, section); openConfiguration() }
    const preferences = skillsPreferences ?? (!isDefaultSourceInstance(selected.sourceInstanceKey, 'memory-spaces') ? undefined : memoMemorySpacesPreferences)
    return renderSlot(MNEMON_SOURCE_PAGE_SLOT, {
      sourceTypeId, sourceInstanceKey: selected.sourceInstanceKey, sourceInstances: instances, writable: writeEnabled, locale, active,
      ...(management === undefined ? {} : { management }),
      ...(sessionId === undefined ? {} : { sessionId }), ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(navigationInput?.page === entryId ? { navigationInput: navigationInput.value } : {}),
      ...(preferences === undefined ? {} : { preferences }), onRefresh: mutate, refreshKey, onResetScroll: resetViewportScroll, onRevealElement: revealElement,
      ...(onClose === undefined ? {} : { onReturnToConversation: onClose }),
      ...(openSettings === undefined ? {} : { onOpenSettings: openSettings }),
      ...(focusType === undefined ? {} : { standalone: true }),
    }, { only: entryId })
  }
  const activeStoppedType = stoppedSourceTypeId(page)
  const stoppedTitle = (sourceTypeId: string): string => sourceName(sourceTypeId, sourceNavigationEntries.find(entry => entry.page === page)?.label)
  const layerState = useCallback((sourceTypeId: string): LayerState => disabledTypes.has(sourceTypeId) ? 'off'
    : !stoppedTypes.has(sourceTypeId) ? 'on' : memoryOff ? 'memory-off' : 'stopped', [disabledTypes, memoryOff, stoppedTypes])
  const configuredLayerMap = status?.memorySystem?.configuration.layers
  const layerIds = useMemo(() => Object.keys(configuredLayerMap ?? {}), [configuredLayerMap])
  const headerLayers = useMemo(() => layerIds.map(id => ({ id, label: sourceName(id), state: layerState(id) })), [layerIds, layerState, sourceName])
  const componentCards = useMemo<ComponentCard[]>(() => {
    const navPageBySourceType = new Map<string, Page>()
    for (const entry of sourceNavigationEntries) {
      if (entry.primary && entry.sourceTypeId !== undefined && !navPageBySourceType.has(entry.sourceTypeId)) {
        navPageBySourceType.set(entry.sourceTypeId, entry.page)
      }
    }
    if (dashboard === null) {
      return layerIds.map(id => {
        const targetPage = navPageBySourceType.get(id)
        return {
          key: id, packageName: 'dsh-mnemon-source-' + id, label: sourceName(id), enabled: layerState(id) !== 'off', state: layerState(id),
          ...(targetPage === undefined ? {} : { onSelect: () => openTab(targetPage) }),
        }
      })
    }
    const sourceComponents = dashboard.entries.filter(entry =>
      entry.roles.includes('source') && (entry.enabled || entry.packageName !== 'dsh-mnemon-source-mneko'))
    const layerOrder = new Map(layerIds.map((id, index) => [id, index]))
    const rank = (entry: MemoryPluginEntryView): number => layerOrder.get(layerOf(entry) ?? '') ?? layerIds.length
    return [...sourceComponents].sort((left, right) => rank(left) - rank(right)).map(entry => {
      const layerId = layerOf(entry)
      const targetPage = layerId === undefined ? undefined : navPageBySourceType.get(layerId)
      return {
        key: entry.entryId, packageName: entry.packageName, label: componentCopy(entry, localePreference).label, enabled: entry.enabled,
        state: !entry.enabled ? 'off' : layerId === undefined ? (memoryOff ? 'memory-off' : 'stopped') : layerState(layerId),
        ...(targetPage === undefined ? {} : { onSelect: () => openTab(targetPage) }),
      }
    })
  }, [dashboard, layerIds, layerState, localePreference, memoryOff, openTab, sourceName, sourceNavigationEntries])
  const renderCard = useCallback((card: ComponentCard): ReactNode => renderSlot === undefined ? <strong>{t('board.running')}</strong> : renderSlot(MNEMON_COMPONENT_STATUS_SLOT, {
    component: { packageName: card.packageName, label: card.label, enabled: card.enabled }, language: locale,
    ...(sessionId === undefined ? {} : { sessionId }), ...(workspaceId === undefined ? {} : { workspace: { id: workspaceId } }),
  }, { entryKey: card.packageName, fallback: <strong>{t('board.running')}</strong> }), [locale, renderSlot, sessionId, t, workspaceId])
  const areaName = useCallback((kind: StorageAreaInventory['kind']): string => {
    const sourceTypeId = AREA_SOURCES[kind]
    return sourceTypeId === undefined ? storageAreaLabel(t, kind) : sourceName(sourceTypeId, storageAreaLabel(t, kind))
  }, [sourceName, t])
  const handleStatusRefresh = useCallback(() => { void loadStatus(true) }, [loadStatus])
  const activeSourcePageId = sourcePageEntryId(page)
  const activeSourcePage = activeSourcePageId === undefined ? undefined : visibleSourcePages.find(entry => entry.id === activeSourcePageId)
  const activeSourceInstances = activeSourcePage === undefined ? [] : instancesFor(activeSourcePage.sourceTypeId)
  const activeSelectedKey = activeSourcePage === undefined ? undefined : selectedSourceInstances[activeSourcePage.sourceTypeId]
  const activeSelectedInstance = activeSourceInstances.find(instance => instance.sourceInstanceKey === activeSelectedKey) ?? activeSourceInstances.find(instance => isDefaultSourceInstance(instance.sourceInstanceKey, activeSourcePage?.sourceTypeId ?? '')) ?? activeSourceInstances[0]
  const customSourcePage = activeSourcePage === undefined || activeSelectedInstance === undefined ? null : <div className={css.page} data-source-page={activeSourcePage.id}>
    {activeSourceInstances.length > 1 && <SelectField inline size="sm" className={css.workspacePicker} label={t('sourcePage.instance')} ariaLabel={t('sourcePage.instanceAria')} value={activeSelectedInstance.sourceInstanceKey} options={activeSourceInstances.map(instance => ({ value: instance.sourceInstanceKey, label: instance.management.label, detail: instance.sourceInstanceKey }))} onChange={value => setSelectedSourceInstances(current => ({ ...current, [activeSourcePage.sourceTypeId]: value }))} />}
    {renderSourceContribution(activeSourcePage.id)}
  </div>
  const activeManagedSourceTypeId = managedSourceTypeId(page)
  const activeManagedSourceInstances = activeManagedSourceTypeId === undefined ? [] : allInstancesFor(activeManagedSourceTypeId)
  const activeManagedSelectedKey = activeManagedSourceTypeId === undefined ? undefined : selectedSourceInstances[activeManagedSourceTypeId]
  const activeManagedSourceInstance = activeManagedSourceInstances.find(instance => instance.sourceInstanceKey === activeManagedSelectedKey) ?? activeManagedSourceInstances[0]
  const managedSourcePageContent = activeManagedSourceTypeId === undefined || activeManagedSourceInstance === undefined ? null : <SourceManagementPage
    instance={activeManagedSourceInstance}
    instances={activeManagedSourceInstances}
    {...(sourceManagementClients.get(activeManagedSourceInstance.sourceInstanceKey) === undefined ? {} : { management: sourceManagementClients.get(activeManagedSourceInstance.sourceInstanceKey)! })}
    onSelect={sourceInstanceKey => setSelectedSourceInstances(current => ({ ...current, [activeManagedSourceTypeId]: sourceInstanceKey }))}
    onMutate={mutate}
  />

  const focusPackage = focusType === undefined ? undefined : instancesByType.get(focusType)?.[0]?.packageName
  const openSettings = openConfiguration === undefined ? undefined
    : focusPackage === undefined ? (focusType === undefined ? openConfiguration : undefined)
      : () => { requestComponentPage(focusPackage); openConfiguration() }
  return (
    <main ref={shellRef} className={appearanceClass(css.shell, sidebarCss.shell)} data-dsh-plugin="dsh-mnemon" data-dsh-part="mnemon-view" data-mnemon-surface={surface} data-mnemon-focus={focusType}>
      <header className={appearanceClass(css.masthead, sidebarCss.masthead)} data-window-drag={titleBar || undefined}>
        {onClose !== undefined && <button type="button" className={appearanceClass(css.ghostButton, css.backButton)} onClick={onClose} aria-label={t('header.backToConversation')}><IconChevronLeftOutline14 size={14} /><span>{t('header.backToConversation')}</span></button>}
        <div className={appearanceClass(css.brand, sidebarCss.brand)}>
          <h1>{focus?.title ?? t('tab.label')}</h1>
          {surface === 'sidebar' && <>
            <span className={css.storageMode} aria-label={t('workspace.storageModeAria', { mode: storageModeText })}><span>{t('workspace.storageMode')}</span><strong>{storageModeText}</strong></span>
            {workspacePicker}
            {canAlignWorkspace && <MnemonTooltip label={workspaceDifference} side="bottom" maxWidth={380}><div className={appearanceClass(css.workspaceMismatch, sidebarCss.workspaceMismatch)} role="status" aria-label={`${t('workspace.mismatchTitle')}. ${workspaceDifference}`}><span>{t('workspace.mismatchShort')}</span><button type="button" onClick={workspaceSelection.onAlign}>{t('workspace.align')}</button></div></MnemonTooltip>}
          </>}
        </div>
        <div className={appearanceClass(css.headerActions, sidebarCss.headerActions)}>{headerActions}<div className={appearanceClass(css.statusCluster, sidebarCss.statusCluster)}>{!focused && <CompositionStatus tone={statusTone} label={connectionLabel} strategy={composingLabel} layers={headerLayers} onOpen={openConfiguration} />}<MnemonTooltip label={t('common.refresh')} side="bottom"><button type="button" className={css.iconButton} data-loading={statusLoading ? '' : undefined} disabled={statusLoading} onClick={refreshPage} aria-label={t('common.refresh')}><IconRefreshOutlineRegular size={16} /></button></MnemonTooltip></div>{openSettings !== undefined && <MnemonTooltip label={t('header.configure')} side="bottom" align="end"><button type="button" className={css.iconButton} onClick={openSettings} aria-label={t('header.configure')}><IconSettingsOutlineRegular size={16} /></button></MnemonTooltip>}</div>
      </header>
      <Reveal>{sourceCatalogState.contextKey === surfaceScopeKey && sourceCatalogState.error !== null && <div className={css.alert} role="alert">{sourceCatalogState.error}</div>}</Reveal>
      <Reveal>{(statusError !== null || status?.healthy === false && notice === undefined) && <div className={css.alert} role="alert"><strong>{t('header.notReady')}</strong><span>{statusError ?? status?.error}</span></div>}</Reveal>
      <Reveal className={css.notice}>{!focused && statusError === null && notice !== undefined && <Callout tone={notice.tone === 'error' ? 'error' : 'warning'} title={notice.title}
        actions={openConfiguration === undefined ? undefined : <Button variant="outline" size="sm" onClick={openConfiguration}>{t('common.openConfiguration')}</Button>}>
        {notice.detail}
      </Callout>}</Reveal>
      <Reveal className={css.notice}>{status?.restartPending !== undefined && <RestartReminder pending={status.restartPending} />}</Reveal>
      {workspaceToast.element}
      <Reveal>{Boolean(workspaceParticipation?.excluded) && <div className={css.alert} role="status"><strong>{t('workspace.excluded')}</strong><span>{t('workspace.excludedDetail')}</span></div>}</Reveal>
      <Reveal>{(workspaceParticipation?.invalidEntries?.length ?? 0) > 0 && <div className={css.alert} role="status">{t('workspace.invalidExclusions', { count: workspaceParticipation!.invalidEntries!.length })}</div>}</Reveal>
      <Reveal>{workspaceParticipation?.reason === 'workspace-unavailable' && <div className={css.alert} role="status">{t('workspace.unavailable')}</div>}</Reveal>
      <Reveal>{(remoteReadOnly || (!focused && Boolean(status?.lifecycle?.current?.idleReviewBlocked))) && <OrdinaryNotices remoteReadOnly={remoteReadOnly} reviewPaused={focused ? undefined : status?.lifecycle?.current?.idleReviewBlocked} />}</Reveal>
      <Reveal>{!focused && status?.memorySystem?.workflows !== undefined && (!status.memorySystem.workflows.idleReview || !status.memorySystem.workflows.runtimeCapacity) && <BackgroundWorkflowNotice workflows={status.memorySystem.workflows} />}</Reveal>
      <Reveal>{!focused && status?.lifecycle?.current?.idleReviewWatermark !== undefined && <div className={css.alert} role={status.lifecycle.current.idleReviewWatermark.state === 'error' ? 'alert' : 'status'}>
        <span>{t('status.reviewWatermarkUsage', { attempts: status.lifecycle.current.idleReviewAttempts ?? 0, max: status.lifecycle.current.idleReviewWatermark.maxPerSession, restored: status.lifecycle.current.idleReviewWatermark.restoredAttempts })}</span>
        {status.lifecycle.current.idleReviewWatermark.state === 'error' ? <>
          <strong>{t('status.reviewWatermarkPaused')}</strong>
          <span>{t('status.reviewWatermarkRecovery')}</span>
        </> : status.lifecycle.current.nextReviewAt !== undefined && <span>{t('status.reviewWatermarkNext', { time: new Date(status.lifecycle.current.nextReviewAt).toLocaleString(locale) })}</span>}
      </div>}</Reveal>
      <Reveal>{!focused && status?.lifecycle?.globalReviewBudget !== undefined && (status.lifecycle.globalReviewBudget.maxConcurrent > 0 || status.lifecycle.globalReviewBudget.globalMaxPerHour > 0 || status.lifecycle.globalReviewBudget.globalMaxPerDay > 0) && <div className={css.alert} role="status" aria-label={t('status.reviewGlobalBudgetTitle')}>
        <strong>{t('status.reviewGlobalBudgetTitle')}</strong>
        <span>{[
          status.lifecycle.globalReviewBudget.maxConcurrent > 0 ? t('status.reviewGlobalConcurrent', { active: status.lifecycle.globalReviewBudget.active, max: status.lifecycle.globalReviewBudget.maxConcurrent }) : undefined,
          status.lifecycle.globalReviewBudget.globalMaxPerHour > 0 ? t('status.reviewGlobalHourly', { attempts: status.lifecycle.globalReviewBudget.attemptsLastHour, max: status.lifecycle.globalReviewBudget.globalMaxPerHour }) : undefined,
          status.lifecycle.globalReviewBudget.globalMaxPerDay > 0 ? t('status.reviewGlobalDaily', { attempts: status.lifecycle.globalReviewBudget.attemptsLastDay, max: status.lifecycle.globalReviewBudget.globalMaxPerDay }) : undefined,
          status.lifecycle.globalReviewBudget.deferred > 0 ? t('status.reviewGlobalDeferred', { count: status.lifecycle.globalReviewBudget.deferred }) : undefined,
        ].filter((part): part is string => part !== undefined).join(' · ')}</span>
        {status.lifecycle.globalReviewBudget.nextAvailableAt !== undefined && <span>{t('status.reviewGlobalNext', { time: new Date(status.lifecycle.globalReviewBudget.nextAvailableAt).toLocaleString(locale) })}</span>}
      </div>}</Reveal>
      <Reveal>{!focused && status?.lifecycle?.current?.lastError !== undefined && <div className={css.alert} role="alert" aria-label={t('status.reviewFailed')}>
        <strong>{t('status.reviewFailed')}</strong>
        <span>{status.lifecycle.current.lastError}</span>
        <span>{t('status.reviewFailedDetail')}</span>
        {status.lifecycle.current.lastReviewFailure?.status === 'partial' && <>
          <strong>{t('status.reviewPartial')}</strong>
          <span>{t('status.reviewRun', { id: status.lifecycle.current.lastReviewFailure.runId ?? '' })}</span>
          <ul>{status.lifecycle.current.lastReviewFailure.receipts.map((receipt, index) => <li key={index}>{[receipt.tool, receipt.action, receipt.documentId, receipt.target, receipt.revision].filter(Boolean).join(' · ')}</li>)}</ul>
        </>}
        {/CONTEXT_WINDOW_EXCEEDED|exceed(?:s|ed)? (?:the )?(?:available )?context (?:size|window)/iu.test(status.lifecycle.current.lastError) && <span>{t('status.reviewContextWindow')}</span>}
      </div>}</Reveal>
      <div className={css.workspace}>
        {!focused && <WorkspaceNavigation page={page} onSelect={openTab} sourcePages={sourceNavigationEntries} disabledTypes={disabledTypes} memoryOff={memoryOff} />}
        <section key={surfaceScopeKey} className={appearanceClass(css.canvas, sidebarCss.canvas)} ref={canvasRef} data-testid="mnemon-canvas" data-lock-page-header={(activeSourcePage?.navigation?.stickyHeader !== false) ? '' : undefined}>
          {page === 'status' && focus !== undefined && disabledTypes.has(focus.sourceTypeId) && <SourceDisabledPage title={focus.title} onOpenConfiguration={openConfiguration} />}
          {page === 'status' && !focused && <WorkbenchStatusContext.Provider value={status}>
            <StatusPage client={client} status={status} loading={statusLoading} writeEnabled={writeEnabled} attention={notice !== undefined}
              components={componentCards} renderCard={renderCard} areaName={areaName} onRefresh={handleStatusRefresh} onOpenConfiguration={openConfiguration} />
          </WorkbenchStatusContext.Provider>}
          {activeManagedSourceInstance !== undefined && managedSourcePageContent}
          {activeSourcePage !== undefined && customSourcePage}
          {activeStoppedType !== undefined && (disabledTypes.has(activeStoppedType)
            ? <SourceDisabledPage title={stoppedTitle(activeStoppedType)} onOpenConfiguration={openConfiguration} />
            : <SourceStoppedPage title={stoppedTitle(activeStoppedType)} memoryOff={memoryOff} onOpenConfiguration={openConfiguration} />)}
        </section>

      </div>
    </main>
  )
}
