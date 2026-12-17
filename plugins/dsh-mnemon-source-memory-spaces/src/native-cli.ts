import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { configuredWindowsBins, isWindowsNvmShimExecutable } from './providers/process.ts'

interface NpmManifest { name?: string; version?: string; bin?: string | { mnemon?: string }; optionalDependencies?: Record<string, string> }
function manifest(path: string): NpmManifest | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as NpmManifest } catch { return undefined }
}
function samePath(left: string, right: string): boolean {
  try { return realpathSync(left) === realpathSync(right) } catch { return false }
}
const MNEMON_NPM_PACKAGE = '@mnemon-dev/mnemon'

function verifiedLauncher(path: string): string | undefined {
  const root = dirname(dirname(path))
  const pkg = manifest(join(root, 'package.json'))
  const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.mnemon
  if (pkg?.name !== MNEMON_NPM_PACKAGE || (pkg.bin !== undefined && (typeof bin !== 'string' || bin.replace(/^\.\//, '') !== 'bin/mnemon.js'))) return undefined
  try { return samePath(path, join(root, 'bin/mnemon.js')) ? realpathSync(path) : undefined } catch { return undefined }
}

export function nodeLauncherEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(environment).filter(([key]) => key.toUpperCase() !== 'ELECTRON_RUN_AS_NODE'))
  return { ...inherited, ELECTRON_RUN_AS_NODE: '1' }
}

const CMD_DP0_PREFIX = /^%(?:dp0%\/|~dp0\/?)/i
const MAX_CMD_HOPS = 2

function collectCmdLaunchers(
  command: string,
  depth: number,
  visited: Set<string>,
  launchers: Set<string>,
): void {
  let key = command
  try { key = realpathSync(command) } catch {}
  if (visited.has(key)) return
  visited.add(key)
  let content: string
  try { content = readFileSync(command, 'utf8') } catch { return }
  for (const match of content.replaceAll('\\', '/').matchAll(/"([^"\r\n]+)"/g)) {
    let target = match[1]!
    if (CMD_DP0_PREFIX.test(target)) target = target.replace(CMD_DP0_PREFIX, '')
    else if (!isAbsolute(target)) continue
    if (target.includes('%')) continue
    if (target.endsWith('/bin/mnemon.js')) {
      const launcher = verifiedLauncher(resolve(dirname(command), target))
      if (launcher !== undefined) launchers.add(launcher)
      continue
    }
    if (depth < MAX_CMD_HOPS && /\.cmd$/i.test(target)) {
      collectCmdLaunchers(resolve(dirname(command), target), depth + 1, visited, launchers)
    }
  }
}

export function mnemonNpmLauncher(command: string): string | undefined {
  let realCommand = command
  try { realCommand = realpathSync(command) } catch {}
  const direct = verifiedLauncher(realCommand)
  if (direct !== undefined) return direct
  if (/\.cmd$/i.test(command)) {
    const launchers = new Set<string>()
    collectCmdLaunchers(command, 0, new Set(), launchers)
    if (launchers.size === 1) return [...launchers][0]
  }
  return undefined
}

export function mnemonNpmPackageVersion(command: string): string | undefined {
  const launcher = mnemonNpmLauncher(command)
  if (launcher === undefined) return undefined
  const version = manifest(join(dirname(dirname(launcher)), 'package.json'))?.version
  return typeof version === 'string' ? version : undefined
}

function npmNativeBinary(launcher: string): string | undefined {
  const pkg = manifest(join(dirname(dirname(launcher)), 'package.json'))
  const target = `${process.platform}-${process.arch}`
  const alias = `${MNEMON_NPM_PACKAGE}-${target}`
  const version = typeof pkg?.version === 'string' ? `${pkg.version}-${target}` : undefined
  if (version === undefined || pkg?.optionalDependencies?.[alias] !== `npm:${MNEMON_NPM_PACKAGE}@${version}`) return undefined
  try {
    const packagePath = createRequire(launcher).resolve.paths(alias)?.map(path => join(path, alias, 'package.json')).find(existsSync)
    if (packagePath === undefined) return undefined
    const native = manifest(packagePath)
    if (native?.name !== MNEMON_NPM_PACKAGE || native.version !== version) return undefined
    const binary = join(dirname(packagePath), 'bin', process.platform === 'win32' ? 'mnemon.exe' : 'mnemon')
    return isMnemonExecutable(binary) ? binary : undefined
  } catch {
    return undefined
  }
}

export function resolveMnemonInvocation(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): {
  command: string; args: string[]; env?: NodeJS.ProcessEnv
} {
  const launcher = mnemonNpmLauncher(command)
  if (launcher !== undefined) {
    const binary = args.length === 1 && args[0] === 'update' ? undefined : npmNativeBinary(launcher)
    if (binary === undefined) return { command: process.execPath, args: [launcher, ...args], env: nodeLauncherEnvironment(env) }
    command = binary
  }
  return { command, args: [...args], ...(env === undefined ? {} : { env }) }
}

const UNIX_COMMON_CLI_PATHS = [
  '~/.local/bin/mnemon',
  '/opt/homebrew/bin/mnemon',
  '/usr/local/bin/mnemon',
  '/usr/bin/mnemon',
] as const

export interface CommandDiscoveryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  isExecutable?: (path: string) => boolean
}

