import { readFile, stat } from 'node:fs/promises'
import { dirname, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UserConfig, TsdownPlugin } from 'tsdown'
import { transform } from 'lightningcss'
import ts from 'typescript'

const PLUGIN_ID = 'dsh-mnemon'
const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url))
const CLIENT_EXTERNALS = [
  /^react(?:\/.*)?$/,
  /^react-dom(?:\/.*)?$/,
  /^@deepseek-ai\/dsh-client-ui-primitives(?:\/.*)?$/,
]
const CSS_VIRTUAL_PREFIX = '\0dsh-mnemon-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'
const SETTINGS_LOCALES_VIRTUAL_PREFIX = '\0dsh-mnemon-memory-spaces-settings-locales:'
const MEMORY_SPACES_SETTINGS_LOCALES_SUFFIX = '/plugins/dsh-mnemon-source-memory-spaces/src/client/settings-locales.ts'

const host: UserConfig = {
  name: PLUGIN_ID,
  entry: {
    index: 'src/index.ts', starter: 'src/starter.ts', bundle: 'src/bundle.ts', core: 'src/core/plugin.ts', contracts: 'src/core/contracts/index.ts',
    'extension-sdk': 'src/sdk/index.ts', testing: 'src/sdk/testing.ts',
    compaction: 'src/compaction.ts',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: true,
  deps: { neverBundle: true },
  plugins: [standardDecoratorsPlugin()],
}

const client: UserConfig = {
  name: `${PLUGIN_ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  fixedExtension: false,
  outExtensions: () => ({ js: '.js' }),
  platform: 'browser',
  target: 'es2022',
  minify: true,
  dts: false,
  sourcemap: false,
  clean: false,
  deps: {
    neverBundle: CLIENT_EXTERNALS,
    // Source presentation assets, and what the Starter still draws of Memory Spaces (src/client/memory-spaces-client.ts),
    // taken from the pinned version's source through the tsconfig path of its public client entry.
    alwaysBundle: [/^dsh-mnemon-source-[^/]+\/presentation\//, /^dsh-mnemon-source-memory-spaces\/client$/,
      // Runtime settings share the Source's byte limits; DSH has no browser factory for its contracts entry.
      /^dsh-mnemon-source-runtime\/contracts$/],
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  },
  plugins: [clientCssPlugin(), memorySpacesSettingsLocalesPlugin()],
  outputOptions: {
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

const cssTransformCache = new Map<string, { mtimeMs: number; size: number; code: string }>()

export function clientCssPlugin(injectStyles = true): TsdownPlugin {
  return {
    name: 'dsh-mnemon-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (source === 'dsh-mnemon/client') return resolvePath(PROJECT_ROOT, 'src/client/extension-sdk.ts')
      if (!source.endsWith('.module.css')) return null
      const absolute = source.startsWith('dsh-mnemon-source-')
        ? fileURLToPath(import.meta.resolve(source))
        : importer === undefined ? source : resolveAssetPath(source, importer)
      return CSS_VIRTUAL_PREFIX + absolute + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const fileStat = await stat(fileId)
      const cacheKey = `${injectStyles ? '1' : '0'}:${fileId}`
      const cached = cssTransformCache.get(cacheKey)
      if (cached !== undefined && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        return cached.code
      }
      const source = await readFile(fileId)
      const filename = portableRelativePath(PROJECT_ROOT, fileId)
      const { code, exports: cssExports } = transform({
        // Default Source assets share the established page-kit class namespace.
        filename: presentationNamespace(filename),
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classMap = stableCssClassMap(cssExports)
      const tagId = filename.match(/dsh-mnemon-source-[^/]+\/presentation\/[^/]+$/)?.[0] ?? `${PLUGIN_ID}/${filename}`
      const output = [
        `const css = ${JSON.stringify(code.toString())};`,
        `const tagId = ${JSON.stringify(tagId)};`,
        `if (${injectStyles} && typeof document !== "undefined") {`,
        '  let tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]");',
        '  if (!tag) { tag = document.createElement("style"); tag.dataset.pluginCss = tagId; document.head.appendChild(tag); }',
        '  if (tag.textContent !== css) tag.textContent = css;',
        '}',
        `export default ${JSON.stringify(classMap)};`,
      ].join('\n')
      cssTransformCache.set(cacheKey, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, code: output })
      return output
    },
  }
}

function readSettingsLocaleKeys(filePath: string, source: string): string[] {
  const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
  const keys: string[] = []
  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'MEMORY_SPACES_SETTINGS_LOCALE_KEYS'
      && node.initializer !== undefined
    ) {
      let expr: ts.Expression = node.initializer
      while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) {
        expr = expr.expression
      }
      if (!ts.isArrayLiteralExpression(expr)) throw new Error(`Expected array literal for MEMORY_SPACES_SETTINGS_LOCALE_KEYS in ${filePath}`)
      for (const element of expr.elements) {
        if (!ts.isStringLiteralLike(element)) throw new Error(`Expected string literal in MEMORY_SPACES_SETTINGS_LOCALE_KEYS in ${filePath}`)
        keys.push(element.text)
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  if (keys.length === 0) throw new Error(`MEMORY_SPACES_SETTINGS_LOCALE_KEYS not found in ${filePath}`)
  return keys
}

function memorySpacesSettingsLocalesPlugin(): TsdownPlugin {
  return {
    name: 'dsh-mnemon-memory-spaces-settings-locales',
    resolveId(source: string, importer: string | undefined) {
      if (importer === undefined || !source.endsWith('settings-locales.ts')) return null
      const resolved = resolveAssetPath(source, importer)
      if (!resolved.replaceAll('\\', '/').endsWith(MEMORY_SPACES_SETTINGS_LOCALES_SUFFIX)) return null
      return SETTINGS_LOCALES_VIRTUAL_PREFIX + dirname(resolved) + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(SETTINGS_LOCALES_VIRTUAL_PREFIX)) return null
      const settingsLocalesDir = virtualId.slice(SETTINGS_LOCALES_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      const keysPath = resolvePath(settingsLocalesDir, 'settings-locale-keys.ts')
      const localesPath = resolvePath(settingsLocalesDir, '../../presentation/locales.json')
      this.addWatchFile(keysPath)
      this.addWatchFile(localesPath)
      const [keysSource, localesSource] = await Promise.all([readFile(keysPath, 'utf8'), readFile(localesPath, 'utf8')])
      const keys = [...new Set(readSettingsLocaleKeys(keysPath, keysSource))].sort()
      const allLocales = JSON.parse(localesSource) as Record<string, Record<string, string>>
      const pruned = Object.fromEntries(
        Object.keys(allLocales).sort().map(locale => [
          locale,
          Object.fromEntries(keys.map(key => {
            const value = allLocales[locale]?.[key]
            if (typeof value !== 'string') throw new Error(`Missing memory-spaces settings locale key: ${locale}.${key}`)
            return [key, value]
          })),
        ]),
      )
      return `export const settingsLocales = ${JSON.stringify(pruned)};`
    },
  }
}

/** Lower standard decorators because Rolldown currently preserves their syntax. */
function standardDecoratorsPlugin(): TsdownPlugin {
  return {
    name: 'dsh-mnemon-standard-decorators',
    transform(code: string, id: string) {
      if (!id.replaceAll('\\', '/').endsWith('/src/host/remote-rpc.ts')) return null
      const output = ts.transpileModule(code, {
        fileName: id,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          verbatimModuleSyntax: true,
        },
      })
      return { code: output.outputText, map: null }
    },
  }
}

function resolveAssetPath(source: string, importer: string): string {
  return resolvePath(dirname(importer), source)
}

export function portableRelativePath(root: string, path: string): string {
  return relative(root, path).replaceAll('\\', '/')
}

export function presentationNamespace(filename: string): string {
  if (/dsh-mnemon-source-[^/]+\/presentation\/page\.module\.css$/.test(filename)) return 'src/client/MnemonView.module.css'
  if (/dsh-mnemon-source-[^/]+\/presentation\/sidebar\.module\.css$/.test(filename)) return 'src/client/MnemonSidebarView.module.css'
  return filename
}

export function stableCssClassMap(cssExports: Record<string, { name: string }> | void): Record<string, string> {
  return Object.fromEntries(Object.entries(cssExports ?? {})
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([local, exported]) => [local, exported.name]))
}

export default [host, client]
