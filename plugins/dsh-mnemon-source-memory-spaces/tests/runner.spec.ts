import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withMemoryStorageLock } from 'dsh-mnemon/extension-sdk'
import { resolveMemorySpacesConfig, resolveMemorySpacesConfig as resolveConfig } from '../src/config.ts'
import { createRunner } from '../src/runner.ts'
import { configuredWindowsBins, isWindowsNvmShimExecutable, ProcessError, type ProcessOptions, type ProcessRunner } from '../src/providers/process.ts'
import { findMnemonCommand, nodeLauncherEnvironment } from '../src/native-cli.ts'

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mnemon-runner-')))
  temporaryDirectories.push(directory)
  return directory
}

describe('Mnemon CLI discovery', () => {
  it('sets Node mode once for case-insensitive Windows environments without mutating the input', () => {
    const inherited = { Path: 'C:\\npm global', electron_run_as_node: '0', ELECTRON_RUN_AS_NODE: '0' }
    expect(nodeLauncherEnvironment(inherited)).toEqual({ Path: 'C:\\npm global', ELECTRON_RUN_AS_NODE: '1' })
    expect(inherited).toEqual({ Path: 'C:\\npm global', electron_run_as_node: '0', ELECTRON_RUN_AS_NODE: '0' })
  })

  it.each([
    { platform: 'darwin' as const, command: 'mnemon', env: { PATH: '/tools/bin' }, expected: '/tools/bin/mnemon' },
    { platform: 'linux' as const, command: 'mnemon-custom', env: { PATH: '/tools/bin' }, expected: '/tools/bin/mnemon-custom' },
    { platform: 'win32' as const, command: 'mnemon', env: { Path: 'C:\\tools' }, expected: 'C:\\tools\\mnemon.exe' },
    { platform: 'win32' as const, command: 'mnemon.exe', env: { Path: 'C:\\tools' }, expected: 'C:\\tools\\mnemon.exe' },
  ])('resolves the configured command name through PATH on $platform ($command)', ({ platform, command, env, expected }) => {
    expect(findMnemonCommand({ cliPath: command }, {
      platform, env, home: '/unused', isExecutable: path => path === expected,
    })).toBe(expected)
  })

  it('does not substitute a different binary for an unavailable configured command', () => {
    expect(findMnemonCommand({ cliPath: 'missing-mnemon' }, {
      platform: 'linux', env: { PATH: '/tools', MNEMON_CLI_PATH: '/other/mnemon' }, home: '/unused',
      isExecutable: path => path === '/tools/mnemon' || path === '/other/mnemon',
    })).toBeUndefined()
  })

  it('uses the same executable for command-name health checks and execution', async () => {
    const root = temporaryDirectory()
    const binary = join(root, process.platform === 'win32' ? 'mnemon.exe' : 'mnemon')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    vi.stubEnv('PATH', root)
    vi.stubEnv('MNEMON_CLI_PATH', '')
    const config = resolveConfig({ cliPath: 'mnemon', dataDir: root })
    const run = vi.fn(async () => ({ stdout: 'mnemon version 0.2.5\n', stderr: '', exitCode: 0 }))
    const runner = createRunner(config, run)

    expect(runner.command).toBe(binary)
    expect(runner.commandFound).toBe(true)
    await runner.runText(['--version'], { globalFlags: false })
    expect(run).toHaveBeenCalledWith(binary, ['--version'], expect.any(Object))
  })

  it('refreshes CLI discovery after installation and removal without recreating the runner', async () => {
    const root = temporaryDirectory()
    const binary = join(root, process.platform === 'win32' ? 'mnemon.exe' : 'mnemon')
    vi.stubEnv('PATH', root)
    vi.stubEnv('MNEMON_CLI_PATH', '')
    const run = vi.fn(async () => ({ stdout: 'mnemon version 0.2.5\n', stderr: '', exitCode: 0 }))
    const runner = createRunner(resolveConfig({ cliPath: 'mnemon', dataDir: root }), run)
    expect(runner.commandFound).toBe(false)

    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    expect(runner.commandFound).toBe(true)
    expect(runner.command).toBe(binary)
    await runner.runText(['--version'], { globalFlags: false })
    expect(run).toHaveBeenCalledWith(binary, ['--version'], expect.any(Object))

    rmSync(binary)
    expect(runner.commandFound).toBe(false)
  })

  it('keeps an explicit cliPath first and expands Windows home syntax', () => {
    expect(findMnemonCommand(
      { cliPath: '~\\go\\bin\\mnemon.exe' },
      { platform: 'win32', env: {}, home: 'C:\\Users\\alice', isExecutable: () => false },
    )).toBe('C:\\Users\\alice\\go\\bin\\mnemon.exe')
  })

  it('reads Windows environment names case-insensitively and accepts only mnemon.exe from PATH', () => {
    const probes: string[] = []
    const command = findMnemonCommand({}, {
      platform: 'win32',
      env: { Path: 'C:\\tools' },
      home: 'C:\\Users\\alice',
      isExecutable: (path) => {
        probes.push(path)
        return path.endsWith('mnemon.cmd')
      },
    })

    expect(command).toBeUndefined()
    expect(probes).toContain('C:\\tools\\mnemon.exe')
    expect(probes.every(path => !path.endsWith('.cmd'))).toBe(true)
  })

  it.each([
    { name: 'PNPM_HOME', env: { pNpM_hOmE: '"D:\\pnpm home"' }, expected: 'D:\\pnpm home\\mnemon.exe' },
    { name: 'PNPM_HOME bin', env: { PNPM_HOME: 'D:\\pnpm' }, expected: 'D:\\pnpm\\bin\\mnemon.exe' },
    { name: 'default pnpm home', env: {}, expected: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\mnemon.exe' },
    { name: 'LOCALAPPDATA pnpm bin', env: { LOCALAPPDATA: 'D:\\Local' }, expected: 'D:\\Local\\pnpm\\bin\\mnemon.exe' },
    { name: 'npm global directory', env: { APPDATA: 'D:\\Roaming' }, expected: 'D:\\Roaming\\npm\\mnemon.exe' },
    { name: 'active nvm symlink', env: { NVM_SYMLINK: 'D:\\active node' }, expected: 'D:\\active node\\mnemon.exe' },
    {
      name: 'GOBIN',
      env: { GOBIN: 'D:\\go-bin', GOPATH: 'E:\\go-work' },
      expected: 'D:\\go-bin\\mnemon.exe',
    },
    {
      name: 'the first GOPATH entry',
      env: { GOPATH: 'D:\\go-work;E:\\other-work' },
      expected: 'D:\\go-work\\bin\\mnemon.exe',
    },
    {
      name: 'the default user Go bin',
      env: {},
      expected: 'C:\\Users\\alice\\go\\bin\\mnemon.exe',
    },
    {
      name: 'LOCALAPPDATA programs',
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      expected: 'C:\\Users\\alice\\AppData\\Local\\Programs\\mnemon\\mnemon.exe',
    },
    {
      name: 'Program Files',
      env: { ProgramFiles: 'C:\\Program Files' },
      expected: 'C:\\Program Files\\mnemon\\mnemon.exe',
    },
  ])('discovers a Windows binary from $name', ({ env, expected }) => {
    expect(findMnemonCommand({}, {
      platform: 'win32',
      env,
      home: 'C:\\Users\\alice',
      isExecutable: path => path === expected,
    })).toBe(expected)
  })

  it('prefers the configured package bin over guessed locations while preserving PATH (#821)', () => {
    const home = temporaryDirectory()
    writeFileSync(join(home, '.npmrc'), 'global-bin-dir="D:\\custom pnpm"\nprefix=E:\\npm\n')
    const options = { platform: 'win32' as const, home, isExecutable: (path: string) => path.endsWith('.exe') }
    const find = (env: NodeJS.ProcessEnv) => findMnemonCommand({}, { ...options, env })
    expect(find({})).toBe('D:\\custom pnpm\\mnemon.exe')
    expect(find({ npm_config_global_bin_dir: 'F:\\new' })).toBe('F:\\new\\mnemon.exe')
    expect(find({ Path: 'C:\\path' })).toBe('C:\\path\\mnemon.exe')
    writeFileSync(join(home, '.npmrc'), 'global-bin-dir=relative\nprefix=E:\\npm\n')
    expect(find({})).toBe('E:\\npm\\mnemon.exe')
  })

  it('defers nvm-2 .nodejs and proxy hardlink shims to real pnpm, npm, or Yarn entries (#855)', () => {
    const home = temporaryDirectory()
    const nvmShimDir = 'C:\\Users\\alice\\AppData\\Local\\Author Software\\nvm\\.nodejs'
    const nvmShimExe = `${nvmShimDir}\\mnemon.exe`
    const pnpmRoot = 'D:\\software\\data\\pnpm'
    const pnpmBin = `${pnpmRoot}\\bin`
    const pnpmExe = `${pnpmBin}\\mnemon.exe`
    const pnpmConfig = join(home, 'local-app', 'pnpm', 'config')
    mkdirSync(pnpmConfig, { recursive: true })
    writeFileSync(join(pnpmConfig, 'config.yaml'), `global-bin-dir: "${pnpmBin.replaceAll('\\', '\\\\')}" # configured\n`)

    const executables = new Set([nvmShimExe, pnpmExe])
    const isExecutable = (path: string) => executables.has(path)

    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: `${nvmShimDir};${pnpmBin}` },
      home,
      isExecutable,
    })).toBe(pnpmExe)

    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: nvmShimDir, LOCALAPPDATA: join(home, 'local-app') },
      home,
      isExecutable,
    })).toBe(pnpmExe)

    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: nvmShimDir, PNPM_HOME: pnpmRoot },
      home,
      isExecutable,
    })).toBe(pnpmExe)

    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: nvmShimDir },
      home,
      isExecutable: path => path === nvmShimExe,
    })).toBe(nvmShimExe)

    expect(findMnemonCommand({ cliPath: nvmShimExe }, {
      platform: 'win32',
      env: { PATH: pnpmBin },
      home,
      isExecutable,
    })).toBe(nvmShimExe)

    const nvmRoot = join(home, 'Author Software', 'nvm')
    const realShimDir = join(nvmRoot, '.nodejs')
    mkdirSync(realShimDir, { recursive: true })
    writeFileSync(join(nvmRoot, 'proxy.exe'), 'nvm2-proxy')
    linkSync(join(nvmRoot, 'proxy.exe'), join(realShimDir, 'mnemon.exe'))
    expect(isWindowsNvmShimExecutable(join(realShimDir, 'mnemon.exe'), {})).toBe(true)

    const customShimDir = join(home, 'custom-shims')
    mkdirSync(customShimDir, { recursive: true })
    writeFileSync(join(customShimDir, 'proxy.exe'), 'nvm2-proxy')
    linkSync(join(customShimDir, 'proxy.exe'), join(customShimDir, 'mnemon.exe'))
    expect(isWindowsNvmShimExecutable(join(customShimDir, 'mnemon.exe'), {})).toBe(true)

    const realNativeDir = join(home, 'native-bin')
    mkdirSync(realNativeDir, { recursive: true })
    writeFileSync(join(realNativeDir, 'mnemon.exe'), 'native-binary')
    expect(isWindowsNvmShimExecutable(join(realNativeDir, 'mnemon.exe'), {})).toBe(false)
    expect(isWindowsNvmShimExecutable(join(customShimDir, 'mnemon.cmd'), {})).toBe(false)
  })

  it('keeps the existing npm default ahead of a second Yarn installation', () => {
    const npm = 'D:\\Roaming\\npm\\mnemon.exe'
    const yarn = 'D:\\Local\\Yarn\\bin\\mnemon.exe'
    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: 'D:\\Local', APPDATA: 'D:\\Roaming' },
      home: temporaryDirectory(),
      isExecutable: path => path === npm || path === yarn,
    })).toBe(npm)
  })

  it('discovers Yarn global bin directories from LOCALAPPDATA, YARN_PREFIX, and .yarnrc (#855)', () => {
    const home = temporaryDirectory()
    const localYarnExe = 'C:\\Users\\alice\\AppData\\Local\\Yarn\\bin\\mnemon.exe'
    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      home,
      isExecutable: path => path === localYarnExe,
    })).toBe(localYarnExe)

    const customYarnExe = 'D:\\yarn-global\\bin\\mnemon.exe'
    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: '', YARN_PREFIX: 'D:\\yarn-global' },
      home,
      isExecutable: path => path === customYarnExe,
    })).toBe(customYarnExe)

    writeFileSync(join(home, '.yarnrc'), 'prefix "D:\\\\yarn-global" # yarn\n')
    expect(configuredWindowsBins({}, home)).toEqual(['D:\\yarn-global\\bin', 'D:\\yarn-global'])
    expect(findMnemonCommand({}, {
      platform: 'win32',
      env: { PATH: '' },
      home,
      isExecutable: path => path === customYarnExe,
    })).toBe(customYarnExe)
  })

  it('rejects a directory and accepts a regular .exe file on Windows', () => {
    const root = temporaryDirectory()
    const directory = join(root, 'directory.exe')
    const command = join(root, 'mnemon.exe')
    mkdirSync(directory)
    writeFileSync(command, 'fixture', 'utf8')

    expect(findMnemonCommand({}, {
      platform: 'win32', env: { MNEMON_CLI_PATH: directory }, home: root,
    })).toBeUndefined()
    expect(findMnemonCommand({}, {
      platform: 'win32', env: { MNEMON_CLI_PATH: command }, home: root,
    })).toBe(command)
  })

  it('uses native Windows path joining for discovery candidates', () => {
    const expected = win32.join('C:\\Users\\alice', 'go', 'bin', 'mnemon.exe')
    expect(findMnemonCommand({}, {
      platform: 'win32', env: {}, home: 'C:\\Users\\alice', isExecutable: path => path === expected,
    })).toBe(expected)
  })

  it('discovers an official npm shim and calls its launcher with Node while preserving CLI arguments', async () => {
    const root = temporaryDirectory()
    const packageRoot = join(root, 'node_modules', '@mnemon-dev', 'mnemon')
    const launcher = join(packageRoot, 'bin', 'mnemon.js')
    mkdirSync(join(packageRoot, 'bin'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@mnemon-dev/mnemon' }))
    writeFileSync(launcher, '#!/usr/bin/env node\n')
    const command = join(root, 'mnemon.cmd')
    writeFileSync(command, '@"%dp0%\\node_modules\\@mnemon-dev\\mnemon\\bin\\mnemon.js" %*')
    chmodSync(command, 0o755)
    expect(findMnemonCommand({}, { platform: 'win32', env: { MNEMON_CLI_PATH: command }, home: root })).toBe(command)
    const run = vi.fn(async () => ({ stdout: '{}', stderr: '', exitCode: 0 }))
    const runner = createRunner(resolveConfig({ cliPath: command, dataDir: root }), run)
    expect(runner.commandFound).toBe(true)
    await runner.runText(['status'], { store: 'fixture' })
    expect(run).toHaveBeenCalledWith(process.execPath, [launcher, '--data-dir', root, '--store', 'fixture', 'status'], expect.any(Object))
    writeFileSync(command, '@some-other-command %*')
    expect(findMnemonCommand({}, { platform: 'win32', env: { MNEMON_CLI_PATH: command }, home: root })).toBeUndefined()
  })

  it.each([
    { shim: true, embedding: false, protocol: 'auto' as const },
    { shim: true, embedding: true, protocol: 'auto' as const },
    { shim: false, embedding: true, protocol: 'openai' as const },
  ])('runs npm launchers as Node and preserves child configuration ($shim, $embedding, $protocol)', async ({ shim, embedding, protocol }) => {
    const root = join(temporaryDirectory(), 'npm global with spaces')
    const packageRoot = join(root, 'node_modules', '@mnemon-dev', 'mnemon')
    const launcher = join(packageRoot, 'bin', 'mnemon.js')
    mkdirSync(join(packageRoot, 'bin'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@mnemon-dev/mnemon' }))
    // A real child process reports only test-owned environment values.
    writeFileSync(launcher, `console.log(JSON.stringify({
      args: process.argv.slice(2), runAsNode: process.env.ELECTRON_RUN_AS_NODE,
      endpoint: process.env.MNEMON_EMBED_ENDPOINT, model: process.env.MNEMON_EMBED_MODEL,
      key: process.env.MNEMON_EMBED_API_KEY, protocol: process.env.MNEMON_EMBED_PROTOCOL,
      dimensions: process.env.MNEMON_EMBED_DIMENSIONS,
    }))`)
    const command = shim ? join(root, 'mnemon.cmd') : launcher
    if (shim) writeFileSync(command, '@"%dp0%\\node_modules\\@mnemon-dev\\mnemon\\bin\\mnemon.js" %*')
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '0')
    vi.stubEnv('MNEMON_EMBED_ENDPOINT', 'http://inherited.invalid')
    vi.stubEnv('MNEMON_EMBED_MODEL', 'inherited-model')
    vi.stubEnv('MNEMON_EMBED_API_KEY', 'inherited-test-key')
    vi.stubEnv('MNEMON_EMBED_PROTOCOL', 'ollama')
    vi.stubEnv('MNEMON_EMBED_DIMENSIONS', '256')
    const runner = createRunner(resolveConfig({ cliPath: command, dataDir: root,
      embedding: { enabled: embedding, endpoint: 'http://configured.invalid', model: 'configured-model', apiKey: 'test-key', protocol },
    }))
    await expect(runner.runJson(['status', 'literal & $argument'], { store: 'fixture' })).resolves.toEqual({
      args: ['--data-dir', root, '--store', 'fixture', 'status', 'literal & $argument'], runAsNode: '1',
      endpoint: embedding ? 'http://configured.invalid' : 'http://inherited.invalid',
      model: embedding ? 'configured-model' : 'inherited-model', key: embedding ? 'test-key' : 'inherited-test-key',
      ...(embedding && protocol === 'auto' ? {} : { protocol: embedding ? protocol : 'ollama' }), dimensions: '256',
    })
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe('0')
    expect(process.env.MNEMON_EMBED_PROTOCOL).toBe('ollama')
  })

  it('keeps native executables on the direct path without adding a Node environment', async () => {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined)
    const root = temporaryDirectory()
    const command = join(root, 'mnemon.exe')
    const run = vi.fn<ProcessRunner>(async () => ({ stdout: '{}', stderr: '', exitCode: 0 }))
    const signal = new AbortController().signal
    const runner = createRunner(resolveConfig({ cliPath: command, dataDir: root, timeoutMs: 4321 }), run)
    await runner.runJson(['status'], { signal })
    expect(run).toHaveBeenCalledWith(command, ['--data-dir', root, 'status'], { timeoutMs: 4321, signal })
    expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})

describe('Mnemon CLI output caps and failure messages', () => {
  function fixture(run: ProcessRunner) {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined)
    const root = temporaryDirectory()
    const command = join(root, 'mnemon.exe')
    return { root, command, runner: createRunner(resolveConfig({ cliPath: command, dataDir: root, timeoutMs: 4321 }), run) }
  }

  it('forwards a per-call output cap to the process and leaves the default alone otherwise', async () => {
    const run = vi.fn<ProcessRunner>(async () => ({ stdout: '[]', stderr: '', exitCode: 0 }))
    const { root, command, runner } = fixture(run)
    await runner.runJson(['--readonly', 'recall', '', '--basic', '--limit', '100000'], { store: 'work', maxOutputBytes: 128 * 1024 * 1024 })
    await runner.runText(['viz', '--format', 'html', '--output', '-'], { store: 'work', maxOutputBytes: 64 })
    await runner.runJson(['status'], { store: 'work' })
    await runner.runTextBatch([{ args: ['store', 'set', 'work'], options: { store: 'work', maxOutputBytes: 32 } }])
    expect(run.mock.calls.map(call => call[2])).toEqual([
      { timeoutMs: 4321, maxOutputBytes: 128 * 1024 * 1024 },
      { timeoutMs: 4321, maxOutputBytes: 64 },
      { timeoutMs: 4321 },
      { timeoutMs: 4321, maxOutputBytes: 32 },
    ])
    expect(run.mock.calls[0]?.slice(0, 2)).toEqual([command, ['--data-dir', root, '--store', 'work', '--readonly', 'recall', '', '--basic', '--limit', '100000']])
  })

  it('reports an oversized output as such instead of suggesting a reinstall', async () => {
    const run = vi.fn<ProcessRunner>(async () => { throw new ProcessError('mnemon output exceeded 2097152 bytes', 'output-limit') })
    const { runner } = fixture(run)
    const failure = runner.runJson(['--readonly', 'recall', '', '--basic', '--limit', '100000'], { store: 'work' })
    await expect(failure).rejects.toMatchObject({ name: 'MnemonCliError', message: 'mnemon recall stopped: output exceeded 2097152 bytes' })
    await expect(failure).rejects.not.toThrow(/Install|PATH|cliPath/u)
  })

  it('keeps the install hint for launch failures only', async () => {
    const reasons = ['launch', 'timeout', 'aborted'] as const
    const messages: string[] = []
    for (const reason of reasons) {
      const run = vi.fn<ProcessRunner>(async () => { throw new ProcessError(`mnemon ${reason} detail`, reason) })
      const { runner } = fixture(run)
      messages.push(await runner.runJson(['status']).then(() => '', (error: Error) => error.message))
    }
    expect(messages[0]).toMatch(/^mnemon launch detail\. Install/u)
    // A timeout names the command that ran out of time.
    expect(messages[1]).toBe('mnemon status timeout detail')
    expect(messages[2]).toBe('mnemon aborted detail')
    const slow = vi.fn<ProcessRunner>(async () => { throw new ProcessError('mnemon did not respond within 10000ms', 'timeout') })
    await expect(fixture(slow).runner.runJson(['import', '/tmp/draft.json', '--no-diff'], { store: 'work' }))
      .rejects.toThrow(/^mnemon import did not respond within 10000ms$/u)
    // A custom process runner without failure reasons still gets the hint, as before.
    const plain = vi.fn<ProcessRunner>(async () => { throw new Error('spawn mnemon ENOENT') })
    await expect(fixture(plain).runner.runJson(['status'])).rejects.toThrow(/^spawn mnemon ENOENT\. Install/u)
  })

  it('decodes Windows NTSTATUS startup crashes, probes --version, and reports CLI path, npm version, and upgrade command (#782)', async () => {
    const root = temporaryDirectory()
    const packageRoot = join(root, 'node_modules', '@mnemon-dev', 'mnemon')
    const launcher = join(packageRoot, 'bin', 'mnemon.js')
    mkdirSync(join(packageRoot, 'bin'), { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@mnemon-dev/mnemon', version: '0.2.9', bin: { mnemon: 'bin/mnemon.js' } }))
    writeFileSync(launcher, '#!/usr/bin/env node\n')
    const shim = join(root, 'mnemon.cmd')
    writeFileSync(shim, '@"%dp0%\\node_modules\\@mnemon-dev\\mnemon\\bin\\mnemon.js" %*')
    chmodSync(shim, 0o755)
    const run = vi.fn<ProcessRunner>(async () => ({ stdout: '', stderr: '', exitCode: 3221225477 }))
    const runner = createRunner(resolveConfig({ cliPath: shim, dataDir: root }), run)

    const error = await runner.runText(['store', 'create', 'default'], { store: 'default' }).then(() => undefined, caught => caught as Error & { reason?: string })
    expect(error).toMatchObject({ name: 'MnemonCliError', reason: 'crash' })
    expect(error!.message).not.toContain('\n')
    expect(error!.message).toContain('0xC0000005 STATUS_ACCESS_VIOLATION')
    expect(error!.message).toContain('crashed on startup')
    expect(error!.message).toContain(JSON.stringify(shim))
    expect(error!.message).toContain('version 0.2.9')
    expect(error!.message).toContain('npm install -g @mnemon-dev/mnemon@latest')
    expect(error!.message).toContain('MNEMON_CLI_PATH or mnemon.cliPath')
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1]?.[1]).toEqual([launcher, '--version'])
  })

  it.each([
    { exitCode: -1073741819, decoded: '0xC0000005 STATUS_ACCESS_VIOLATION' },
    { exitCode: 3221225781, decoded: '0xC0000135 STATUS_DLL_NOT_FOUND' },
    { exitCode: 3221226505, decoded: '0xC0000409 STATUS_STACK_BUFFER_OVERRUN' },
    { exitCode: 3221225999, decoded: '0xC000020F' },
  ])('decodes Windows NTSTATUS $exitCode as $decoded without recursing on --version (#782)', async ({ exitCode, decoded }) => {
    const run = vi.fn<ProcessRunner>(async () => ({ stdout: '', stderr: '', exitCode }))
    const { command, runner } = fixture(run)

    const error = await runner.runText(['--version'], { globalFlags: false }).then(() => undefined, caught => caught as Error & { reason?: string })
    expect(error).toMatchObject({ name: 'MnemonCliError', reason: 'crash' })
    expect(error!.message).toContain(decoded)
    expect(error!.message).toContain(JSON.stringify(command))
    expect(error!.message).toContain('npm install -g @mnemon-dev/mnemon@latest')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reports POSIX signal crashes with probed CLI version and upgrade hint (#782)', async () => {
    const run = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: null, signal: 'SIGSEGV' })
      .mockResolvedValueOnce({ stdout: 'mnemon version 0.2.9\n', stderr: '', exitCode: 0 })
    const { command, runner } = fixture(run)

    const error = await runner.runText(['store', 'create', 'default'], { store: 'default' }).then(() => undefined, caught => caught as Error & { reason?: string })
    expect(error).toMatchObject({ name: 'MnemonCliError', reason: 'crash' })
    expect(error!.message).toContain('signal SIGSEGV')
    expect(error!.message).toContain(JSON.stringify(command))
    expect(error!.message).toContain('version 0.2.9')
    expect(error!.message).toContain('npm install -g @mnemon-dev/mnemon@latest')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('diagnoses empty-output startup failures with redacted --version probe output (#782)', async () => {
    const root = temporaryDirectory()
    const command = join(root, 'mnemon.exe')
    const run = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: 'SyntaxError: corrupt targets.json for sk-secret-probe\nsecond line', exitCode: 1 })
    const runner = createRunner(resolveConfig({
      cliPath: command,
      dataDir: root,
      embedding: { enabled: true, endpoint: 'http://127.0.0.1:11434', model: 'm', apiKey: 'sk-secret-probe' },
    }), run)

    const error = await runner.runText(['store', 'create', 'default'], { store: 'default' }).then(() => undefined, caught => caught as Error & { reason?: string })
    expect(error).toMatchObject({ name: 'MnemonCliError', reason: 'crash' })
    expect(error!.message).not.toContain('\n')
    expect(error!.message).not.toContain('sk-secret-probe')
    expect(error!.message).toContain('SyntaxError: corrupt targets.json for [redacted]')
    expect(error!.message).toContain(JSON.stringify(command))
    expect(error!.message).toContain('npm install -g @mnemon-dev/mnemon@latest')
  })

  it('keeps embedding credentials out of the diagnostic launcher even with a damaged npm version (#782)', async () => {
    const root = temporaryDirectory()
    const launcher = join(root, 'bin', 'mnemon.js')
    mkdirSync(join(root, 'bin'))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@mnemon-dev/mnemon', version: 29 }))
    writeFileSync(launcher, `
      if (process.argv.includes('--version')) {
        console.error(process.env.MNEMON_EMBED_API_KEY || process.env.TEST_EMBED_KEY || 'isolated probe')
      }
      process.exitCode = 1
    `)
    vi.stubEnv('MNEMON_EMBED_API_KEY', 'inherited-fixture')
    vi.stubEnv('TEST_EMBED_KEY', 'configured-fixture')
    const runner = createRunner(resolveConfig({
      cliPath: launcher, dataDir: root,
      embedding: { enabled: true, model: 'fixture', endpoint: 'http://127.0.0.1:11434', apiKeyEnv: 'TEST_EMBED_KEY' },
    }))
    await expect(runner.runText(['status'])).rejects.toMatchObject({
      reason: 'crash', message: expect.stringContaining('isolated probe'),
    })
    expect(process.env.MNEMON_EMBED_API_KEY).toBe('inherited-fixture')
  })

  it('keeps inherited keys and memory contents out of a native crash report (#782)', async () => {
    vi.stubEnv('MNEMON_EMBED_API_KEY', 'inherited-fixture')
    const run = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: 'error: inherited-fixture', exitCode: 3221225477 })
      .mockResolvedValueOnce({ stdout: 'mnemon version 0.2.15', stderr: '', exitCode: 0 })
    const error = await fixture(run).runner.runText(['remember', 'fixture-memory-body\nsecond line']).catch((e: Error) => e.message)
    expect(error).toContain('error: [redacted]')
    expect(error).not.toMatch(/fixture-memory-body|\n|inherited-fixture/u)
    expect((run.mock.calls[1]![2].env ?? process.env).MNEMON_EMBED_API_KEY).toBeUndefined()
  })

  it('reports cancellation during the version probe as an abort (#782)', async () => {
    const controller = new AbortController()
    const run = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1 })
      .mockImplementationOnce(async () => {
        controller.abort('dismissed')
        throw new ProcessError('mnemon command aborted: dismissed', 'aborted')
      })
    await expect(fixture(run).runner.runText(['status'], { signal: controller.signal }))
      .rejects.toMatchObject({ reason: 'aborted', message: 'mnemon command aborted: dismissed' })
  })

  it('keeps non-crash empty-output failures distinct when --version succeeds and skips probing when stderr is present (#782)', async () => {
    const emptyWithHealthyCli = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1 })
      .mockResolvedValueOnce({ stdout: 'mnemon version 0.2.15\n', stderr: '', exitCode: 0 })
    const first = fixture(emptyWithHealthyCli)
    const emptyError = await first.runner.runText(['store', 'create', 'default'], { store: 'default' }).then(() => undefined, caught => caught as Error & { reason?: string })
    expect(emptyError).toMatchObject({ name: 'MnemonCliError' })
    expect(emptyError!.reason).toBeUndefined()
    expect(emptyError!.message).toBe(`mnemon store create default exited 1: no output (CLI: ${JSON.stringify(first.command)}, version 0.2.15)`)
    expect(emptyError!.message).not.toContain('npm install')

    const ordinaryFailure = vi.fn<ProcessRunner>(async () => ({ stdout: '', stderr: 'Error: unknown flag: --verbose', exitCode: 1 }))
    const second = fixture(ordinaryFailure)
    await expect(second.runner.runText(['recall', 'test', '--verbose'])).rejects.toMatchObject({
      name: 'MnemonCliError',
      message: 'mnemon recall test --verbose exited 1: Error: unknown flag: --verbose',
    })
    expect(ordinaryFailure).toHaveBeenCalledTimes(1)
  })

  it('invalidates CLI discovery cache after a crash so removing a shadowed install immediately picks up the next PATH binary (#782)', async () => {
    const root = temporaryDirectory()
    const firstRoot = join(root, 'first-root')
    const secondRoot = join(root, 'second-root')
    mkdirSync(firstRoot, { recursive: true })
    mkdirSync(secondRoot, { recursive: true })
    const binaryName = process.platform === 'win32' ? 'mnemon.exe' : 'mnemon'
    const firstBinary = join(firstRoot, binaryName)
    const secondBinary = join(secondRoot, binaryName)
    writeFileSync(firstBinary, 'broken')
    writeFileSync(secondBinary, 'healthy')
    chmodSync(firstBinary, 0o755)
    chmodSync(secondBinary, 0o755)
    vi.stubEnv('PATH', `${firstRoot}${process.platform === 'win32' ? ';' : ':'}${secondRoot}`)
    vi.stubEnv('MNEMON_CLI_PATH', '')
    const run = vi.fn<ProcessRunner>(async command => (
      command === firstBinary
        ? { stdout: '', stderr: '', exitCode: 3221225477 }
        : { stdout: 'Created store\n', stderr: '', exitCode: 0 }
    ))
    const runner = createRunner(resolveConfig({ dataDir: root }), run)

    await expect(runner.runText(['store', 'create', 'default'], { store: 'default' })).rejects.toThrow(JSON.stringify(firstBinary))
    rmSync(firstBinary)
    await expect(runner.runText(['store', 'create', 'default'], { store: 'default' })).resolves.toBe('Created store\n')
    expect(runner.command).toBe(secondBinary)
  })
})

