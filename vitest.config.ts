import { configDefaults, defineConfig } from 'vitest/config'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { testWorkerLimit } from './scripts/test-workers.ts'
import { LptSequencer } from './scripts/test-sequencer.ts'
import SlowTestReporter from './scripts/slow-test-reporter.ts'
import { readTsconfigPaths, toViteAliases } from './scripts/workspace-paths.ts'
import { clientCssPlugin } from './tsdown.config.ts'

export const FORKS_TEST_FILES = [
  'plugins/dsh-mnemon-provider-byterover/tests/windows-cli.spec.ts',
  'plugins/dsh-mnemon-source-memory-spaces/tests/npm-native-cli.spec.ts',
  'plugins/dsh-mnemon-source-memory-spaces/tests/runner.spec.ts',
  'tests/version-updates.spec.ts',
  'tests/source-tool-lifecycle-host.spec.ts',
  'tests/task-agent-session-host.spec.ts',
  'tests/turn-view-host.spec.ts',
  'tests/turn-view-host-checkpoints.spec.ts',
  'tests/turn-view-host-recall.spec.ts',
  'tests/pack.spec.ts',
  'tests/composable-memory.spec.ts',
  'tests/idle-review-tool-access-host.spec.ts',
] as const

export const SOURCE_TIMEOUT_DIRS = [
  'plugins/dsh-mnemon-source-documents/tests',
  'plugins/dsh-mnemon-source-runtime/tests',
  'plugins/dsh-mnemon-source-skills/tests',
  'plugins/dsh-mnemon-source-mneko/tests',
] as const

export default defineConfig({
  plugins: [
    // Vite SSR transform rejects CRLF shebang lines (`#!/usr/bin/env node\r\n`) on Windows.
    {
      name: 'dsh-mnemon-strip-shebang',
      enforce: 'pre' as const,
      transform(code: string, id: string) {
        if (!code.startsWith('#!') || !/\.[cm]?[jt]sx?$/u.test(id)) return null
        return { code: code.replace(/^#![^\r\n]*/u, ''), map: null }
      },
    },
    // Compile the real class maps; JSDOM does not implement the browser CSS layout engine.
    { ...clientCssPlugin(false), enforce: 'pre' } as never,
  ],
  resolve: {
    alias: toViteAliases(readTsconfigPaths(fileURLToPath(new URL('./tsconfig.json', import.meta.url)))),
    // Keep UI packages on Mnemon's React instance just as the browser bundle does.
    dedupe: ['react', 'react-dom'],
  },
  test: {
    environment: 'node',
    pool: 'threads',
    maxWorkers: testWorkerLimit(availableParallelism()),
    sequence: { sequencer: LptSequencer },
    reporters: ['default', new SlowTestReporter()],
    // These tests must execute outside the workspace, against packed artifacts.
    exclude: [...configDefaults.exclude, 'scripts/fixtures/**'],
    coverage: { enabled: false },
    server: {
      deps: {
        inline: ['@deepseek-ai/dsh-client-ui-primitives'],
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'threads',
          pool: 'threads',
          exclude: [
            ...configDefaults.exclude,
            'scripts/fixtures/**',
            ...FORKS_TEST_FILES,
            ...SOURCE_TIMEOUT_DIRS.map(dir => `${dir}/**`),
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'threads-sources',
          pool: 'threads',
          // Mirror the 15s timeout declared in these four plugins' standalone vitest.config.ts files.
          testTimeout: 15_000,
          include: SOURCE_TIMEOUT_DIRS.map(dir => `${dir}/**/*.{test,spec}.?(c|m)[jt]s?(x)`),
        },
      },
      {
        extends: true,
        test: {
          name: 'forks',
          pool: 'forks',
          sequence: { groupOrder: 1 },
          // Isolate tests that depend on process-wide TZ, process.cpuUsage(), or independent fake timers.
          include: [...FORKS_TEST_FILES],
        },
      },
    ],
  },
})
