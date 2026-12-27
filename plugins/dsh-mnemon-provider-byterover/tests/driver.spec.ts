import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemorySpaceProviderFixture, mountMemorySpaceProvider } from 'dsh-mnemon-source-memory-spaces/testing'
import { ProcessError, type MemorySpaceAuthority, type ProcessRunner } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import module, { ByteRoverProvider, definition, descriptor } from '../src/index.ts'

const temporaryDirectories: string[] = []
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function statusJson(payload: unknown): string {
  return JSON.stringify(payload)
}

describe('standalone byterover data plane', () => {
  it('runs ByteRover through a shell-free scoped CLI boundary', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-'))
    temporaryDirectories.push(dataDir)
    const calls: Array<{ command: string; args: readonly string[]; options: Parameters<ProcessRunner>[2] }> = []
    const process = vi.fn<ProcessRunner>(async (command, args, options) => {
      calls.push({ command, args, options })
      if (args[0] === 'status' && args[1] === '--format' && args[2] === 'json') {
        return {
          stdout: statusJson({
            command: 'status',
            data: { authStatus: 'logged_in', contextTreeStatus: 'no_changes', cliVersion: '3.16.1' },
            success: true,
            timestamp: '2026-12-24T22:00:00.000Z',
          }),
          stderr: '',
          exitCode: 0,
        }
      }
      if (args[0] === 'query') return { stdout: 'Past context: use a staged rollout before production deployment.', stderr: '', exitCode: 0 }
      if (args[0] === 'curate') return { stdout: 'Curated', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: 'unknown', exitCode: 1 }
    })

    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv', workingDirectory: 'brv-space', apiKey: 'brv-secret' }, { dataDir, instanceId: 'work-account' })
    const provider = new ByteRoverProvider(registry, { process, queryTimeoutMs: 1_000, curateTimeoutMs: 2_000 })

    expect(definition.manifest.scoreSemantics).toBe('provider-native')
    expect(provider.scoreSemantics).toEqual({ kind: 'provider-native' })

    await expect(provider.status(body)).resolves.toEqual({ healthy: true })
    await expect(provider.status(body)).resolves.toEqual({ healthy: true })
    expect(calls.filter(call => call.args[0] === 'status')).toHaveLength(1)
    expect(calls[0]?.args).toEqual(['status', '--format', 'json'])
    const recalled = await provider.search(body, { query: 'How should we deploy?' })
    expect(recalled.results).toEqual([expect.objectContaining({ id: expect.stringMatching(/^byterover:/), category: 'context' })])
    expect(recalled.results[0]?.score).toBeUndefined()
    expect(JSON.stringify(recalled)).not.toContain('brv-secret')
    await expect(provider.remember(body, { content: 'Always use staged rollout.' })).resolves.toMatchObject({ action: 'stored' })
    await expect(provider.status(body)).resolves.toEqual({ healthy: true })
    expect(calls.filter(call => call.args[0] === 'status')).toHaveLength(2)
    await expect(provider.graph(body)).resolves.toMatchObject({ nodes: [], edges: [] })

    expect(calls[1]).toMatchObject({ command: '/opt/byterover/bin/brv', args: ['query', '--', 'How should we deploy?'] })
    expect(calls[1]?.options.cwd).toBe(resolve(dataDir, 'brv-space'))
    expect(calls[1]?.options.env?.BRV_API_KEY).toBe('brv-secret')
    expect(calls[1]?.options.label).toBe('ByteRover')
    provider.invalidateStatus(body.id)
    await expect(provider.status(body)).resolves.toEqual({ healthy: true })
    expect(calls.filter(call => call.args[0] === 'status')).toHaveLength(3)
  })

  it('shares overlapping probes, aborting the command only when the last reader leaves', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-probe-'))
    temporaryDirectories.push(dataDir)
    const { authority, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    const finish: Array<() => void> = []
    const runner = vi.fn<ProcessRunner>((_, __, { signal }) => new Promise((resolve, reject) => {
      finish.push(() => resolve({ stdout: statusJson({ command: 'status', data: {}, success: true }), stderr: '', exitCode: 0 }))
      signal?.addEventListener('abort', () => reject(new ProcessError('aborted', 'aborted')), { once: true })
    }))
    const provider = new ByteRoverProvider(authority, { process: runner })
    const first = new AbortController()
    const second = new AbortController()
    const a = provider.status(body, first.signal)
    const b = provider.status(body, second.signal)
    expect(runner).toHaveBeenCalledTimes(1)
    first.abort()
    expect((await a).healthy).toBe(false)
    expect(runner.mock.calls[0]![2].signal?.aborted).toBe(false)
    finish[0]!()
    expect((await b).healthy).toBe(true)

    const last = provider.status(body, second.signal)
    second.abort()
    expect((await last).healthy).toBe(false)
    expect(runner.mock.calls[1]![2].signal?.aborted).toBe(true)
    expect((await provider.status(body, second.signal)).healthy).toBe(false)
    const retry = provider.status(body, new AbortController().signal)
    expect(runner).toHaveBeenCalledTimes(3)
    finish[2]!()
    expect((await retry).healthy).toBe(true)
  })

  it('does not let an old probe overwrite a reconnect or cache a failed probe', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-probe-'))
    temporaryDirectories.push(dataDir)
    const { authority, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    let complete!: () => void
    const runner = vi.fn<ProcessRunner>()
      .mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve({ stdout: '', stderr: 'offline', exitCode: 1 }) }))
      .mockRejectedValueOnce(new ProcessError('timed out', 'timeout'))
      .mockResolvedValueOnce({ stdout: statusJson({ command: 'status', data: {}, success: true }), stderr: '', exitCode: 0 })
    const provider = new ByteRoverProvider(authority, { process: runner })
    const stale = provider.status(body)
    provider.invalidateStatus(body.id)
    const reconnected = provider.status(body)
    complete()
    expect((await stale).healthy).toBe(false)
    expect((await reconnected).healthy).toBe(false)
    expect((await provider.status(body)).healthy).toBe(true)
    expect((await provider.status(body)).healthy).toBe(true)
    expect(runner).toHaveBeenCalledTimes(3)
  })

  it('reports unhealthy when brv status exits 0 with a JSON failure response (#901)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-status-fail-'))
    temporaryDirectories.push(dataDir)
    const process = vi.fn<ProcessRunner>(async (_command, args) => {
      if (args[0] === 'status' && args[1] === '--format' && args[2] === 'json') {
        return {
          stdout: statusJson({
            command: 'status',
            data: { error: 'Unexpected error: synthetic connection refused' },
            success: false,
            timestamp: '2026-12-24T22:00:00.000Z',
          }),
          stderr: '',
          exitCode: 0,
        }
      }
      return { stdout: 'Unexpected error: synthetic connection refused', stderr: '', exitCode: 0 }
    })
    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    const provider = new ByteRoverProvider(registry, { process })

    await expect(provider.status(body)).resolves.toEqual({
      healthy: false,
      error: 'Unexpected error: synthetic connection refused',
    })
  })

  it('accepts valid local-only and NDJSON status JSON envelopes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-status-ok-'))
    temporaryDirectories.push(dataDir)
    const outputs = [
      statusJson({
        command: 'status',
        data: { authStatus: 'not_logged_in', currentDirectory: dataDir, contextTreeStatus: 'not_initialized', cliVersion: '3.16.1' },
        success: true,
        timestamp: '2026-12-24T22:00:00.000Z',
      }),
      [
        statusJson({ id: 'evt-1', message: 'Warning: token file not found', timestamp: '2026-12-24T22:00:00.000Z', type: 'warning' }),
        statusJson({
          command: 'status',
          data: { authStatus: 'not_logged_in', cliVersion: '1.8.0', contextTreeStatus: 'not_initialized', mcpStatus: 'no_instance' },
          success: true,
          timestamp: '2026-12-24T22:00:00.000Z',
        }),
      ].join('\n'),
    ]
    const process = vi.fn<ProcessRunner>(async () => ({ stdout: outputs.shift() ?? '', stderr: '', exitCode: 0 }))
    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    const provider = new ByteRoverProvider(registry, { process })

    await expect(provider.status(body)).resolves.toEqual({ healthy: true })
    provider.invalidateStatus(body.id)
    await expect(provider.status(body)).resolves.toEqual({ healthy: true })
  })

  it.each([
    { label: 'empty stdout', stdout: '', expected: 'ByteRover status returned empty output.' },
    { label: 'exit-zero plain text error', stdout: 'Unexpected error: synthetic connection refused\n\nTip: Version control is now available.', expected: 'ByteRover status returned invalid JSON.' },
    { label: 'malformed JSON', stdout: '{"command":"status"', expected: 'ByteRover status returned invalid JSON.' },
    { label: 'mixed non-JSON and JSON lines', stdout: 'notice\n{"command":"status","data":{},"success":true}', expected: 'ByteRover status returned invalid JSON.' },
    { label: 'JSON array', stdout: '[]', expected: 'ByteRover status returned an unrecognized response.' },
    { label: 'wrong command', stdout: '{"command":"query","data":{},"success":true}', expected: 'ByteRover status returned an unrecognized response.' },
    { label: 'non-boolean success', stdout: '{"command":"status","data":{},"success":"true"}', expected: 'ByteRover status returned an unrecognized response.' },
    { label: 'missing data on success', stdout: '{"command":"status","success":true}', expected: 'ByteRover status returned an unrecognized response.' },
    { label: 'null data on success', stdout: '{"command":"status","data":null,"success":true}', expected: 'ByteRover status returned an unrecognized response.' },
    { label: 'blank failure diagnostic', stdout: '{"command":"status","data":{"error":"   "},"success":false}', expected: 'ByteRover status reported a failure.' },
  ])('fails closed on exit-zero $label', async ({ stdout, expected }) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-status-bad-'))
    temporaryDirectories.push(dataDir)
    const process = vi.fn<ProcessRunner>(async () => ({ stdout, stderr: '', exitCode: 0 }))
    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    const provider = new ByteRoverProvider(registry, { process })

    await expect(provider.status(body)).resolves.toEqual({ healthy: false, error: expected })
  })

  it('preserves nonzero-exit and timeout error reporting for status', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-status-err-'))
    temporaryDirectories.push(dataDir)
    const process = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: 'daemon crashed', exitCode: 1 })
      .mockRejectedValueOnce(new ProcessError('ByteRover did not respond within 15000ms', 'timeout'))
    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    const provider = new ByteRoverProvider(registry, { process })

    await expect(provider.status(body)).resolves.toEqual({ healthy: false, error: 'daemon crashed' })
    provider.invalidateStatus(body.id)
    await expect(provider.status(body)).resolves.toEqual({ healthy: false, error: 'ByteRover did not respond within 15000ms' })
  })

  it('validates real subprocess status output for both failed and healthy responses (#901)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-subprocess-'))
    temporaryDirectories.push(dataDir)
    const entrySource = [
      'const args = process.argv.slice(2)',
      'const mode = process.env.BRV_TEST_MODE',
      'const isJson = args.includes("--format") && args.includes("json")',
      'if (mode === "fail") {',
      '  if (isJson) process.stdout.write(JSON.stringify({ command: "status", data: { error: "Failed to connect to the daemon: ECONNREFUSED" }, success: false, timestamp: new Date().toISOString() }) + "\\n")',
      '  else process.stdout.write("Failed to connect to the daemon: ECONNREFUSED\\n")',
      '} else {',
      '  if (isJson) process.stdout.write(JSON.stringify({ command: "status", data: { authStatus: "not_logged_in", contextTreeStatus: "not_initialized", cliVersion: "3.16.1" }, success: true, timestamp: new Date().toISOString() }) + "\\n")',
      '  else process.stdout.write("CLI Version: 3.16.1\\nAccount: Not connected\\n")',
      '}',
    ].join('\n')
    let cliPath: string
    if (process.platform === 'win32') {
      const packageRoot = join(dataDir, 'node_modules', 'byterover-cli')
      mkdirSync(join(packageRoot, 'bin'), { recursive: true })
      writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'byterover-cli', bin: { brv: 'bin/run.js' } }))
      writeFileSync(join(packageRoot, 'bin', 'run.js'), entrySource)
      cliPath = join(dataDir, 'brv.cmd')
      writeFileSync(cliPath, '@"%dp0%\\node_modules\\byterover-cli\\bin\\run.js" %*')
    } else {
      const script = join(dataDir, 'fake-brv.cjs')
      writeFileSync(script, entrySource)
      cliPath = join(dataDir, 'fake-brv.sh')
      writeFileSync(cliPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`)
      chmodSync(cliPath, 0o755)
    }
    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath }, { dataDir })
    const provider = new ByteRoverProvider(registry)

    vi.stubEnv('BRV_TEST_MODE', 'fail')
    try {
      await expect(provider.status(body)).resolves.toEqual({
        healthy: false,
        error: 'Failed to connect to the daemon: ECONNREFUSED',
      })
      provider.invalidateStatus(body.id)
      vi.stubEnv('BRV_TEST_MODE', 'ok')
      await expect(provider.status(body)).resolves.toEqual({ healthy: true })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('treats ByteRover no-relevant-context CLI messages as empty recall instead of a high-confidence hit', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dsh-mnemon-byterover-empty-'))
    temporaryDirectories.push(dataDir)
    const process = vi.fn<ProcessRunner>(async (_command, args) => {
      if (args[0] === 'query') return { stdout: 'No relevant context found in the knowledge tree.', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: 'unknown', exitCode: 1 }
    })
    const { authority: registry, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: '/opt/byterover/bin/brv' }, { dataDir })
    const provider = new ByteRoverProvider(registry, { process })
    await expect(provider.search(body, { query: 'missing topic' })).resolves.toEqual({
      results: [],
      hint: 'ByteRover found no relevant memories.',
    })
  })
})

describe('independent byterover Provider', () => {
  it('installs complete immutable metadata in one parent-owned child', async () => {
    const mounted = await mountMemorySpaceProvider(module, { instanceId: 'work', config: undefined })
    try {
      expect(mounted.descriptor).toMatchObject({ id: 'work', typeId: 'byterover', label: descriptor.label })
      expect(Object.isFrozen(mounted.manifest)).toBe(true)
      const authority: MemorySpaceAuthority = { runner: { effectiveDataDir: () => '/unused' }, list: () => [], providerConnection: () => ({}) }
      expect(mounted.createAdapter({ memoryBodies: authority, config: { timeoutMs: 200 } }).id).toBe('work')
      expect(mounted.registered).toBe(true)
      expect(definition.manifest.secrets).toEqual(descriptor.fields.filter(field => field.input === 'secret').map(field => field.key).sort())
    } finally { await mounted.dispose() }
    expect(mounted.registered).toBe(false)
  })

  it('constructs its own driver from a structural authority, without the main repository', () => {
    const authority: MemorySpaceAuthority = { runner: { effectiveDataDir: () => '/unused' }, list: () => [], providerConnection: () => ({}) }
    const adapter = definition.create({ memoryBodies: authority, config: { timeoutMs: 200 }, providerInstanceId: 'byterover', manifest: definition.manifest })
    expect(adapter).toBeInstanceOf(ByteRoverProvider)
    expect(adapter.id).toBe('byterover')
  })
})
