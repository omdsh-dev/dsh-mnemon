import { cloneElement, createContext, createElement, useContext, useMemo, type JSX, type ReactElement, type ReactNode } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import * as mnemonClient from 'dsh-mnemon/client'
import { memoryPageStyles, useT as useSharedT, useLocale, type MnemonKey, type MnemonTooltipProps } from 'dsh-mnemon/client'
import page from '../../presentation/page.module.css'

export const css: Readonly<Record<string, string>> = { ...memoryPageStyles, ...page }

export function supportsSettingsSection(section: 'policy' | 'recall'): boolean {
  if (!('supportsMemoryComponentSettingsSection' in mnemonClient)) return false
  const supports = (mnemonClient as { supportsMemoryComponentSettingsSection?: (packageName: string, section: string) => boolean }).supportsMemoryComponentSettingsSection
  return typeof supports === 'function' && supports('dsh-mnemon-source-memory-spaces', section)
}

export function SafeReveal(props: { children: ReactNode; className?: string | undefined }): JSX.Element | null {
  const Impl = (mnemonClient as { Reveal?: (p: { children: ReactNode; className?: string | undefined }) => JSX.Element | null }).Reveal
  if (Impl !== undefined) return createElement(Impl, props)
  if (props.children === null || props.children === undefined || props.children === false) return null
  return props.className === undefined ? createElement('div', null, props.children) : createElement('div', { className: props.className }, props.children)
}

export function MnemonTooltip(props: MnemonTooltipProps): JSX.Element {
  const Impl = 'MnemonTooltip' in mnemonClient
    ? (mnemonClient as { MnemonTooltip?: (value: MnemonTooltipProps) => JSX.Element }).MnemonTooltip
    : undefined
  if (Impl !== undefined) return createElement(Impl, props)
  const label = props.label?.trim() ?? ''
  if (props.onlyWhenClipped === true) {
    return cloneElement(props.children as ReactElement<{ title?: string | undefined }>, {
      title: props.disabled === true || label === '' ? undefined : label,
    })
  }
  return createElement(Tooltip, {
    label,
    side: props.side ?? 'top',
    ...(props.align === undefined ? {} : { align: props.align }),
    ...(props.delayMs === undefined ? {} : { delayMs: props.delayMs }),
    ...(props.focusDelayMs === undefined ? {} : { focusDelayMs: props.focusDelayMs }),
    ...(props.maxWidth === undefined ? {} : { maxWidth: props.maxWidth }),
    disabled: props.disabled === true || label === '' || typeof ResizeObserver !== 'function',
    portal: props.portal !== false,
    children: props.children,
  })
}

export type SourceTranslate<K extends string = string> = (key: K | MnemonKey, params?: Record<string, unknown>) => string
type BaseTranslate = (key: MnemonKey, params?: Record<string, unknown>) => string

export interface DshLocale {
  bind(namespace: 'mnemon'): BaseTranslate
  getSnapshot?(): DshLocaleSnapshot
  subscribe?(listener: () => void): () => void
}

export interface DshLocaleSnapshot {
  active: string
  locales: readonly { id: string; fallback?: string }[]
}

const TranslationOverride = createContext<BaseTranslate | undefined>(undefined)
export const SourceTranslation = TranslationOverride.Provider

function interpolate(text: string, params?: Record<string, unknown>): string {
  return params === undefined ? text : text.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

export const SHIPPED_LOCALES = ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] as const
export type ShippedLocale = typeof SHIPPED_LOCALES[number]
export type LocalePreference = string | readonly string[]
const SHIPPED_LOCALE_SET: ReadonlySet<string> = new Set(SHIPPED_LOCALES)

const useLocalePreference: (language: string) => LocalePreference = 'useLocalePreference' in mnemonClient
  ? mnemonClient.useLocalePreference
  : language => language

function shippedLocale(preference: LocalePreference): ShippedLocale {
  const candidates = typeof preference === 'string' ? [preference.trim().replaceAll('_', '-').split('-')[0]!] : preference
  return candidates.map(id => id.toLowerCase()).find((id): id is ShippedLocale => SHIPPED_LOCALE_SET.has(id)) ?? 'en'
}

export function sourceTranslate<K extends string>(
  dictionaries: Readonly<Record<ShippedLocale, Readonly<Record<K, string>>>>,
  bound: SourceTranslate<K>,
  preference: LocalePreference,
): SourceTranslate<K> {
  const dictionary = dictionaries[shippedLocale(preference)]
  const packFirst = typeof preference === 'string'
    ? !/^(en|zh)([-_]|$)/i.test(preference)
    : preference[0] !== 'en' && preference[0] !== 'zh'
  return (key, params) => {
    if (packFirst) {
      const text = bound(key, params)
      if (text !== key) return text
    }
    return Object.hasOwn(dictionary, key) ? interpolate(dictionary[key as K], params) : bound(key, params)
  }
}

export function useSourceT<K extends string>(
  dictionaries: Readonly<Record<ShippedLocale, Readonly<Record<K, string>>>>,
): SourceTranslate<K> {
  const override = useContext(TranslationOverride) as SourceTranslate<K> | undefined
  const fallback = useSharedT() as SourceTranslate<K>
  const preference = useLocalePreference(useLocale())
  return useMemo(() => override ?? sourceTranslate(dictionaries, fallback, preference), [dictionaries, override, preference, fallback])
}

export function languageChain(snapshot: DshLocaleSnapshot): string[] {
  const fallbacks = new Map(snapshot.locales.map(locale => [locale.id, locale.fallback]))
  const chain: string[] = []
  for (let id: string | undefined = snapshot.active; id !== undefined; id = fallbacks.get(id)) {
    if (chain.includes(id) || (chain.length > 0 && !fallbacks.has(id))) break
    chain.push(id)
  }
  if (!chain.includes('en')) chain.push('en')
  return chain
}

export function translateSettings<K extends string>(
  dictionaries: Readonly<Record<ShippedLocale, Readonly<Record<K, string>>>>,
  locale: DshLocale,
  chain: readonly string[] | undefined,
  language: string,
): SourceTranslate<K> {
  return sourceTranslate(dictionaries, locale.bind('mnemon') as SourceTranslate<K>, chain ?? language)
}
