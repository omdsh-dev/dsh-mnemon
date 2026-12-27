import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProcessError } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import { createMemorySpaceProviderFixture } from 'dsh-mnemon-source-memory-spaces/testing'
import { resolveByteRoverInvocation } from '../src/cli.ts'
import { ByteRoverProvider, descriptor } from '../src/index.ts'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const temporary: string[] = []
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.unstubAllEnvs()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture(local = false, prefix = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'byterover npm path ')))
  temporary.push(root)
  const packageRoot = join(root, prefix, 'node_modules', 'byterover-cli')
  mkdirSync(join(packageRoot, 'bin'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'byterover-cli', bin: { brv: 'bin/run.js' } }))
  const launcher = join(packageRoot, 'bin', 'run.js')
  writeFileSync(launcher, `const fs = require('node:fs'); const result = { args: process.argv.slice(2), electron: process.env.ELECTRON_RUN_AS_NODE, apiKey: process.env.BRV_API_KEY, cwd: process.cwd() }; fs.appendFileSync(${JSON.stringify(join(root, 'calls.jsonl'))}, JSON.stringify(result) + '\\n'); const output = result.args[0] === 'status' && result.args[1] === '--format' && result.args[2] === 'json' ? { command: 'status', data: result, success: true, timestamp: new Date().toISOString() } : result; console.log(JSON.stringify(output))`)
  const shimDirectory = local ? join(root, 'node_modules', '.bin') : root
  mkdirSync(shimDirectory, { recursive: true })
  const shim = join(shimDirectory, 'brv.cmd')
  writeFileSync(shim, `@"%dp0%\\${relative(shimDirectory, launcher).replaceAll('/', '\\')}" %*`)
  return { root, packageRoot, launcher, shim }
}

function provider(f: ReturnType<typeof fixture>, cliPath?: string) {
  const { authority, body } = createMemorySpaceProviderFixture(descriptor, {
    ...(cliPath === undefined ? {} : { cliPath }), workingDirectory: 'knowledge with spaces', apiKey: 'synthetic-key',
  }, { dataDir: f.root })
  return { adapter: new ByteRoverProvider(authority), body }
}

