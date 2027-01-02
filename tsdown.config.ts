import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UserConfig, TsdownPlugin } from 'tsdown'
import { transform } from 'lightningcss'
import ts from 'typescript'
import { readTsconfigPaths, resolveWorkspacePackageRoot } from './scripts/workspace-paths.ts'

const PLUGIN_ID = 'dsh-mnemon'
const MEMORY_SPACES_PACKAGE = 'dsh-mnemon-source-memory-spaces'
const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url))
const WORKSPACE_PATHS = readTsconfigPaths(resolvePath(PROJECT_ROOT, 'tsconfig.json'))
const CLIENT_SDK_ENTRY = WORKSPACE_PATHS.get(`${PLUGIN_ID}/client`) ?? resolvePath(PROJECT_ROOT, 'src/client/extension-sdk.ts')

const CLIENT_EXTERNALS = [
  /^react(?:\/.*)?$/,
  /^react-dom(?:\/.*)?$/,
  /^@deepseek-ai\/dsh-client-ui-primitives(?:\/.*)?$/,
]
const CSS_VIRTUAL_PREFIX = '\0dsh-mnemon-css:'
const VIRTUAL_MODULE_SUFFIX = '.mjs'
const SETTINGS_LOCALES_VIRTUAL_PREFIX = '\0dsh-mnemon-memory-spaces-settings-locales:'

