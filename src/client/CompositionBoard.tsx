import { memo, useCallback, useId, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular, IconLinkOutlineRegular, IconSearchOutlineRegular, IconSettingsOutlineRegular, StateDot, Switch, Tag, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MemoryCompositionStatus } from '../host/protocol.ts'
import type { MemoryPluginEntryView, MemoryPluginPreference, MemoryViewDashboard } from '../host/view-protocol.ts'
import { componentCopy, isExperimental, nameList } from './component-copy.ts'
import type { RowHeadTargets } from './row-head.tsx'
import { ComponentDetails, ComponentPage, MainChoice, type ComponentDetailsProps, type ComponentState } from './component-details.tsx'
import {
  componentModel,
  enhancementApplies,
  entriesById,
  entryByPackage,
  indexedLayerOf,
  mainPlan,
  relationsOf,
  sourceOf,
  switchPlan,
  unmetRequirements,
  type MemoryComponentModel,
  type SwitchPlan,
} from './component-model.ts'
import { useMountedRef } from './async-guard.ts'
import { ActionButton, Callout, Reveal, TARGET } from './feedback.tsx'
import { handleInputKeyDown } from './ime.ts'
import { MnemonTooltip } from './tooltip.tsx'
import type { MnemonKey, MnemonTranslate } from './locales.ts'
import css from './MnemonSettingsCard.module.css'
import { useLocalePreference } from './page-kit.tsx'
import { SettingSelect } from './settings-controls.tsx'
import { switchedEntries, type MnemonViewState, type MnemonViewStore } from './view-store.ts'
import { Heading } from './heading-level.tsx'

const ROLE_GROUPS: ReadonlyArray<{ role: string; title: MnemonKey }> = [
  { role: 'source', title: 'board.sources' },
  { role: 'strategy-extension', title: 'board.enhancements' },
]
const MIN_SEARCH_COMPONENTS = 8

type View = { store: MnemonViewStore; state: MnemonViewState }
type Name = (entry: MemoryPluginEntryView) => string

export interface ComponentSettingsRenderer {
  has(packageName: string): boolean
  render(entry: MemoryPluginEntryView, writable: boolean, section?: string): ReactNode
}

export interface PageTrail {
  trail: readonly string[]
  section?: string | undefined
  open(entryId: string, from: 'configuration' | 'page', section?: string): void
  back(): void
  close(): void
}

export function usePageTrail(): PageTrail {
  const [state, setState] = useState<{ trail: readonly string[]; section?: string | undefined }>({ trail: [] })
  const open = useCallback((entryId: string, from: 'configuration' | 'page', section?: string) => {
    const normalized = section?.trim() ? section.trim() : undefined
    setState(current => ({
      trail: from === 'page' ? current.trail.at(-1) === entryId ? current.trail : [...current.trail, entryId] : [entryId],
      ...(normalized === undefined ? {} : { section: normalized }),
    }))
  }, [])
  const back = useCallback(() => setState(current => ({ trail: current.trail.slice(0, -1) })), [])
  const close = useCallback(() => setState({ trail: [] }), [])
  return useMemo(() => ({
    trail: state.trail,
    ...(state.section === undefined ? {} : { section: state.section }),
    open,
    back,
    close,
  }), [state.trail, state.section, open, back, close])
}

export const PageLink = memo(function PageLink(props: { label: string; onOpen: () => void }): JSX.Element {
  return <button type="button" className={css.pageLink} aria-haspopup="dialog" onClick={props.onOpen}><span>{props.label}</span></button>
})

export const SettingsGear = memo(function SettingsGear(props: { label: string; onOpen: () => void }): JSX.Element {
  return <MnemonTooltip label={props.label} side="top">
    <button type="button" className={css.boardIconButton} aria-haspopup="dialog" aria-label={props.label} onClick={props.onOpen}>
      <IconSettingsOutlineRegular size={16} />
    </button>
  </MnemonTooltip>
})

