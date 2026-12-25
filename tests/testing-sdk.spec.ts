import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadMemoryClientArtifact } from '../src/sdk/testing.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const temporary: string[] = []

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporary.push(directory)
  return directory
}

function readBuiltFile(relativePath: string): string {
  const fullPath = join(root, relativePath)
  if (!existsSync(fullPath)) throw new Error(`Build root artifacts first: ${relativePath}`)
  return readFileSync(fullPath, 'utf8')
}

describe('testing SDK client artifact loader', () => {
  it('keeps built testing and published root entries free of dynamic code evaluation', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      exports: Record<string, string | { default?: string }>
    }
    const entries = Object.values(manifest.exports)
      .flatMap(entry => typeof entry === 'object' && entry !== null && typeof entry.default === 'string'
        ? [entry.default.replace(/^\.\//u, '')] : [])
      .filter(entry => entry.startsWith('lib/') && entry.endsWith('.js'))

    expect(entries).toContain('lib/testing.js')
    const disallowed = [/\bnew\s+Function\b/u, /\bFunction\s*\(/u, /\beval\s*\(/u, /['"]node:vm['"]/u]
    for (const entry of entries) {
      const code = readBuiltFile(entry)
      for (const pattern of disallowed) {
        expect(code, `${entry} matched ${String(pattern)}`).not.toMatch(pattern)
      }
    }
  })

  it('loads built ESM-package client artifacts repeatedly via path and URL with distinct dependencies', async () => {
    const sharedDependencies = {
      react: await import('react'),
      'react/jsx-runtime': await import('react/jsx-runtime'),
      'react-dom': await import('react-dom'),
      '@deepseek-ai/dsh-client-ui-primitives': await import('@deepseek-ai/dsh-client-ui-primitives'),
    }
    const clientPath = join(root, 'lib/client.js')
    const first = loadMemoryClientArtifact<Record<string, unknown>>(clientPath, sharedDependencies)
    const second = loadMemoryClientArtifact<Record<string, unknown>>(pathToFileURL(clientPath), sharedDependencies)
    expect(first.apply).toBeTypeOf('function')
    expect(second.apply).toBeTypeOf('function')
    expect(first).not.toBe(second)

    const runtimePath = join(root, 'plugins/dsh-mnemon-source-runtime/lib/client.js')
    const runtimeA = loadMemoryClientArtifact<Record<string, unknown>>(runtimePath, { ...sharedDependencies, 'dsh-mnemon/client': first })
    const runtimeB = loadMemoryClientArtifact<Record<string, unknown>>(runtimePath, {
      ...sharedDependencies,
      'dsh-mnemon/client': { ...second, useT: () => () => 'custom-copy' },
    })
    expect(runtimeA.apply).toBeTypeOf('function')
    expect(runtimeB.apply).toBeTypeOf('function')
    expect(runtimeA).not.toBe(runtimeB)
  })

  it('loads CommonJS artifacts from relative paths, reloads in-place edits, and leaves global window clean', () => {
    const dir = tempDir('mnemon-testing-cjs-')
    const file = join(dir, 'artifact.js')
    writeFileSync(file, `
window.__ModuleLoader__.load({
  id: 'synthetic-cjs',
  factory: (req) => ({
    version: 1,
    dep: req('dep-a'),
    hasWindow: typeof window === 'object' && window !== null,
    loaderVisibleInFactory: '__ModuleLoader__' in window,
  }),
});
`)
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
    const relativePath = relative(process.cwd(), file)
    const first = loadMemoryClientArtifact<{ version: number; dep: string; hasWindow: boolean; loaderVisibleInFactory: boolean }>(
      relativePath,
      { 'dep-a': 'alpha' },
    )
    expect(first).toEqual({ version: 1, dep: 'alpha', hasWindow: true, loaderVisibleInFactory: false })
    expect(Object.prototype.hasOwnProperty.call(globalThis, 'window')).toBe(hadWindow)

    writeFileSync(file, `
window.__ModuleLoader__.load({
  id: 'synthetic-cjs',
  factory: (req) => ({ version: 2, dep: req('dep-a') }),
});
`)
    const second = loadMemoryClientArtifact<{ version: number; dep: string }>(file, { 'dep-a': 'beta' })
    expect(second).toEqual({ version: 2, dep: 'beta' })
    expect(Object.prototype.hasOwnProperty.call(globalThis, 'window')).toBe(hadWindow)
  })

  it('preserves an existing window object and restores any prior __ModuleLoader__ across success and errors', () => {
    const dir = tempDir('mnemon-testing-window-')
    const good = join(dir, 'good.js')
    const failing = join(dir, 'failing.js')
    writeFileSync(good, `
window.__ModuleLoader__.load({
  id: 'synthetic-window',
  factory: () => ({ marker: window.__marker, sawPriorLoader: window.__ModuleLoader__ }),
});
`)
    writeFileSync(failing, `throw new Error('boom during artifact load');`)

    const host = globalThis as Record<string, unknown>
    const priorLoader = { sentinel: true }
    const existingWindow: Record<string, unknown> = { __marker: 'kept', __ModuleLoader__: priorLoader }
    const hadWindow = Object.prototype.hasOwnProperty.call(host, 'window')
    const previousDescriptor = Object.getOwnPropertyDescriptor(host, 'window')
    Object.defineProperty(host, 'window', { value: existingWindow, configurable: true, writable: true, enumerable: true })
    try {
      const loaded = loadMemoryClientArtifact<{ marker: string; sawPriorLoader: unknown }>(good, {})
      expect(loaded).toEqual({ marker: 'kept', sawPriorLoader: priorLoader })
      expect(host.window).toBe(existingWindow)
      expect(existingWindow.__ModuleLoader__).toBe(priorLoader)

      expect(() => loadMemoryClientArtifact(failing, {})).toThrow('boom during artifact load')
      expect(host.window).toBe(existingWindow)
      expect(existingWindow.__ModuleLoader__).toBe(priorLoader)
    } finally {
      if (hadWindow && previousDescriptor !== undefined) Object.defineProperty(host, 'window', previousDescriptor)
      else delete host.window
    }
  })

  it('rejects a directory instead of resolving its entry point as the client', () => {
    const dir = tempDir('mnemon-testing-directory-')
    writeFileSync(join(dir, 'index.js'), "window.__ModuleLoader__.load({ id: 'index', factory: () => ({}) })")
    expect(() => loadMemoryClientArtifact(dir, {})).toThrow('Expected a DSH Client artifact file')
  })

  it('reloads rebuilt client artifacts in ESM packages and rejects invalid declarations', () => {
    const dir = tempDir('mnemon-testing-esm-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
    const valid = join(dir, 'valid.js')
    const empty = join(dir, 'empty.js')
    const duplicate = join(dir, 'duplicate.js')
    const malformed = join(dir, 'malformed.js')

    writeFileSync(valid, `
window.__ModuleLoader__.load({
  id: 'synthetic-esm',
  factory: (req) => ({ dep: req('dep') }),
});
`)
    writeFileSync(empty, `export const unused = 1;\n`)
    writeFileSync(duplicate, `
window.__ModuleLoader__.load({ id: 'first', factory: () => ({}) });
window.__ModuleLoader__.load({ id: 'second', factory: () => ({}) });
`)
    writeFileSync(malformed, `window.__ModuleLoader__.load({ id: 42, factory: null });\n`)

    expect(loadMemoryClientArtifact<{ dep: string }>(valid, { dep: 'one' })).toEqual({ dep: 'one' })
    expect(loadMemoryClientArtifact<{ dep: string }>(valid, { dep: 'two' })).toEqual({ dep: 'two' })
    expect(() => loadMemoryClientArtifact(valid, {})).toThrow('Missing Client test dependency: dep')

    writeFileSync(valid, `
window.__ModuleLoader__.load({
  id: 'synthetic-esm',
  factory: (req) => ({ dep: req('dep'), changed: true }),
});
`)
    expect(loadMemoryClientArtifact(valid, { dep: 'three' })).toEqual({ dep: 'three', changed: true })
    expect(loadMemoryClientArtifact(pathToFileURL(valid), { dep: 'four' })).toEqual({ dep: 'four', changed: true })

    expect(() => loadMemoryClientArtifact(empty, {})).toThrow('No DSH Client declaration in artifact')
    expect(() => loadMemoryClientArtifact(empty, {})).toThrow('No DSH Client declaration in artifact')
    expect(() => loadMemoryClientArtifact(duplicate, {})).toThrow('Expected exactly one DSH Client artifact declaration')
    expect(() => loadMemoryClientArtifact(duplicate, {})).toThrow('Expected exactly one DSH Client artifact declaration')
    expect(() => loadMemoryClientArtifact(malformed, {})).toThrow('Expected exactly one DSH Client artifact declaration')
    expect(() => loadMemoryClientArtifact(join(dir, 'missing.js'), {})).toThrow()
  })

  it('retains ESM artifact declarations across Vitest module resets', async () => {
    const dir = tempDir('mnemon-testing-reset-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
    const file = join(dir, 'resettable.js')
    writeFileSync(file, `
window.__ModuleLoader__.load({
  id: 'synthetic-reset',
  factory: (req) => ({ token: req('token') }),
});
`)
    expect(loadMemoryClientArtifact<{ token: string }>(file, { token: 'before' })).toEqual({ token: 'before' })
    vi.resetModules()
    const reloaded = await import('../src/sdk/testing.ts')
    expect(reloaded.loadMemoryClientArtifact<{ token: string }>(file, { token: 'after' })).toEqual({ token: 'after' })
  })
})
