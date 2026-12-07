import type { MnemonSyncAutoBackup, MnemonSyncFailureReason } from './protocol.ts'
import type { LiveMnemonRuntime } from './runtime.ts'

const BUSY_MESSAGE = 'another Mnemon sync operation is still running'

const MINUTE_MS = 60_000

export class MnemonAutoBackupScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined
  private running = false
  private ready = false
  private stopped = false
  private generation = 0
  private lastAt: string | undefined
  private lastAttemptAt: number | undefined
  private nextRunAt: number | undefined
  private lastError: string | undefined
  private lastFailure: MnemonSyncFailureReason | undefined
  private lastCommit: string | undefined
  private lastPushed: boolean | undefined

  constructor(
    private readonly runtime: LiveMnemonRuntime,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(ready?: Promise<unknown>): () => void {
    const generation = ++this.generation
    this.stopped = false
    if (ready === undefined) {
      this.ready = true
      this.schedule()
    } else {
      this.ready = false
      void Promise.resolve(ready).then(
        () => { this.activate(generation) },
        () => { this.activate(generation) },
      )
    }
    return () => {
      if (this.generation !== generation) return
      this.stopped = true
      this.ready = false
      this.cancel()
    }
  }

  private activate(generation: number): void {
    if (this.stopped || this.ready || this.generation !== generation) return
    this.ready = true
    this.schedule()
  }

  refresh(): void {
    if (this.stopped) return
    this.lastAttemptAt = undefined
    this.cancel()
    this.schedule()
  }

  snapshot(): MnemonSyncAutoBackup {
    const { minutes } = this.readSettings()
    const available = minutes > 0 && !this.stopped
    return {
      available,
      ...(this.lastAt === undefined ? {} : { lastAt: this.lastAt }),
      ...(this.nextRunAt === undefined || !available ? {} : { nextAt: new Date(this.nextRunAt).toISOString() }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
      ...(this.lastError === undefined || this.lastFailure === undefined ? {} : { lastFailure: this.lastFailure }),
      ...(this.lastCommit === undefined ? {} : { lastCommit: this.lastCommit }),
      ...(this.lastPushed === undefined ? {} : { lastPushed: this.lastPushed }),
    }
  }

  private readSettings(): { minutes: number; hasRepository: boolean } {
    if (!this.runtime.config.syncEnabled) return { minutes: 0, hasRepository: false }
    try {
      const settings = this.runtime.sync.settings().read()
      return { minutes: settings.autoBackupMinutes, hasRepository: settings.repoUrl !== undefined }
    } catch {
      return { minutes: 0, hasRepository: false }
    }
  }

  private persistedLastRunAt(nowMs: number): number | undefined {
    const last = this.runtime.sync.lastRun()
    if (last === undefined) return undefined
    const at = Date.parse(last.at)
    return Number.isFinite(at) && at <= nowMs ? at : undefined
  }

  private schedule(): void {
    if (this.stopped || !this.ready || this.running || this.timer !== undefined) return
    const { minutes, hasRepository } = this.readSettings()
    if (minutes <= 0) {
      this.nextRunAt = undefined
      return
    }
    const nowMs = this.now().getTime()
    const intervalMs = minutes * MINUTE_MS
    const persisted = hasRepository ? this.persistedLastRunAt(nowMs) : undefined
    const baseline = this.lastAttemptAt !== undefined && this.lastAttemptAt <= nowMs
      ? persisted === undefined ? this.lastAttemptAt : Math.max(persisted, this.lastAttemptAt)
      : persisted ?? nowMs
    const waitMs = Math.max(0, baseline + intervalMs - nowMs)
    this.nextRunAt = nowMs + waitMs
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.run()
    }, waitMs)
  }

  private cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.nextRunAt = undefined
    this.controller?.abort()
    this.controller = undefined
  }

  private async run(): Promise<void> {
    if (this.stopped || this.running) return
    const sync = this.runtime.sync
    this.running = true
    const controller = new AbortController()
    this.controller = controller
    try {
      const settings = sync.settings().read()
      if (settings.repoUrl === undefined) {
        this.lastError = undefined
        this.lastFailure = undefined
      } else if (!this.runtime.config.writeEnabled) {
        this.lastError = 'dsh-mnemon is configured read-only'
        this.lastFailure = undefined
      } else {
        const result = await sync.push({ signal: controller.signal })
        this.lastAt = this.now().toISOString()
        this.lastCommit = result.commit
        this.lastPushed = result.pushed
        this.lastError = result.pushed ? undefined : result.committed ? result.reason : undefined
        this.lastFailure = this.lastError === undefined ? undefined : result.failure
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = error instanceof Error ? (error as { reason?: unknown }).reason : undefined
      if (!this.stopped && !controller.signal.aborted && reason !== 'busy' && !message.includes(BUSY_MESSAGE)) {
        this.lastError = message
        this.lastFailure = typeof reason === 'string' ? reason as MnemonSyncFailureReason : undefined
        console.warn('dsh-mnemon: automatic Git backup failed', error)
      }
    } finally {
      this.running = false
      if (this.controller === controller) this.controller = undefined
      if (!this.stopped && !controller.signal.aborted) this.lastAttemptAt = this.now().getTime()
      this.schedule()
    }
  }
}
