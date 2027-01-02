import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Button, SegmentedTabs, Tag, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  normalizeDisplayMode,
  type ClientConnectionHandle,
  type ClientSettingsScope,
  type Config,
  type InteractionConfig,
  type MemoryCompositionStatus,
} from "../host/protocol.ts"
import type { MemoryPluginEntryView } from '../host/view-protocol.ts'
import { MnemonClient } from './api.ts'
import { isRemoteConnection } from './remote-rpc.ts'
import { CompositionBoard, compositionUnavailable, usePageTrail, type ComponentSettingsRenderer, type LayerSettings } from './CompositionBoard.tsx'
import { subscribeComponentPage, takeComponentPageRequest } from './component-page-request.ts'
import { entryByPackage } from './component-model.ts'
import { componentCopy } from './component-copy.ts'
import { useViewFeedback } from './view-feedback.tsx'
import { SelectRow, ToggleRow } from './settings-controls.tsx'
import { useLive, useScope, WriteFailure } from './settings-panel.tsx'
import { TaskAgentModelRows, useTaskAgentModel } from './task-agent-model.tsx'
import { useViewStore } from './view-store.ts'
import css from './MnemonSettingsCard.module.css'
import { isRecord } from './is-record.ts'
import { translateFor, type MnemonTranslate } from './locales.ts'
import { useLocalePreference } from './page-kit.tsx'
import { usePackTarget } from './MnemonPackSection.tsx'
import { MnemonStorageSection } from './MnemonStorageSection.tsx'
import type { MnemonDirectoryPicker } from './picker.ts'
import type { MnemonChangeSignal } from './change-signal.ts'
import type { MnemonComponentListSeat } from './component-list-seat.ts'
import type { MnemonRowHeadSeat, RowHeadTargets } from './row-head.tsx'
import type { MnemonSettingsTabSeat, SettingsTab } from './settings-tab-seat.ts'
import { Heading } from './heading-level.tsx'

export interface ComponentSettingsSource {
  has(packageName: string): boolean
  render(entry: MemoryPluginEntryView, page: { enabled: boolean; label: string; writable: boolean; language: string; sessionId?: string; workspace?: { id: string; label?: string }; section?: string }): ReactNode
}

export interface MnemonSettingsCardProps {
  scope: ClientSettingsScope<Config>
  interactionScope?: ClientSettingsScope<InteractionConfig>
  connection?: ClientConnectionHandle
  directoryPicker?: MnemonDirectoryPicker
  sessionId?: string
  workspaceId?: string
  workspaceLabel?: string
  t?: MnemonTranslate
  language?: string
  componentChanges?: Pick<MnemonChangeSignal, 'subscribe' | 'getSnapshot' | 'bump'>
  componentSettings?: ComponentSettingsSource
  component?: string
  componentList?: Pick<MnemonComponentListSeat, 'subscribe' | 'getSnapshot'>
  rowHead?: MnemonRowHeadSeat
  settingsTab?: MnemonSettingsTabSeat
}

const NO_CHANGE_SIGNAL: Pick<MnemonChangeSignal, 'subscribe' | 'getSnapshot' | 'bump'> = { subscribe: () => () => {}, getSnapshot: () => 0, bump: () => {} }
const NO_HEADS: ReadonlyMap<string, RowHeadTargets> = new Map()
const NO_ROW_HEADS = { subscribe: () => () => {}, getSnapshot: () => NO_HEADS }
const NO_COMPONENT_LIST: Pick<MnemonComponentListSeat, 'subscribe' | 'getSnapshot'> = { subscribe: () => () => {}, getSnapshot: () => undefined }

