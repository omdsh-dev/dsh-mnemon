import { describe, expect, it } from 'vitest'
import { isChinese, outputLanguageDirective, outputLanguageName, resolveClientLanguage } from '../src/host/language.ts'

describe('client language resolution', () => {
  it('reads the client locale preference before the host fallback', () => {
    const settings = {
      describe: () => [
        { ns: 'mnemon', value: {} },
        { ns: 'locale', value: { preference: 'EN' } },
      ],
    }
    expect(resolveClientLanguage(settings)).toBe('en')
  })

  it('falls back to the host locale when the locale preference is absent', () => {
    expect(resolveClientLanguage({ describe: () => [{ ns: 'locale', value: {} }] })).toMatch(/^[a-z]{2,3}(?:-[a-z0-9]+)*$/u)
  })

  it('recognizes Chinese tags', () => {
    expect(isChinese('zh')).toBe(true)
    expect(isChinese('zh-Hant')).toBe(true)
    expect(isChinese('en')).toBe(false)
  })

  it('names every supported client language', () => {
    expect(outputLanguageName('en-US')).toBe('English')
    expect(outputLanguageName('zh-CN')).toBe('Chinese (Simplified)')
    expect(outputLanguageName('zh-TW')).toBe('Chinese (Traditional)')
    expect(outputLanguageName('ja-JP')).toBe('Japanese')
    expect(outputLanguageName('es')).toBe('Spanish')
    expect(outputLanguageName('fr')).toBe('French')
    expect(outputLanguageName('de')).toBe('German')
    expect(outputLanguageName('ru')).toBe('Russian')
    expect(outputLanguageName('pt-BR')).toBe('Portuguese')
    expect(outputLanguageName('xx')).toBe('English')
  })

  it('builds an explicit directive that overrides conversation language', () => {
    expect(outputLanguageDirective('en')).toBe(
      'Output language: English. Write every summary, rationale, note, title, check, verdict, and all generated skill content (including SKILL.md name, description, whenToUse, body, and supporting files) in English, regardless of the language used in the conversation, evidence, or existing skill text.',
    )
    expect(outputLanguageDirective('ja')).toContain('Output language: Japanese.')
  })
})