export const ComponentChips = memo(function ComponentChips(props: { label?: string | undefined; chips: readonly { key: string; name: string; on: boolean; title: string; open: (() => void) | undefined }[] }): JSX.Element | null {
  if (props.chips.length === 0) return null
  return <span className={css.boardLinks}>
    {props.label !== undefined && <span className={css.boardLinksLabel}>{props.label}</span>}
    {props.chips.map(chip => chip.open === undefined
      ? <MnemonTooltip key={chip.key} label={chip.title} side="top"><span className={css.boardLink} data-on={chip.on ? '' : undefined}><IconLinkOutlineRegular size={12} />{chip.name}</span></MnemonTooltip>
      : <MnemonTooltip key={chip.key} label={chip.title} side="top"><button type="button" className={css.boardLink} aria-haspopup="dialog" data-on={chip.on ? '' : undefined} onClick={chip.open}>
        <IconLinkOutlineRegular size={12} />{chip.name}
      </button></MnemonTooltip>)}
  </span>
})

export interface LayerSettings {
  set(layerId: string, enabled: boolean): Promise<void>
}

function requestOf(plan: SwitchPlan): Record<string, MemoryPluginPreference> | undefined {
  return plan.changes === undefined ? undefined : Object.fromEntries(plan.changes.map(({ entry, enabled }) => [entry.entryId, { enabled, config: structuredClone(entry.config) }]))
}

export function chooseMain(store: MnemonViewStore, dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView): Promise<boolean> {
  const entries = requestOf(mainPlan(dashboard, entry))
  return entries === undefined ? Promise.resolve(false) : store.apply('strategy:' + entry.entryId, entry.typeId!, entries)
}

export function switchComponent(store: MnemonViewStore, dashboard: MemoryViewDashboard, entry: MemoryPluginEntryView, enabled: boolean): Promise<boolean> {
  const plan = switchPlan(dashboard, entry, enabled)
  return plan.changes === undefined ? Promise.resolve(false) : store.setEnabled('component:' + entry.entryId, plan.changes)
}

export async function switchLayer(view: View, system: MemoryCompositionStatus | null, layers: LayerSettings, layerId: string, on: boolean): Promise<void> {
  const dashboard = view.state.dashboard
  const component = dashboard === null ? undefined : sourceOf(dashboard, layerId)
  const saved = system?.configuration.layers[layerId]?.enabled !== false
  if (component === undefined || !component.writable) {
    if (saved !== on) await layers.set(layerId, on)
    return
  }
  if (on && !saved) await layers.set(layerId, true)
  if (component.enabled !== on) await switchComponent(view.store, dashboard!, component, on)
}

interface Relation {
  key: string
  name: string
  on: boolean
  title: string
  open: () => void
}

interface BoardItem {
  key: string
  entry: MemoryPluginEntryView | undefined
  label: string
  hint: string
  relations: Relation[]
  state: ComponentState | undefined
  checked: boolean
  disabled: boolean
  target: string
  onOpen: (() => void) | undefined
  onSwitch: (on: boolean) => void
}

const BoardRow = memo(function BoardRow(props: { item: BoardItem; configurable: boolean; t: MnemonTranslate }): JSX.Element {
  const { item, t } = props
  return <div className={css.boardRow} {...{ [TARGET]: item.target }}>
    <div className={css.boardRowLine}>
      <div className={css.settingCopy}>
        <span className={css.boardRowTitle}>
          {item.onOpen === undefined ? <strong>{item.label}</strong> : <PageLink label={item.label} onOpen={item.onOpen} />}
          {item.entry !== undefined && isExperimental(item.entry) && <Tag tone="info">{t('board.experimental')}</Tag>}
        </span>
        {item.hint !== '' && <small>{item.hint}</small>}
        <ComponentChips chips={item.relations} />
      </div>
      <div className={css.boardControl}>
        {item.state !== undefined && <StateLabel state={item.state} />}
        {item.onOpen !== undefined && props.configurable && <SettingsGear label={t('options.aria', { component: item.label })} onOpen={item.onOpen} />}
        <Switch className={css.switch} checked={item.checked} label={item.label} disabled={item.disabled} onChange={item.onSwitch} />
      </div>
    </div>
  </div>
})

