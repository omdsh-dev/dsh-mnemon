/**
 * Slow-test visibility reporter & LPT timing recorder for Vitest.
 *
 * - Persists per-file durations to `.tmp/test-timings.json` (used by `scripts/test-sequencer.ts`).
 * - Prints Top 5 slowest files and warns on individual tests exceeding `SLOW_TEST_THRESHOLD_MS`
 *   so latency regressions never sneak back in silently.
 * - Safe alongside `--reporter=json` and single-file runs (`pnpm test tests/foo.spec.ts`).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Reporter, TestModule } from 'vitest/node'

export const SLOW_TEST_THRESHOLD_MS = 3_000
const TOP_FILES_COUNT = 5

function toRel(moduleId: string, root: string): string {
  return path.relative(root, moduleId).replaceAll('\\', '/')
}

export default class SlowTestReporter implements Reporter {
  private root = process.cwd()

  onInit(ctx: { config: { root: string } }): void {
    this.root = ctx.config.root
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    if (testModules.length === 0) return
    const fileEntries: Array<{ file: string; durationMs: number }> = []
    const slowTests: Array<{ file: string; title: string; durationMs: number }> = []

    for (const mod of testModules) {
      const file = toRel(mod.moduleId, this.root)
      const diag = mod.diagnostic()
      const durationMs = Math.round(diag?.duration ?? 0)
      fileEntries.push({ file, durationMs })
      for (const test of mod.children.allTests()) {
        const tDiag = test.diagnostic()
        const tMs = Math.round(tDiag?.duration ?? 0)
        if (tMs >= SLOW_TEST_THRESHOLD_MS) {
          slowTests.push({ file, title: test.fullName, durationMs: tMs })
        }
      }
    }

    // Merge into existing timings file so single-file runs don't wipe full-suite history.
    const timingsPath = path.join(this.root, '.tmp', 'test-timings.json')
    try {
      let existing: Record<string, number> = {}
      try {
        existing = JSON.parse(readFileSync(timingsPath, 'utf8')) as Record<string, number>
      } catch {
        existing = {}
      }
      for (const entry of fileEntries) {
        if (entry.durationMs > 0) existing[entry.file] = entry.durationMs
      }
      mkdirSync(path.dirname(timingsPath), { recursive: true })
      writeFileSync(timingsPath, JSON.stringify(existing, null, 2) + '\n', 'utf8')
    } catch {
      // Never fail a test run because timings could not be persisted.
    }

    if (fileEntries.length >= 5) {
      const top = [...fileEntries].sort((a, b) => b.durationMs - a.durationMs).slice(0, TOP_FILES_COUNT)
      const summary = top.map(e => `  ${String(e.durationMs).padStart(6)}ms  ${e.file}`).join('\n')
      process.stdout.write(`\n[slow-tests] Top ${top.length} files:\n${summary}\n`)
      if (slowTests.length > 0) {
        slowTests.sort((a, b) => b.durationMs - a.durationMs)
        const shown = slowTests.slice(0, 5)
        process.stdout.write(
          `[slow-tests] ${slowTests.length} test(s) >= ${SLOW_TEST_THRESHOLD_MS}ms (top ${shown.length}):\n` +
          shown.map(t => `  ${String(t.durationMs).padStart(6)}ms  ${t.file} :: ${t.title.slice(0, 90)}`).join('\n') +
          '\n',
        )
      }
    }
  }
}
