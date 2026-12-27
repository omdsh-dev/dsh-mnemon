import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findMnemonCommand, resolveMnemonInvocation } from '../plugins/dsh-mnemon-source-memory-spaces/lib/native-cli.js'
import { resolveByteRoverInvocation } from '../plugins/dsh-mnemon-provider-byterover/src/cli.ts'

assert.equal(process.platform, 'win32', 'Run this acceptance check on Windows')
assert.ok(process.env.npm_execpath, 'Run with pnpm run verify:windows-pnpm')
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'mnemon pnpm acceptance ')))
try {
  const bin = join(scratch, 'global bin')
  const packs = join(scratch, 'tarballs')
  const cwd = join(scratch, 'knowledge with spaces')
  for (const directory of [bin, packs, cwd]) mkdirSync(directory, { recursive: true })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'))
  const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
  const installEnv = { ...inherited, PNPM_HOME: bin, PATH: `${bin};${path}` }
  const pnpm = (args, directory = scratch) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd: directory, env: installEnv, encoding: 'utf8', timeout: 120_000, stdio: 'pipe',
  })
  for (const [name, command, entry] of [
    ['@mnemon-dev/mnemon', 'mnemon', 'mnemon.js'],
    ['byterover-cli', 'brv', 'run.js'],
  ]) {
    const root = join(scratch, command)
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name, version: '0.0.0', type: 'module', bin: { [command]: `bin/${entry}` },
    }))
    writeFileSync(join(root, 'bin', entry), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), electron: process.env.ELECTRON_RUN_AS_NODE }))\n')
    pnpm(['pack', '--pack-destination', packs], root)
  }
  pnpm(['add', '--global', '--global-dir', join(scratch, 'global'), '--global-bin-dir', bin,
    '--store-dir', join(scratch, 'store'), '--offline', '--ignore-scripts',
    ...readdirSync(packs).filter(name => name.endsWith('.tgz')).map(name => join(packs, name))])

  const env = { ...inherited, PNPM_HOME: bin, PATH: '' }
  const args = ['literal & | > < ^ %PATH% !bang! $value `command` "quoted"\nsecond line']
  const mnemon = findMnemonCommand({}, { env })
  assert.equal(mnemon, join(bin, 'mnemon.cmd'))
  const config = join(scratch, 'pnpm config')
  mkdirSync(config)
  writeFileSync(join(config, 'rc'), 'global-bin-dir=' + bin)
  const custom = { PATH: '', PNPM_CONFIG_HOME: config, NPM_CONFIG_USERCONFIG: join(scratch, '.npmrc') }
  assert.equal(findMnemonCommand({}, { env: custom }), mnemon)
  assert.deepEqual(resolveByteRoverInvocation('brv', args, custom, cwd).args, resolveByteRoverInvocation('brv', args, env, cwd).args)
  const switched = { PATH: '', NVM_SYMLINK: join(scratch, 'node'), NPM_CONFIG_USERCONFIG: custom.NPM_CONFIG_USERCONFIG }
  mkdirSync(join(switched.NVM_SYMLINK, 'etc'), { recursive: true })
  writeFileSync(join(switched.NVM_SYMLINK, 'etc', 'npmrc'), 'prefix=' + bin)
  assert.equal(findMnemonCommand({}, { env: switched }), mnemon)
  assert.deepEqual(resolveByteRoverInvocation('brv', args, switched, cwd).args, resolveByteRoverInvocation('brv', args, env, cwd).args)
  const nvmRoot = join(scratch, 'Author Software', 'nvm')
  const nvmShimDir = join(nvmRoot, '.nodejs')
  mkdirSync(nvmShimDir, { recursive: true })
  writeFileSync(join(nvmRoot, 'proxy.exe'), 'nvm2-proxy')
  linkSync(join(nvmRoot, 'proxy.exe'), join(nvmShimDir, 'mnemon.exe'))
  linkSync(join(nvmRoot, 'proxy.exe'), join(nvmShimDir, 'brv.exe'))
  const shadowed = { ...inherited, PATH: `${nvmShimDir};${bin}` }
  assert.equal(findMnemonCommand({}, { env: shadowed }), mnemon)
  assert.deepEqual(resolveByteRoverInvocation('brv', args, shadowed, cwd).args, resolveByteRoverInvocation('brv', args, env, cwd).args)
  const shadowedFromConfig = { PATH: nvmShimDir, PNPM_CONFIG_HOME: config, NPM_CONFIG_USERCONFIG: custom.NPM_CONFIG_USERCONFIG }
  assert.equal(findMnemonCommand({}, { env: shadowedFromConfig }), mnemon)
  assert.deepEqual(resolveByteRoverInvocation('brv', args, shadowedFromConfig, cwd).args, resolveByteRoverInvocation('brv', args, env, cwd).args)
  const brv = resolveByteRoverInvocation('brv', args, env, cwd)
  assert.equal(brv.env.BRV_DISABLE_AUTOUPDATE, '1')
  assert.equal(brv.env.NO_UPDATE_NOTIFIER, '1')
  for (const invocation of [resolveMnemonInvocation(mnemon, args, env), brv]) {
    assert.equal(invocation.command, process.execPath)
    const output = execFileSync(invocation.command, invocation.args, { cwd, env: invocation.env, encoding: 'utf8', timeout: 10_000 })
    assert.deepEqual(JSON.parse(output.trim()), { args, cwd, electron: '1' })
  }
  console.log('PASS: real pnpm global installation; both CLIs discovered outside PATH; verified entries run with literal arguments and the intended cwd.')
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