const host: UserConfig = {
  name: PLUGIN_ID,
  entry: {
    index: 'src/index.ts', starter: 'src/starter.ts', bundle: 'src/bundle.ts', core: 'src/core/plugin.ts', contracts: 'src/core/contracts/index.ts',
    'extension-sdk': 'src/sdk/index.ts', testing: 'src/sdk/testing.ts', compaction: 'src/compaction.ts',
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
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  plugins: [clientCssPlugin(), memorySpacesSettingsLocalesPlugin()],
  outputOptions: {
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

const cssTransformCache = new Map<string, { contentHash: string; code: string }>()
const settingsLocalesCache = new Map<string, { contentHash: string; code: string }>()

export function clearBuildTransformCaches(): void {
  cssTransformCache.clear()
  settingsLocalesCache.clear()
}

const sha256Hex = (input: Buffer | string): string => createHash('sha256').update(input).digest('hex')
const stripModuleQuery = (id: string): string => { const q = id.indexOf('?'); return q === -1 ? id : id.slice(0, q) }
function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

export function clientCssPlugin(injectStyles = true, options: { projectRoot?: string; clientSdkEntry?: string } = {}): TsdownPlugin {
  const projectRoot = options.projectRoot ?? PROJECT_ROOT
  const clientSdkEntry = options.clientSdkEntry ?? CLIENT_SDK_ENTRY
  return {
    name: 'dsh-mnemon-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (source === `${PLUGIN_ID}/client`) return clientSdkEntry
      if (source.startsWith('\0')) return null
      const cleanSource = stripModuleQuery(source)
      if (!cleanSource.endsWith('.module.css')) return null
      const cleanImporter = importer === undefined ? undefined : stripModuleQuery(importer)
      const absolute = cleanSource.startsWith('dsh-mnemon-source-')
        ? fileURLToPath(import.meta.resolve(cleanSource))
        : cleanImporter === undefined ? cleanSource : resolveAssetPath(cleanSource, cleanImporter)
      return CSS_VIRTUAL_PREFIX + absolute + VIRTUAL_MODULE_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX) || !virtualId.endsWith(VIRTUAL_MODULE_SUFFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -VIRTUAL_MODULE_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const contentHash = sha256Hex(source)
      const cacheKey = `${injectStyles ? '1' : '0'}:${projectRoot}:${fileId}`
      const cached = cssTransformCache.get(cacheKey)
      if (cached !== undefined && cached.contentHash === contentHash) return cached.code
      const filename = portableRelativePath(projectRoot, fileId)
      const { code, exports: cssExports } = transform({
        // Default Source assets share the established page-kit class namespace.
        filename: presentationNamespace(filename),
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const output = [
        `const css = ${JSON.stringify(code.toString())};`,
        `const tagId = ${JSON.stringify(cssModuleTagId(filename))};`,
        `if (${injectStyles} && typeof document !== "undefined") {`,
        '  let tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]");',
        '  if (!tag) { tag = document.createElement("style"); tag.dataset.pluginCss = tagId; document.head.appendChild(tag); }',
        '  if (tag.textContent !== css) tag.textContent = css;',
        '}',
        `export default ${JSON.stringify(stableCssClassMap(cssExports))};`,
      ].join('\n')
      cssTransformCache.set(cacheKey, { contentHash, code: output })
      return output
    },
  }
}

export function readSettingsLocaleKeys(filePath: string, source: string): string[] {
  const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
  const keys: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'MEMORY_SPACES_SETTINGS_LOCALE_KEYS' && node.initializer !== undefined) {
      let expr: ts.Expression = node.initializer
      while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression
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

export function pruneSettingsLocales(allLocales: Record<string, Record<string, string>>, rawKeys: readonly string[]): Record<string, Record<string, string>> {
  const keys = [...new Set(rawKeys)].sort()
  return Object.fromEntries(Object.keys(allLocales).sort().map(locale => [
    locale,
    Object.fromEntries(keys.map(key => {
      const value = allLocales[locale]?.[key]
      if (typeof value !== 'string') throw new Error(`Missing memory-spaces settings locale key: ${locale}.${key}`)
      return [key, value]
    })),
  ]))
}

export function memorySpacesSettingsLocalesPlugin(options: { packageRoot?: string; localesPath?: string } = {}): TsdownPlugin {
  const packageRoot = resolvePath(options.packageRoot ?? resolveWorkspacePackageRoot(MEMORY_SPACES_PACKAGE, WORKSPACE_PATHS))
  const defaultLocales = resolvePath(packageRoot, 'presentation/locales.json')
  const localesPath = resolvePath(options.localesPath ?? (existsSync(defaultLocales) ? defaultLocales : fileURLToPath(import.meta.resolve(`${MEMORY_SPACES_PACKAGE}/presentation/locales.json`))))
  return {
    name: 'dsh-mnemon-memory-spaces-settings-locales',
    resolveId(source: string, importer: string | undefined) {
      if (importer === undefined || source.startsWith('\0')) return null
      const cleanSource = stripModuleQuery(source)
      if (!cleanSource.endsWith('settings-locales.ts')) return null
      const resolved = resolveAssetPath(cleanSource, stripModuleQuery(importer))
      if (!isWithinDirectory(packageRoot, resolved)) return null
      const rel = portableRelativePath(packageRoot, resolved)
      if (rel !== 'src/client/settings-locales.ts' && !rel.endsWith('/settings-locales.ts')) return null
      return SETTINGS_LOCALES_VIRTUAL_PREFIX + dirname(resolved) + VIRTUAL_MODULE_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(SETTINGS_LOCALES_VIRTUAL_PREFIX) || !virtualId.endsWith(VIRTUAL_MODULE_SUFFIX)) return null
      const keysPath = resolvePath(virtualId.slice(SETTINGS_LOCALES_VIRTUAL_PREFIX.length, -VIRTUAL_MODULE_SUFFIX.length), 'settings-locale-keys.ts')
      this.addWatchFile(keysPath)
      this.addWatchFile(localesPath)
      const [keysSource, localesSource] = await Promise.all([readFile(keysPath, 'utf8'), readFile(localesPath, 'utf8')])
      const contentHash = sha256Hex(`${keysSource}\0${localesSource}`)
      const cacheKey = `${keysPath}\0${localesPath}`
      const cached = settingsLocalesCache.get(cacheKey)
      if (cached !== undefined && cached.contentHash === contentHash) return cached.code
      const pruned = pruneSettingsLocales(JSON.parse(localesSource) as Record<string, Record<string, string>>, readSettingsLocaleKeys(keysPath, keysSource))
      const code = `export const settingsLocales = ${JSON.stringify(pruned)};`
      settingsLocalesCache.set(cacheKey, { contentHash, code })
      return code
    },
  }
}

export function hasStandardDecorators(code: string, fileName = 'module.ts'): boolean {
  if (!code.includes('@')) return false
  const ast = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, false)
  let found = false
  function visit(node: ts.Node): void {
    if (found) return
    if (ts.canHaveDecorators(node) && (ts.getDecorators(node)?.length ?? 0) > 0) { found = true; return }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

/** Lower standard decorators because Rolldown preserves raw decorator syntax. */
export function standardDecoratorsPlugin(): TsdownPlugin {
  return {
    name: 'dsh-mnemon-standard-decorators',
    transform(code: string, id: string) {
      if (id.startsWith('\0')) return null
      const cleanId = stripModuleQuery(id).replaceAll('\\', '/')
      if (cleanId.includes('/node_modules/') || /\.d\.[cm]?ts$/u.test(cleanId) || !/\.[cm]?[jt]sx?$/u.test(cleanId)) return null
      if (!hasStandardDecorators(code, cleanId)) return null
      const output = ts.transpileModule(code, {
        fileName: cleanId,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          verbatimModuleSyntax: true,
          ...(/\.[cm]?[jt]sx$/u.test(cleanId) ? { jsx: ts.JsxEmit.ReactJSX } : {}),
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

export function cssModuleTagId(filename: string): string {
  const normalized = filename.replaceAll('\\', '/')
  return normalized.match(/dsh-mnemon-source-[^/]+\/presentation\/[^/]+$/u)?.[0] ?? `${PLUGIN_ID}/${normalized}`
}

export function presentationNamespace(filename: string): string {
  const normalized = filename.replaceAll('\\', '/')
  if (/dsh-mnemon-source-[^/]+\/presentation\/page\.module\.css$/u.test(normalized)) return 'src/client/MnemonView.module.css'
  if (/dsh-mnemon-source-[^/]+\/presentation\/sidebar\.module\.css$/u.test(normalized)) return 'src/client/MnemonSidebarView.module.css'
  if (normalized.startsWith('../') || normalized.includes('node_modules/')) {
    return normalized.match(/dsh-mnemon-source-[^/]+\/presentation\/[^/]+\.module\.css$/u)?.[0] ?? normalized
  }
  return normalized
}

export function stableCssClassMap(cssExports: Record<string, { name: string }> | void): Record<string, string> {
  return Object.fromEntries(Object.entries(cssExports ?? {})
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([local, exported]) => [local, exported.name]))
}

export default [host, client]
