import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export interface ProcessResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

export interface ProcessOptions {
  signal?: AbortSignal | undefined
  timeoutMs: number
  killGraceMs?: number | undefined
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

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const DEFAULT_KILL_GRACE_MS = 1_500
const MAX_TIMER_MS = 2_147_483_647

function clampTimerMs(value: number, minimum = 0): number {
  if (!Number.isFinite(value)) return MAX_TIMER_MS
  return Math.min(MAX_TIMER_MS, Math.max(minimum, Math.trunc(value)))
}

export const runProcess: ProcessRunner = (command, args, options) => new Promise((resolve, reject) => {
  const label = options.label ?? 'mnemon'
  if (options.signal?.aborted === true) {
    reject(new Error(`${label} command aborted: ${String(options.signal.reason ?? 'cancelled')}`))
    return
  }
  const child = spawn(command, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const killGraceMs = clampTimerMs(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS, 0)
  let stdout = ''
  let stderr = ''
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')
  let outputBytes = 0
  let settled = false
  let killTimer: NodeJS.Timeout | undefined

  const clearKillTimer = (): void => {
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  }

  const stop = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (killTimer !== undefined) return
    child.kill('SIGTERM')
    killTimer = setTimeout(() => {
      killTimer = undefined
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, killGraceMs)
    killTimer.unref?.()
  }
  const onStdout = (chunk: Buffer): void => { append('stdout', chunk) }
  const onStderr = (chunk: Buffer): void => { append('stderr', chunk) }
  const detachStreams = (): void => {
    child.stdout.removeListener('data', onStdout)
    child.stderr.removeListener('data', onStderr)
    ;(child.stdout as { resume?: () => void }).resume?.()
    ;(child.stderr as { resume?: () => void }).resume?.()
  }
  const finish = (error: Error | null, result?: ProcessResult): void => {
    if (settled) return
    settled = true
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', abort)
    if (error === null) {
      resolve(result!)
    } else {
      detachStreams()
      reject(error)
    }
  }
  const abort = (): void => {
    stop()
    finish(new Error(`${label} command aborted: ${String(options.signal?.reason ?? 'cancelled')}`))
  }
  const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
    if (settled) return
    outputBytes += chunk.byteLength
    if (outputBytes > maxOutputBytes) {
      stop()
      finish(new Error(`${label} output exceeded ${maxOutputBytes} bytes`))
      return
    }
    if (target === 'stdout') stdout += stdoutDecoder.write(chunk)
    else stderr += stderrDecoder.write(chunk)
  }

  child.stdout.on('error', () => {})
  child.stderr.on('error', () => {})
  child.stdout.on('data', onStdout)
  child.stderr.on('data', onStderr)
  child.on('error', (error) => {
    clearKillTimer()
    finish(new Error(`failed to launch ${label} (${JSON.stringify(command)}): ${error.message}`))
  })
  child.on('close', (exitCode) => {
    clearKillTimer()
    if (!settled) {
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      finish(null, { stdout, stderr, exitCode })
    }
  })

  const timeout = setTimeout(() => {
    stop()
    finish(new Error(`${label} did not respond within ${options.timeoutMs}ms`))
  }, clampTimerMs(options.timeoutMs, 1))
  options.signal?.addEventListener('abort', abort, { once: true })
})
