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
  type SourceTranslate,
} from './presentation-shared.ts'
import type { SettingsSourceKey } from './settings-locale-keys.ts'
import { settingsLocales } from './settings-locales.ts'

export {
  css,
  languageChain,
  MnemonTooltip,
  SafeReveal,
  SourceTranslation,
  supportsSettingsSection,
  type DshLocale,
  type DshLocaleSnapshot,
  type SettingsSourceKey,
}

export function useT(): SourceTranslate<SettingsSourceKey> {
  return useSourceT(settingsLocales)
}

export function settingsTranslate(locale: DshLocale, chain: readonly string[] | undefined, language: string): SourceTranslate<SettingsSourceKey> {
  return translateSettings(settingsLocales, locale, chain, language)
}