// Changing the launch command or dropping the argument array breaks the real
// child readback, including shell metacharacters, spaces, quotes and newlines.
describe('Windows npm ByteRover launcher', () => {
  it('suppresses background update processes only inside Windows CLI launches', () => {
    const f = fixture()
    const env = { Path: f.root, Brv_Disable_Autoupdate: '0', BRV_API_KEY: 'synthetic' }
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    for (const cmd of ['brv', join(f.root, 'brv.exe')]) {
      const result = resolveByteRoverInvocation(cmd, ['status', '--format', 'json'], env)
      expect(result.env).toMatchObject({ BRV_DISABLE_AUTOUPDATE: '1', NO_UPDATE_NOTIFIER: '1', BRV_API_KEY: 'synthetic' })
      expect(result.env).not.toHaveProperty('Brv_Disable_Autoupdate')
    }
    expect(env.Brv_Disable_Autoupdate).toBe('0')
    expect(env).not.toHaveProperty('NO_UPDATE_NOTIFIER')
  })

  it('allows a Windows status cold start and gives a diagnostic for a stalled daemon', async () => {
    const f = fixture()
    const { authority, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: f.shim }, { dataDir: f.root })
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const run = vi.fn().mockRejectedValue(new ProcessError('timeout', 'timeout'))
    const adapter = new ByteRoverProvider(authority, { process: run })
    await expect(adapter.status(body)).resolves.toMatchObject({ healthy: false, error: expect.stringContaining('brv status --format json') })
    expect(run).toHaveBeenCalledWith(process.execPath, [f.launcher, 'status', '--format', 'json'], expect.objectContaining({ timeoutMs: 30_000 }))
  })

  it.each(['global/5', 'global/6', '.tools/byterover-cli/3.7.1'])('discovers pnpm %s outside PATH and runs literal query/curate arguments', async prefix => {
    const f = fixture(false, prefix)
    vi.stubEnv('PATH', '')
    vi.stubEnv('PNPM_HOME', f.root)
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { adapter, body } = provider(f)
    const content = 'pnpm & | %PATH% !bang! "quoted"\nnext line'
    expect(JSON.parse((await adapter.search(body, { query: content })).results[0]!.content).args).toEqual(['query', '--', content])
    await adapter.remember(body, { content })
    expect(JSON.parse(readFileSync(join(f.root, 'calls.jsonl'), 'utf8').trim().split('\n')[1]!).args).toEqual(['curate', '--', content])
  })

  it.each(['PNPM_HOME', 'PNPM_HOME/bin', 'LOCALAPPDATA', 'APPDATA', 'NVM_SYMLINK'])('uses the %s fallback with an absolute package target', location => {
    const f = fixture()
    const directory = join(f.root, 'fallback')
    const suffix = location === 'PNPM_HOME/bin' ? 'bin' : location === 'LOCALAPPDATA' ? 'pnpm' : location === 'APPDATA' ? 'npm' : ''
    const bin = join(directory, suffix)
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'brv.cmd'), `@"${f.launcher}" %*`)
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const env = { pAtH: '', [location.split('/')[0]!.toLowerCase()]: `"${directory}"` }
    expect(resolveByteRoverInvocation('brv', ['status'], env).args).toEqual([f.launcher, 'status'])
    writeFileSync(join(bin, 'brv.exe'), 'native fixture')
    expect(resolveByteRoverInvocation('brv', ['status'], env).command).toBe(join(bin, 'brv.exe'))
    expect(resolveByteRoverInvocation(f.shim, ['status'], env).args).toEqual([f.launcher, 'status'])
  })

  it('discovers global pnpm and npm settings without using a project rc file (#821)', () => {
    const f = fixture()
    const stale = fixture()
    const cwd = join(stale.root, 'project')
    const config = join(stale.root, 'pnpm', 'config')
    mkdirSync(cwd)
    mkdirSync(config, { recursive: true })
    writeFileSync(join(cwd, '.npmrc'), 'prefix=' + f.root)
    const env = { PATH: '', LOCALAPPDATA: stale.root, PNPM_HOME: stale.root, npm_config_userconfig: join(stale.root, 'user.rc') }
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const resolve = () => resolveByteRoverInvocation('brv', [], env, cwd).args[0]
    expect(resolve()).toBe(stale.launcher)
    writeFileSync(join(config, 'rc'), 'global-bin-dir=' + f.root)
    expect(resolve()).toBe(f.launcher)
    writeFileSync(join(config, 'config.yaml'), 'globalBinDir: ' + JSON.stringify(stale.root))
    expect(resolve()).toBe(stale.launcher)
    rmSync(config, { recursive: true })
    writeFileSync(env.npm_config_userconfig, 'prefix=' + f.root)
    expect(resolve()).toBe(f.launcher)
    expect(resolveByteRoverInvocation('brv', [], { ...env, PATH: stale.root }, cwd).args[0]).toBe(stale.launcher)
  })

  it('defers nvm-2 .nodejs and proxy hardlink shims to pnpm or Yarn brv launchers (#855)', () => {
    const f = fixture(false, 'global/v11')
    const pnpmBin = join(f.root, 'bin')
    const nvmRoot = join(f.root, 'Author Software', 'nvm')
    const nvmShimDir = join(nvmRoot, '.nodejs')
    const config = join(f.root, 'local', 'pnpm', 'config')
    mkdirSync(pnpmBin, { recursive: true })
    mkdirSync(nvmShimDir, { recursive: true })
    mkdirSync(config, { recursive: true })
    writeFileSync(join(nvmRoot, 'proxy.exe'), 'nvm2-proxy')
    linkSync(join(nvmRoot, 'proxy.exe'), join(nvmShimDir, 'brv.exe'))
    writeFileSync(join(pnpmBin, 'brv.cmd'), '@"%~dp0..\\global\\v11\\node_modules\\byterover-cli\\bin\\run.js" %*')
    writeFileSync(join(config, 'config.yaml'), `global-bin-dir: "${pnpmBin.replaceAll('\\', '\\\\')}"\n`)

    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    expect(resolveByteRoverInvocation('brv', ['status'], { PATH: `${nvmShimDir};${pnpmBin}` }).args).toEqual([f.launcher, 'status'])
    expect(resolveByteRoverInvocation('brv', ['status'], { PATH: nvmShimDir, LOCALAPPDATA: join(f.root, 'local') }).args).toEqual([f.launcher, 'status'])
    expect(resolveByteRoverInvocation('brv', ['status'], { PATH: nvmShimDir, PNPM_HOME: f.root }).args).toEqual([f.launcher, 'status'])
    expect(resolveByteRoverInvocation('brv', ['status'], { PATH: nvmShimDir }).command).toBe(join(nvmShimDir, 'brv.exe'))

    const customShimDir = join(f.root, 'custom-shims')
    mkdirSync(customShimDir, { recursive: true })
    writeFileSync(join(customShimDir, 'proxy.exe'), 'nvm2-proxy')
    linkSync(join(customShimDir, 'proxy.exe'), join(customShimDir, 'brv.exe'))
    expect(resolveByteRoverInvocation('brv', ['status'], { PATH: `${customShimDir};${pnpmBin}` }).args).toEqual([f.launcher, 'status'])

    const yarnLocal = join(f.root, 'yarn-local')
    const yarnBin = join(yarnLocal, 'Yarn', 'bin')
    const yarnInnerBin = join(yarnLocal, 'Yarn', 'Data', 'global', 'node_modules', '.bin')
    mkdirSync(yarnBin, { recursive: true })
    mkdirSync(yarnInnerBin, { recursive: true })
    writeFileSync(join(yarnInnerBin, 'brv.cmd'), `@"${f.launcher}" %*`)
    writeFileSync(join(yarnBin, 'brv.cmd'), '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\brv.cmd" %*')
    expect(resolveByteRoverInvocation('brv', ['status'], { PATH: '', LOCALAPPDATA: yarnLocal }).args).toEqual([f.launcher, 'status'])
  })

  it('skips stale brv.cmd candidates during discovery but rejects an invalid explicit path', () => {
    const f = fixture()
    const nvm = join(f.root, 'nvm', '.nodejs')
    mkdirSync(nvm, { recursive: true })
    const proxy = join(nvm, 'brv.exe')
    const stale = join(nvm, 'brv.cmd')
    writeFileSync(proxy, 'shim')
    writeFileSync(stale, '@echo stale')
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const env = { PATH: `${nvm};${f.root}`, LOCALAPPDATA: f.root, APPDATA: f.root }
    expect(resolveByteRoverInvocation('brv', ['status'], env).args).toEqual([f.launcher, 'status'])
    expect(resolveByteRoverInvocation('brv', [], { ...env, PATH: nvm }).command).toBe(proxy)
    expect(() => resolveByteRoverInvocation(stale, [], env)).toThrow(/not a recognized/)
  })

  it('keeps the existing npm default ahead of a second Yarn installation', () => {
    const f = fixture()
    const npm = join(f.root, 'npm')
    const yarn = join(f.root, 'Yarn', 'bin')
    for (const bin of [npm, yarn]) {
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'brv.exe'), 'native fixture')
    }
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const env = { PATH: '', LOCALAPPDATA: f.root, APPDATA: f.root }
    expect(resolveByteRoverInvocation('brv', [], env).command).toBe(join(npm, 'brv.exe'))
  })

  it.each(['default', 'bare-cmd', 'explicit'] as const)('runs the %s npm shim through Node with literal query and curate arguments', async mode => {
    const f = fixture()
    vi.stubEnv('PATH', f.root)
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '0')
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { adapter, body } = provider(f, mode === 'explicit' ? f.shim : mode === 'bare-cmd' ? 'brv.cmd' : undefined)
    const content = 'literal & | > < ^ %PATH% !bang! $value `command` "quoted"\nsecond line'
    const result = await adapter.search(body, { query: content })
    expect(JSON.parse(result.results[0]!.content)).toEqual({ args: ['query', '--', content], electron: '1', apiKey: 'synthetic-key', cwd: join(f.root, 'knowledge with spaces') })
    await expect(adapter.remember(body, { content })).resolves.toMatchObject({ action: 'stored' })
    const calls = readFileSync(join(f.root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(calls[1].args).toEqual(['curate', '--', content])
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe('0')
    await expect(adapter.status(body)).resolves.toEqual({ healthy: true })
  })

  it.each(['PATH', 'explicit'] as const)('runs a local node_modules/.bin npm shim selected through %s', async mode => {
    const f = fixture(true)
    vi.stubEnv('PATH', dirname(f.shim))
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { adapter, body } = provider(f, mode === 'explicit' ? f.shim : undefined)
    const result = await adapter.search(body, { query: 'local installation & literal' })
    expect(JSON.parse(result.results[0]!.content).args).toEqual(['query', '--', 'local installation & literal'])
    await expect(adapter.status(body)).resolves.toEqual({ healthy: true })
  })

  it.each([false, true])('resolves relative PATH against subprocess cwd and returns an absolute launcher (local: %s)', async local => {
    const f = fixture(local)
    const cwd = join(f.root, 'knowledge with spaces')
    const path = relative(cwd, dirname(f.shim))
    vi.stubEnv('PATH', path)
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { adapter, body } = provider(f)
    const invocation = resolveByteRoverInvocation('brv', ['status'], { PATH: path }, cwd)
    expect(invocation.args[0]).toBe(f.launcher)
    const result = await adapter.search(body, { query: 'relative PATH & literal' })
    expect(JSON.parse(result.results[0]!.content)).toMatchObject({ args: ['query', '--', 'relative PATH & literal'], cwd: join(f.root, 'knowledge with spaces') })
    expect(join(f.root, 'knowledge with spaces')).not.toBe(process.cwd())
  })

  it.each([false, true])('resolves explicit relative cliPath against the subprocess cwd (local: %s)', async local => {
    const f = fixture(local)
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const cwd = join(f.root, 'knowledge with spaces')
    const { adapter, body } = provider(f, relative(cwd, f.shim))
    const result = await adapter.search(body, { query: 'relative cliPath & literal' })
    expect(JSON.parse(result.results[0]!.content)).toMatchObject({ args: ['query', '--', 'relative cliPath & literal'], cwd })
    expect(cwd).not.toBe(process.cwd())
  })

  it('handles quoted Windows PATH directories and environment names without duplicates', () => {
    const f = fixture()
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const result = resolveByteRoverInvocation('brv', ['status'], { pAtH: `"${join(f.root, 'missing')}";"${f.root}"`, electron_run_as_node: '0' })
    expect({ command: result.command, args: result.args }).toEqual({ command: process.execPath, args: [f.launcher, 'status'] })
    expect(result.env).toEqual({ pAtH: `"${join(f.root, 'missing')}";"${f.root}"`, ELECTRON_RUN_AS_NODE: '1', BRV_DISABLE_AUTOUPDATE: '1', NO_UPDATE_NOTIFIER: '1' })
  })

  it('prefers a native brv.exe in the same PATH directory', () => {
    const f = fixture()
    writeFileSync(join(f.root, 'brv.exe'), '')
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const result = resolveByteRoverInvocation('brv', ['status'], { PATH: f.root })
    expect(result).toEqual({ command: join(f.root, 'brv.exe'), args: ['status'], env: { PATH: f.root, BRV_DISABLE_AUTOUPDATE: '1', NO_UPDATE_NOTIFIER: '1' } })
  })

  it('gives installation guidance when brv is missing from the Windows PATH', async () => {
    const f = fixture()
    vi.stubEnv('PATH', join(f.root, 'missing'))
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { adapter, body } = provider(f)
    await expect(adapter.status(body)).resolves.toMatchObject({ healthy: false, error: expect.stringContaining('npm install -g byterover-cli') })
  })

  it.each([false, true].flatMap(local => ['wrong-package', 'wrong-bin', 'wrong-shim', 'lookalike-shim', 'invalid-json', 'missing-launcher'].map(reason => ({ local, reason }))))('rejects $reason instead of executing an unrecognized batch file (local: $local)', async ({ local, reason }) => {
    const f = fixture(local)
    if (reason === 'wrong-package') writeFileSync(join(f.packageRoot, 'package.json'), JSON.stringify({ name: 'unrelated', bin: { brv: 'bin/run.js' } }))
    if (reason === 'wrong-bin') writeFileSync(join(f.packageRoot, 'package.json'), JSON.stringify({ name: 'byterover-cli', bin: { brv: '../unrelated.js' } }))
    if (reason === 'wrong-shim') writeFileSync(f.shim, '@echo unrelated')
    if (reason === 'lookalike-shim') writeFileSync(f.shim, local ? '@"%dp0%\\..\\byterover-cli\\bin\\run.jsx" %*' : '@"%dp0%\\node_modules\\byterover-cli\\bin\\run.jsx" %*')
    if (reason === 'invalid-json') writeFileSync(join(f.packageRoot, 'package.json'), '{')
    if (reason === 'missing-launcher') rmSync(f.launcher)
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { adapter, body } = provider(f, f.shim)
    await expect(adapter.status(body)).resolves.toMatchObject({ healthy: false, error: expect.stringContaining('npm install -g byterover-cli') })
  })

  it.each([process.execPath, 'brv.exe'])('preserves the explicit executable %s and its argument boundaries on Windows', async command => {
    const f = fixture()
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    const { authority, body } = createMemorySpaceProviderFixture(descriptor, { cliPath: command }, { dataDir: f.root })
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const adapter = new ByteRoverProvider(authority, { process: async (command, args) => { calls.push({ command, args }); return { stdout: '', stderr: '', exitCode: 0 } } })
    await adapter.search(body, { query: 'literal & argument' })
    expect(calls[0]).toEqual({ command, args: ['query', '--', 'literal & argument'] })
  })

  it('keeps non-Windows commands on the existing direct process route', async () => {
    const f = fixture()
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    const { authority, body } = createMemorySpaceProviderFixture(descriptor, {}, { dataDir: f.root })
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const adapter = new ByteRoverProvider(authority, {
      process: async (command, args) => {
        calls.push({ command, args })
        return { stdout: JSON.stringify({ command: 'status', data: { authStatus: 'not_logged_in' }, success: true }), stderr: '', exitCode: 0 }
      },
    })
    await expect(adapter.status(body)).resolves.toEqual({ healthy: true })
    expect(calls[0]).toEqual({ command: 'brv', args: ['status', '--format', 'json'] })
  })
})