function pathApi(platform: NodeJS.Platform): typeof posix | typeof win32 {
  return platform === 'win32' ? win32 : posix
}

function expandHome(path: string, home = homedir(), platform = process.platform): string {
  if (path === '~') return home
  return path.startsWith('~/') || path.startsWith('~\\') ? pathApi(platform).join(home, path.slice(2)) : path
}

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name]
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

export function isMnemonExecutable(path: string, platform = process.platform): boolean {
  if (platform === 'win32' && win32.extname(path).toLowerCase() !== '.exe' && mnemonNpmLauncher(path) === undefined) return false
  try {
    accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function windowsCommonCliPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const candidates = configuredWindowsBins(env, home).flatMap(bin => [win32.join(bin, 'mnemon.exe'), win32.join(bin, 'mnemon.cmd')])
  const goBin = envValue(env, 'GOBIN', 'win32')?.trim()
  if (goBin !== undefined && win32.isAbsolute(goBin)) candidates.push(win32.join(goBin, 'mnemon.exe'))

  const goPath = envValue(env, 'GOPATH', 'win32')?.trim()
  const goPathRoot = goPath?.split(win32.delimiter).map(candidate => candidate.trim())
    .find(candidate => candidate !== '' && win32.isAbsolute(candidate))
  const goInstallRoot = goPathRoot ?? win32.join(home, 'go')
  candidates.push(win32.join(goInstallRoot, 'bin', 'mnemon.exe'))

  const localAppData = envValue(env, 'LOCALAPPDATA', 'win32')?.trim()
  if (localAppData !== undefined && win32.isAbsolute(localAppData)) {
    candidates.push(win32.join(localAppData, 'Programs', 'mnemon', 'mnemon.exe'))
  }
  const programFiles = envValue(env, 'ProgramFiles', 'win32')?.trim()
  if (programFiles !== undefined && win32.isAbsolute(programFiles)) {
    candidates.push(win32.join(programFiles, 'mnemon', 'mnemon.exe'))
  }
  const directory = (name: string): string | undefined => {
    const value = envValue(env, name, 'win32')?.trim().replace(/^"(.*)"$/, '$1')
    return value !== undefined && win32.isAbsolute(value) ? value : undefined
  }
  const pnpmHome = directory('PNPM_HOME')
  const local = directory('LOCALAPPDATA') ?? win32.join(home, 'AppData', 'Local')
  const roaming = directory('APPDATA') ?? win32.join(home, 'AppData', 'Roaming')
  const globalBins = [pnpmHome, pnpmHome === undefined ? undefined : win32.join(pnpmHome, 'bin'), directory('NVM_SYMLINK'),
    win32.join(local, 'pnpm'), win32.join(local, 'pnpm', 'bin'), win32.join(local, 'Yarn', 'bin'), win32.join(roaming, 'npm')]
  for (const bin of globalBins) {
    if (bin !== undefined && win32.isAbsolute(bin)) candidates.push(win32.join(bin, 'mnemon.exe'), win32.join(bin, 'mnemon.cmd'))
  }
  return [...new Set(candidates)]
}

function commonCliPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  if (platform === 'win32') return windowsCommonCliPaths(env, home)
  return UNIX_COMMON_CLI_PATHS.map(candidate => expandHome(candidate, home, platform))
}

const MNEMON_COMMAND_CACHE_TTL_MS = 5_000
const PACKAGE_BIN_ENV_KEYS = [
  'PNPM_CONFIG_GLOBAL_BIN_DIR', 'NPM_CONFIG_GLOBAL_BIN_DIR', 'NPM_CONFIG_PREFIX', 'NPM_CONFIG_USERCONFIG',
  'NPM_CONFIG_GLOBALCONFIG', 'PNPM_CONFIG_HOME', 'XDG_CONFIG_HOME',
] as const
const WINDOWS_CACHE_ENV_KEYS = ['GOBIN', 'GOPATH', 'LOCALAPPDATA', 'ProgramFiles', 'PNPM_HOME', 'APPDATA', 'NVM_SYMLINK', 'NVM_HOME', 'YARN_PREFIX', ...PACKAGE_BIN_ENV_KEYS] as const

