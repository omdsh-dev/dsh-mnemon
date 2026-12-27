import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { JsonValue } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import type { MemorySpaceAuthority } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import { ProcessError, runProcess, type ProcessRunner } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import type { Insight, MemoryBody as MemorySpace, MemoryGraphSnapshot, MemoryListRequest, MemoryProviderConnection, RememberRequest, SearchRequest } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import type { MemoryProviderAdapter, ProviderBodyStatus as ProviderSpaceStatus, ProviderMemorySpace, ProviderSearchResult } from 'dsh-mnemon-source-memory-spaces/provider-sdk'
import { resolveByteRoverInvocation } from './cli.ts'

interface StatusProbe {
  controller: AbortController
  result: Promise<ProviderSpaceStatus>
  readers: number
}

interface ByteRoverProviderOptions {
  process?: ProcessRunner
  queryTimeoutMs?: number
  curateTimeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function parseJsonStatusOutput(stdout: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(stdout) }
  } catch {
    const lines = stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
    if (lines.length <= 1) return { ok: false }
    let last: unknown
    for (const line of lines) {
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { return { ok: false } }
      if (!isRecord(parsed)) return { ok: false }
      last = parsed
    }
    return { ok: true, value: last }
  }
}

function parseByteRoverStatus(stdout: string): ProviderSpaceStatus {
  if (stdout === '') return { healthy: false, error: 'ByteRover status returned empty output.' }
  const parsed = parseJsonStatusOutput(stdout)
  if (!parsed.ok) return { healthy: false, error: 'ByteRover status returned invalid JSON.' }
  const payload = parsed.value
  if (!isRecord(payload) || payload.command !== 'status' || typeof payload.success !== 'boolean') {
    return { healthy: false, error: 'ByteRover status returned an unrecognized response.' }
  }
  const data = isRecord(payload.data) ? payload.data : undefined
  if (!payload.success) {
    const error = nonEmptyString(data?.error)
      ?? nonEmptyString(payload.error)
      ?? nonEmptyString(payload.message)
      ?? 'ByteRover status reported a failure.'
    return { healthy: false, error }
  }
  if (data === undefined) return { healthy: false, error: 'ByteRover status returned an unrecognized response.' }
  return { healthy: true }
}

export class ByteRoverProvider implements MemoryProviderAdapter {
  readonly id = 'byterover' as const
  readonly scoreSemantics = Object.freeze({ kind: 'provider-native' as const })
  private readonly process: ProcessRunner
  private readonly queryTimeoutMs: number
  private readonly curateTimeoutMs: number
  private readonly statusCache = new Map<string, { checkedAt: number; value: ProviderSpaceStatus }>()
  private readonly statusInFlight = new Map<string, StatusProbe>()

  constructor(private readonly memorySpaces: MemorySpaceAuthority, options: ByteRoverProviderOptions = {}) {
    this.process = options.process ?? runProcess
    this.queryTimeoutMs = options.queryTimeoutMs ?? 10_000
    this.curateTimeoutMs = options.curateTimeoutMs ?? 120_000
  }

  async discover(connection: MemoryProviderConnection): Promise<ProviderMemorySpace[]> {
    const configured = String(connection.defaultDirectory ?? '').trim()
    const existingDirectory = this.memorySpaces.list()
      .find(body => (body.provider.typeId ?? body.provider.id) === this.id)?.provider.settings.workingDirectory
    const directory = configured === ''
      ? String(existingDirectory ?? '').trim() || join(this.memorySpaces.runner.effectiveDataDir(), 'state', 'byterover', 'default')
      : isAbsolute(configured)
        ? configured
        : resolve(this.memorySpaces.runner.effectiveDataDir(), configured)
    return [{
      externalId: directory,
      name: basename(directory) || 'ByteRover',
      description: `ByteRover knowledge directory at ${directory}`,
      connection: { workingDirectory: directory },
    }]
  }

  async status(body: MemorySpace, signal?: AbortSignal): Promise<ProviderSpaceStatus> {
    const aborted = { healthy: false, error: 'ByteRover status check cancelled.' }
    if (signal?.aborted) return aborted
    const cached = this.statusCache.get(body.id)
    if (!signal && cached && Date.now() - cached.checkedAt < 60_000) return cached.value
    const probe = this.statusInFlight.get(body.id) ?? this.startProbe(body)
    probe.readers++
    if (!signal) return probe.result
    return new Promise(resolve => {
      const cancel = () => {
        resolve(aborted)
        if (--probe.readers === 0) {
          if (this.statusInFlight.get(body.id) === probe) this.statusInFlight.delete(body.id)
          probe.controller.abort(signal.reason)
        }
      }
      signal.addEventListener('abort', cancel, { once: true })
      void probe.result.then(value => {
        signal.removeEventListener('abort', cancel)
        resolve(value)
      })
    })
  }

