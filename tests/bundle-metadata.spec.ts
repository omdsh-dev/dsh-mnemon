import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; icon?: string; files: string[] }
const locales = readdirSync(join(root, 'locale')).filter(name => name.endsWith('.json')).sort()

describe('bundle display metadata', () => {
  it.each(locales)('titles the bundle DSH Mnemon in %s', (file) => {
    const { meta } = JSON.parse(readFileSync(join(root, 'locale', file), 'utf8')) as { meta: { title?: string } }
    expect(meta.title).toBe('DSH Mnemon')
  })

  it('keeps the npm package name', () => {
    expect(manifest.name).toBe('dsh-mnemon')
  })

  it('ships the Mnemon logo as the bundle icon', () => {
    expect(manifest.icon).toBe('./docs/assets/icon.svg')
    const icon = manifest.icon!.slice('./'.length)
    expect(manifest.files).toContain(icon)
    expect(statSync(join(root, icon)).size).toBeLessThanOrEqual(256 * 1024)
    expect(readFileSync(join(root, icon), 'utf8')).toMatch(/^(?:<\?xml[^>]*>\s*)?<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u)
  })

  it('draws the icon on a 36-unit canvas without its own tile, as DSH plugin icons do', () => {
    const svg = readFileSync(join(root, manifest.icon!), 'utf8')
    expect(svg).toMatch(/<svg\b[^>]*viewBox="0 0 36 36"/u)
    expect(svg).not.toMatch(/<(?:rect|image|text|style|script|foreignObject)\b/u)
  })
})
