import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import shared from '../vitest.config.ts'
import { dshHostPackages } from './dsh-host-packages.ts'

const configuredHost = process.env.DSH_HOST_ROOT
if (!configuredHost) throw new Error('Set DSH_HOST_ROOT to the @deepseek-ai/dsh package of an installed DSH')
const host = realpathSync(configuredHost)
const hostAnchor = join(host, 'package.json')
const hostPackages = dshHostPackages(hostAnchor)
if ((JSON.parse(readFileSync(hostAnchor, 'utf8')) as { name?: string }).name !== '@deepseek-ai/dsh') {
  throw new Error(`DSH_HOST_ROOT names no @deepseek-ai/dsh package: ${host}`)
}
const repoAnchor = fileURLToPath(new URL('../package.json', import.meta.url))
const bare = (id: string) => !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('\0') && !/^[a-z]+:/u.test(id)
const DYNAMIC_CLIENT_ROOTS = new Set([
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots',
])
const DYNAMIC_CLIENT_PREFIX = '\0installed-dsh-client:'
const dynamicClientBundles = new Map<string, string>()

function dynamicClientBridge(bundlePath: string): string {
  const source = readFileSync(bundlePath, 'utf8')
  const externalDeps = [...new Set(
    [...source.matchAll(/\brequire\((?:`([^`]+)`|"([^"]+)"|'([^']+)')\)/gu)]
      .map(match => match[1] ?? match[2] ?? match[3] ?? '')
      .filter(specifier => specifier !== '' && !specifier.startsWith('./') && !specifier.startsWith('../')),
  )]
  const exportNames = [...new Set([
    ...[...source.matchAll(/\bexports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gu)].map(match => match[1]!),
    ...[...source.matchAll(/Object\.defineProperty\(exports,\s*["`']([A-Za-z_$][A-Za-z0-9_$]*)["`']/gu)].map(match => match[1]!),
  ])].filter(name => name !== 'default').sort()
  const imports = externalDeps.map((dep, index) => `import * as __dep_${index} from ${JSON.stringify(dep)}`).join('\n')
  const depTable = externalDeps.map((dep, index) => `${JSON.stringify(dep)}: __dep_${index}`).join(', ')
  const namedExports = exportNames.map(name => `export const ${name} = __mod[${JSON.stringify(name)}]`).join('\n')
  return `${imports}
const __deps = { ${depTable} }
const __chunks = new Map()
let __main
const __loader = {
  load(entry) {
    if (entry.chunk) __chunks.set('./' + entry.chunk, entry.factory)
    else __main = entry.factory
  },
}
const __stubEl = () => ({ style: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {} })
const __hasWindow = typeof window !== 'undefined'
const __hasDocument = typeof document !== 'undefined'
const __win = __hasWindow ? window : {
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}
const __doc = __hasDocument ? document : {
  head: __stubEl(),
  body: __stubEl(),
  documentElement: __stubEl(),
  createElement: __stubEl,
  createTextNode: () => ({}),
  addEventListener() {},
  removeEventListener() {},
}
const __prevLoader = __win.__ModuleLoader__
__win.__ModuleLoader__ = __loader
try {
  new Function('window', 'document', ${JSON.stringify(source)})(__win, __doc)
} finally {
  if (__prevLoader === undefined) delete __win.__ModuleLoader__
  else __win.__ModuleLoader__ = __prevLoader
}
const __cache = new Map()
const __req = id => {
  if (__cache.has(id)) return __cache.get(id)
  if (__chunks.has(id)) {
    const value = __chunks.get(id)(__req)
    __cache.set(id, value)
    return value
  }
  if (Object.hasOwn(__deps, id)) return __deps[id]
  throw new Error('installed-dsh client bundle missing require: ' + id)
}
const __mod = __main(__req)
${namedExports}
export default __mod
`
}

export default defineConfig({
  ...shared,
  plugins: [{
    name: 'installed-dsh',
    enforce: 'pre',
    async resolveId(id, importer, options) {
      if (id.startsWith(DYNAMIC_CLIENT_PREFIX)) return id
      if (!bare(id)) return null
      const inside = importer !== undefined && importer.startsWith(hostPackages.boundary + '/')
      if (id.startsWith('@deepseek-ai/')) {
        const target = hostPackages.anchor(id) ?? (inside ? importer : hostAnchor)
        if (DYNAMIC_CLIENT_ROOTS.has(id)) {
          const pkg = await this.resolve(`${id}/package.json`, target, { ...options, skipSelf: true })
          if (pkg !== null) {
            const manifest = JSON.parse(readFileSync(pkg.id, 'utf8')) as { exports?: Record<string, unknown> }
            const bundle = join(dirname(pkg.id), 'lib/client.js')
            if (manifest.exports?.['./client'] !== undefined && existsSync(bundle)) {
              const virtualId = `${DYNAMIC_CLIENT_PREFIX}${id}`
              dynamicClientBundles.set(virtualId, bundle)
              return virtualId
            }
          }
        }
        return await this.resolve(id, target, { ...options, skipSelf: true })
          ?? this.resolve(id, repoAnchor, { ...options, skipSelf: true })
      }
      if (!inside) return null
      return await this.resolve(id, importer, { ...options, skipSelf: true }) ?? this.resolve(id, repoAnchor, { ...options, skipSelf: true })
    },
    load(id) {
      const bundle = dynamicClientBundles.get(id)
      return bundle === undefined ? null : dynamicClientBridge(bundle)
    },
  }, ...(shared.plugins ?? [])],
  test: {
    ...shared.test,
    dir: 'tests',
    env: { MNEMON_BUNDLE_TEST_PROFILE: host },
    testTimeout: 60_000,
    server: { deps: { inline: [/@deepseek-ai\//u, ...(shared.test?.server?.deps?.inline ?? [])] } },
  },
})
