import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, parse } from 'node:path'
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
  constructor(message: string, readonly reason: ProcessFailureReason) {
    super(message)
    this.name = 'ProcessError'
  }
}

export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024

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

  const stop = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, 1500)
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
    stop()
    finish(new ProcessError(`${label} command aborted: ${String(options.signal?.reason ?? 'cancelled')}`, 'aborted'))
  }
  const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
    if (settled) return
    outputBytes += chunk.byteLength
    if (outputBytes > maxOutputBytes) {
      stop()
      finish(new ProcessError(`${label} output exceeded ${maxOutputBytes} bytes`, 'output-limit'))
      return
    }
    if (target === 'stdout') stdout += stdoutDecoder.write(chunk)
    else stderr += stderrDecoder.write(chunk)
  }

  child.stdout.on('data', (chunk: Buffer) => { append('stdout', chunk) })
  child.stderr.on('data', (chunk: Buffer) => { append('stderr', chunk) })
  child.on('error', (error) => {
    finish(new ProcessError(`failed to launch ${label} (${JSON.stringify(command)}): ${error.message}`, 'launch'))
  })
  child.on('close', (exitCode, signal) => {
    if (killTimer !== undefined) clearTimeout(killTimer)
    stdout += stdoutDecoder.end()
    stderr += stderrDecoder.end()
    finish(null, { stdout, stderr, exitCode, ...(signal === null || signal === undefined ? {} : { signal }) })
  })

  const timeout = setTimeout(() => {
    stop()
    finish(new ProcessError(`${label} did not respond within ${options.timeoutMs}ms`, 'timeout'))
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

function settings(file: string): string {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

export function configuredWindowsBins(env: NodeJS.ProcessEnv, home: string): string[] {
  const variables = new Map(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]))
  const get = (name: string) => directory(variables.get(name))
  const user = settings(get('NPM_CONFIG_USERCONFIG') ?? join(home, '.npmrc'))
  const xdg = get('XDG_CONFIG_HOME')
  const pnpm = get('PNPM_CONFIG_HOME') ?? (xdg
    ? join(xdg, 'pnpm')
    : join(get('LOCALAPPDATA') ?? join(home, 'AppData', 'Local'), 'pnpm', 'config'))
  const globalBin = /^[ \t]*global-bin-dir[ \t]*=[ \t]*(.+)$/imu
  const prefix = /^[ \t]*prefix[ \t]*=[ \t]*(.+)$/imu
  const nvm = get('NVM_SYMLINK')
  const global = get('NPM_CONFIG_GLOBALCONFIG') ?? (nvm && join(nvm, 'etc', 'npmrc'))
  const pnpmBin = get('PNPM_CONFIG_GLOBAL_BIN_DIR') ?? get('NPM_CONFIG_GLOBAL_BIN_DIR')
    ?? directory(settings(join(pnpm, 'config.yaml')).match(/^globalBinDir:[ \t]*(.+)$/mu)?.[1])
    ?? directory(user.match(globalBin)?.[1]) ?? directory(settings(join(pnpm, 'rc')).match(globalBin)?.[1])
  const npmBin = get('NPM_CONFIG_PREFIX') ?? directory(user.match(prefix)?.[1]) ?? (global && directory(settings(global).match(prefix)?.[1]))
  return [pnpmBin, npmBin].filter((path): path is string => path !== undefined)
}
