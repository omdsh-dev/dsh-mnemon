/**
 * Static guardrails preventing test-speed and pool-isolation regressions:
 *  1. Direct real `git` subprocess spawning in tests (including `execSync('git ...')`)
 *     is restricted to an explicit allowlist.
 *  2. Constructing `new MnemonGitSync(...)` without the 4th `runner` argument (which
 *     falls back to real `git`) is restricted to an explicit allowlist.
 *  3. Test files outside the `forks` project may not mutate process-wide globals
 *     (`process.env.TZ =`, `vi.stubEnv('TZ', ...)`, `process.cpuUsage()`, `process.chdir()`).
 *  4. Production code (`src/` and `plugins/` source files) contains no `process.env`
 *     backdoors bypassing durability or security checks in tests.
 *  5. Vitest projects (`threads`, `threads-sources`, `forks`) are mutually exclusive
 *     across all discovered test files, and all allowlist/weight entries exist on disk.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_FILE_WEIGHTS } from '../scripts/test-sequencer.ts'
import vitestConfig, { FORKS_TEST_FILES, SOURCE_TIMEOUT_DIRS } from '../vitest.config.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SELF_REL = 'tests/test-speed-guard.spec.ts'
const TEST_FILE_RE = /\.(?:spec|test)\.[cm]?[jt]sx?$/u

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

/** Tests explicitly allowed to omit the 4th `runner` arg of `new MnemonGitSync(...)`. */
const BARE_GIT_SYNC_CTOR_ALLOWLIST = new Set([
  'tests/host-config-stability.spec.ts', // only calls configure() and showUtf8() validation, never spawns git
])

