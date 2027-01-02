import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const require = createRequire(import.meta.url)

export function collectDeclarationAliases(pathsConfig, sourceTypesRoot) {
  return new Map(Object.entries(pathsConfig ?? {}).filter(([specifier]) => specifier.startsWith('dsh-mnemon/')).map(([specifier, paths]) => {
    if (specifier.includes('*') || !Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== 'string') {
      throw new Error(`Expected one exact declaration alias: ${specifier}`)
    }
    const target = resolve(sourceTypesRoot, paths[0].replace(/\.[cm]?tsx?$/u, '.d.ts'))
    if (!existsSync(target)) throw new Error(`Missing bundled declaration for ${specifier}: ${target}`)
    return [specifier, target]
  }))
}

export function collectPublicTypeEntryPoints(manifest) {
  const entries = []
  function visitExport(value) {
    if (typeof value !== 'object' || value === null) return
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'types' && typeof entry === 'string') entries.push(entry)
      else visitExport(entry)
    }
  }
  visitExport(manifest.exports)
  if (typeof manifest.types === 'string') entries.push(manifest.types)
  return [...new Set(entries)]
}

export function rewriteDeclarationAliases(filename, source, aliases) {
  let mentionsAlias = false
  for (const specifier of aliases.keys()) {
    if (source.includes(specifier)) { mentionsAlias = true; break }
  }
  if (!mentionsAlias) return source
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  const edits = []
  function visit(node) {
    const literal = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
        ? node.argument.literal
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0] : undefined
    if (literal !== undefined && ts.isStringLiteral(literal) && aliases.has(literal.text)) {
      let target = relative(dirname(filename), aliases.get(literal.text)).replaceAll('\\', '/').replace(/\.d\.ts$/u, '.js')
      if (!target.startsWith('.')) target = `./${target}`
      edits.push({ start: literal.getStart(tree), end: literal.end, text: JSON.stringify(target) })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  let linked = source
  for (const edit of edits.sort((a, b) => b.start - a.start)) linked = linked.slice(0, edit.start) + edit.text + linked.slice(edit.end)
  return linked
}

function rebuildIncrementalDeclarations(root, typesConfigPath, sourceTypesRoot) {
  const typesConfig = JSON.parse(readFileSync(typesConfigPath, 'utf8'))
  const buildInfoFile = typesConfig.compilerOptions?.tsBuildInfoFile
  if (typeof buildInfoFile === 'string') rmSync(resolve(root, buildInfoFile), { force: true })
  if (sourceTypesRoot !== resolve(root)) rmSync(sourceTypesRoot, { recursive: true, force: true })
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', typesConfigPath], { cwd: root, stdio: 'inherit' })
}

export function linkBundleDeclarations({
  root = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  tsconfigPath = join(root, 'tsconfig.json'),
  typesConfigPath = join(root, 'tsconfig.types.json'),
  manifestPath = join(root, 'package.json'),
  sourceTypesRoot,
  outputTypesRoot = join(root, 'lib', 'types'),
  selfHealIncremental = true,
} = {}) {
  const config = JSON.parse(readFileSync(tsconfigPath, 'utf8'))
  const typesConfig = existsSync(typesConfigPath) ? JSON.parse(readFileSync(typesConfigPath, 'utf8')) : {}
  const resolvedSourceRoot = sourceTypesRoot ?? resolve(root, typesConfig.compilerOptions?.outDir ?? 'lib/types')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const entrySourceFiles = collectPublicTypeEntryPoints(manifest).map(entry => {
    const relFromOutput = relative(outputTypesRoot, resolve(root, entry))
    if (relFromOutput.startsWith('..')) throw new Error(`Public declaration path must reside inside ${outputTypesRoot}: ${entry}`)
    return resolve(resolvedSourceRoot, relFromOutput)
  })

  function collectRetainedDeclarations() {
    const aliases = collectDeclarationAliases(config.compilerOptions?.paths, resolvedSourceRoot)
    const walk = new Map()
    function retain(sourceFile) {
      if (walk.has(sourceFile)) return
      if (!existsSync(sourceFile)) throw new Error(`Missing public type dependency: ${sourceFile}`)
      const linked = rewriteDeclarationAliases(sourceFile, readFileSync(sourceFile, 'utf8'), aliases)
      walk.set(sourceFile, linked)
      const preprocessed = ts.preProcessFile(linked, true, true)
      for (const { fileName } of [...preprocessed.importedFiles, ...preprocessed.referencedFiles]) {
        if (fileName.startsWith('.')) retain(resolve(dirname(sourceFile), fileName.replace(/(?<!\.d)\.[cm]?[jt]sx?$/u, '.d.ts')))
      }
    }
    for (const entryFile of entrySourceFiles) retain(entryFile)
    return walk
  }

  let retained
  try {
    retained = collectRetainedDeclarations()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const missing = message.startsWith('Missing public type dependency:') || message.startsWith('Missing bundled declaration for ')
    if (!selfHealIncremental || !existsSync(typesConfigPath) || !missing) throw error
    rebuildIncrementalDeclarations(root, typesConfigPath, resolvedSourceRoot)
    retained = collectRetainedDeclarations()
  }

  if (resolvedSourceRoot !== outputTypesRoot) rmSync(outputTypesRoot, { recursive: true, force: true })
  for (const [sourceFile, linkedContent] of retained.entries()) {
    const destFile = resolvedSourceRoot === outputTypesRoot ? sourceFile : resolve(outputTypesRoot, relative(resolvedSourceRoot, sourceFile))
    mkdirSync(dirname(destFile), { recursive: true })
    writeFileSync(destFile, linkedContent)
  }
  return {
    retainedCount: retained.size,
    retainedFiles: [...retained.keys()].map(file => relative(resolvedSourceRoot, file).replaceAll('\\', '/')).sort(),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { retainedCount } = linkBundleDeclarations()
  console.log(`Linked public declarations; retained ${retainedCount}/${retainedCount} public type dependencies.`)
}
