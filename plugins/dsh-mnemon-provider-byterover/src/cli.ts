import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import * as providerSdk from 'dsh-mnemon-source-memory-spaces/provider-sdk'

const INSTALL_GUIDANCE = 'Install ByteRover with npm install -g byterover-cli, pnpm add -g byterover-cli, or yarn global add byterover-cli. Ensure DSH can see PATH or PNPM_HOME, or set cliPath to its brv.cmd or executable.'
const CMD_DP0_PREFIX = /^%(?:dp0%\/|~dp0\/?)/i
const MAX_CMD_HOPS = 2

function isFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function* searchDirectories(env: NodeJS.ProcessEnv): Generator<string> {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
  yield* path.split(';')
  yield* providerSdk.configuredWindowsBins?.(env, homedir()) ?? []
  const directory = (name: string): string | undefined => {
    const value = Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]?.trim().replace(/^"(.*)"$/, '$1')
    return value !== undefined && isAbsolute(value) ? value : undefined
  }
  const pnpm = directory('PNPM_HOME')
  const local = directory('LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local')
  const roaming = directory('APPDATA') ?? join(homedir(), 'AppData', 'Roaming')
  yield* [pnpm, pnpm === undefined ? undefined : join(pnpm, 'bin'), directory('NVM_SYMLINK'),
    join(local, 'pnpm'), join(local, 'pnpm', 'bin'), join(roaming, 'npm'), join(local, 'Yarn', 'bin')].filter((value): value is string => value !== undefined)
}

function collectByteRoverLaunchers(
  command: string,
  depth: number,
  visited: Set<string>,
  launchers: Set<string>,
): void {
  let key = command
  try { key = realpathSync(command) } catch {}
  if (visited.has(key)) return
  visited.add(key)
  let shim: string
  try { shim = readFileSync(command, 'utf8') } catch { return }
  for (const match of shim.replaceAll('\\', '/').matchAll(/"([^"\r\n]+)"/g)) {
    let target = match[1]!
    if (CMD_DP0_PREFIX.test(target)) target = target.replace(CMD_DP0_PREFIX, '')
    else if (!isAbsolute(target)) continue
    if (target.includes('%')) continue
    if (target.endsWith('/bin/run.js')) {
      const launcher = resolve(dirname(command), target)
      try {
        const pkg = JSON.parse(readFileSync(join(dirname(dirname(launcher)), 'package.json'), 'utf8')) as { name?: string; bin?: { brv?: string } }
        const bin = pkg.bin?.brv
        if (pkg.name === 'byterover-cli' && typeof bin === 'string' && bin.replace(/^\.\//, '') === 'bin/run.js' && isFile(launcher)) launchers.add(realpathSync(launcher))
      } catch {}
      continue
    }
    if (depth < MAX_CMD_HOPS && /\.cmd$/i.test(target)) {
      collectByteRoverLaunchers(resolve(dirname(command), target), depth + 1, visited, launchers)
    }
  }
}

function byteRoverLauncher(command: string): string | undefined {
  const launchers = new Set<string>()
  collectByteRoverLaunchers(command, 0, new Set(), launchers)
  return launchers.size === 1 ? [...launchers][0] : undefined
}

export function resolveByteRoverInvocation(command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd = process.cwd()): {
  command: string; args: string[]; env: NodeJS.ProcessEnv
} {
  if (process.platform !== 'win32') return { command, args: [...args], env }
  let launcher: string | undefined
  if (/^brv(?:\.cmd)?$/i.test(command)) {
    let found: string | undefined
    let deferred: string | undefined
    for (const directory of searchDirectories(env)) {
      if (directory === '') continue
      const root = directory.replace(/^"(.*)"$/, '$1')
      for (const name of /\.cmd$/i.test(command) ? ['brv.cmd'] : ['brv.exe', 'brv.cmd']) {
        const candidate = resolve(cwd, root, name)
        if (!isFile(candidate)) continue
        if (name === 'brv.exe' && providerSdk.isWindowsNvmShimExecutable?.(candidate, env) === true) {
          deferred ??= candidate
          continue
        }
        if (name === 'brv.cmd') {
          launcher = byteRoverLauncher(candidate)
          if (launcher === undefined) continue
        }
        found = candidate
        break
      }
      if (found !== undefined) break
    }
    found ??= deferred
    if (found === undefined) throw new Error(`ByteRover brv was not found. ${INSTALL_GUIDANCE}`)
    command = found
  }
  const backgroundEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^(BRV_DISABLE_AUTOUPDATE|NO_UPDATE_NOTIFIER)$/i.test(key))),
    BRV_DISABLE_AUTOUPDATE: '1',
    NO_UPDATE_NOTIFIER: '1',
  }
  if (!/\.cmd$/i.test(command)) return { command, args: [...args], env: backgroundEnv }
  launcher ??= byteRoverLauncher(resolve(cwd, command))
  if (launcher === undefined) throw new Error(`ByteRover cliPath is not a recognized npm/pnpm/yarn brv.cmd launcher. ${INSTALL_GUIDANCE}`)
  const inherited = Object.fromEntries(Object.entries(backgroundEnv).filter(([key]) => key.toUpperCase() !== 'ELECTRON_RUN_AS_NODE'))
  return { command: process.execPath, args: [launcher, ...args], env: { ...inherited, ELECTRON_RUN_AS_NODE: '1' } }
}
