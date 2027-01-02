import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ViteAliasEntry {
  readonly find: RegExp
  readonly replacement: string
}

export function readTsconfigPaths(tsconfigPath: string): ReadonlyMap<string, string> {
  const rootDir = dirname(resolve(tsconfigPath))
  const parsed = JSON.parse(readFileSync(tsconfigPath, 'utf8')) as { compilerOptions?: { paths?: Record<string, readonly string[]> } }
  const resolved = new Map<string, string>()
  for (const [specifier, targets] of Object.entries(parsed.compilerOptions?.paths ?? {})) {
    if (specifier.includes('*')) throw new Error(`Wildcard tsconfig path alias is unsupported: ${specifier}`)
    if (!Array.isArray(targets) || targets.length !== 1 || typeof targets[0] !== 'string' || targets[0].includes('*')) {
      throw new Error(`Expected one exact target path for tsconfig alias: ${specifier}`)
    }
    resolved.set(specifier, resolve(rootDir, targets[0]))
  }
  return resolved
}

export function toViteAliases(paths: ReadonlyMap<string, string>): ViteAliasEntry[] {
  return [...paths.entries()].map(([specifier, replacement]) => ({
    find: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u'),
    replacement,
  }))
}

export function resolveWorkspacePackageRoot(
  packageName: string,
  paths: ReadonlyMap<string, string>,
  resolveSpecifier: (specifier: string) => string = specifier => import.meta.resolve(specifier),
): string {
  const direct = paths.get(packageName)
  const subpath = [...paths.entries()].find(([specifier]) => specifier.startsWith(`${packageName}/`))?.[1]
  for (const candidate of [direct, subpath]) {
    if (candidate === undefined) continue
    let current = dirname(resolve(candidate))
    while (true) {
      const manifestPath = resolve(current, 'package.json')
      if (existsSync(manifestPath)) {
        try { if ((JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string }).name === packageName) return current } catch {}
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  const resolved = resolveSpecifier(`${packageName}/package.json`)
  return dirname(resolved.startsWith('file:') ? fileURLToPath(resolved) : resolved)
}
