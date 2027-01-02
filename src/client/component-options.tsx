import { useEffect, useId, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { Button, Checkbox, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MemoryJsonValue } from '../core/contracts/index.ts'
import type { MemoryPluginEntryView, MemoryViewDashboard } from '../host/view-protocol.ts'
import { componentCopy } from './component-copy.ts'
import { handleInputKeyDown } from './ime.ts'
import type { MnemonTranslate } from './locales.ts'
import { pickLocalizedText, type LocalizedTextInput } from './localized-text.ts'
import css from './MnemonSettingsCard.module.css'
import { useLocalePreference } from './page-kit.tsx'
import { PanelActions } from './settings-panel.tsx'

type Field = MemoryPluginEntryView['fields'][number]
type Config = Record<string, MemoryJsonValue>

const LIST_ITEMS = 32
const LIST_ITEM_LENGTH = 500
const TEXT_LENGTH = 4000

interface Staged {
  text: string
  sources: string[]
  own: boolean
}

function listOf(value: MemoryJsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function staged(field: Field, value: MemoryJsonValue | undefined, own: boolean): Staged {
  const shown = value ?? field.defaultValue
  const text = field.input === 'string-list' ? listOf(shown).join('\n') : typeof shown === 'number' || typeof shown === 'string' ? String(shown) : ''
  return { text, sources: field.input === 'source-list' ? listOf(shown) : [], own }
}

function initial(entry: MemoryPluginEntryView): Record<string, Staged> {
  return Object.fromEntries(entry.fields.map(field => [field.key, staged(field, entry.config[field.key], Object.hasOwn(entry.config, field.key))]))
}

function parse(field: Field, value: Staged, t: MnemonTranslate): { value: MemoryJsonValue } | { error: string } {
  if (field.input === 'number') {
    const number = Number(value.text.trim())
    const valid = value.text.trim() !== '' && Number.isInteger(number)
      && (field.minimum === undefined || number >= field.minimum) && (field.maximum === undefined || number <= field.maximum)
    if (valid) return { value: number }
    return { error: field.minimum !== undefined && field.maximum !== undefined ? t('options.between', { min: field.minimum, max: field.maximum })
      : field.minimum !== undefined ? t('options.atLeast', { min: field.minimum })
        : field.maximum !== undefined ? t('options.atMost', { max: field.maximum }) : t('options.integer') }
  }
  if (field.input === 'string-list' || field.input === 'source-list') {
    const items = field.input === 'source-list' ? value.sources : value.text.split('\n').map(item => item.trim()).filter(item => item !== '')
    const valid = items.length <= LIST_ITEMS && items.every(item => item.length <= LIST_ITEM_LENGTH) && new Set(items).size === items.length
    return valid ? { value: items } : { error: t('options.listLimit', { count: LIST_ITEMS, length: LIST_ITEM_LENGTH }) }
  }
  const maximum = field.maximum ?? TEXT_LENGTH
  return value.text.length <= maximum ? { value: value.text } : { error: t('options.tooLong', { max: maximum }) }
}

export interface ComponentOptionsProps {
  entry: MemoryPluginEntryView
  name: string
  dashboard: Pick<MemoryViewDashboard, 'sources' | 'entries'>
  language: string
  t: MnemonTranslate
  disabled: boolean
  pending: boolean
  onApply: (config: Config) => Promise<boolean>
}

export function ComponentOptions(props: ComponentOptionsProps): JSX.Element {
  const { entry, t } = props
  const localePreference = useLocalePreference(props.language)
  const id = useId()
  const [draft, setDraft] = useState(() => initial(entry))
  const [confirmEmptySources, setConfirmEmptySources] = useState(false)
  const initialDraft = useMemo(() => initial(entry), [entry])
  const initialDraftJson = useMemo(() => JSON.stringify(initialDraft), [initialDraft])
  const seenInitialRef = useRef({ entryId: entry.entryId, json: initialDraftJson })
  const resolveField = (source: Record<string, Staged>, field: Field): Staged =>
    source[field.key] ?? initialDraft[field.key] ?? staged(field, entry.config[field.key], Object.hasOwn(entry.config, field.key))
  const fieldOf = (field: Field): Staged => resolveField(draft, field)
  const edited = useMemo(
    () => JSON.stringify(Object.fromEntries(entry.fields.map(field => [field.key, resolveField(draft, field)]))) !== initialDraftJson,
    [draft, entry.config, entry.fields, initialDraft, initialDraftJson],
  )
  useEffect(() => {
    const prev = seenInitialRef.current
    if (prev.entryId === entry.entryId && prev.json === initialDraftJson) return
    seenInitialRef.current = { entryId: entry.entryId, json: initialDraftJson }
    if (prev.entryId !== entry.entryId || !edited) { setConfirmEmptySources(false); setDraft(initialDraft) }
  }, [entry.entryId, initialDraft, initialDraftJson])
  const text = (value: LocalizedTextInput | undefined): string => pickLocalizedText(value, localePreference)
  const results = entry.fields.map(field => ({ field, result: parse(field, fieldOf(field), t) }))
  const invalid = results.some(({ field, result }) => fieldOf(field).own && 'error' in result)
  const config: Config = Object.fromEntries(results.flatMap(({ field, result }) => fieldOf(field).own && 'value' in result ? [[field.key, result.value]] : []))
  const edit = (field: Field, next: Partial<Staged>): void => {
    setConfirmEmptySources(false)
    setDraft(current => ({ ...current, [field.key]: { ...resolveField(current, field), ...next, own: true } }))
  }
  const reset = (field: Field): void => {
    setConfirmEmptySources(false)
    setDraft(current => ({ ...current, [field.key]: staged(field, undefined, false) }))
  }
  const discard = (): void => { setConfirmEmptySources(false); setDraft(initial(entry)) }
  const locked = props.disabled || props.pending
  const requestApply = (): void => {
    if (locked || !edited || invalid) return
    if (entry.typeId === 'scoped' && Array.isArray(config.sourceKeys) && config.sourceKeys.length === 0) setConfirmEmptySources(true)
    else void props.onApply(config)
  }
  const onOptionKeyDown = (multiline: boolean) => (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    if (!edited || locked) return
    handleInputKeyDown(event, { multiline, onEscape: discard, ...(!invalid ? { onEnter: requestApply } : {}) })
  }
  const sourceEntryByType = useMemo(() => {
    const map = new Map<string, MemoryPluginEntryView>()
    for (const candidate of props.dashboard.entries) {
      if (candidate.roles.includes('source') && candidate.typeId !== undefined && !map.has(candidate.typeId)) {
        map.set(candidate.typeId, candidate)
      }
    }
    return map
  }, [props.dashboard.entries])
  const sourceName = (sourceTypeId: string, fallback: string): string => {
    const component = sourceEntryByType.get(sourceTypeId)
    return component === undefined ? fallback : componentCopy(component, localePreference).label
  }

  return <div className={css.optionsPanel} role="group" aria-label={t('options.aria', { component: props.name })}>
    {results.map(({ field, result }) => {
      const value = fieldOf(field)
      const control = `${id}-${field.key}`
      const error = value.own && 'error' in result ? result.error : undefined
      const description = text(field.description)
      const hint = error ?? [description, field.input === 'string-list' ? t('options.listHint') : ''].filter(part => part !== '').join(t('config.sentenceGap'))
      const describedBy = hint === '' ? undefined : `${control}-hint`
      return <div key={field.key} className={css.optionField}>
        <div className={css.optionLabel}>
          <label htmlFor={field.input === 'source-list' ? undefined : control} id={`${control}-label`}>{text(field.label)}</label>
          {value.own
            ? <button type="button" className={css.optionReset} disabled={locked} onClick={() => reset(field)}>{t('options.reset')}</button>
            : <span className={css.optionDefault}>{t('options.default')}</span>}
        </div>
        {field.input === 'source-list'
          ? <SourceChoice field={field} value={value} defaultAll={entry.typeId === 'scoped' && field.key === 'sourceKeys'} sources={props.dashboard.sources} name={sourceName} labelledBy={`${control}-label`} disabled={locked} t={t} onChange={sources => edit(field, { sources })} />
          : field.input === 'textarea' || field.input === 'string-list'
            ? <textarea id={control} className={css.optionInput} rows={field.input === 'string-list' ? 3 : 4} value={value.text} disabled={locked}
              aria-invalid={error !== undefined} aria-describedby={describedBy} onChange={event => edit(field, { text: event.target.value })}
              onKeyDown={onOptionKeyDown(true)} />
            : <input id={control} className={css.optionInput} type="text" inputMode={field.input === 'number' ? 'numeric' : undefined} value={value.text} disabled={locked}
              aria-invalid={error !== undefined} aria-describedby={describedBy} onChange={event => edit(field, { text: event.target.value })}
              onKeyDown={onOptionKeyDown(false)} />}
        {describedBy !== undefined && <small id={describedBy} className={css.optionHint} data-error={error === undefined ? undefined : ''}>{hint}</small>}
      </div>
    })}
    <PanelActions dirty={edited} saving={props.pending} invalid={invalid ? t('options.fix') : null} failed={null} applied={false}
      disabled={props.disabled} t={t} onDiscard={discard} onApply={requestApply} />
    <Modal
      open={confirmEmptySources}
      {...(css.confirmDialog === undefined ? {} : { className: css.confirmDialog })}
      onClose={() => { if (!props.pending) setConfirmEmptySources(false) }}
      title={t('options.emptySourcesTitle')}
      closeLabel={t('common.close')}
      footer={<>
        <Button variant="outline" disabled={props.pending} onClick={() => setConfirmEmptySources(false)}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={locked} onClick={() => { setConfirmEmptySources(false); void props.onApply(config) }}>{t('options.apply')}</Button>
      </>}
    >
      <p className={`${css.surface} ${css.confirmCopy}`}>{t('options.emptySourcesConfirm')}</p>
    </Modal>
  </div>
}

const DEFAULT_SOURCE_ROLE_ORDER: ReadonlyMap<string, number> = new Map([
  ['working-context', 0],
  ['narrative', 1],
  ['durable-evidence', 2],
])

export function componentOptionSources(entry: MemoryPluginEntryView, sources: MemoryViewDashboard['sources']) {
  if (entry.fields.length === 0) return undefined
  if (entry.typeId !== 'default-three-tier' || !entry.fields.some(field => field.key === 'routedSourceKeys')) return sources
  const eligible = sources.filter(source => source.readOnlyRoute && !DEFAULT_SOURCE_ROLE_ORDER.has(source.role))
  return eligible.length > 0 || entry.config.routedSourceKeys !== undefined ? eligible : undefined
}

function SourceChoice(props: { field: Field; value: Staged; defaultAll?: boolean; sources: MemoryViewDashboard['sources']; name: (sourceTypeId: string, fallback: string) => string; labelledBy: string; disabled: boolean; t: MnemonTranslate; onChange: (sources: string[]) => void }): JSX.Element {
  const { field, value, t } = props
  const allowedRoles = field.sourceRoles !== undefined && field.sourceRoles.length > 0 ? new Set(field.sourceRoles) : undefined
  const eligible: Array<{ source: MemoryViewDashboard['sources'][number]; key: string; typeId: string }> = []
  const eligibleKeySet = new Set<string>()
  const typeCounts = new Map<string, number>()
  for (const source of props.sources) {
    if (allowedRoles !== undefined && !allowedRoles.has(source.role)) continue
    const key = source.sourceInstanceKey
    const typeId = source.sourceTypeId
    eligible.push({ source, key, typeId })
    eligibleKeySet.add(key)
    typeCounts.set(typeId, (typeCounts.get(typeId) ?? 0) + 1)
  }
  const selected = !value.own && props.defaultAll
    ? eligible
      .filter(({ source }) => DEFAULT_SOURCE_ROLE_ORDER.has(source.role))
      .sort((a, b) => DEFAULT_SOURCE_ROLE_ORDER.get(a.source.role)! - DEFAULT_SOURCE_ROLE_ORDER.get(b.source.role)! || a.key.localeCompare(b.key))
      .map(item => item.key)
    : value.sources
  const selectedSet = new Set(selected)
  const missing = selected.filter(key => !eligibleKeySet.has(key))
  const toggle = (key: string, on: boolean): void => props.onChange(on ? [...selected, key] : selected.filter(item => item !== key))
  if (eligible.length === 0 && missing.length === 0) return <p className={css.optionEmpty}>{t('options.noSources')}</p>
  return <div className={css.optionChoices} role="group" aria-labelledby={props.labelledBy}>
    {eligible.map(({ source, key, typeId }) => {
      const label = props.name(typeId, source.label)
      return <Checkbox key={key} checked={selectedSet.has(key)} disabled={props.disabled}
        label={(typeCounts.get(typeId) ?? 0) > 1 ? `${label} · ${key}` : label} onChange={on => toggle(key, on)} />
    })}
    {missing.map(key => <Checkbox key={key} checked disabled={props.disabled} label={t('options.sourceUnavailable', { source: key })} onChange={on => toggle(key, on)} />)}
  </div>
}
