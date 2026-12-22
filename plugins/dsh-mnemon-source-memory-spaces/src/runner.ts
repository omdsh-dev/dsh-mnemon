import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MEMORY_SPACE_ID_PATTERN, MNEMON_ACTIVE_STORE_FILE, type JsonValue } from './contracts.ts'
import type { ResolvedMemorySpacesConfig as ResolvedConfig } from './config.ts'
import { ProcessError, runProcess, type ProcessFailureReason, type ProcessOptions, type ProcessRunner } from './providers/process.ts'
import { withMemoryStorageLock } from 'dsh-mnemon/extension-sdk'
import { embeddingApiKey, type EmbeddingCredentialReader } from './embedding-credentials.ts'
import { findMnemonCommand, invalidateMnemonCommandCache, isMnemonExecutable, mnemonNpmPackageVersion, resolveMnemonInvocation } from './native-cli.ts'

export type MnemonCliFailure = ProcessFailureReason | 'no-database' | 'crash'

export class MnemonCliError extends Error {
  constructor(message: string, readonly reason?: MnemonCliFailure) {
    super(message)
    this.name = 'MnemonCliError'
  }
}

export interface MnemonRunOptions {
  signal?: AbortSignal
  globalFlags?: boolean
  store?: string
  maxOutputBytes?: number
  timeoutMs?: number
  database?: string
}

export interface MnemonTextCommand {
  args: readonly string[]
  options?: MnemonRunOptions
}

export interface MnemonRunner {
  readonly command: string
  readonly commandFound: boolean
  runJson(args: readonly string[], options?: MnemonRunOptions): Promise<JsonValue>
  runText(args: readonly string[], options?: MnemonRunOptions): Promise<string>
  runTextBatch(commands: readonly MnemonTextCommand[]): Promise<string[]>
  effectiveDataDir(): string
  persistedStore(): string
  effectiveStore(): string
}

const EMBEDDING_ENVIRONMENT_KEYS = new Set(['MNEMON_EMBED_ENDPOINT', 'MNEMON_EMBED_MODEL', 'MNEMON_EMBED_API_KEY', 'MNEMON_EMBED_PROTOCOL'])
const VALUE_GLOBAL_FLAGS = new Set(['--data-dir', '--embed-model', '--store'])
const VERSION_PROBE_TIMEOUT_MS = 3_000
const UPGRADE_CLI_HINT = 'Upgrade @mnemon-dev/mnemon (npm install -g @mnemon-dev/mnemon@latest) or point MNEMON_CLI_PATH or mnemon.cliPath to a working binary.'

function inspectCommand(args: readonly string[]): { command?: string; readonly: boolean; store?: string; hasDataDir: boolean } {
  let readonly = false
  let store: string | undefined
  let hasDataDir = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '--') break
    if (arg === '--readonly' || arg === '--readonly=true') {
      readonly = true
      continue
    }
    if (arg === '--readonly=false') {
      readonly = false
      continue
    }
    if (arg === '--store') {
      store = args[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('--store=')) {
      store = arg.slice('--store='.length)
      continue
    }
    if (arg === '--data-dir') {
      hasDataDir = true
      index += 1
      continue
    }
    if (arg.startsWith('--data-dir=')) {
      hasDataDir = true
      continue
    }
    if (VALUE_GLOBAL_FLAGS.has(arg)) {
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    return {
      command: arg,
      readonly,
      hasDataDir,
      ...(store === undefined ? {} : { store }),
    }
  }
  return {
    readonly,
    hasDataDir,
    ...(store === undefined ? {} : { store }),
  }
}

const WINDOWS_NTSTATUS_NAMES = new Map<number, string>([
  [0xC0000005, 'STATUS_ACCESS_VIOLATION'],
  [0xC000001D, 'STATUS_ILLEGAL_INSTRUCTION'],
  [0xC000007B, 'STATUS_INVALID_IMAGE_FORMAT'],
  [0xC00000FD, 'STATUS_STACK_OVERFLOW'],
  [0xC0000135, 'STATUS_DLL_NOT_FOUND'],
  [0xC0000139, 'STATUS_ENTRYPOINT_NOT_FOUND'],
  [0xC0000142, 'STATUS_DLL_INIT_FAILED'],
  [0xC0000409, 'STATUS_STACK_BUFFER_OVERRUN'],
])