describe('Source-owned CLI configuration and serialization', () => {
  it('preserves Mnemon environment and active-store semantics when config is omitted', () => {
    vi.stubEnv('MNEMON_DATA_DIR', '/memory-root')
    vi.stubEnv('MNEMON_STORE', 'shared')
    const processRunner: ProcessRunner = async () => ({ stdout: '{}', stderr: '', exitCode: 0 })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir: '/memory-root' }), processRunner)
    expect(runner.effectiveDataDir()).toBe('/memory-root')
    expect(runner.effectiveStore()).toBe('shared')
  })

  it('injects saved embedding overrides into every Mnemon process without changing the Host environment', async () => {
    vi.stubEnv('MNEMON_EMBED_ENDPOINT', 'http://launchctl.example:11434')
    vi.stubEnv('MNEMON_EMBED_MODEL', 'launchctl-model')
    vi.stubEnv('MNEMON_EMBED_API_KEY', 'host-secret')
    vi.stubEnv('MNEMON_EMBED_PROTOCOL', 'openai')
    vi.stubEnv('MNEMON_EMBED_DIMENSIONS', '256')
    const processRunner = vi.fn<ProcessRunner>(async () => ({ stdout: '{}', stderr: '', exitCode: 0 }))
    const runner = createRunner(resolveMemorySpacesConfig({
      cliPath: '/fake/mnemon',
      embedding: { enabled: true, endpoint: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b' },
    }), processRunner)

    await runner.runText(['status'])

    expect(processRunner).toHaveBeenCalledWith('/fake/mnemon', expect.arrayContaining(['status']), expect.objectContaining({
      env: expect.objectContaining({
        MNEMON_EMBED_ENDPOINT: 'http://127.0.0.1:11434',
        MNEMON_EMBED_MODEL: 'qwen3-embedding:0.6b',
        MNEMON_EMBED_API_KEY: '',
        MNEMON_EMBED_DIMENSIONS: '256',
      }),
    }))
    const options = processRunner.mock.calls[0]![2] as ProcessOptions
    expect(options.env?.MNEMON_EMBED_PROTOCOL).toBeUndefined()
    expect(process.env.MNEMON_EMBED_ENDPOINT).toBe('http://launchctl.example:11434')
    expect(process.env.MNEMON_EMBED_MODEL).toBe('launchctl-model')
    expect(process.env.MNEMON_EMBED_API_KEY).toBe('host-secret')
  })

  it('forwards a saved embedding API key and protocol over the inherited Host environment', async () => {
    vi.stubEnv('MNEMON_EMBED_API_KEY', 'host-secret')
    const processRunner = vi.fn<ProcessRunner>(async () => ({ stdout: '{}', stderr: '', exitCode: 0 }))
    const runner = createRunner(resolveMemorySpacesConfig({
      cliPath: '/fake/mnemon',
      embedding: { enabled: true, endpoint: 'http://127.0.0.1:8080/api', model: 'bge-m3-mlx-8bit', apiKey: ' sk-managed ', protocol: 'openai' },
    }), processRunner)

    await runner.runText(['status'])

    expect(processRunner).toHaveBeenCalledWith('/fake/mnemon', expect.arrayContaining(['status']), expect.objectContaining({
      env: expect.objectContaining({
        MNEMON_EMBED_API_KEY: 'sk-managed',
        MNEMON_EMBED_PROTOCOL: 'openai',
      }),
    }))
  })

  it('leaves child environment inheritance untouched when the DSH override is disabled', async () => {
    vi.stubEnv('MNEMON_EMBED_ENDPOINT', 'http://launchctl.example:11434')
    const processRunner = vi.fn<ProcessRunner>(async () => ({ stdout: '{}', stderr: '', exitCode: 0 }))
    const runner = createRunner(resolveMemorySpacesConfig({
      cliPath: '/fake/mnemon',
      embedding: { enabled: false, endpoint: 'http://ignored.example:11434', model: 'ignored' },
    }), processRunner)

    await runner.runText(['status'])

    expect(processRunner.mock.calls[0]![2]).not.toHaveProperty('env')
  })

  it('serializes CLI processes so concurrent WebUI reads cannot race Mnemon migrations', async () => {
    let active = 0
    let maximumActive = 0
    const processRunner = vi.fn<ProcessRunner>(async () => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      await Promise.resolve()
      active -= 1
      return { stdout: '{}', stderr: '', exitCode: 0 }
    })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon' }), processRunner)

    await Promise.all([
      runner.runText(['status']),
      runner.runText(['viz', '--format', 'html', '--output', '-']),
      runner.runText(['--version'], { globalFlags: false }),
    ])

    expect(processRunner).toHaveBeenCalledTimes(3)
    expect(maximumActive).toBe(1)
  })

  it('continues the CLI queue after one command fails', async () => {
    const processRunner = vi.fn<ProcessRunner>()
      .mockResolvedValueOnce({ stdout: '', stderr: 'locked', exitCode: 1 })
      .mockResolvedValueOnce({ stdout: 'recovered', stderr: '', exitCode: 0 })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon' }), processRunner)

    await expect(runner.runText(['status'])).rejects.toThrow('locked')
    await expect(runner.runText(['--version'], { globalFlags: false })).resolves.toBe('recovered')
  })

  it('keeps a related CLI batch contiguous in the shared process queue', async () => {
    const events: string[] = []
    const processRunner = vi.fn<ProcessRunner>(async (_command, args) => {
      events.push(String(args.at(-1)))
      await Promise.resolve()
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon' }), processRunner)

    const batch = runner.runTextBatch([{ args: ['first'] }, { args: ['second'] }])
    const queued = runner.runText(['third'])
    await Promise.all([batch, queued])

    expect(events).toEqual(['first', 'second', 'third'])
  })

  it('points launch failures at the environment variable and actual settings namespace', async () => {
    const processRunner = vi.fn<ProcessRunner>().mockRejectedValue(new Error('spawn mnemon ENOENT'))
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/missing/mnemon' }), processRunner)

    await expect(runner.runText(['status'])).rejects.toThrow('MNEMON_CLI_PATH or mnemon.cliPath')
  })

  it('runs scoped recalls concurrently across distinct stores while serializing non-readonly commands on the same store (#863)', async () => {
    const dataDir = temporaryDirectory()
    const stores = ['global', 'workstation', 'jianke', 'html-app', 'nobbbb']
    let active = 0
    let maximumActive = 0
    let releaseCrossStore!: () => void
    const crossStoreGate = new Promise<void>(resolve => { releaseCrossStore = resolve })
    let reachedAllFive!: () => void
    const allFiveEntered = new Promise<void>(resolve => { reachedAllFive = resolve })

    const processRunner = vi.fn<ProcessRunner>(async (_command, args) => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      if (args.includes('cross-store')) {
        if (active === stores.length) reachedAllFive()
        await crossStoreGate
      } else {
        await Promise.resolve()
      }
      active -= 1
      return { stdout: '{"results":[]}', stderr: '', exitCode: 0 }
    })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir }), processRunner)

    const crossStore = Promise.all(stores.map(store => runner.runJson(['recall', 'cross-store', '--limit', '50', '--verbose'], { store })))
    try {
      const concurrent = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 200)
        void allFiveEntered.then(() => { clearTimeout(timer); resolve(true) })
      })
      expect(concurrent).toBe(true)
      expect(maximumActive).toBe(stores.length)
    } finally {
      releaseCrossStore()
    }
    await crossStore

    maximumActive = 0
    await Promise.all([
      runner.runJson(['recall', 'same-store-a', '--limit', '50', '--verbose'], { store: 'global' }),
      runner.runJson(['recall', '--readonly', '--limit', '50'], { store: 'global' }),
      runner.runJson(['remember', 'same-store-write', '--cat', 'fact'], { store: 'global' }),
    ])
    expect(maximumActive).toBe(1)
  })

  it.each([
    { reason: 'case aliases', args: ['remember', 'value'], options: { store: 'Work' } },
    { reason: 'trailing store selection', args: ['recall', 'query', '--store=work'], options: { store: 'other' } },
    { reason: 'overridden readonly', args: ['--readonly', 'recall', 'query', '--readonly=false'], options: { store: 'work' } },
    { reason: 'raw arguments', args: ['--store', 'work', 'remember', 'value'], options: { globalFlags: false } },
  ])('keeps writes exclusive against a snapshot of the same store with $reason (#863)', async ({ args, options }) => {
    const dataDir = temporaryDirectory()
    let active = 0
    let maximumActive = 0
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir }), async () => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      await new Promise<void>(resolve => setImmediate(resolve))
      active -= 1
      return { stdout: '{}', stderr: '', exitCode: 0 }
    })
    await Promise.all([
      runner.runJson(['--readonly', 'recall', 'query'], { store: 'work' }),
      runner.runJson(options.globalFlags === false ? ['--data-dir', dataDir, ...args] : args, options),
    ])
    expect(maximumActive).toBe(1)
  })

  it('runs concurrent --readonly commands on the same store and still serializes against writes on that store (#863)', async () => {
    const dataDir = temporaryDirectory()
    let active = 0
    let maximumActive = 0
    let releaseReads!: () => void
    const readsGate = new Promise<void>(resolve => { releaseReads = resolve })
    let readsReady!: () => void
    const allReadsEntered = new Promise<void>(resolve => { readsReady = resolve })
    const order: string[] = []

    const processRunner = vi.fn<ProcessRunner>(async (_command, args) => {
      const label = args.includes('remember') ? 'write' : args.includes('show') ? 'show' : args.includes('search') ? 'search' : 'recall'
      order.push(`${label}:start`)
      active += 1
      maximumActive = Math.max(maximumActive, active)
      if (label !== 'write') {
        if (active === 3) readsReady()
        await readsGate
      }
      active -= 1
      order.push(`${label}:end`)
      return { stdout: '{}', stderr: '', exitCode: 0 }
    })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir }), processRunner)

    const reads = Promise.all([
      runner.runJson(['--readonly', 'recall', 'query', '--limit', '50', '--verbose'], { store: 'work' }),
      runner.runJson(['--readonly', 'search', 'query', '--limit', '10'], { store: 'work' }),
      runner.runJson(['--readonly', 'show', 'insight-1'], { store: 'work' }),
    ])
    let write: Promise<unknown> | undefined
    try {
      const concurrent = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 200)
        void allReadsEntered.then(() => { clearTimeout(timer); resolve(true) })
      })
      expect(concurrent).toBe(true)
      expect(maximumActive).toBe(3)

      write = runner.runJson(['remember', 'new fact', '--cat', 'fact'], { store: 'work' })
      await Promise.resolve()
      expect(order).not.toContain('write:start')
    } finally {
      releaseReads()
    }
    await Promise.all([reads, write])
    expect(order.indexOf('write:start')).toBeGreaterThan(order.lastIndexOf('recall:end'))
    expect(order.indexOf('write:start')).toBeGreaterThan(order.lastIndexOf('search:end'))
    expect(order.indexOf('write:start')).toBeGreaterThan(order.lastIndexOf('show:end'))
  })

  it('blocks scoped recalls and readonly snapshots while an exclusive data-dir lock or store mutation is held (#863)', async () => {
    const dataDir = temporaryDirectory()
    const events: string[] = []
    let releaseExclusive!: () => void
    const exclusiveGate = new Promise<void>(resolve => { releaseExclusive = resolve })
    let exclusiveEntered!: () => void
    const exclusiveReady = new Promise<void>(resolve => { exclusiveEntered = resolve })

    const processRunner = vi.fn<ProcessRunner>(async (_command, args) => {
      events.push(args.includes('--readonly') ? 'readonly' : 'recall')
      return { stdout: '{}', stderr: '', exitCode: 0 }
    })
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir }), processRunner)

    const held = withMemoryStorageLock(dataDir, async () => {
      events.push('exclusive:start')
      exclusiveEntered()
      await exclusiveGate
      events.push('exclusive:end')
    })
    await exclusiveReady

    const reads = Promise.all([
      runner.runJson(['recall', 'blocked', '--limit', '10'], { store: 'global' }),
      runner.runJson(['--readonly', 'recall', 'blocked', '--limit', '10'], { store: 'work' }),
    ])
    await Promise.resolve()
    expect(events).toEqual(['exclusive:start'])

    releaseExclusive()
    await Promise.all([held, reads])
    expect(events.slice(0, 2)).toEqual(['exclusive:start', 'exclusive:end'])
    expect(events.slice(2).sort()).toEqual(['readonly', 'recall'])

    events.length = 0
    let releaseStoreOp!: () => void
    const storeOpGate = new Promise<void>(resolve => { releaseStoreOp = resolve })
    let storeOpStarted!: () => void
    const storeOpEntered = new Promise<void>(resolve => { storeOpStarted = resolve })
    const storeRunner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir }), vi.fn<ProcessRunner>(async (_command, args) => {
      if (args.includes('create')) {
        events.push('store-create:start')
        storeOpStarted()
        await storeOpGate
        events.push('store-create:end')
      } else {
        events.push('after-store-create')
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }))
    const creating = storeRunner.runText(['store', 'create', 'fresh'], { store: 'fresh' })
    await storeOpEntered
    const waitingRecall = storeRunner.runJson(['--readonly', 'recall', 'blocked', '--limit', '5'], { store: 'global' })
    await Promise.resolve()
    expect(events).toEqual(['store-create:start'])
    releaseStoreOp()
    await Promise.all([creating, waitingRecall])
    expect(events).toEqual(['store-create:start', 'store-create:end', 'after-store-create'])
  })

  it('waits for timed-out child exit before rejecting with a safe diagnostic (#918)', async () => {
    const dataDir = temporaryDirectory()
    let releaseExit!: () => void
    const exited = new Promise<void>(resolve => { releaseExit = resolve })
    const processError = new ProcessError('mnemon did not respond within 10000ms', 'timeout', exited)
    const runner = createRunner(resolveMemorySpacesConfig({ cliPath: '/fake/mnemon', dataDir }), async () => {
      throw processError
    })
    let rejected = false
    const pending = runner.runJson(['--data-dir', dataDir, 'embed', '--status'], { globalFlags: false }).catch(error => {
      rejected = true
      return error as Error & { reason?: string }
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(rejected).toBe(false)
    releaseExit()
    const error = await pending
    expect(rejected).toBe(true)
    expect(error).toMatchObject({ name: 'MnemonCliError', reason: 'timeout', message: 'mnemon embed did not respond within 10000ms' })
  })

  it('keeps the original process failure out of diagnostics after credential redaction', async () => {
    vi.stubEnv('MNEMON_EMBED_API_KEY', 'private-fixture')
    const run = vi.fn<ProcessRunner>().mockRejectedValue(new ProcessError('embedding failed for private-fixture', 'aborted'))
    const error = await createRunner(resolveConfig({ cliPath: '/fake/mnemon', dataDir: temporaryDirectory() }), run).runText(['embed', '--status']).catch((e: Error) => e)
    expect(error).toMatchObject({ reason: 'aborted', message: 'embedding failed for [redacted]' })
    expect(error).not.toHaveProperty('cause')
  })

  it('terminates a real timed-out child and releases open database files before returning (#918)', async () => {
    const root = temporaryDirectory()
    const scratch = join(root, 'scratch')
    const packageRoot = join(root, 'node_modules', '@mnemon-dev', 'mnemon')
    const launcher = join(packageRoot, 'bin', 'mnemon.js')
    mkdirSync(join(packageRoot, 'bin'), { recursive: true })
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@mnemon-dev/mnemon', version: '0.2.15' }))
    writeFileSync(launcher, `
      const { mkdirSync, openSync, writeSync } = require('node:fs')
      const { join } = require('node:path')
      const dir = process.argv[process.argv.indexOf('--data-dir') + 1]
      const dbDir = join(dir, 'data', 'default')
      mkdirSync(dbDir, { recursive: true })
      const fd = openSync(join(dbDir, 'mnemon.db'), 'w')
      writeSync(fd, 'locked-sqlite-fixture')
      setInterval(() => {}, 1000)
    `)
    const runner = createRunner(resolveConfig({ cliPath: launcher, dataDir: root, timeoutMs: 250 }))
    await expect(runner.runJson(['--data-dir', scratch, 'embed', '--status'], { globalFlags: false }))
      .rejects.toMatchObject({ name: 'MnemonCliError', reason: 'timeout', message: 'mnemon embed did not respond within 250ms' })
    rmSync(scratch, { recursive: true, force: true })
  })
})
