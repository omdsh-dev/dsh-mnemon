import { useEffect, useId, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular, Menu, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './MnemonSettingsCard.module.css'
import { Reveal, TARGET } from './feedback.tsx'

export const MEMORY_SETTINGS_CLASS_NAMES = [
  'configFeedback', 'editor', 'editorHeading', 'editorNote', 'embeddingFillOutcome', 'embeddingSpaceCount',
  'embeddingSpaceName', 'embeddingSpaceState', 'embeddingSpaces', 'embeddingTest', 'error', 'fieldGrid',
  'groupCallout', 'memoryConfigFooter', 'packSuccess', 'panelHeading', 'panelNote', 'panelSection',
  'providerBoolean', 'providerChevron', 'providerDisclosure', 'providerEnableControl', 'providerFieldControl',
  'providerIdentity', 'providerInlineBody', 'providerList', 'providerLoadError', 'providerLocationField',
  'providerMark', 'providerRow', 'providerRowHeader', 'providerScopeTag', 'providerSecretInput',
  'providerSecretVisibility', 'providerServiceFooter', 'providerServiceForm', 'providerServiceLocation',
  'providerServicePrompt', 'providerSettingsGrid', 'providerState', 'providerTarget', 'providerToggle',
  'providerToggleError', 'scopeChanging', 'visuallyHidden',
] as const
export type MemorySettingsClass = typeof MEMORY_SETTINGS_CLASS_NAMES[number]

export const memorySettingsStyles = css as Readonly<Record<MemorySettingsClass, string>>

const targetOf = (target: string | undefined) => target === undefined ? {} : { [TARGET]: target }

export interface SettingOption<T extends string> {
  value: T
  label: string
  detail?: string
  disabled?: boolean
}

export function SettingRow(props: { title: string; titleId?: string | undefined; badge?: ReactNode; hint?: ReactNode; htmlFor?: string | undefined; children?: ReactNode; stacked?: boolean | undefined; target?: string | undefined }): JSX.Element {
  const title = props.htmlFor === undefined
    ? <strong id={props.titleId}>{props.title}</strong>
    : <label id={props.titleId} htmlFor={props.htmlFor}><strong>{props.title}</strong></label>
  return <div className={css.settingRow} data-stacked={props.stacked === true ? '' : undefined} {...targetOf(props.target)}>
    <div className={css.settingCopy}>
      {props.badge !== undefined && props.badge !== null && props.badge !== false
        ? <div className={css.rowTitleLine}>{title}{props.badge}</div>
        : title}
      {props.hint !== undefined && props.hint !== '' && <small>{props.hint}</small>}
    </div>
    {props.children !== undefined && <div className={css.settingControl}>{props.children}</div>}
  </div>
}

export function SettingSelect<T extends string>(props: { labelledBy: string; value: T; options: readonly SettingOption<T>[]; disabled?: boolean | undefined; onChange: (value: T) => void }): JSX.Element {
  const [open, setOpen] = useState(false)
  const valueId = useId()
  const current = props.options.find(option => option.value === props.value)
  return <Menu
    open={open}
    onClose={() => setOpen(false)}
    align="end"
    portal
    selectedId={props.value}
    listClassName={css.selectMenu}
    items={props.options.map(option => ({
      id: option.value,
      label: option.detail === undefined ? option.label : <span className={css.selectOption}><span>{option.label}</span><small>{option.detail}</small></span>,
      ...(option.disabled === true ? { disabled: true } : {}),
    }))}
    onSelect={id => { setOpen(false); if (id !== props.value) props.onChange(id as T) }}
    anchor={<button type="button" className={css.selector} aria-haspopup="menu" aria-expanded={open} aria-labelledby={`${props.labelledBy} ${valueId}`} disabled={props.disabled} onClick={() => setOpen(value => !value)}>
      <span id={valueId}>{current?.label ?? props.value}</span>
      <IconChevronDownOutlineRegular size={12} />
    </button>}
  />
}

export function SelectRow<T extends string>(props: { id: string; label: string; hint?: string | undefined; value: T; options: readonly SettingOption<T>[]; disabled?: boolean | undefined; target?: string | undefined; onChange: (value: T) => void }): JSX.Element {
  const titleId = `${props.id}-title`
  const detail = props.options.find(option => option.value === props.value)?.detail
  return <SettingRow title={props.label} titleId={titleId} hint={props.hint ?? detail} target={props.target}>
    <SettingSelect labelledBy={titleId} value={props.value} options={props.options} disabled={props.disabled === true} onChange={props.onChange} />
  </SettingRow>
}

export function ToggleRow(props: { id: string; label: string; titleId?: string | undefined; badge?: ReactNode; hint: string; checked: boolean; disabled: boolean; ariaLabel?: string | undefined; note?: ReactNode; target?: string | undefined; onChange: (value: boolean) => void }): JSX.Element {
  const title = <strong id={props.titleId}>{props.label}</strong>
  return <div className={css.toggleRow} id={props.id} {...targetOf(props.target)}>
    <div className={css.settingCopy}>
      {props.badge !== undefined && props.badge !== null && props.badge !== false
        ? <div className={css.rowTitleLine}>{title}{props.badge}</div>
        : title}
      {props.hint !== '' && <small>{props.hint}</small>}
      <Reveal>{props.note === undefined ? null : <div className={css.rowNote}>{props.note}</div>}</Reveal>
    </div>
    <Switch className={css.switch} checked={props.checked} label={props.ariaLabel ?? props.label} disabled={props.disabled} onChange={props.onChange} />
  </div>
}

export function AdvancedSection(props: {
  title: ReactNode
  hint?: ReactNode
  badge?: ReactNode
  defaultOpen?: boolean | undefined
  section?: string | undefined
  activeSection?: string | undefined
  className?: string | undefined
  children: ReactNode
}): JSX.Element {
  const [open, setOpen] = useState(() => props.defaultOpen === true || (props.section !== undefined && props.activeSection === props.section))
  const userToggled = useRef(false)
  const titleId = useId()
  const bodyId = useId()
  useEffect(() => {
    if (props.section !== undefined && props.activeSection === props.section) setOpen(true)
  }, [props.section, props.activeSection])
  useEffect(() => {
    if (props.defaultOpen === true && !userToggled.current) setOpen(true)
  }, [props.defaultOpen])
  return <div className={[css.advanced, props.className].filter(Boolean).join(' ')} data-open={open ? '' : undefined}
    {...(props.section === undefined ? {} : { 'data-settings-section': props.section })}>
    <button type="button" className={css.advancedToggle} aria-expanded={open} aria-labelledby={titleId}
      {...(open ? { 'aria-controls': bodyId } : {})}
      data-disclosure-open={open ? undefined : ''} onClick={() => { userToggled.current = true; setOpen(value => !value) }}>
      <span className={css.advancedHeading}>
        <span id={titleId} className={css.advancedTitle}>{props.title}</span>
        {props.hint !== undefined && props.hint !== '' && <small className={css.advancedHint}>{props.hint}</small>}
      </span>
      <span className={css.advancedMeta}>
        {props.badge !== undefined && <span className={css.advancedBadge}>{props.badge}</span>}
        <IconChevronDownOutlineRegular size={14} aria-hidden="true" />
      </span>
    </button>
    {open && <div id={bodyId} className={css.advancedBody}>
      <div className={css.advancedContent}>{props.children}</div>
    </div>}
  </div>
}

export interface SettingsTabItem<Value extends string> {
  value: Value
  label: string
}

export function SettingsTabs<Value extends string>(props: {
  id: string
  label: string
  items: readonly SettingsTabItem<Value>[]
  value: Value
  onChange: (value: Value) => void
}): JSX.Element {
  const selectedIndex = Math.max(0, props.items.findIndex(item => item.value === props.value))
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const count = props.items.length
    if (count < 2) return
    const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
    const focused = event.target instanceof HTMLElement ? tabs.indexOf(event.target) : -1
    const base = focused >= 0 ? focused : selectedIndex
    let next: number | undefined
    if (event.key === 'ArrowRight') next = (base + 1) % count
    else if (event.key === 'ArrowLeft') next = (base + count - 1) % count
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = count - 1
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const item = props.items[next]
    if (item === undefined) return
    tabs[next]?.focus()
    props.onChange(item.value)
  }
  return <div className={css.settingsTabs}>
    <div role="tablist" aria-label={props.label} className={css.settingsTabList}
      style={{ gridTemplateColumns: `repeat(${props.items.length}, minmax(0, 1fr))` }}
      onKeyDown={handleKeyDown}>
      <span className={css.settingsTabIndicator} aria-hidden="true"
        style={{ width: `calc((100% - 8px) / ${props.items.length})`, transform: `translateX(${selectedIndex * 100}%)` }} />
      {props.items.map(item => {
        const selected = item.value === props.value
        return <button key={item.value} id={`${props.id}-${item.value}`} type="button" role="tab"
          className={css.settingsTab} aria-selected={selected} aria-controls={`${props.id}-${item.value}-panel`}
          tabIndex={selected ? 0 : -1} onClick={() => props.onChange(item.value)}>
          {item.label}
        </button>
      })}
    </div>
  </div>
}
