import { memorySidebarStyles } from 'dsh-mnemon/client'
import type labels from 'dsh-mnemon-source-memory-spaces/presentation/locales.json'
import copy from '../../presentation/locales.json' with { type: 'json' }
import sidebar from '../../presentation/sidebar.module.css'
import {
  css,
  languageChain,
  MnemonTooltip,
  SafeReveal,
  SourceTranslation,
  supportsSettingsSection,
  translateSettings,
  useSourceT,
  type DshLocale,
  type DshLocaleSnapshot,
  type ShippedLocale,
  type SourceTranslate,
} from './presentation-shared.ts'

export type SourceKey = keyof typeof labels.zh
export {
  css,
  languageChain,
  MnemonTooltip,
  SafeReveal,
  SourceTranslation,
  supportsSettingsSection,
  type DshLocale,
  type DshLocaleSnapshot,
}
export const sidebarCss: Readonly<Record<string, string>> = { ...memorySidebarStyles, ...sidebar }

export function useT(): SourceTranslate<SourceKey> {
  return useSourceT(copy as Record<ShippedLocale, Readonly<Record<SourceKey, string>>>)
}

export function settingsTranslate(locale: DshLocale, chain: readonly string[] | undefined, language: string): SourceTranslate<SourceKey> {
  return translateSettings(copy as Record<ShippedLocale, Readonly<Record<SourceKey, string>>>, locale, chain, language)
}