  private startProbe(body: MemorySpace): StatusProbe {
    const controller = new AbortController()
    const result = this.checkStatus(body, controller.signal).then(value => {
      if (this.statusInFlight.get(body.id) === probe) {
        this.statusInFlight.delete(body.id)
        if (value.healthy) this.statusCache.set(body.id, { checkedAt: Date.now(), value })
        else this.statusCache.delete(body.id)
      }
      return value
    })
    const probe = { controller, result, readers: 0 }
    this.statusInFlight.set(body.id, probe)
    return probe
  }

  invalidateStatus(memoryBodyId?: string): void {
    if (memoryBodyId === undefined) {
      this.statusCache.clear()
      this.statusInFlight.clear()
    } else {
      this.statusCache.delete(memoryBodyId)
      this.statusInFlight.delete(memoryBodyId)
    }
  }

  private async checkStatus(body: MemorySpace, signal?: AbortSignal): Promise<ProviderSpaceStatus> {
    try {
      const output = await this.run(body, ['status', '--format', 'json'], process.platform === 'win32' ? 30_000 : 15_000, signal)
      return parseByteRoverStatus(output)
    } catch (error) {
      if (process.platform === 'win32' && error instanceof ProcessError && error.reason === 'timeout') {
        return { healthy: false, error: 'ByteRover status timed out after 30s. Run brv status --format json in the configured working directory to check the local daemon, then reconnect.' }
      }
      return { healthy: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async search(body: MemorySpace, request: SearchRequest, signal?: AbortSignal): Promise<ProviderSearchResult> {
    const output = await this.run(body, ['query', '--', request.query.slice(0, 5_000)], this.queryTimeoutMs, signal)
    if (output.length < 20 || /^no relevant (?:context|memories)\b/iu.test(output)) {
      return { results: [], hint: 'ByteRover found no relevant memories.' }
    }
    const content = output.length > 8_000 ? `${output.slice(0, 8_000)}\n\n[... truncated]` : output
    return {
      results: [{
        id: `byterover:${createHash('sha256').update(content).digest('hex').slice(0, 24)}`,
        content,
        category: 'context',
        source: 'external',
      }],
    }
  }

  async graph(body: MemorySpace): Promise<MemoryGraphSnapshot> {
    this.connection(body)
    return { nodes: [], edges: [], generatedAt: new Date().toISOString() }
  }

  async list(body: MemorySpace, request: MemoryListRequest, signal?: AbortSignal): Promise<Insight[]> {
    if (request.query === undefined || request.query.trim() === '') {
      this.connection(body)
      return []
    }
    return (await this.search(body, {
      query: request.query,
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    }, signal)).results
  }

  async remember(body: MemorySpace, request: RememberRequest, signal?: AbortSignal): Promise<JsonValue> {
    await this.run(body, ['curate', '--', request.content], this.curateTimeoutMs, signal)
    this.invalidateStatus(body.id)
    return { action: 'stored', provider: this.id, summary: 'ByteRover curated the memory into its knowledge tree.' }
  }

  private connection(body: MemorySpace): Record<string, string | number | boolean> {
    if ((body.provider.typeId ?? body.provider.id) !== this.id) throw new Error(`ByteRover cannot serve provider ${body.provider.id}`)
    return this.memorySpaces.providerConnection(body.id, body.provider.id)
  }

  private async run(body: MemorySpace, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
    const connection = this.connection(body)
    const command = String(connection.cliPath ?? 'brv')
    const configuredDirectory = String(connection.workingDirectory ?? connection.defaultDirectory ?? '').trim()
    const defaultDirectory = join(this.memorySpaces.runner.effectiveDataDir(), 'state', 'byterover', 'default')
    const cwd = configuredDirectory === ''
      ? defaultDirectory
      : isAbsolute(configuredDirectory)
        ? configuredDirectory
        : resolve(this.memorySpaces.runner.effectiveDataDir(), configuredDirectory)
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const apiKey = String(connection.apiKey ?? '').trim()
    const invocation = resolveByteRoverInvocation(command, args, { ...process.env, ...(apiKey === '' ? {} : { BRV_API_KEY: apiKey }) }, cwd)
    const result = await this.process(invocation.command, invocation.args, {
      timeoutMs,
      maxOutputBytes: 256 * 1024,
      ...(signal === undefined ? {} : { signal }),
      cwd,
      label: 'ByteRover',
      env: invocation.env,
    })
    const stdout = result.stdout.trim()
    const stderr = result.stderr.trim()
    if (result.exitCode !== 0) throw new Error(stderr || stdout || `ByteRover exited with code ${String(result.exitCode)}`)
    return stdout
  }
}
