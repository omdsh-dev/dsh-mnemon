import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import ts from 'typescript'
import { localeExport, readPackageLocales } from './package-locales.mjs'

const executeFile = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const excluded = new Set(['./client', './package.json'])
const privateNames = new Set([
  'MemoryRuntime', 'MemoryContributionRegistry', 'MemoryContributionSnapshot',
  'InstalledMemorySource', 'InstalledMemoryStrategy', 'InstalledMemoryStrategyExtension', 'MemoryGenerationAttachment',
  'MemoryGenerationHost', 'MemoryGenerationLease', 'MemoryCompositionGeneration',
  'CompileMemoryGenerationOptions', 'ComposableMemoryTurnManager', 'provideMemoryRuntime',
  'PrivateMemorySpaceProviderHost', 'MemorySpaceProviderSnapshot', 'MemorySpaceProviderSnapshotEntry',
  'MemoryAdapterFactoryRegistry', 'MemoryProviderAdapterRegistry', 'MemoryProviderCatalog',
])

const CLIENT_DECLARATION_PACKAGES = new Set(['react', '@deepseek-ai/dsh-client-ui-primitives'])

export function verifyDeclarations(filename, publicTypes = new Set()) {
  if (publicTypes.has(filename)) return publicTypes
  publicTypes.add(filename)
  const source = readFileSync(filename, 'utf8')
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  function visit(node) {
    if (ts.isIdentifier(node) && privateNames.has(node.text)) {
      throw new Error(`Public declaration exposes private ${node.text}: ${filename}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const dependencies = ts.preProcessFile(source, true, true)
  for (const { fileName } of [...dependencies.importedFiles, ...dependencies.referencedFiles]) {
    if (!fileName.startsWith('.')) continue
    verifyDeclarations(resolve(dirname(filename), fileName.replace(/(?<!\.d)\.[cm]?[jt]sx?$/u, '.d.ts')), publicTypes)
  }
  return publicTypes
}

export function verifyClientDeclarations(filename, seen = new Set(), projectRoot = root) {
  if (seen.has(filename)) return seen
  seen.add(filename)
  const path = relative(projectRoot, filename).split('\\').join('/')
  if (/^lib\/types\/src\/(?:host|sdk)\//u.test(path)) throw new Error(`dsh-mnemon/client declarations reach ${path}`)
  const source = readFileSync(filename, 'utf8')
  if (/declare\s+module\s+['"]@deepseek-ai\/cordis['"]/u.test(source)) throw new Error(`dsh-mnemon/client declarations reach a cordis Context augmentation in ${path}`)
  const dependencies = ts.preProcessFile(source, true, true)
  for (const { fileName } of [...dependencies.importedFiles, ...dependencies.referencedFiles, ...dependencies.typeReferenceDirectives]) {
    if (fileName.startsWith('.')) verifyClientDeclarations(resolve(dirname(filename), fileName.replace(/(?<!\.d)\.[cm]?[jt]sx?$/u, '.d.ts')), seen, projectRoot)
    else if (!CLIENT_DECLARATION_PACKAGES.has(fileName)) throw new Error(`dsh-mnemon/client declarations import ${fileName} in ${path}; only ${[...CLIENT_DECLARATION_PACKAGES].join(', ')} may be imported there`)
  }
  return seen
}

async function main() {
  const publicTypes = new Set()
  const rootManifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const clientDeclarations = verifyClientDeclarations(resolve(root, rootManifest.exports['./client'].types))
  const directories = [root, resolve(root, 'plugins/dsh-mnemon-source-memory-spaces'), resolve(root, 'plugins/dsh-mnemon-strategy-default-three-tier')]
  const binTasks = [], importTasks = []

  for (const directory of directories) {
    const manifest = directory === root ? rootManifest : JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'))
    for (const executable of Object.values(manifest.bin ?? {})) {
      binTasks.push(executeFile(process.execPath, [resolve(directory, executable), '--help'], { encoding: 'utf8', timeout: 10_000 }))
    }
    for (const [subpath, descriptor] of Object.entries(manifest.exports)) {
      if (excluded.has(subpath)) continue
      const label = manifest.name + (subpath === '.' ? '' : subpath.slice(1))
      if (subpath === localeExport) { readPackageLocales(directory, manifest); continue }
      if (subpath.startsWith('./presentation/') && typeof descriptor === 'string') {
        const asset = readFileSync(resolve(directory, descriptor), 'utf8')
        if (subpath.endsWith('.json')) JSON.parse(asset)
        else if (!subpath.endsWith('.module.css') || !asset.trim()) throw new Error(`invalid presentation asset ${label}`)
        continue
      }
      if (typeof descriptor !== 'object' || descriptor === null || typeof descriptor.default !== 'string' || typeof descriptor.types !== 'string') {
        throw new Error(`public export ${label} must declare default and types paths`)
      }
      const runtimePath = resolve(directory, descriptor.default), typesPath = resolve(directory, descriptor.types)
      if (!existsSync(runtimePath)) throw new Error(`public export ${label} is missing runtime file ${descriptor.default}`)
      if (!existsSync(typesPath)) throw new Error(`public export ${label} is missing declarations ${descriptor.types}`)
      verifyDeclarations(typesPath, publicTypes)
      importTasks.push((async () => {
        const module = await import(`${pathToFileURL(runtimePath).href}?verify=${encodeURIComponent(label)}`)
        for (const name of privateNames) if (name in module) throw new Error(`${label} exports private ${name}`)
        if (subpath === './core' && Object.keys(module).sort().join(',') !== 'apply,inject,name,provide') {
          throw new Error('Core entry must expose only the Cordis plugin, not its engine')
        }
      })())
    }
  }
  await Promise.all([...binTasks, ...importTasks])
  console.log(`Imported ${importTasks.length} Node-compatible entries; verified ${publicTypes.size} public type dependencies, ${clientDeclarations.size} browser-side client declarations and ${binTasks.length} executable help entry on ${process.version}.`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
