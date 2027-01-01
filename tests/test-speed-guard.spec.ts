/**
 * Static guardrails preventing test-speed regressions:
 *  1. Direct real `git` subprocess spawning in tests is restricted to an explicit allowlist.
 *  2. Production code (`src/` and `plugins/` source files) contains no `process.env` backdoors
 *     that bypass durability or security checks in tests.
 *  3. All allowlist entries refer to real files in the repository.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_FILE_WEIGHTS } from '../scripts/test-sequencer.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SELF_REL = 'tests/test-speed-guard.spec.ts'

/** Tests explicitly allowed to spawn the real `git` binary. */
const REAL_GIT_SPAWN_ALLOWLIST = new Set([
  'tests/git-sync-real-contract.spec.ts', // side-by-side parity against real git.exe
  'tests/git-sync-credentials.spec.mjs', // real git http-backend / credential helper contract
  'tests/repo-scripts.spec.mjs', // release/docs script tests inspecting git metadata
  'tests/plugin.spec.ts', // 2 end-to-end host wiring checks against a real bare repo
  'tests/runtime-memory-flash-quality.spec.ts', // records HEAD commit hash once
  'tests/turn-view-host-recall.spec.ts', // git init/symbolic-ref branch-detection setup calls
  'tests/turn-view-host-checkpoints.spec.ts', // git init/symbolic-ref branch-detection setup calls
  'plugins/dsh-mnemon-source-runtime/tests/git-branch.spec.ts', // real .git branch reader contract
  'plugins/dsh-mnemon-source-runtime/tests/source.spec.ts', // 3 git init/symbolic-ref setup calls
])

const REAL_GIT_PATTERN = /\b(?:spawn|spawnSync|execFile|execFileSync|runProcess)\(\s*['"]git['"]/u
const TEST_ENV_BYPASS_PATTERN = /process\.env\.(?:DSH_TEST_NO_FSYNC|MNEMON_TEST_NO_FSYNC|SKIP_FSYNC_FOR_TEST|DISABLE_FSYNC)\b/u

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === '.git' || entry.name === '.tmp') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function toRel(full: string): string {
  return path.relative(ROOT, full).replaceAll('\\', '/')
}

describe('test speed guardrails', () => {
  it('keeps every real-git allowlist and sequencer weight entry pointing to an existing file', () => {
    for (const rel of REAL_GIT_SPAWN_ALLOWLIST) {
      expect(existsSync(path.join(ROOT, rel)), `missing allowlist file: ${rel}`).toBe(true)
    }
    for (const rel of DEFAULT_FILE_WEIGHTS.keys()) {
      expect(existsSync(path.join(ROOT, rel)), `missing weighted test file: ${rel}`).toBe(true)
    }
  })

  it('prevents unapproved tests from spawning real git subprocesses', () => {
    const testFiles = [
      ...walk(path.join(ROOT, 'tests')),
      ...walk(path.join(ROOT, 'plugins')).filter(f => /[\\/]tests[\\/]/u.test(f)),
    ].filter(f => /\.(?:spec|test)\.[cm]?[jt]sx?$/u.test(f))

    const violations: string[] = []
    for (const file of testFiles) {
      const rel = toRel(file)
      if (rel === SELF_REL || REAL_GIT_SPAWN_ALLOWLIST.has(rel)) continue
      const source = readFileSync(file, 'utf8')
      if (REAL_GIT_PATTERN.test(source)) violations.push(rel)
    }
    expect(violations, 'Migrate these tests to createInMemoryGitHub() or add a justified allowlist entry').toEqual([])
  })

  it('forbids production process.env backdoors bypassing durability/security in tests', () => {
    const sourceFiles = [
      ...walk(path.join(ROOT, 'src')),
      ...walk(path.join(ROOT, 'plugins')).filter(f => /[\\/]src[\\/]/u.test(f)),
    ].filter(f => /\.[cm]?[jt]sx?$/u.test(f))

    const violations: string[] = []
    for (const file of sourceFiles) {
      const source = readFileSync(file, 'utf8')
      if (TEST_ENV_BYPASS_PATTERN.test(source)) violations.push(toRel(file))
    }
    expect(violations).toEqual([])
  })
})
