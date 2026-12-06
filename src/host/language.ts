/** Resolve the language the DSH client is currently displaying. */
export function resolveClientLanguage(settings: unknown): string {
  const describe = (settings as { describe?: () => Array<{ ns: string; value?: unknown; user?: unknown }> }).describe
  if (typeof describe === 'function') {
    try {
      const rows = describe.call(settings)
      const locale = rows.find(row => row.ns === 'locale')
      for (const section of [locale?.value, locale?.user]) {
        const preference = (section as { preference?: unknown } | undefined)?.preference
        if (typeof preference === 'string' && preference.trim() !== '') return preference.trim().toLowerCase()
      }
    } catch {
      // Fall through to the host locale when the settings service is unavailable.
    }
  }
  const fallback = Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || 'en'
  return fallback.toLowerCase()
}

/** Whether a BCP 47 language tag is Chinese. */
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

/** Human-readable language name used in generated prompts. */
export function outputLanguageName(language: string): string {
  const tag = language.toLowerCase()
  if (isChinese(tag)) {
    return /(?:hant|tw|hk|mo)/u.test(tag) ? 'Chinese (Traditional)' : 'Chinese (Simplified)'
  }
  return LANGUAGE_NAMES[tag.split('-')[0] ?? ''] ?? 'English'
}

/** Explicit output-language instruction appended to Mnemon skill prompts. */
export function outputLanguageDirective(language: string): string {
  const name = outputLanguageName(language)
  return `Output language: ${name}. Write every summary, rationale, note, title, check, verdict, and all generated skill content (including SKILL.md name, description, whenToUse, body, and supporting files) in ${name}, regardless of the language used in the conversation, evidence, or existing skill text.`
}