interface CachedMnemonCommand {
  found: string | undefined
  expiresAt: number
}

const mnemonCommandCache = new Map<string, CachedMnemonCommand>()

export function invalidateMnemonCommandCache(): void {
  mnemonCommandCache.clear()
}

function commandCacheKey(
  cliPath: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  const pathValue = envValue(env, 'PATH', platform) ?? ''
  const envCliPath = envValue(env, 'MNEMON_CLI_PATH', platform)?.trim() ?? ''
  const winExtras = platform === 'win32'
    ? WINDOWS_CACHE_ENV_KEYS.map(name => envValue(env, name, 'win32') ?? '').join('\u0000')
    : ''
  return `${platform}\u0000${home}\u0000${cliPath ?? ''}\u0000${envCliPath}\u0000${pathValue}\u0000${winExtras}`
}

export function findMnemonCommand(
  config: { cliPath?: string | undefined },
  options: CommandDiscoveryOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const customCheck = options.isExecutable !== undefined
  const isExecutable = options.isExecutable ?? (path => isMnemonExecutable(path, platform))
  const paths = pathApi(platform)
  const pathEntries = (envValue(env, 'PATH', platform) ?? '').split(paths.delimiter).filter(directory => directory !== '')
  const envPath = envValue(env, 'MNEMON_CLI_PATH', platform)?.trim()
  const cacheKey = customCheck ? undefined : commandCacheKey(config.cliPath, platform, env, home)
  const now = Date.now()
  if (cacheKey !== undefined) {
    const cached = mnemonCommandCache.get(cacheKey)
    if (cached !== undefined && now < cached.expiresAt) {
      if (cached.found !== undefined) {
        const directExplicit = config.cliPath !== undefined && (config.cliPath.includes('/') || config.cliPath.includes('\\'))
        if (directExplicit || isMnemonExecutable(cached.found, platform)) return cached.found
        mnemonCommandCache.delete(cacheKey)
      } else if ((envPath === undefined || envPath === '') && pathEntries.length > 2) {
        return undefined
      }
    }
  }

  const resolveCommand = (command: string): { found?: string; deferred?: string } => {
    const expanded = expandHome(command, home, platform)
    if (expanded.includes('/') || expanded.includes('\\')) return { found: expanded }
    const names = platform === 'win32' && paths.extname(expanded) === '' ? [`${expanded}.exe`, `${expanded}.cmd`] : [expanded]
    let deferred: string | undefined
    for (const directory of pathEntries) {
      for (const name of names) {
        const path = paths.join(platform === 'win32' ? directory.replace(/^"(.*)"$/, '$1') : directory, name)
        if (/\.cmd$/i.test(name) && mnemonNpmLauncher(path) === undefined) continue
        if (!isExecutable(path)) continue
        if (platform === 'win32' && isWindowsNvmShimExecutable(path, env)) {
          deferred ??= path
          continue
        }
        return { found: path }
      }
    }
    return deferred === undefined ? {} : { deferred }
  }

  const remember = (found: string | undefined): string | undefined => {
    if (cacheKey !== undefined) {
      if (mnemonCommandCache.size >= 64) mnemonCommandCache.clear()
      mnemonCommandCache.set(cacheKey, { found, expiresAt: now + MNEMON_COMMAND_CACHE_TTL_MS })
    }
    return found
  }

  if (config.cliPath !== undefined) {
    const resolved = resolveCommand(config.cliPath)
    return remember(resolved.found ?? resolved.deferred)
  }
  if (envPath !== undefined && envPath !== '') {
    const resolved = resolveCommand(envPath)
    const path = resolved.found ?? resolved.deferred
    if (path !== undefined && isExecutable(path)) return remember(path)
  }
  const fromPath = resolveCommand('mnemon')
  if (fromPath.found !== undefined) return remember(fromPath.found)
  let deferred = fromPath.deferred
  for (const path of commonCliPaths(platform, env, home)) {
    if (/\.cmd$/i.test(path) && mnemonNpmLauncher(path) === undefined) continue
    if (!isExecutable(path)) continue
    if (platform === 'win32' && isWindowsNvmShimExecutable(path, env)) {
      deferred ??= path
      continue
    }
    return remember(path)
  }
  return remember(deferred)
}
