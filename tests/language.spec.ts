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

  it('keeps automatic language detection when no profile preference is available', () => {
    expect(resolveClientLanguage({ describe: () => [{ ns: 'locale', value: {} }] })).toBeUndefined()
    expect(resolveClientLanguage(undefined)).toBeUndefined()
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

  it('localizes prose while preserving skill identifiers and exact task requirements', () => {
    expect(outputLanguageDirective('en')).toContain('skill names')
    expect(outputLanguageDirective('en')).toContain('exact-output')
    expect(outputLanguageDirective('ja')).toContain('Output language: Japanese.')
  })
})