function StateLabel(props: { state: ComponentState }): JSX.Element {
  const { state } = props
  return <span className={css.boardState} data-tone={state.pending === true ? 'ongoing' : state.tone}>
    {state.pending === true
      ? <><StateDot state="ongoing" /><TextShimmer active>{state.text}</TextShimmer></>
      : <>{state.tone !== undefined && <StateDot state={state.tone} />}<span>{state.text}</span></>}
  </span>
}

interface Problem {
  tone: 'error' | 'warning' | 'idle'
  text: string
  actions: Array<{ key: string; label: string; primary?: boolean; run: () => void }>
}

export interface CompositionBoardProps {
  view: View
  system: MemoryCompositionStatus | null
  layers: LayerSettings
  systemPending?: boolean
  componentSettings?: ComponentSettingsRenderer
  pages?: PageTrail
  page?: string | undefined
  head?: RowHeadTargets | undefined
  readOnly: boolean
  language: string
  t: MnemonTranslate
}

function dashboardUnavailable(view: View): boolean {
  return view.state.dashboard === null && view.state.status === 'unavailable'
}

export function compositionUnavailable(view: View, system: MemoryCompositionStatus | null): boolean {
  return dashboardUnavailable(view) && system === null
}

export function CompositionBoard(props: CompositionBoardProps): JSX.Element | null {
  const { view, system, t, language, layers, readOnly } = props
  const localePreference = useLocalePreference(language)
  const instance = useId()
  const [layerPending, setLayerPending] = useState<{ layerId: string; on: boolean } | null>(null)
  const layersRef = useRef(layers)
  layersRef.current = layers
  const mountedRef = useMountedRef()
  const ownPages = usePageTrail()
  const pages = props.pages ?? ownPages
  const openPage = pages.open
  const [othersOpen, setOthersOpen] = useState(false)
  const [query, setQuery] = useState('')
  const dashboard = view.state.dashboard
  const working = view.state.working
  const viewStatus = view.state.status
  const store = view.store
  const componentsUnavailable = dashboard === null && viewStatus === 'unavailable'
  const unavailable = componentsUnavailable && system === null
  const pageMode = props.page !== undefined
  const busy = working !== null || layerPending !== null || readOnly
  const locked = busy || dashboard?.writable !== true
  const name: Name = useCallback(entry => componentCopy(entry, localePreference).label, [localePreference])

  const board = useMemo(() => {
    if ((pageMode && componentsUnavailable) || unavailable) return undefined
    const model = dashboard === null ? undefined : componentModel(dashboard)
    if (model === undefined && !componentsUnavailable) return undefined
    const changing = new Map<string, boolean>()
    if (working !== null) {
      for (const switched of switchedEntries(working.before, working.after)) {
        changing.set(switched.entryId, switched.enabled)
      }
    }
    const selectedRunning = model !== undefined && model.selected !== undefined && model.selected === model.composing
    const pendingText = (on: boolean): string => t(on ? 'board.turningOn' : 'board.turningOff')
    const currentView: View = { store, state: { status: viewStatus, dashboard, working, failure: null, change: null } }
    const problem: Problem | undefined = model === undefined
      ? { tone: 'idle', text: t('board.componentsUnavailable'), actions: [] }
      : working === null ? problemOf({ ...props, view: currentView }, model, dashboard!, name) : undefined

    const relationsFor = (entry: MemoryPluginEntryView): Relation[] => {
      const relations = relationsOf(dashboard!, entry)
      const chips: Relation[] = []
      for (const need of relations.needs) {
        if (need.providers.length !== 1) continue
        const other = need.providers[0]!
        const otherName = name(other)
        chips.push({
          key: 'needs:' + other.entryId,
          name: otherName,
          on: other.enabled,
          title: t('board.relationNeeds', { component: otherName }),
          open: () => openPage(other.entryId, 'configuration'),
        })
      }
      for (const other of relations.neededBy) {
        const otherName = name(other)
        chips.push({
          key: 'by:' + other.entryId,
          name: otherName,
          on: true,
          title: t('board.relationNeededBy', { component: otherName }),
          open: () => openPage(other.entryId, 'configuration'),
        })
      }
      return chips
    }

    const itemByEntry = new Map<MemoryPluginEntryView, BoardItem>()
    const componentItem = (entry: MemoryPluginEntryView, target: string, isSource: boolean, isExtension: boolean): BoardItem => {
      const copy = componentCopy(entry, localePreference)
      const pending = changing.get(entry.entryId)
      const unmet = unmetRequirements(dashboard!, entry)
      const togglePlan = switchPlan(dashboard!, entry, !entry.enabled)
      const missing = !entry.enabled && unmet.some(item => item.providers.length === 0)
      let state: ComponentState | undefined
      if (pending !== undefined) {
        state = { text: pendingText(pending), pending: true }
      } else if (!entry.enabled) {
        state = isSource ? { tone: 'idle', text: t('board.off') } : undefined
      } else if (unmet[0] !== undefined) {
        const provider = unmet[0].providers[0]
        state = { tone: 'warning', text: provider === undefined ? t('board.needsMissing') : t('board.needs', { component: name(provider) }) }
      } else if (!entry.active) {
        state = { tone: 'warning', text: t('board.notRunning') }
      } else if (isExtension && !enhancementApplies(entry, model!.composing)) {
        state = { tone: 'idle', text: t('board.unused') }
      } else if (isSource && togglePlan.blocked === 'last-source') {
        state = { tone: 'done', text: t('board.lastSource') }
      } else {
        state = { tone: 'done', text: t('board.running') }
      }
      const entryId = entry.entryId
      const item: BoardItem = {
        key: entryId,
        entry,
        label: copy.label,
        hint: copy.hint,
        relations: relationsFor(entry),
        state,
        checked: pending ?? entry.enabled,
        target,
        disabled: locked || !entry.writable || !selectedRunning || missing || togglePlan.blocked !== undefined,
        onOpen: () => openPage(entryId, 'configuration'),
        onSwitch: next => { void switchComponent(store, dashboard!, entry, next) },
      }
      itemByEntry.set(entry, item)
      return item
    }

    const sources: MemoryPluginEntryView[] = []
    const sourceByComponentKey = new Map<string, MemoryPluginEntryView>()
    const others: Array<{ entry: MemoryPluginEntryView; roles: readonly string[]; isExtension: boolean }> = []
    const roleSet = new Set<string>()
    for (const entry of dashboard?.entries ?? []) {
      const entryRoles = entry.roles
      let isStrategy = false
      let isSource = false
      let isExtension = false
      let primaryOtherRole: string | undefined
      for (const role of entryRoles) {
        if (role === 'strategy') isStrategy = true
        else if (role === 'source') isSource = true
        else {
          if (role === 'strategy-extension') isExtension = true
          primaryOtherRole ??= role
        }
      }
      if (isSource) {
        sources.push(entry)
        sourceByComponentKey.set('component:' + entry.entryId, entry)
      } else if (!isStrategy && primaryOtherRole !== undefined) {
        roleSet.add(primaryOtherRole)
        others.push({ entry, roles: entryRoles, isExtension })
      }
    }

    const systemSourceByType = new Map<string, NonNullable<MemoryCompositionStatus['sources']>[number]>()
    for (const source of system?.sources ?? []) {
      if (!systemSourceByType.has(source.sourceTypeId)) systemSourceByType.set(source.sourceTypeId, source)
    }

    const layerIds = Object.keys(system?.configuration.layers ?? {})
    const sourceKeys = new Set<string>(layerIds)
    for (const entry of sources) {
      sourceKeys.add(indexedLayerOf(dashboard!, entry) ?? 'component:' + entry.entryId)
    }

    const sourceItems: BoardItem[] = []
    for (const key of sourceKeys) {
      const layerId = key.startsWith('component:') ? undefined : key
      const component = layerId === undefined
        ? sourceByComponentKey.get(key)
        : dashboard === null ? undefined : sourceOf(dashboard, layerId)
      if (layerId === undefined) {
        sourceItems.push(componentItem(component!, key, true, false))
        continue
      }
      const saved = system?.configuration.layers[layerId]?.enabled !== false
      const pending = layerPending !== null && layerPending.layerId === layerId ? layerPending.on : undefined
      const run = (next: boolean): void => {
        if (component === undefined || !component.writable || !saved) setLayerPending({ layerId, on: next })
        void switchLayer(currentView, system, layersRef.current, layerId, next).finally(() => {
          if (mountedRef.current) setLayerPending(current => current?.layerId === layerId ? null : current)
        })
      }
      if (component !== undefined) {
        const base = componentItem(component, 'layer:' + layerId, true, false)
        const adjusted: BoardItem = {
          ...base,
          onSwitch: run,
          checked: pending ?? (saved && base.checked),
          state: pending !== undefined ? { text: pendingText(pending), pending: true } : !saved ? { tone: 'idle', text: t('board.off') } : base.state,
          disabled: busy || (base.disabled && component.writable && saved),
        }
        itemByEntry.set(component, adjusted)
        sourceItems.push(adjusted)
        continue
      }
      const systemSource = systemSourceByType.get(layerId)
      const running = systemSource !== undefined
      const label = systemSource?.management.label ?? layerId
      sourceItems.push({
        key,
        entry: undefined,
        label,
        hint: '',
        relations: [],
        target: 'layer:' + layerId,
        onOpen: undefined,
        onSwitch: run,
        disabled: busy,
        checked: pending ?? saved,
        state: pending !== undefined
          ? { text: pendingText(pending), pending: true }
          : !saved ? { tone: 'idle', text: t('board.off') } : running ? { tone: 'done', text: t('board.running') } : { tone: 'warning', text: t('board.notRunning') },
      })
    }

    const roles = [...roleSet].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right))
    const itemsByRole = new Map<string, BoardItem[]>()
    for (const role of roles) itemsByRole.set(role, [])
    for (const { entry, roles: entryRoles, isExtension } of others) {
      const item = componentItem(entry, 'enhancement:' + entry.entryId, false, isExtension)
      for (const role of entryRoles) {
        const bucket = itemsByRole.get(role)
        if (bucket !== undefined) bucket.push(item)
      }
    }

    return {
      model,
      changing,
      problem,
      sourceItems,
      roles,
      itemsByRole,
      itemByEntry,
      total: sourceItems.length + others.length,
    }
  }, [
    busy,
    componentsUnavailable,
    dashboard,
    layerPending,
    localePreference,
    locked,
    name,
    openPage,
    pageMode,
    readOnly,
    store,
    system,
    t,
    unavailable,
    viewStatus,
    working,
  ])

  if (pageMode && componentsUnavailable) return <p className={css.boardEmpty} role="status">{t('board.componentsUnavailable')}</p>
  if (unavailable) return null

  const pendingText = (on: boolean): string => t(on ? 'board.turningOn' : 'board.turningOff')
  const placeholders = (count: number): JSX.Element => <div className={css.boardGroup} aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div key={index} className={css.placeholderRow}><span /><span /></div>)}
  </div>
  const frame = (content: ReactNode, pending: boolean): JSX.Element => <section className={`${css.section} ${css.boardSection}`} aria-labelledby={`${instance}-heading`} aria-busy={pending} tabIndex={-1} {...{ [TARGET]: 'overview' }}>
    <div className={css.sectionHeading}>
      <Heading id={`${instance}-heading`}>{t('board.title')}</Heading>
      <p>{t('board.description')}</p>
      <span className={css.appliesNow}>{t('config.appliesNow')}</span>
    </div>
    <div className={css.board}>{content}</div>
  </section>
  if (board === undefined) {
    if (pageMode) return <p className={css.boardLoading} role="status"><StateDot state="ongoing" /><TextShimmer active>{t('board.loading')}</TextShimmer></p>
    return frame(<>
      <p className={css.boardLoading} role="status"><StateDot state="ongoing" /><TextShimmer active>{t('board.loading')}</TextShimmer></p>
      {placeholders(4)}
    </>, true)
  }

  const { model, changing, problem, sourceItems, roles, itemsByRole, itemByEntry, total } = board
  const needle = query.trim().toLowerCase()
  const matches = (item: BoardItem): boolean => needle === '' || [item.label, item.hint, item.entry?.packageName ?? ''].some(text => text.toLowerCase().includes(needle))
  const configurable = (entry: MemoryPluginEntryView | undefined): boolean => entry !== undefined && (entry.fields.length > 0 || props.componentSettings?.has(entry.packageName) === true)
  const rows = (items: readonly BoardItem[]): JSX.Element[] => items.filter(matches).map(item => <BoardRow key={item.key} item={item} configurable={configurable(item.entry)} t={t} />)
  const count = (items: readonly BoardItem[]): string => t('board.enabledCount', { on: items.filter(item => item.checked).length, total: items.length })

  const groups = roles.map(role => {
    const items = itemsByRole.get(role) ?? []
    const title = ROLE_GROUPS.find(group => group.role === role)?.title
    const fits = (entry: MemoryPluginEntryView): boolean => role !== 'strategy-extension' || entry.enabled || changing.has(entry.entryId) || enhancementApplies(entry, model?.composing ?? model?.selected)
    const shown: BoardItem[] = []
    const later: BoardItem[] = []
    for (const item of items) {
      if (fits(item.entry!)) shown.push(item)
      else later.push(item)
    }
    const visible = rows(shown)
    const hidden = needle !== '' || othersOpen ? rows(later) : []
    if (needle !== '' && visible.length === 0 && hidden.length === 0) return null
    return <div key={role} className={css.boardGroup}>
      <div className={css.boardGroupHead}><Heading group>{title === undefined ? role : t(title)}</Heading><span>{count(items)}</span></div>
      {visible}
      {later.length > 0 && (needle === ''
        ? <div className={css.boardOthers}>
          <button type="button" className={css.boardOthersToggle} aria-expanded={othersOpen} onClick={() => setOthersOpen(value => !value)}>
            <IconChevronDownOutlineRegular size={12} />
            <span>{t('board.otherEnhancements', { count: later.length })}</span>
          </button>
          <Reveal>{othersOpen ? <div className={css.boardOthersList}>{hidden}</div> : null}</Reveal>
        </div>
        : hidden)}
    </div>
  })
  const sourceRows = rows(sourceItems)

  const mainState = (entry: MemoryPluginEntryView): ComponentState => {
    const pending = changing.get(entry.entryId)
    if (pending !== undefined) return { text: pendingText(pending), pending: true }
    if (entry === model?.composing) return { tone: 'done', text: t('board.composing') }
    return entry.enabled ? { tone: 'warning', text: t('board.notRunning') } : { tone: 'idle', text: t('board.off') }
  }
  const pageOf = (entry: MemoryPluginEntryView, dashboardValue: MemoryViewDashboard, section?: string): Omit<ComponentDetailsProps, 'onClose' | 'onOpen' | 'back'> => {
    const item = itemByEntry.get(entry)
    const isMain = item === undefined && entry.roles.includes('strategy')
    const control = isMain
      ? <MainChoice selected={entry.typeId === dashboardValue.strategyTypeId} disabled={locked || !entry.writable} t={t} onChoose={() => { void chooseMain(store, dashboardValue, entry) }} />
      : item === undefined ? null : <Switch className={css.switch} checked={item.checked} label={item.label} disabled={item.disabled} onChange={item.onSwitch} />
    return {
      entry, dashboard: dashboardValue, name, hint: item?.hint ?? componentCopy(entry, localePreference).hint,
      state: isMain ? mainState(entry) : item?.state, control, writable: !locked, applying: working?.key === 'options:' + entry.entryId, language, t,
      ...(section === undefined ? {} : { section }),
      settings: props.componentSettings?.has(entry.packageName) === true ? props.componentSettings.render(entry, !readOnly, section) : undefined,
      onApply: config => store.configure('options:' + entry.entryId, entry, config),
    }
  }
  const byId = dashboard === null ? undefined : entriesById(dashboard)
  const openedId = pages.trail.at(-1)
  const open = openedId === undefined || byId === undefined ? undefined : byId.get(openedId)
  const previous = pages.trail.length < 2 || byId === undefined ? undefined : byId.get(pages.trail.at(-2)!)
  const details: ReactNode = open === undefined || dashboard === null ? null : <ComponentDetails {...pageOf(open, dashboard, pages.section)}
    {...(previous === undefined ? {} : { back: { name: name(previous), go: pages.back } })}
    onOpen={other => openPage(other.entryId, 'page')}
    onClose={pages.close} />

  if (pageMode) {
    const own = dashboard === null ? undefined : entryByPackage(dashboard, props.page!)
    return <section className={css.componentRowPage} aria-busy={working !== null}>
      {own === undefined || dashboard === null
        ? <p className={css.boardEmpty} role="status">{t('board.componentsUnavailable')}</p>
        : <ComponentPage {...pageOf(own, dashboard)} headed head={props.head} onOpen={other => openPage(other.entryId, 'configuration')} />}
      {details}
    </section>
  }

  return frame(<>
    <Reveal>{problem === undefined ? null : <Callout tone={problem.tone} className={css.boardProblem} title={problem.text}
      {...(problem.actions.length === 0 ? {} : { actions: problem.actions.map(action => <ActionButton key={action.key} label={action.label} disabled={locked}
        {...(action.primary === true ? { primary: true } : {})} onClick={action.run} />) })} />}</Reveal>
    {model !== undefined && <MainStrategyRow {...props} model={model} dashboard={dashboard!} locked={locked} name={name}
      pending={working?.key.startsWith('strategy:') === true} onOpen={model.selected === undefined ? undefined : () => pages.open(model.selected!.entryId, 'configuration')} />}
    {total > MIN_SEARCH_COMPONENTS && <label className={css.boardSearch}>
      <IconSearchOutlineRegular size={14} />
      <input type="search" value={query} placeholder={t('board.search')} aria-label={t('board.search')}
        onChange={event => setQuery(event.target.value)}
        onKeyDown={event => handleInputKeyDown(event, { onEscape: () => query !== '' ? setQuery('') : false })} />
    </label>}
    {sourceRows.length > 0 ? <div className={css.boardGroup}>
      <div className={css.boardGroupHead}><Heading group>{t('board.sources')}</Heading><span>{count(sourceItems)}</span></div>
      {sourceRows}
    </div> : needle === '' && props.systemPending === true ? placeholders(3) : null}
    {groups}
    {needle !== '' && sourceRows.length === 0 && groups.every(group => group === null) && <p className={css.boardEmpty}>{t('board.searchEmpty', { query: query.trim() })}</p>}
    <p className={css.boardFootnote}>{t('board.more')}</p>
    {details}
  </>, working !== null)
}

