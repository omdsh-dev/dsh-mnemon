import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'
import { describe, expect, it } from 'vitest'

const SUPPORTED_DSH_02X_RUNTIMES = ['0.2.0-rc.2', '0.2.0', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.5', '0.2.1', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.5', '0.2.2']
const SUPPORTED_DSH_03X_RUNTIMES = ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0']
const SUPPORTED_DSH_RUNTIMES = [...SUPPORTED_DSH_02X_RUNTIMES, ...SUPPORTED_DSH_03X_RUNTIMES, '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.1-alpha.2']
const UNSUPPORTED_DSH_RUNTIMES = ['0.1.7-rc.2', '0.2.0-rc.1', '0.2.1-alpha.3', '0.2.1-alpha.5', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.3', '0.4.0', '0.4.1-alpha.3', '0.4.1-rc.1', '0.4.1']
const evaluatesEnginesDsh = evaluatePluginCompatibility(
  { name: 'probe', version: '0.0.0', engines: { dsh: '0.3.0-alpha.1' }, peerDependencies: { '@deepseek-ai/dsh-app-boot': '0.2.0-rc.2' } } as never,
  {},
  '0.3.0-alpha.1',
) === undefined

const root = join(import.meta.dirname, '..')
const manifests = [
  join(root, 'package.json'),
  ...readdirSync(join(root, 'plugins')).map(name => join(root, 'plugins', name, 'package.json')),
].map(path => JSON.parse(readFileSync(path, 'utf8')) as {
  name: string
  version: string
  engines?: { dsh?: string }
  peerDependencies?: Record<string, string>
  dsh?: { client?: unknown }
})
const starter = manifests[0]!

describe('DSH host compatibility', () => {
  it.each(manifests.map(manifest => [manifest.name, manifest] as const))('%s installs on every supported DSH runtime', (_name, manifest) => {
    const runtimes = evaluatesEnginesDsh ? SUPPORTED_DSH_RUNTIMES : SUPPORTED_DSH_02X_RUNTIMES
    for (const runtime of runtimes) {
      expect(evaluatePluginCompatibility(manifest, {}, runtime), `${manifest.name} on DSH ${runtime}`).toBeUndefined()
    }
  })

  it('admits every supported DSH runtime and rejects unsupported ones in Starter engines.dsh', () => {
    const enginesManifest = evaluatesEnginesDsh
      ? starter
      : { name: starter.name, version: starter.version, peerDependencies: { '@deepseek-ai/dsh-app-boot': starter.engines?.dsh ?? '' } }
    for (const runtime of SUPPORTED_DSH_RUNTIMES) {
      expect(evaluatePluginCompatibility(enginesManifest, {}, runtime), `engines.dsh admits ${runtime}`).toBeUndefined()
    }
    for (const runtime of UNSUPPORTED_DSH_RUNTIMES) {
      expect(evaluatePluginCompatibility(enginesManifest, {}, runtime), `engines.dsh rejects ${runtime}`).toMatchObject({ name: 'dsh-mnemon', runtimeVersion: runtime })
    }
  })

  it('refuses the Starter on hosts it no longer supports', () => {
    for (const runtime of UNSUPPORTED_DSH_RUNTIMES) {
      expect(evaluatePluginCompatibility(starter, {}, runtime), `dsh-mnemon on DSH ${runtime}`).toMatchObject({ name: 'dsh-mnemon', runtimeVersion: runtime })
    }
  })

  it('declares React 18 and React 19 peer compatibility on every client plugin package', () => {
    for (const manifest of manifests) {
      if (manifest.dsh?.client === undefined) continue
      expect(manifest.peerDependencies?.react, `${manifest.name} peerDependencies.react`).toBe('^18.2.0 || ^19.0.0')
      if (manifest.peerDependencies?.['react-dom'] !== undefined) {
        expect(manifest.peerDependencies['react-dom'], `${manifest.name} peerDependencies.react-dom`).toBe('^18.2.0 || ^19.0.0')
      }
    }
  })

  it('declares Cordis 4.0.x and 4.2.0-alpha compatibility on every workspace package', () => {
    for (const manifest of manifests) {
      expect(manifest.peerDependencies?.['@deepseek-ai/cordis'], `${manifest.name} peerDependencies.@deepseek-ai/cordis`)
        .toMatch(/^\^4\.0\.\d+ \|\| >=4\.2\.0-alpha\.1 <5\.0\.0-0$/u)
    }
  })
})