function dataRelevantConfigKey(status: 'loading' | 'ready' | 'unavailable', value: Config | undefined): string {
  if (status === 'loading') return 'loading'
  if (status === 'unavailable') return 'unavailable'
  const record = value as (Config & { memoryView?: unknown }) | undefined
  return JSON.stringify([
    record?.storageScope ?? null,
    record?.dataDir ?? null,
    record?.customPackId ?? null,
    record?.customPacks ?? null,
    record?.excludedWorkspaces ?? null,
    record?.memoryTopology ?? null,
    record?.memoryView ?? null,
    record?.documents ?? null,
  ])
}

export function MnemonSettingsCard({ scope, interactionScope: suppliedInteractionScope, connection, directoryPicker, sessionId, workspaceId, workspaceLabel, language = 'zh', t: translate, componentChanges = NO_CHANGE_SIGNAL, componentSettings, component, componentList = NO_COMPONENT_LIST, rowHead, settingsTab }: MnemonSettingsCardProps): JSX.Element | null {
  const localePreference = useLocalePreference(language)
  const t = useMemo(() => translate ?? translateFor(localePreference), [translate, localePreference])
  const interactionScope = suppliedInteractionScope ?? scope as unknown as ClientSettingsScope<InteractionConfig>
  const coreSnapshot = useScope(scope)
  const interactionSnapshot = useScope(interactionScope)
  const [targetRevision, setTargetRevision] = useState(0)
  const componentRevision = useSyncExternalStore(componentChanges.subscribe, componentChanges.getSnapshot, componentChanges.getSnapshot)
  const groupRowListed = useSyncExternalStore(componentList.subscribe, componentList.getSnapshot, componentList.getSnapshot) === true
  const rowHeads = useSyncExternalStore(rowHead?.subscribe ?? NO_ROW_HEADS.subscribe, rowHead?.getSnapshot ?? NO_ROW_HEADS.getSnapshot, rowHead?.getSnapshot ?? NO_ROW_HEADS.getSnapshot)
  const dataConfigKey = dataRelevantConfigKey(coreSnapshot.status, coreSnapshot.value)
  const seenDataConfig = useRef({ key: dataConfigKey, revision: 0 })
  if (seenDataConfig.current.key !== dataConfigKey) {
    seenDataConfig.current = { key: dataConfigKey, revision: seenDataConfig.current.revision + 1 }
  }
  const dataRevision = targetRevision + componentRevision + seenDataConfig.current.revision
  const sharedClient = useMemo(() => connection === undefined ? undefined : new MnemonClient(connection, sessionId, workspaceId), [connection, sessionId, workspaceId])
  const view = useViewStore(sharedClient, dataRevision)
  const pages = usePageTrail()
  const dashboard = view.state.dashboard
  const openPage = pages.open
  useEffect(() => {
    if (dashboard === null || component !== undefined) return
    const take = (): void => {
      const requested = takeComponentPageRequest()
      const entry = requested === undefined ? undefined : entryByPackage(dashboard, requested.packageName)
      if (entry !== undefined) openPage(entry.entryId, 'configuration', requested?.section)
    }
    take()
    return subscribeComponentPage(take)
  }, [dashboard, component, openPage])
  const layerSettings = useMemo<LayerSettings>(() => ({
    set: async (layerId, enabled) => {
      await scope.mutate([{ op: 'set', path: ['memoryTopology', 'layers', layerId, 'enabled'], value: enabled }])
      setTargetRevision(revision => revision + 1)
    },
  }), [scope])
  const root = useRef<HTMLElement | null>(null)
  const [localTab, setLocalTab] = useState<SettingsTab>(() => settingsTab?.getSnapshot() ?? 'composition')
  const subscribeTab = useCallback((listener: () => void) => settingsTab?.subscribe(listener) ?? (() => {}), [settingsTab])
  const getSeatTab = useCallback(() => settingsTab?.getSnapshot(), [settingsTab])
  const seatTab = useSyncExternalStore(subscribeTab, getSeatTab, getSeatTab)
  const tab = seatTab ?? localTab
  const setTab = useCallback((next: SettingsTab) => { setLocalTab(next); settingsTab?.choose(next) }, [settingsTab])
  const [storagePending, setStoragePending] = useState(false)
  const handleOpenComponent = useCallback((entry: MemoryPluginEntryView, section?: string) => {
    openPage(entry.entryId, 'configuration', section)
  }, [openPage])
  const handleStorageSaved = useCallback(() => {
    setTargetRevision(revision => revision + 1)
  }, [])
  const tabsId = useId()
  const revealBoard = useCallback(() => {
    flushSync(() => setTab('composition'))
    root.current?.querySelector<HTMLElement>('[data-mnemon-target="overview"]')?.focus({ preventScroll: true })
  }, [setTab])
  const feedbackToast = useViewFeedback(view, root, t, language, revealBoard)
  const [memorySystem, setMemorySystem] = useState<MemoryCompositionStatus | null>(null)
  const [memorySystemState, setMemorySystemState] = useState<'unavailable' | 'loading' | 'ready' | 'error'>(sharedClient === undefined ? 'unavailable' : 'loading')
  const topologyRequest = useRef(0)
  const { target } = usePackTarget(connection, sessionId, workspaceId, dataRevision, sharedClient)

  useEffect(() => {
    if (sharedClient === undefined) {
      topologyRequest.current += 1
      setMemorySystem(null)
      setMemorySystemState('unavailable')
      return
    }
    const request = topologyRequest.current + 1
    topologyRequest.current = request
    setMemorySystemState('loading')
    void sharedClient.memorySystem().then(descriptor => {
      if (topologyRequest.current !== request) return
      setMemorySystem(descriptor)
      setMemorySystemState('ready')
    }, () => {
      if (topologyRequest.current !== request) return
      setMemorySystem(null)
      setMemorySystemState('error')
    })
    return () => { topologyRequest.current += 1 }
  }, [sharedClient, dataRevision])

  const coreUser = useMemo(() => isRecord(coreSnapshot.user) ? coreSnapshot.user : {}, [coreSnapshot.user])
  const loading = coreSnapshot.status === 'loading' || interactionSnapshot.status === 'loading'
  const readOnly = (coreSnapshot.status === 'ready' && !coreSnapshot.writable)
    || (interactionSnapshot.status === 'ready' && !interactionSnapshot.writable)
  const display = useLive(normalizeDisplayMode(coreSnapshot.value?.displayMode), async value => { await scope.mutate([{ op: 'set', path: ['displayMode'], value }]) })
  const turnBar = useLive(interactionSnapshot.value?.turnBar !== false, async value => { await interactionScope.mutate([{ op: 'set', path: ['turnBar'], value }]) })
  const saveAction = useLive(interactionSnapshot.value?.saveAction !== false, async value => { await interactionScope.mutate([{ op: 'set', path: ['saveAction'], value }]) })
  const taskAgent = useTaskAgentModel({ scope, connection, sessionId, workspaceId })
  const confirmWrites = useLive(coreSnapshot.value?.confirmWrites === true, async value => { await scope.mutate([{ op: 'set', path: ['confirmWrites'], value }]) })

  const settingsRenderer = useMemo<ComponentSettingsRenderer | undefined>(() => componentSettings === undefined ? undefined : {
    has: packageName => componentSettings.has(packageName),
    render: (entry, writableNow, section) => componentSettings.render(entry, {
      enabled: entry.enabled, label: componentCopy(entry, localePreference).label, writable: writableNow, language,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(workspaceId === undefined ? {} : { workspace: { id: workspaceId, ...(workspaceLabel === undefined ? {} : { label: workspaceLabel }) } }),
      ...(section === undefined ? {} : { section }),
    }),
  }, [componentSettings, language, localePreference, sessionId, workspaceId, workspaceLabel])

  const unavailableScopes = [
    ...(coreSnapshot.status === 'unavailable' ? [scope] : []),
    ...(interactionScope !== scope && interactionSnapshot.status === 'unavailable' ? [interactionScope] : []),
  ]
  const readFailure = unavailableScopes.length > 0 && <>
    <p className={css.error} role="alert">{t('config.unavailable')} {coreSnapshot.error ?? interactionSnapshot.error}</p>
    {unavailableScopes.some(failed => failed.retry !== undefined) && (
      <Button variant="outline" size="sm" onClick={() => { for (const failed of unavailableScopes) void failed.retry?.() }}>
        {t('config.retry')}
      </Button>
    )}
  </>
  if (coreSnapshot.status === 'unavailable' && interactionSnapshot.status === 'unavailable') {
    return <section className={css.page} aria-label={t('config.aria')}>{readFailure}</section>
  }

  const coreDisabled = loading || !coreSnapshot.writable
  const readOnlyNotice = connection !== undefined && isRemoteConnection(connection) ? t('config.remoteReadOnly') : t('config.readOnly')
  const interactionDisabled = loading || !interactionSnapshot.writable
  if (component !== undefined) {
    return <section ref={root} className={css.page} aria-label={t('config.aria')} aria-busy={loading}>
      {readFailure}
      {readOnly && !loading && <p className={css.readOnlyNotice}>{readOnlyNotice}</p>}
      <CompositionBoard view={view} system={memorySystem} systemPending={memorySystemState === 'loading'} layers={layerSettings} readOnly={!coreSnapshot.writable} language={language} t={t}
        pages={pages} page={component} head={rowHeads.get(component)} {...(settingsRenderer === undefined ? {} : { componentSettings: settingsRenderer })} />
      {feedbackToast}
    </section>
  }
  const tabIds = (value: SettingsTab) => ({ tab: `${tabsId}-${value}-tab`, panel: `${tabsId}-${value}-panel` })
  const tabItem = (value: SettingsTab, label: string, pending = false): SegmentedTab<SettingsTab> => ({
    value, id: tabIds(value).tab, panelId: tabIds(value).panel,
    label: <span className={css.tabLabel}>
      <span className={css.tabText}>{label}</span>
      {pending && <><span className={css.tabPending} aria-hidden="true" /><span className={css.visuallyHidden}> {t('config.unsaved')}</span></>}
    </span>,
  })
  const storageTab = tabItem('storage', t('config.storageTitle'), storagePending)
  const generalTab = tabItem('general', t('config.generalTab'))
  const tabs: readonly [SegmentedTab<SettingsTab>, ...SegmentedTab<SettingsTab>[]] = compositionUnavailable(view, memorySystem)
    ? [storageTab, generalTab]
    : [tabItem('composition', t('config.compositionTab')), storageTab, generalTab]
  const shownTab = tabs.some(item => item.value === tab) ? tab : tabs[0].value
  const panelProps = (value: SettingsTab) => ({
    role: 'tabpanel', id: tabIds(value).panel, 'aria-labelledby': tabIds(value).tab,
    className: css.tabPanel, hidden: value !== shownTab,
  })
  return (
    <section ref={root} className={`${css.page} ${css.mainPage}`} aria-label={t('config.aria')} aria-busy={loading}>
      {readFailure}
      {loading ? <p className={css.loading} role="status">{t('common.loading')}</p> : <>
        {readOnly && <p className={css.readOnlyNotice}>{readOnlyNotice}</p>}
        <SegmentedTabs items={tabs} value={shownTab} onChange={setTab} label={t('config.sectionTabs')} className={css.tabs} />

        <div {...panelProps('composition')}>
          <CompositionBoard view={view} system={memorySystem} systemPending={memorySystemState === 'loading'} layers={layerSettings} readOnly={!coreSnapshot.writable} language={language} t={t}
            pages={pages} {...(settingsRenderer === undefined ? {} : { componentSettings: settingsRenderer })} />
        </div>

        <div {...panelProps('storage')}>
          <MnemonStorageSection scope={scope} value={coreSnapshot.value} user={coreUser} disabled={coreDisabled} dashboard={view.state.dashboard} target={target}
            {...(sharedClient === undefined ? {} : { client: sharedClient })}
            {...(directoryPicker === undefined ? {} : { directoryPicker })}
            {...(connection === undefined ? {} : { connection })} {...(sessionId === undefined ? {} : { sessionId })} {...(workspaceId === undefined ? {} : { workspaceId })}
            language={language} t={t} onOpen={handleOpenComponent} onSaved={handleStorageSaved}
            onDataChanged={componentChanges.bump} onDraftChange={setStoragePending} />
        </div>

        <div {...panelProps('general')}>
          <section className={css.section} data-settings-section="write-confirmation" aria-labelledby="mnemon-write-confirmation-heading">
            <div className={css.sectionHeading}><Heading id="mnemon-write-confirmation-heading">{t('config.memoryWriting')}</Heading></div>
            <div className={css.rows}>
              <ToggleRow id="mnemon-confirm-writes" label={t('config.confirmWrites')}
                badge={confirmWrites.value ? <Tag tone="warning">{t('config.confirmWritesBadge')}</Tag> : undefined}
                hint={t('config.confirmWritesHint')}
                checked={confirmWrites.value} disabled={coreDisabled} onChange={confirmWrites.set} />
            </div>
            <WriteFailure error={confirmWrites.failed} t={t} />
          </section>

          <section className={css.section} data-settings-section="task-agent" aria-labelledby="mnemon-task-agent-heading">
            <div className={css.sectionHeading}>
              <Heading id="mnemon-task-agent-heading">{t('config.taskAgentSectionTitle')}</Heading>
              <p>{t('config.taskAgentSectionDescription')}</p>
              {taskAgent.catalog.state === 'loading' && <span className={css.miniSpinner} aria-hidden="true" />}
            </div>
            <div className={css.rows}>
              <TaskAgentModelRows idPrefix="mnemon-card-task-agent" mode={taskAgent.choosing ? 'fixed' : taskAgent.route.mode} route={taskAgent.route}
                settled={taskAgent.settled} choosing={taskAgent.choosing} catalog={taskAgent.catalog.value} state={taskAgent.catalog.state}
                error={taskAgent.catalog.error} retry={taskAgent.retry} disabled={coreDisabled} onMode={taskAgent.setMode} onRoute={taskAgent.setRoute} t={t} />
            </div>
            <WriteFailure error={taskAgent.failed} t={t} />
          </section>

          <section className={css.section} aria-labelledby="mnemon-interface-heading">
            <div className={css.sectionHeading}><Heading id="mnemon-interface-heading">{t('config.interfaceTitle')}</Heading></div>
            <div className={css.rows}>
              <SelectRow id="mnemon-display" label={t('config.displayTitle')} value={display.value} disabled={coreDisabled} onChange={display.set} options={[
                { value: 'sidebar', label: t('config.displaySidebar'), detail: t('config.displaySidebarHint') },
                { value: 'builtin', label: t('config.displayBuiltin'), detail: t('config.displayBuiltinHint') },
              ]} />
              <ToggleRow id="mnemon-interaction-turn-bar" label={t('config.interactionTurnBar')} hint={t('config.interactionTurnBarHint')} checked={turnBar.value} disabled={interactionDisabled} onChange={turnBar.set} />
              <ToggleRow id="mnemon-interaction-save-action" label={t('config.interactionSaveAction')} hint={t('config.interactionSaveActionHint')} checked={saveAction.value} disabled={interactionDisabled} onChange={saveAction.set} />
            </div>
            <WriteFailure error={display.failed ?? turnBar.failed ?? saveAction.failed} t={t} />
          </section>
        </div>

        {groupRowListed && <p className={css.componentListNote}>{t('config.componentListNote')}</p>}

        {feedbackToast}
      </>}
    </section>
  )
}