function windowsNtStatus(exitCode: number | null): { hex: string; name?: string } | undefined {
  if (exitCode === null || !Number.isInteger(exitCode)) return undefined
  if (exitCode >= 0 && exitCode < 0xC0000000) return undefined
  if (exitCode < 0 && (exitCode < -0x40000000 || exitCode > -0x30000001)) return undefined
  const code = exitCode >>> 0
  if (code < 0xC0000000 || code > 0xCFFFFFFF) return undefined
  const hex = `0x${code.toString(16).toUpperCase().padStart(8, '0')}`
  const name = WINDOWS_NTSTATUS_NAMES.get(code)
  return name === undefined ? { hex } : { hex, name }
}

function parseCliVersion(stdout: string): string | undefined {
  const first = stdout.trim().split(/\r?\n/u)[0]?.trim()
  if (first === undefined || first === '') return undefined
  const version = first.replace(/^mnemon version\s+/iu, '').trim()
  return /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version) ? version.replace(/^v/u, '') : undefined
}

function singleLineExcerpt(value: string, maxChars = 200): string {
  const line = value.split(/\r?\n/u).map(part => part.trim()).find(part => part !== '') ?? ''
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`
}

function formatExitSummary(exitCode: number | null, signal?: NodeJS.Signals | null): { summary: string; crashed: boolean } {
  if (signal !== undefined && signal !== null) return { summary: `signal ${signal}`, crashed: true }
  const ntStatus = windowsNtStatus(exitCode)
  if (ntStatus !== undefined) {
    const decoded = ntStatus.name === undefined ? ntStatus.hex : `${ntStatus.hex} ${ntStatus.name}`
    return { summary: `exit ${String(exitCode)} (${decoded})`, crashed: true }
  }
  if (exitCode === null) return { summary: 'no exit code', crashed: true }
  return { summary: `exit ${String(exitCode)}`, crashed: false }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new MnemonCliError(`mnemon command aborted: ${String(signal.reason ?? 'cancelled')}`, 'aborted')
}

function formatCliIdentity(command: string, version?: string): string {
  return version === undefined ? `CLI: ${JSON.stringify(command)}` : `CLI: ${JSON.stringify(command)}, version ${version}`
}

function processFailureMessage(error: unknown, args: readonly string[]): string {
  const detail = error instanceof Error ? error.message : String(error)
  const reason = error instanceof ProcessError ? error.reason : 'launch'
  const command = args.find(arg => !arg.startsWith('-'))
  if (reason === 'output-limit') return `mnemon ${command ?? 'command'} stopped: ${detail.replace(/^mnemon /u, '')}`
  if (reason === 'timeout' && command !== undefined) return detail.replace(/^mnemon /u, `mnemon ${command} `)
  if (reason !== 'launch') return detail
  const hint = process.platform === 'win32'
    ? 'Install Mnemon with npm install -g @mnemon-dev/mnemon, pnpm add -g @mnemon-dev/mnemon, or yarn global add @mnemon-dev/mnemon, or use the official Windows release. Ensure DSH can see PATH or PNPM_HOME, or set MNEMON_CLI_PATH or mnemon.cliPath to its absolute path.'
    : 'Install Mnemon and ensure "mnemon" is on PATH, or set MNEMON_CLI_PATH or mnemon.cliPath.'
  return `${detail}. ${hint}`
}

function withoutEmbeddingSettings(apiKeyEnv?: string): NodeJS.ProcessEnv {
  const credential = apiKeyEnv?.toUpperCase()
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => {
    const name = key.toUpperCase()
    return name !== credential && !EMBEDDING_ENVIRONMENT_KEYS.has(name)
  }))
}

async function processEnvironment(config: ResolvedConfig, read?: EmbeddingCredentialReader): Promise<NodeJS.ProcessEnv | undefined> {
  if (!config.embedding.enabled) return undefined
  return {
    ...withoutEmbeddingSettings(),
    MNEMON_EMBED_ENDPOINT: config.embedding.endpoint,
    MNEMON_EMBED_MODEL: config.embedding.model,
    MNEMON_EMBED_API_KEY: await embeddingApiKey(config.embedding, read),
    ...(config.embedding.protocol === 'auto' ? {} : { MNEMON_EMBED_PROTOCOL: config.embedding.protocol }),
  }
}

export function createRunner(config: ResolvedConfig, processRunner: ProcessRunner = runProcess, readCredential?: EmbeddingCredentialReader): MnemonRunner {
  const currentCommand = (): string => findMnemonCommand(config) ?? config.cliPath ?? 'mnemon'

  const globalArgs = (store?: string): string[] => {
    const args = ['--data-dir', effectiveDataDir()]
    if (store !== undefined) args.push('--store', store)
    else if (config.store !== undefined) args.push('--store', config.store)
    return args
  }
  const effectiveDataDir = (): string => config.dataDir!
  const persistedStore = (): string => {
    const active = join(effectiveDataDir(), MNEMON_ACTIVE_STORE_FILE)
    if (existsSync(active)) {
      try {
        const value = readFileSync(active, 'utf8').trim()
        if (MEMORY_SPACE_ID_PATTERN.test(value)) return value
      } catch {
      }
    }
    return 'default'
  }
  const launch = async (
    args: readonly string[],
    options: MnemonRunOptions = {},
  ): Promise<string> => {
    throwIfAborted(options.signal)
    if (options.database !== undefined && !existsSync(options.database)) throw new MnemonCliError(`mnemon ${args.find(arg => !arg.startsWith('-')) ?? 'command'}: no database at ${options.database}`, 'no-database')
    const argv = options.globalFlags === false ? [...args] : [...globalArgs(options.store), ...args]
    const environment = await processEnvironment(config, readCredential)
    const embeddingKey = (environment ?? process.env).MNEMON_EMBED_API_KEY
    const safeError = (message: string): string => embeddingKey ? message.replaceAll(embeddingKey, '[redacted]') : message
    const processOptions: ProcessOptions = {
      timeoutMs: options.timeoutMs ?? config.timeoutMs,
      ...(environment === undefined ? {} : { env: environment }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
    }
    const resolvedCommand = currentCommand()
    const probeVersion = async (): Promise<{ ok: boolean; version?: string; detail?: string }> => {
      try {
        const probe = resolveMnemonInvocation(resolvedCommand, ['--version'], withoutEmbeddingSettings(config.embedding.apiKeyEnv))
        const probeOptions: ProcessOptions = {
          timeoutMs: Math.min(options.timeoutMs ?? config.timeoutMs, VERSION_PROBE_TIMEOUT_MS),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(probe.env === undefined ? {} : { env: probe.env }),
        }
        const probeResult = await processRunner(probe.command, probe.args, probeOptions)
        if (probeResult.exitCode === 0) {
          const version = parseCliVersion(probeResult.stdout)
          if (version !== undefined) return { ok: true, version }
          const detail = singleLineExcerpt(safeError(probeResult.stdout || probeResult.stderr))
          return { ok: false, detail: detail === '' ? 'unrecognized version output' : detail }
        }
        const probeExit = formatExitSummary(probeResult.exitCode, probeResult.signal)
        const probeOutput = singleLineExcerpt(safeError(probeResult.stderr.trim() || probeResult.stdout.trim()))
        return {
          ok: false,
          detail: probeOutput === '' ? `--version failed with ${probeExit.summary}` : `--version failed with ${probeExit.summary}: ${probeOutput}`,
        }
      } catch (probeError) {
        const detail = singleLineExcerpt(safeError(probeError instanceof Error ? probeError.message : String(probeError)))
        return { ok: false, ...(detail === '' ? {} : { detail: `--version failed: ${detail}` }) }
      }
    }
    let result
    try {
      const invocation = resolveMnemonInvocation(resolvedCommand, argv, environment)
      result = await processRunner(invocation.command, invocation.args,
        { ...processOptions, ...(invocation.env === undefined ? {} : { env: invocation.env }) })
    } catch (error) {
      const reason = error instanceof ProcessError ? error.reason : 'launch'
      if (reason === 'launch') invalidateMnemonCommandCache()
      throw new MnemonCliError(safeError(processFailureMessage(error, args)), reason)
    }
    if (result.exitCode !== 0) {
      throwIfAborted(options.signal)
      const output = safeError(result.stderr.trim() || result.stdout.trim())
      const { summary, crashed } = formatExitSummary(result.exitCode, result.signal)
      if (!crashed && output !== '') {
        throw new MnemonCliError(`mnemon ${args.join(' ')} exited ${String(result.exitCode)}: ${output}`)
      }
      invalidateMnemonCommandCache()
      const isVersionCheck = args.length === 1 && args[0] === '--version'
      const probe = isVersionCheck ? { ok: false } : await probeVersion()
      throwIfAborted(options.signal)
      const version = probe.version ?? parseCliVersion(mnemonNpmPackageVersion(resolvedCommand) ?? '')
      const identity = formatCliIdentity(resolvedCommand, version)
      const command = args[0] === 'store' ? args.join(' ') : args.find(arg => !arg.startsWith('-')) ?? args[0]
      if (crashed) {
        const detail = output === '' ? '' : `: ${singleLineExcerpt(output)}`
        const message = !probe.ok
          ? `mnemon ${command} failed: Mnemon CLI crashed on startup with ${summary}${detail} (${identity}). ${UPGRADE_CLI_HINT}`
          : `mnemon ${command} crashed with ${summary}${detail} (${identity}). ${UPGRADE_CLI_HINT}`
        throw new MnemonCliError(message, 'crash')
      }
      if (!probe.ok) {
        const cause = probe.detail === undefined ? `exited ${String(result.exitCode)}: no output` : `exited ${String(result.exitCode)}; ${probe.detail}`
        throw new MnemonCliError(`mnemon ${command} failed: Mnemon CLI could not start (${cause}) (${identity}). ${UPGRADE_CLI_HINT}`, 'crash')
      }
      throw new MnemonCliError(`mnemon ${command} exited ${String(result.exitCode)}: no output (${identity})`)
    }
    return result.stdout
  }

  const execute = (
    args: readonly string[],
    options: MnemonRunOptions = {},
  ): Promise<string> => {
    const dataDir = effectiveDataDir()
    const info = inspectCommand(args)
    if (info.command === 'store') {
      return withMemoryStorageLock(dataDir, () => launch(args, options))
    }
    if (options.globalFlags === false) {
      return withMemoryStorageLock(dataDir, () => launch(args, options), { mode: 'shared' })
    }
    const targetStore = info.store ?? options.store ?? config.store
    if (!info.hasDataDir && targetStore !== undefined && MEMORY_SPACE_ID_PATTERN.test(targetStore)) {
      const storeDir = join(dataDir, 'data', targetStore)
      const storeMode = info.readonly ? 'shared' : 'exclusive'
      return withMemoryStorageLock(
        dataDir,
        () => withMemoryStorageLock(storeDir, () => launch(args, options), { mode: storeMode }),
        { mode: 'shared' },
      )
    }
    return withMemoryStorageLock(dataDir, () => launch(args, options))
  }

  return {
    get command() { return currentCommand() },
    get commandFound() {
      const found = findMnemonCommand(config)
      if (found === undefined) return false
      return config.cliPath !== undefined && (config.cliPath.includes('/') || config.cliPath.includes('\\'))
        ? isMnemonExecutable(found)
        : true
    },
    async runJson(args, options) {
      const stdout = await execute(args, options)
      try {
        return JSON.parse(stdout) as JsonValue
      } catch {
        throw new MnemonCliError(`mnemon ${args.join(' ')} returned invalid JSON`)
      }
    },
    runText: execute,
    runTextBatch(commands) {
      return withMemoryStorageLock(effectiveDataDir(), async () => {
        const outputs: string[] = []
        for (const command of commands) outputs.push(await launch(command.args, command.options))
        return outputs
      })
    },
    effectiveDataDir() {
      return effectiveDataDir()
    },
    persistedStore() {
      return persistedStore()
    },
    effectiveStore() {
      if (config.store !== undefined) return config.store
      const fromEnvironment = process.env.MNEMON_STORE?.trim()
      if (fromEnvironment !== undefined && fromEnvironment !== '') return fromEnvironment
      return persistedStore()
    },
  }
}
