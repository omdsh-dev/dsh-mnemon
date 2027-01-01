/**
 * LPT (Longest Processing Time first) Vitest test sequencer.
 *
 * Reads historical per-file durations from `.tmp/test-timings.json` (written by
 * `scripts/slow-test-reporter.ts`) with static fallback weights for known heavy
 * suites so long files always start at t=0 and flatten tail latency.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

export const DEFAULT_FILE_WEIGHTS = new Map<string, number>([
  ['tests/git-sync-memory-spaces.spec.ts', 28_000],
  ['tests/git-sync-documents.spec.ts', 26_000],
  ['tests/turn-view-host.spec.ts', 36_000],
  ['tests/turn-view-host-recall.spec.ts', 38_000],
  ['tests/turn-view-host-checkpoints.spec.ts', 28_000],
  ['tests/bundle-activation.spec.mjs', 30_000],
  ['tests/idle-review-tool-access-host.spec.ts', 25_000],
  ['tests/git-sync.spec.ts', 22_000],
  ['plugins/dsh-mnemon-source-documents/tests/source.spec.ts', 25_000],
  ['tests/pack.spec.ts', 20_000],
  ['tests/runtime-capacity-workflow.spec.ts', 18_000],
  ['tests/client.spec.tsx', 18_000],
  ['tests/git-sync-real-contract.spec.ts', 18_000],
  ['tests/agent-team-review-host.spec.ts', 16_000],
  ['tests/git-sync-credentials.spec.mjs', 16_000],
  ['tests/skill-evolution.spec.ts', 14_000],
  ['tests/task-agent-session-host.spec.ts', 14_000],
  ['tests/source-tool-lifecycle-host.spec.ts', 11_000],
  ['tests/legacy-session-repair.spec.ts', 10_000],
  ['tests/plugin.spec.ts', 10_000],
  ['tests/client-settings.spec.tsx', 9_500],
  ['plugins/dsh-mnemon-source-runtime/tests/controller.spec.ts', 9_000],
  ['plugins/dsh-mnemon-source-skills/tests/service.spec.ts', 9_000],
])

function toRel(moduleId: string, root: string): string {
  const rel = path.relative(root, moduleId)
  return rel.replaceAll('\\', '/')
}

function loadTimings(root: string): Map<string, number> {
  const file = path.join(root, '.tmp', 'test-timings.json')
  const map = new Map<string, number>()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        map.set(key.replaceAll('\\', '/'), value)
      }
    }
  } catch {
    // Missing or unreadable timings file falls back cleanly to static weights.
  }
  return map
}

export class LptSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const root = this.ctx.config.root
    const timings = loadTimings(root)
    return [...files].sort((a, b) => {
      const ra = toRel(a.moduleId, root)
      const rb = toRel(b.moduleId, root)
      const wa = timings.get(ra) ?? DEFAULT_FILE_WEIGHTS.get(ra) ?? 500
      const wb = timings.get(rb) ?? DEFAULT_FILE_WEIGHTS.get(rb) ?? 500
      if (wb !== wa) return wb - wa
      return ra.localeCompare(rb)
    })
  }
}

export default LptSequencer
