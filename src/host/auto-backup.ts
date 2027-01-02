import type { MnemonSyncAutoBackup, MnemonSyncFailureReason } from './protocol.ts'
import type { LiveMnemonRuntime } from './runtime.ts'

const BUSY_MESSAGE = 'another Mnemon sync operation is still running'

const MINUTE_MS = 60_000
const MAX_TIMER_MS = 2_147_483_647
const MAX_DATE_MS = 8_640_000_000_000_000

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
    const available = Number.isFinite(minutes) && minutes > 0 && !this.stopped
    const validNextRun = this.nextRunAt !== undefined && Number.isFinite(this.nextRunAt) && Math.abs(this.nextRunAt) <= MAX_DATE_MS
    return {
      available,
      ...(this.lastAt === undefined ? {} : { lastAt: this.lastAt }),
      ...(!validNextRun || !available ? {} : { nextAt: new Date(this.nextRunAt!).toISOString() }),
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
    const nowMs = this.now().getTime()
    if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isFinite(nowMs)) { this.nextRunAt = undefined; return }
    const persisted = hasRepository ? this.persistedLastRunAt(nowMs) : undefined
    const baseline = this.lastAttemptAt !== undefined && Number.isFinite(this.lastAttemptAt) && this.lastAttemptAt <= nowMs
      ? persisted === undefined ? this.lastAttemptAt : Math.max(persisted, this.lastAttemptAt)
      : persisted ?? nowMs
    const rawWaitMs = baseline + minutes * MINUTE_MS - nowMs
    const waitMs = Math.max(0, rawWaitMs)
    const nextRunAt = nowMs + waitMs
    if (!Number.isFinite(rawWaitMs) || !Number.isFinite(nextRunAt)) { this.nextRunAt = undefined; return }
    this.nextRunAt = nextRunAt
    this.armTimer(waitMs)
  }

  private armTimer(remainingMs: number): void {
    if (!Number.isFinite(remainingMs)) return
    const chunkMs = Math.min(MAX_TIMER_MS, Math.max(0, remainingMs))
    const leftoverMs = remainingMs - chunkMs
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.stopped || !this.ready || this.running) return
      if (leftoverMs > 0) this.armTimer(leftoverMs)
      else void this.run()
    }, chunkMs)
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