const REAL_GIT_PATTERN = /\b(?:spawn|spawnSync|execFile|execFileSync|runProcess)\(\s*['"]git['"]|\bexecSync\(\s*['"`]git\b/u
const TEST_ENV_BYPASS_PATTERN = /process\.env\.(?:DSH_TEST_NO_FSYNC|MNEMON_TEST_NO_FSYNC|SKIP_FSYNC_FOR_TEST|DISABLE_FSYNC)\b/u

const THREADS_UNSAFE_GLOBAL_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'process.env.TZ =', pattern: /\bprocess\.env\.TZ\s*=/u },
  { label: "vi.stubEnv('TZ', ...)", pattern: /\bvi\.stubEnv\(\s*['"]TZ['"]/u },
  { label: 'process.cpuUsage()', pattern: /\bprocess\.cpuUsage\s*\(/u },
  { label: 'process.chdir()', pattern: /\bprocess\.chdir\s*\(/u },
]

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

function discoverAllTestFiles(): string[] {
  return [
    ...walk(path.join(ROOT, 'tests')),
    ...walk(path.join(ROOT, 'plugins')).filter(f => /[\\/]tests[\\/]/u.test(f)),
  ].filter(f => TEST_FILE_RE.test(f)).map(toRel).sort()
}

/** Skip a quoted string or template literal starting at `start`, returning the index after its closing quote. */
function skipString(source: string, start: number): number {
  const quote = source[start]
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    i += 1
  }
  return source.length
}

/** Skip a line or block comment starting at `start`, returning the index after it. */
function skipComment(source: string, start: number): number {
  if (source[start] === '/' && source[start + 1] === '/') {
    const nl = source.indexOf('\n', start + 2)
    return nl === -1 ? source.length : nl + 1
  }
  if (source[start] === '/' && source[start + 1] === '*') {
    const end = source.indexOf('*/', start + 2)
    return end === -1 ? source.length : end + 2
  }
  return start
}

/** Count non-empty top-level arguments inside the parenthesized list starting at `openParen`. */
function countCallArguments(source: string, openParen: number): number {
  let depthParen = 1
  let depthBrace = 0
  let depthBracket = 0
  let argCount = 0
  let hasContent = false
  let i = openParen + 1

  while (i < source.length && depthParen > 0) {
    const ch = source[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      hasContent = true
      i = skipString(source, i)
      continue
    }
    if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      i = skipComment(source, i)
      continue
    }
    if (ch === '(') {
      depthParen += 1
      hasContent = true
    } else if (ch === ')') {
      depthParen -= 1
      if (depthParen === 0) {
        if (hasContent) argCount += 1
        return argCount
      }
    } else if (ch === '{') {
      depthBrace += 1
      hasContent = true
    } else if (ch === '}') {
      depthBrace -= 1
    } else if (ch === '[') {
      depthBracket += 1
      hasContent = true
    } else if (ch === ']') {
      depthBracket -= 1
    } else if (ch === ',' && depthParen === 1 && depthBrace === 0 && depthBracket === 0) {
      if (hasContent) argCount += 1
      hasContent = false
    } else if (ch !== undefined && !/\s/u.test(ch)) {
      hasContent = true
    }
    i += 1
  }
  return argCount
}

/**
 * Returns true if `source` contains a `new MnemonGitSync(...)` call outside strings/comments
 * with fewer than 4 top-level arguments (omitting the explicit `runner` argument).
 */
function hasBareMnemonGitSyncCtor(source: string): boolean {
  const ctorRe = /^new\s+MnemonGitSync\s*\(/u
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(source, i)
      continue
    }
    if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      i = skipComment(source, i)
      continue
    }
    if (ch === 'n') {
      const prev = i > 0 ? source[i - 1] : undefined
      if (prev === undefined || !/[\w$]/u.test(prev)) {
        const match = ctorRe.exec(source.slice(i))
        if (match) {
          const openParen = i + match[0].length - 1
          if (countCallArguments(source, openParen) < 4) return true
          i = openParen + 1
          continue
        }
      }
    }
    i += 1
  }
  return false
}

function scanTestSpeedViolations(
  relPath: string,
  source: string,
  options: { forksFiles: ReadonlySet<string> },
): string[] {
  const violations: string[] = []

  if (!REAL_GIT_SPAWN_ALLOWLIST.has(relPath) && REAL_GIT_PATTERN.test(source)) {
    violations.push(`${relPath}: spawns real git subprocess. Migrate to createInMemoryGitHub() or add a justified REAL_GIT_SPAWN_ALLOWLIST entry.`)
  }

  if (!BARE_GIT_SYNC_CTOR_ALLOWLIST.has(relPath) && hasBareMnemonGitSyncCtor(source)) {
    violations.push(`${relPath}: constructs new MnemonGitSync(...) without an explicit 4th runner argument. Inject in-memory git runner or add a justified BARE_GIT_SYNC_CTOR_ALLOWLIST entry.`)
  }

  if (!options.forksFiles.has(relPath)) {
    for (const check of THREADS_UNSAFE_GLOBAL_PATTERNS) {
      if (check.pattern.test(source)) {
        violations.push(`${relPath}: uses threads-unsafe process global "${check.label}". Add the file to FORKS_TEST_FILES in vitest.config.ts.`)
      }
    }
  }

  return violations
}

function scanProductionEnvBypass(relPath: string, source: string): string[] {
  return TEST_ENV_BYPASS_PATTERN.test(source) ? [relPath] : []
}

describe('test speed guardrails', () => {
  const forksSet = new Set<string>(FORKS_TEST_FILES)

  it('keeps allowlists, sequencer weights, and vitest project config entries valid and mutually exclusive', () => {
    for (const rel of REAL_GIT_SPAWN_ALLOWLIST) {
      expect(existsSync(path.join(ROOT, rel)), `missing REAL_GIT_SPAWN_ALLOWLIST file: ${rel}`).toBe(true)
    }
    for (const rel of BARE_GIT_SYNC_CTOR_ALLOWLIST) {
      expect(existsSync(path.join(ROOT, rel)), `missing BARE_GIT_SYNC_CTOR_ALLOWLIST file: ${rel}`).toBe(true)
    }
    for (const rel of DEFAULT_FILE_WEIGHTS.keys()) {
      expect(existsSync(path.join(ROOT, rel)), `missing DEFAULT_FILE_WEIGHTS file: ${rel}`).toBe(true)
    }

    const rawProjects = vitestConfig.test?.projects ?? []
    const projects = new Map<string, { pool?: string; groupOrder: number; include?: string[]; exclude?: string[] }>()
    for (const entry of rawProjects) {
      if (typeof entry === 'object' && entry !== null && 'test' in entry && typeof entry.test?.name === 'string') {
        projects.set(entry.test.name, {
          groupOrder: entry.test.sequence?.groupOrder ?? 0,
          ...(entry.test.pool !== undefined ? { pool: entry.test.pool } : {}),
          ...(Array.isArray(entry.test.include) ? { include: entry.test.include } : {}),
          ...(Array.isArray(entry.test.exclude) ? { exclude: entry.test.exclude } : {}),
        })
      }
    }

    const threadsProject = projects.get('threads')
    const sourcesProject = projects.get('threads-sources')
    const forksProject = projects.get('forks')

    expect(threadsProject?.pool).toBe('threads')
    expect(sourcesProject?.pool).toBe('threads')
    expect(forksProject?.pool).toBe('forks')
    expect(forksProject?.groupOrder).not.toBe(threadsProject?.groupOrder)
    expect(forksProject?.groupOrder).not.toBe(sourcesProject?.groupOrder)

    const threadsExclude = new Set(threadsProject?.exclude ?? [])
    const forksInclude = new Set(forksProject?.include ?? [])
    const sourcesInclude = new Set(sourcesProject?.include ?? [])

    for (const rel of FORKS_TEST_FILES) {
      expect(existsSync(path.join(ROOT, rel)), `missing FORKS_TEST_FILES entry: ${rel}`).toBe(true)
      expect(forksInclude.has(rel), `${rel} must be present in forks.include`).toBe(true)
      expect(threadsExclude.has(rel), `${rel} must be present in threads.exclude`).toBe(true)
    }

    for (const dir of SOURCE_TIMEOUT_DIRS) {
      expect(existsSync(path.join(ROOT, dir)), `missing SOURCE_TIMEOUT_DIRS entry: ${dir}`).toBe(true)
      expect(threadsExclude.has(`${dir}/**`), `${dir}/** must be present in threads.exclude`).toBe(true)
      expect(sourcesInclude.has(`${dir}/**/*.{test,spec}.?(c|m)[jt]s?(x)`), `${dir} glob must be present in threads-sources.include`).toBe(true)
    }

    const threadsExcludeList = [...threadsExclude]
    const allTestFiles = discoverAllTestFiles()
    expect(allTestFiles.length).toBeGreaterThan(0)

    const misassigned: string[] = []
    for (const rel of allTestFiles) {
      const inForks = forksInclude.has(rel)
      const inSources = SOURCE_TIMEOUT_DIRS.some(dir => rel.startsWith(`${dir}/`))
      const excludedFromThreads = threadsExcludeList.some(pattern =>
        pattern.endsWith('/**') ? rel.startsWith(pattern.slice(0, -2)) : pattern === rel,
      )
      const inThreads = !excludedFromThreads
      const matched = [
        ...(inThreads ? ['threads'] : []),
        ...(inSources ? ['threads-sources'] : []),
        ...(inForks ? ['forks'] : []),
      ]
      if (matched.length !== 1) {
        misassigned.push(`${rel} -> [${matched.join(', ')}]`)
      }
    }
    expect(misassigned, 'Every test file must match exactly one Vitest project').toEqual([])
  })

  it('prevents unapproved tests from spawning real git, omitting git runner, or mutating process globals in threads', () => {
    const violations: string[] = []
    for (const rel of discoverAllTestFiles()) {
      if (rel === SELF_REL) continue
      const source = readFileSync(path.join(ROOT, rel), 'utf8')
      violations.push(...scanTestSpeedViolations(rel, source, { forksFiles: forksSet }))
    }
    expect(violations).toEqual([])
  })

  it('forbids production process.env backdoors bypassing durability/security in tests', () => {
    const sourceFiles = [
      ...walk(path.join(ROOT, 'src')),
      ...walk(path.join(ROOT, 'plugins')).filter(f => /[\\/]src[\\/]/u.test(f)),
    ].filter(f => /\.[cm]?[jt]sx?$/u.test(f))

    const violations: string[] = []
    for (const file of sourceFiles) {
      const source = readFileSync(file, 'utf8')
      violations.push(...scanProductionEnvBypass(toRel(file), source))
    }
    expect(violations).toEqual([])
  })
})

describe('guard rule self-tests', () => {
  it('catches real git subprocess spawns including execSync while allowing in-memory git', () => {
    expect(scanTestSpeedViolations('tests/fake.spec.ts', `execFileSync('git', ['status'])`, { forksFiles: new Set() })).toHaveLength(1)
    expect(scanTestSpeedViolations('tests/fake.spec.ts', `spawn('git', ['init'])`, { forksFiles: new Set() })).toHaveLength(1)
    expect(scanTestSpeedViolations('tests/fake.spec.ts', `execSync('git status')`, { forksFiles: new Set() })).toHaveLength(1)
    expect(scanTestSpeedViolations('tests/fake.spec.ts', 'execSync(`git init`)', { forksFiles: new Set() })).toHaveLength(1)
    expect(scanTestSpeedViolations('tests/fake.spec.ts', `const hub = createInMemoryGitHub()`, { forksFiles: new Set() })).toEqual([])
  })

  it('catches bare new MnemonGitSync(...) calls while allowing explicit runner injection and comments', () => {
    const bare = `const s = new MnemonGitSync(runner, config, new MnemonPackManager(runner, config))`
    const trailingComma = `const s = new MnemonGitSync(runner, config, packs, )`
    const multilineInjected = `const s = new MnemonGitSync(\n  runner,\n  config,\n  new MnemonPackManager(runner, config),\n  gitHub.runner,\n)`
    const commented = `// new MnemonGitSync(a, b, c)\nconst label = 'new MnemonGitSync(a, b, c)'`

    expect(scanTestSpeedViolations('tests/fake.spec.ts', bare, { forksFiles: new Set() })).toHaveLength(1)
    expect(scanTestSpeedViolations('tests/fake.spec.ts', trailingComma, { forksFiles: new Set() })).toHaveLength(1)
    expect(scanTestSpeedViolations('tests/fake.spec.ts', multilineInjected, { forksFiles: new Set() })).toEqual([])
    expect(scanTestSpeedViolations('tests/fake.spec.ts', commented, { forksFiles: new Set() })).toEqual([])
  })

  it('catches threads-unsafe process globals outside forks and allows them inside forks', () => {
    const samples = [
      `process.env.TZ = 'UTC'`,
      `vi.stubEnv('TZ', 'UTC')`,
      `const cpu = process.cpuUsage()`,
      `process.chdir(dir)`,
    ]
    for (const sample of samples) {
      expect(scanTestSpeedViolations('tests/fake.spec.ts', sample, { forksFiles: new Set() }), sample).toHaveLength(1)
      expect(scanTestSpeedViolations('tests/fake.spec.ts', sample, { forksFiles: new Set(['tests/fake.spec.ts']) }), sample).toEqual([])
    }
  })

  it('catches production process.env durability-bypass backdoors', () => {
    expect(scanProductionEnvBypass('src/fake.ts', `if (process.env.MNEMON_TEST_NO_FSYNC) return`)).toEqual(['src/fake.ts'])
    expect(scanProductionEnvBypass('src/fake.ts', `if (process.env.NODE_ENV === 'test') return`)).toEqual([])
  })
})
