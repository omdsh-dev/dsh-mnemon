import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, parse, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export interface ProcessResult {
  stdout: string
  stderr: string
  exitCode: number | null
  signal?: NodeJS.Signals | null
}

export interface ProcessOptions {
  signal?: AbortSignal | undefined
  timeoutMs: number
  maxOutputBytes?: number
  cwd?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  label?: string | undefined
}

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options: ProcessOptions,
) => Promise<ProcessResult>

export type ProcessFailureReason = 'launch' | 'timeout' | 'aborted' | 'output-limit'

export class ProcessError extends Error {
  constructor(
    message: string,
    readonly reason: ProcessFailureReason,
    readonly exited?: Promise<void>,
  ) {
    super(message)
    this.name = 'ProcessError'
  }
}

export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const KILL_GRACE_MS = 1_500
const EXIT_WAIT_GRACE_MS = 500

export const runProcess: ProcessRunner = (command, args, options) => new Promise((resolve, reject) => {
  const label = options.label ?? 'mnemon'
  const child = spawn(command, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  let stdout = ''
  let stderr = ''
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')
  let outputBytes = 0
  let settled = false
  let killTimer: NodeJS.Timeout | undefined
  let exitTimer: NodeJS.Timeout | undefined
  let markClosed!: () => void
  const closed = new Promise<void>(resolve => { markClosed = resolve })

  const clearStopTimers = (): void => {
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer)
      exitTimer = undefined
    }
  }
  const stop = (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) {
      clearStopTimers()
      markClosed()
      return closed
    }
    if (killTimer === undefined) {
      try { child.kill('SIGTERM') } catch {}
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch {}
        }
      }, KILL_GRACE_MS)
      killTimer.unref?.()
      exitTimer = setTimeout(() => {
        exitTimer = undefined
        markClosed()
      }, KILL_GRACE_MS + EXIT_WAIT_GRACE_MS)
      exitTimer.unref?.()
    }
    return closed
  }
  const finish = (error: Error | null, result?: ProcessResult): void => {
    if (settled) return
    settled = true
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', abort)
    if (error === null) resolve(result!)
    else reject(error)
  }
  const abort = (): void => {
    const exited = stop()
    finish(new ProcessError(`${label} command aborted: ${String(options.signal?.reason ?? 'cancelled')}`, 'aborted', exited))
  }
  const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
    if (settled) return
    outputBytes += chunk.byteLength
    if (outputBytes > maxOutputBytes) {
      const exited = stop()
      finish(new ProcessError(`${label} output exceeded ${maxOutputBytes} bytes`, 'output-limit', exited))
      return
    }
    if (target === 'stdout') stdout += stdoutDecoder.write(chunk)
    else stderr += stderrDecoder.write(chunk)
  }

  child.stdout.on('data', (chunk: Buffer) => { append('stdout', chunk) })
  child.stderr.on('data', (chunk: Buffer) => { append('stderr', chunk) })
  child.on('error', (error) => {
    clearStopTimers()
    markClosed()
    finish(new ProcessError(`failed to launch ${label} (${JSON.stringify(command)}): ${error.message}`, 'launch'))
  })
  child.on('close', (exitCode, signal) => {
    clearStopTimers()
    markClosed()
    stdout += stdoutDecoder.end()
    stderr += stderrDecoder.end()
    finish(null, { stdout, stderr, exitCode, ...(signal === null || signal === undefined ? {} : { signal }) })
  })

  const timeout = setTimeout(() => {
    const exited = stop()
    finish(new ProcessError(`${label} did not respond within ${options.timeoutMs}ms`, 'timeout', exited))
  }, options.timeoutMs)
  if (options.signal?.aborted === true) abort()
  else options.signal?.addEventListener('abort', abort, { once: true })
})

function directory(raw?: string): string | undefined {
  if (!raw) return
  let value = raw.trim()
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replaceAll('\\\\', '\\')
  else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1)
  if (/[\x00-\x1f]/u.test(value)) return
  return /^[a-z]:[\\/]/iu.test(value) || parse(value).root === '/' ? value : undefined
}

