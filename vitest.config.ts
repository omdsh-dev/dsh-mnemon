import { configDefaults, defineConfig } from 'vitest/config'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { testWorkerLimit } from './scripts/test-workers.ts'
import { LptSequencer } from './scripts/test-sequencer.ts'
import SlowTestReporter from './scripts/slow-test-reporter.ts'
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
    alias: Object.entries({
      'dsh-mnemon/client': fileURLToPath(new URL('./src/client/extension-sdk.ts', import.meta.url)),
      'dsh-mnemon-source-runtime/client': fileURLToPath(new URL('./plugins/dsh-mnemon-source-runtime/src/client.ts', import.meta.url)),
      'dsh-mnemon-source-documents/client': fileURLToPath(new URL('./plugins/dsh-mnemon-source-documents/src/client.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces/client': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/client.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces/testing': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/testing.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces/native-cli': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/native-cli.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces/space-identity': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/space-identity.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces/provider-sdk': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/provider-sdk.ts', import.meta.url)),
      'dsh-mnemon/extension-sdk': fileURLToPath(new URL('./src/sdk/index.ts', import.meta.url)),
      'dsh-mnemon/contracts': fileURLToPath(new URL('./src/core/contracts/index.ts', import.meta.url)),
      'dsh-mnemon/testing': fileURLToPath(new URL('./src/sdk/testing.ts', import.meta.url)),
      'dsh-mnemon-source-runtime/contracts': fileURLToPath(new URL('./plugins/dsh-mnemon-source-runtime/src/contracts.ts', import.meta.url)),
      'dsh-mnemon-source-documents/contracts': fileURLToPath(new URL('./plugins/dsh-mnemon-source-documents/src/contracts.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces/contracts': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/contracts.ts', import.meta.url)),
      'dsh-mnemon-source-runtime': fileURLToPath(new URL('./plugins/dsh-mnemon-source-runtime/src/index.ts', import.meta.url)),
      'dsh-mnemon-source-documents': fileURLToPath(new URL('./plugins/dsh-mnemon-source-documents/src/index.ts', import.meta.url)),
      'dsh-mnemon-source-skills/client': fileURLToPath(new URL('./plugins/dsh-mnemon-source-skills/src/client.ts', import.meta.url)),
      'dsh-mnemon-source-skills/contracts': fileURLToPath(new URL('./plugins/dsh-mnemon-source-skills/src/contracts.ts', import.meta.url)),
      'dsh-mnemon-source-skills': fileURLToPath(new URL('./plugins/dsh-mnemon-source-skills/src/index.ts', import.meta.url)),
      'dsh-mnemon-source-mneko/client': fileURLToPath(new URL('./plugins/dsh-mnemon-source-mneko/src/client.tsx', import.meta.url)),
      'dsh-mnemon-source-mneko': fileURLToPath(new URL('./plugins/dsh-mnemon-source-mneko/src/index.ts', import.meta.url)),
      'dsh-mnemon-source-memory-spaces': fileURLToPath(new URL('./plugins/dsh-mnemon-source-memory-spaces/src/index.ts', import.meta.url)),
      'dsh-mnemon-strategy-default-three-tier/extension-sdk': fileURLToPath(new URL('./plugins/dsh-mnemon-strategy-default-three-tier/src/extension-sdk.ts', import.meta.url)),
      'dsh-mnemon-strategy-scoped': fileURLToPath(new URL('./plugins/dsh-mnemon-strategy-scoped/src/index.ts', import.meta.url)),
      'dsh-mnemon-strategy-light-context': fileURLToPath(new URL('./plugins/dsh-mnemon-strategy-light-context/src/index.ts', import.meta.url)),
      'dsh-mnemon-strategy-auto-capture': fileURLToPath(new URL('./plugins/dsh-mnemon-strategy-auto-capture/src/index.ts', import.meta.url)),
      'dsh-mnemon-strategy-default-three-tier': fileURLToPath(new URL('./plugins/dsh-mnemon-strategy-default-three-tier/src/index.ts', import.meta.url)),
      'dsh-mnemon-strategy-general': fileURLToPath(new URL('./plugins/dsh-mnemon-strategy-general/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-mnemon-native': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-mnemon-native/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-openviking': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-openviking/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-honcho': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-honcho/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-mem0': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-mem0/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-hindsight': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-hindsight/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-holographic': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-holographic/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-retaindb': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-retaindb/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-byterover': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-byterover/src/index.ts', import.meta.url)),
      'dsh-mnemon-provider-supermemory': fileURLToPath(new URL('./plugins/dsh-mnemon-provider-supermemory/src/index.ts', import.meta.url)),
    }).map(([name, replacement]) => ({ find: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), replacement })),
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