function rank(role: string): number {
  const index = ROLE_GROUPS.findIndex(group => group.role === role)
  return index < 0 ? ROLE_GROUPS.length : index
}

const MainStrategyRow = memo(function MainStrategyRow(props: CompositionBoardProps & { model: MemoryComponentModel; dashboard: MemoryViewDashboard; locked: boolean; pending: boolean; name: Name; onOpen: (() => void) | undefined }): JSX.Element | null {
  const { model, dashboard, t } = props
  const localePreference = useLocalePreference(props.language)
  const id = useId()
  const { mains, selected } = model
  if (mains.length === 0) return null
  const choose = (typeId: string): void => {
    const entry = mains.find(candidate => candidate.typeId === typeId)
    if (entry !== undefined) void chooseMain(props.view.store, dashboard, entry)
  }
  const hint = selected === undefined ? t('board.strategyMissing') : componentCopy(selected, localePreference).hint
  return <div className={`${css.boardRow} ${css.boardMain}`} {...{ [TARGET]: 'strategy' }}>
    <div className={css.boardRowLine}>
      <div className={css.settingCopy}>
        <strong id={`${id}-title`}>{t('config.strategyTitle')}</strong>
        <small>{hint}</small>
      </div>
      <div className={css.boardControl}>
        {props.pending && <StateLabel state={{ text: t('board.switching'), pending: true }} />}
        {props.onOpen !== undefined && <SettingsGear label={t('details.open', { component: props.name(selected!) })} onOpen={props.onOpen} />}
        {mains.length === 1
          ? <span className={css.boardValue}>{props.name(mains[0]!)}</span>
          : <SettingSelect labelledBy={`${id}-title`} value={dashboard.strategyTypeId} disabled={props.locked} onChange={choose}
            options={mains.map(entry => ({ value: entry.typeId!, label: props.name(entry), detail: componentCopy(entry, localePreference).hint, ...(entry.writable ? {} : { disabled: true }) }))} />}
      </div>
    </div>
  </div>
})

