import { createHash } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { packageManagerCommand } from './package-manager.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outputRoot = join(root, 'lib')

async function clearDeclarationBuildCache(projectRoot = root) {
  await Promise.all([
    rm(join(projectRoot, '.tmp', 'types'), { recursive: true, force: true }),
    rm(join(projectRoot, '.tmp', 'tsconfig.types.tsbuildinfo'), { force: true }),
  ])
}

function build(projectRoot = root) {
  const { command, args } = packageManagerCommand()
  const result = spawnSync(command, [...args, 'run', 'build'], { cwd: projectRoot, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

export async function outputHashes(directory = outputRoot, baseDirectory = directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const groups = await Promise.all(entries.map(async entry => {
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) return [...(await outputHashes(fullPath, baseDirectory)).entries()]
    if (!entry.isFile()) return []
    return [[relative(baseDirectory, fullPath).replaceAll('\\', '/'), createHash('sha256').update(await readFile(fullPath)).digest('hex')]]
  }))
  return new Map(groups.flat())
}

export function diffOutputHashes(first, second) {
  const names = [...new Set([...first.keys(), ...second.keys()])].sort()
  return { names, changed: names.filter(name => first.get(name) !== second.get(name)) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await clearDeclarationBuildCache()
  build()
  const first = await outputHashes()
  await clearDeclarationBuildCache()
  build()
  const second = await outputHashes()
  const { names, changed } = diffOutputHashes(first, second)
  if (names.length === 0) { console.error('Build output is empty: expected deterministic artifacts under lib/.'); process.exit(1) }
  if (changed.length > 0) { console.error(`Build output is not deterministic:\n${changed.map(name => `- ${name}`).join('\n')}`); process.exit(1) }
  console.log(`Verified deterministic output for ${names.length} files.`)
}