function yamlDirectory(raw?: string): string | undefined {
  if (!raw) return
  const trimmed = raw.trim()
  if (trimmed.startsWith('"')) {
    const match = trimmed.match(/^"((?:[^"\\]|\\.)*)"(?:[ \t]*(?:#.*)?)?$/u)
    return match === null ? undefined : directory(`"${match[1]!}"`)
  }
  if (trimmed.startsWith("'")) {
    const match = trimmed.match(/^'((?:[^']|'')*)'(?:[ \t]*(?:#.*)?)?$/u)
    return match === null ? undefined : directory(`'${match[1]!.replaceAll("''", "'")}'`)
  }
  return directory(trimmed.replace(/[ \t]+#.*$/u, ''))
}

function settings(file: string): string {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

function joinPlatform(base: string, ...parts: string[]): string {
  return /^[a-z]:[\\/]/iu.test(base) ? win32.join(base, ...parts) : join(base, ...parts)
}

function normalizeWindowsComparable(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase()
}

function safeBigIntStat(path: string) {
  try { return statSync(path, { bigint: true }) } catch { return undefined }
}

function pathExists(path: string): boolean {
  try { statSync(path); return true } catch { return false }
}

export function isWindowsNvmShimExecutable(candidate: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (win32.extname(candidate).toLowerCase() !== '.exe') return false
  const dir = win32.dirname(candidate)
  const dirName = win32.basename(dir).toLowerCase()
  const parent = win32.dirname(dir)
  const parentName = win32.basename(parent).toLowerCase()
  const variables = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const get = (name: string) => directory(variables.get(name))
  const nvmHome = get('NVM_HOME')
  const nvmSymlink = get('NVM_SYMLINK')
  if (dirName === '.nodejs') {
    const normalizedDir = normalizeWindowsComparable(dir)
    if (parentName === 'nvm') return true
    if (nvmSymlink !== undefined && normalizedDir === normalizeWindowsComparable(nvmSymlink)) return true
    if (nvmHome !== undefined && normalizeWindowsComparable(parent) === normalizeWindowsComparable(nvmHome)) return true
    const markers = [
      joinPlatform(dir, 'proxy.exe'),
      joinPlatform(dir, 'reshim.exe'),
      joinPlatform(parent, 'proxy.exe'),
      joinPlatform(parent, 'reshim.exe'),
      joinPlatform(parent, 'nvm.exe'),
      joinPlatform(parent, 'settings.txt'),
      joinPlatform(parent, '.shim'),
    ]
    if (markers.some(pathExists)) return true
  }
  const targetStat = safeBigIntStat(candidate)
  if (targetStat === undefined || targetStat.ino === 0n) return false
  const normalizedCandidate = normalizeWindowsComparable(candidate)
  const proxyCandidates = [
    joinPlatform(dir, 'proxy.exe'),
    joinPlatform(parent, 'proxy.exe'),
    joinPlatform(parent, '.shim', 'proxy.exe'),
    joinPlatform(dir, '.shim', 'proxy.exe'),
    ...(nvmHome === undefined ? [] : [joinPlatform(nvmHome, 'proxy.exe'), joinPlatform(nvmHome, '.shim', 'proxy.exe')]),
    ...(dirName === '.nodejs' ? [joinPlatform(dir, 'npm.exe'), joinPlatform(dir, 'npx.exe'), joinPlatform(dir, 'pnpm.exe')] : []),
  ]
  for (const proxy of proxyCandidates) {
    if (normalizeWindowsComparable(proxy) === normalizedCandidate) continue
    const proxyStat = safeBigIntStat(proxy)
    if (proxyStat !== undefined && proxyStat.dev === targetStat.dev && proxyStat.ino === targetStat.ino) return true
  }
  return false
}

export function configuredWindowsBins(env: NodeJS.ProcessEnv, home: string): string[] {
  const variables = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const get = (name: string) => directory(variables.get(name))
  const user = settings(get('NPM_CONFIG_USERCONFIG') ?? join(home, '.npmrc'))
  const xdg = get('XDG_CONFIG_HOME')
  const local = get('LOCALAPPDATA') ?? join(home, 'AppData', 'Local')
  const roaming = get('APPDATA')
  const pnpmConfigHome = get('PNPM_CONFIG_HOME')
  const pnpmDirs = pnpmConfigHome !== undefined
    ? [pnpmConfigHome]
    : xdg !== undefined
      ? [join(xdg, 'pnpm')]
      : [...new Set([join(local, 'pnpm', 'config'), ...(roaming === undefined ? [] : [join(roaming, 'pnpm', 'config')])])]
  const globalBin = /^[ \t]*global-bin-dir[ \t]*=[ \t]*(.+)$/imu
  const yamlGlobalBin = /^[ \t]*(?:globalBinDir|global-bin-dir)[ \t]*:[ \t]*(.+)$/imu
  const prefix = /^[ \t]*prefix[ \t]*=[ \t]*(.+)$/imu
  const yarnPrefixLine = /^[ \t]*prefix(?:[ \t]*=[ \t]*|[ \t]+)(.+)$/imu
  const nvm = get('NVM_SYMLINK')
  const global = get('NPM_CONFIG_GLOBALCONFIG') ?? (nvm && join(nvm, 'etc', 'npmrc'))
  const pnpmYamlBin = pnpmDirs.map(dir => yamlDirectory(settings(join(dir, 'config.yaml')).match(yamlGlobalBin)?.[1])).find(value => value !== undefined)
  const pnpmRcBin = pnpmDirs.map(dir => directory(settings(join(dir, 'rc')).match(globalBin)?.[1])).find(value => value !== undefined)
  const pnpmBin = get('PNPM_CONFIG_GLOBAL_BIN_DIR') ?? get('NPM_CONFIG_GLOBAL_BIN_DIR')
    ?? pnpmYamlBin ?? directory(user.match(globalBin)?.[1]) ?? pnpmRcBin
  const npmBin = get('NPM_CONFIG_PREFIX') ?? directory(user.match(prefix)?.[1]) ?? (global && directory(settings(global).match(prefix)?.[1]))
  const yarnPrefix = get('YARN_PREFIX') ?? yamlDirectory(settings(join(home, '.yarnrc')).match(yarnPrefixLine)?.[1])
  const yarnBins = yarnPrefix === undefined ? [] : [joinPlatform(yarnPrefix, 'bin'), yarnPrefix]
  return [...new Set([pnpmBin, npmBin, ...yarnBins].filter((path): path is string => path !== undefined))]
}
