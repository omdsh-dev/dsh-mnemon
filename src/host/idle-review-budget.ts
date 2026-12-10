import type { IdleReviewGlobalDeferReason, LifecycleGlobalReviewBudgetSnapshot } from './protocol.ts'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MAX_DATE_MS = 8_640_000_000_000_000

export interface IdleReviewGlobalPolicy {
  maxConcurrent: number
  globalMaxPerHour: number
  globalMaxPerDay: number
}

export type IdleReviewBudgetAcquisition =
  | { acquired: true; release: () => void; cancel: () => void }
  | { acquired: false; reason: IdleReviewGlobalDeferReason; retryAt?: number }

interface AttemptRecord {
  readonly at: number
}

export class IdleReviewBudget {
  private active = 0
  private readonly attempts: AttemptRecord[] = []
  private readonly waiters = new Set<() => void>()

  tryAcquire(policy: IdleReviewGlobalPolicy, now = Date.now()): IdleReviewBudgetAcquisition {
    this.prune(now)
    const rate = this.rateBlock(policy, now)
    if (rate !== undefined) {
      return { acquired: false, reason: rate.reason, retryAt: rate.retryAt }
    }
    if (policy.maxConcurrent > 0 && this.active >= policy.maxConcurrent) {
      return { acquired: false, reason: 'concurrency' }
    }
    const entry: AttemptRecord = { at: now }
    this.insertAttempt(entry)
    this.active += 1
    let settled = false
    const finish = (keepAttempt: boolean) => {
      if (settled) return
      settled = true
      this.active = Math.max(0, this.active - 1)
      if (!keepAttempt) {
        const index = this.attempts.indexOf(entry)
        if (index >= 0) this.attempts.splice(index, 1)
      }
      this.notifyWaiters()
    }
    return {
      acquired: true,
      release: () => finish(true),
      cancel: () => finish(false),
    }
  }

  onSlotAvailable(listener: () => void): () => void {
    this.waiters.add(listener)
    return () => { this.waiters.delete(listener) }
  }

  clearWaiters(): void {
    this.waiters.clear()
  }

  snapshot(policy: IdleReviewGlobalPolicy, deferred: number, now = Date.now()): LifecycleGlobalReviewBudgetSnapshot {
    this.prune(now)
    const hourly = this.attemptsWithin(now, HOUR_MS)
    const rate = this.rateBlock(policy, now, hourly)
    return {
      active: this.active,
      maxConcurrent: policy.maxConcurrent,
      attemptsLastHour: hourly.length,
      globalMaxPerHour: policy.globalMaxPerHour,
      attemptsLastDay: this.attempts.length,
      globalMaxPerDay: policy.globalMaxPerDay,
      deferred,
      ...(rate === undefined ? {} : { nextAvailableAt: new Date(Math.min(MAX_DATE_MS, rate.retryAt)).toISOString() }),
    }
  }

  private insertAttempt(entry: AttemptRecord): void {
    const length = this.attempts.length
    if (length === 0 || this.attempts[length - 1]!.at <= entry.at) {
      this.attempts.push(entry)
      return
    }
    let index = length
    while (index > 0 && this.attempts[index - 1]!.at > entry.at) index -= 1
    this.attempts.splice(index, 0, entry)
  }

  private prune(now: number): void {
    const cutoff = now - DAY_MS
    let drop = 0
    while (drop < this.attempts.length && this.attempts[drop]!.at <= cutoff) drop += 1
    if (drop > 0) this.attempts.splice(0, drop)
  }

  private attemptsWithin(now: number, windowMs: number): AttemptRecord[] {
    const cutoff = now - windowMs
    return this.attempts.filter(entry => entry.at > cutoff)
  }

  private rateBlock(
    policy: IdleReviewGlobalPolicy,
    now: number,
    hourly = this.attemptsWithin(now, HOUR_MS),
  ): { reason: 'hourly-limit' | 'daily-limit'; retryAt: number } | undefined {
    const hourRetryAt = policy.globalMaxPerHour > 0 && hourly.length >= policy.globalMaxPerHour
      ? Math.max(now + 1, hourly[hourly.length - policy.globalMaxPerHour]!.at + HOUR_MS)
      : undefined
    const dayRetryAt = policy.globalMaxPerDay > 0 && this.attempts.length >= policy.globalMaxPerDay
      ? Math.max(now + 1, this.attempts[this.attempts.length - policy.globalMaxPerDay]!.at + DAY_MS)
      : undefined
    if (hourRetryAt === undefined && dayRetryAt === undefined) return undefined
    if (dayRetryAt !== undefined && (hourRetryAt === undefined || dayRetryAt >= hourRetryAt)) {
      return { reason: 'daily-limit', retryAt: dayRetryAt }
    }
    return { reason: 'hourly-limit', retryAt: hourRetryAt! }
  }

  private notifyWaiters(): void {
    if (this.waiters.size === 0) return
    queueMicrotask(() => {
      if (this.waiters.size === 0) return
      const pending = [...this.waiters]
      this.waiters.clear()
      for (const listener of pending) listener()
    })
  }
}
