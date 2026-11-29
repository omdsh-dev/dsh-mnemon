import copy from '../../presentation/locales.json' with { type: 'json' }
import { SHIPPED_LOCALES, type ShippedLocale } from './presentation-shared.ts'
import { MEMORY_SPACES_SETTINGS_LOCALE_KEYS, type SettingsSourceKey } from './settings-locale-keys.ts'

export type SettingsLocaleDictionaries = Readonly<Record<ShippedLocale, Readonly<Record<SettingsSourceKey, string>>>>

export const settingsLocales: SettingsLocaleDictionaries = Object.fromEntries(
  SHIPPED_LOCALES.map(locale => [
    locale,
    Object.fromEntries(MEMORY_SPACES_SETTINGS_LOCALE_KEYS.map(key => [key, copy[locale][key]])),
  ]),
) as SettingsLocaleDictionaries
