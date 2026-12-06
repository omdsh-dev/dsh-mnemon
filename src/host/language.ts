import type { HostSettingsService } from './dsh.ts'

export function resolveClientLanguage(settings: unknown): string | undefined {
  const forms = settings as Partial<Pick<HostSettingsService, 'describe'>> | undefined
  try {
    const locale = forms?.describe?.({ redactSecrets: true }).find(row => row.ns === 'locale')
    const preference = (locale?.value as { preference?: unknown } | undefined)?.preference
    return typeof preference === 'string' ? preference.trim().toLowerCase() || undefined : undefined
  } catch {
    return undefined
  }
}

export function isChinese(language: string): boolean {
  return language === 'zh' || language.startsWith('zh-')
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  ja: 'Japanese',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  ru: 'Russian',
  pt: 'Portuguese',
}

export function outputLanguageName(language: string): string {
  const tag = language.toLowerCase()
  if (isChinese(tag)) {
    return /(?:hant|tw|hk|mo)/u.test(tag) ? 'Chinese (Traditional)' : 'Chinese (Simplified)'
  }
  return LANGUAGE_NAMES[tag.split('-')[0] ?? ''] ?? 'English'
}

export function outputLanguageDirective(language: string): string {
  const name = outputLanguageName(language)
  return `Output language: ${name}. Use ${name} for user-facing prose and newly drafted skill instructions. Honor the task's explicit language and exact-output requirements. When localizing, preserve skill names, schema keys and enum values, paths, commands, code, and quoted literals.`
}