function problemOf(props: CompositionBoardProps, model: MemoryComponentModel, dashboard: MemoryViewDashboard, name: Name): Problem | undefined {
  const { view, system, t } = props
  const { selected, composing, idle, contenders } = model
  const choose = (entry: MemoryPluginEntryView) => (): void => { void chooseMain(view.store, dashboard, entry) }
  const enableSelected = selected !== undefined && !selected.enabled
    ? [{ key: 'strategy:' + selected.entryId, label: t('config.enableStrategy', { strategy: name(selected) }), primary: true, run: choose(selected) }]
    : []
  if (composing === undefined) {
    const text = selected === undefined ? t('board.noMainMissing')
      : contenders.length > 0 ? t('board.contenders', { strategy: name(selected), strategies: nameList(contenders.map(name), t) })
        : !selected.enabled ? t('board.noMainOff', { strategy: name(selected) })
          : t('board.noMainWaiting', { strategy: name(selected) })
    const alternatives = selected === undefined ? model.mains.filter(entry => entry.writable).slice(0, 2).map(entry => ({
      key: 'strategy:' + entry.entryId, label: t('config.useStrategy', { strategy: name(entry) }), run: choose(entry),
    })) : []
    return { tone: 'error', text, actions: [...enableSelected, ...alternatives] }
  }
  if (composing !== selected) {
    return {
      tone: 'warning',
      text: selected === undefined ? t('board.fallbackMissing', { composing: name(composing) }) : t('board.fallback', { selected: name(selected), composing: name(composing) }),
      actions: [...enableSelected, { key: 'strategy:' + composing.entryId, label: t('config.useStrategy', { strategy: name(composing) }), run: choose(composing) }],
    }
  }
  if (system !== null && !system.serving) {
    const missing = dashboard.entries.find(entry => entry.roles.includes('source') && !entry.enabled && entry.writable)
    const noSource = system.evaluation.diagnostics.some(diagnostic => diagnostic.code === 'missing-source')
    return {
      tone: 'error', text: t(noSource ? 'board.noSource' : 'board.memoryOff'),
      actions: missing === undefined ? [] : [{ key: 'component:' + missing.entryId, label: t('config.enableComponentNamed', { component: name(missing) }), primary: true,
        run: () => { void switchComponent(view.store, dashboard, missing, true) } }],
    }
  }
  if (system !== null && system.evaluation.state !== 'ready') return { tone: 'warning', text: t('board.stale'), actions: [] }
  if (idle.length > 0) {
    const names = nameList(idle.map(name), t)
    return {
      tone: 'warning', text: t('board.idle', { strategies: names }),
      actions: [{ key: 'strategy:idle', label: t('config.stopStrategies', { strategies: names }),
        run: () => { void view.store.setEnabled('strategy:idle', idle.map(entry => ({ entry, enabled: false }))) } }],
    }
  }
  return undefined
}
