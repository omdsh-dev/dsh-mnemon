import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'

const LOCK_OWNER = 'owner.json'

export interface DirectoryLockIdentity {
  readonly dev: number
  readonly ino: number
  readonly token: string
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function readOwnerToken(lockPath: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(join(lockPath, LOCK_OWNER), 'utf8')) as { token?: unknown }
    return typeof parsed?.token === 'string' ? parsed.token : undefined
  } catch { return undefined }
}

function isStaleLock(lockPath: string, now: number, staleMs: number, ownerlessMs?: number): boolean {
  let age: number
  try { age = now - fs.lstatSync(lockPath).mtimeMs } catch { return false }
  if (age > staleMs) return true
  try {
    const parsed = JSON.parse(fs.readFileSync(join(lockPath, LOCK_OWNER), 'utf8')) as unknown
    const pid = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { pid?: unknown }).pid : undefined
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid && !processAlive(pid)
  } catch { return ownerlessMs !== undefined && age > ownerlessMs }
}

function acquireFreshLock(lockPath: string): DirectoryLockIdentity {
  fs.mkdirSync(lockPath, { mode: 0o700 })
  const ownerFile = join(lockPath, LOCK_OWNER)
  let held: DirectoryLockIdentity | undefined
  try {
    const token = randomUUID()
    fs.writeFileSync(ownerFile, JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() }) + '\n', { mode: 0o600 })
    const stat = fs.lstatSync(lockPath)
    held = { dev: stat.dev, ino: stat.ino, token }
    return held
  } finally {
    if (held === undefined) {
      try { fs.unlinkSync(ownerFile) } catch {}
      try { fs.rmdirSync(lockPath) } catch {}
    }
  }
}

function tryEvictStaleLock(lockPath: string, staleMs: number, ownerlessMs?: number): boolean {
  if (!isStaleLock(lockPath, Date.now(), staleMs, ownerlessMs)) return false
  const evictGate = `${lockPath}.evict`
  let gateCreated = false
  try { fs.mkdirSync(evictGate, { mode: 0o700 }); gateCreated = true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      try { if (Date.now() - fs.lstatSync(evictGate).mtimeMs > (ownerlessMs ?? staleMs)) fs.rmdirSync(evictGate) } catch {}
    }
    return false
  }
  const aside = `${lockPath}.stale.${process.pid}.${randomUUID()}`
  let renamed = false
  try {
    if (!isStaleLock(lockPath, Date.now(), staleMs, ownerlessMs)) return false
    fs.renameSync(lockPath, aside)
    renamed = true
    return true
  } catch { return false } finally {
    if (gateCreated) { try { fs.rmdirSync(evictGate) } catch {} }
    if (renamed) { try { fs.rmSync(aside, { recursive: true, force: true }) } catch {} }
  }
}

function releaseLock(lockPath: string, held: DirectoryLockIdentity, throwOnError = false): void {
  try {
    const current = fs.lstatSync(lockPath)
    if ((held.ino === 0 || (current.dev === held.dev && current.ino === held.ino)) && readOwnerToken(lockPath) === held.token) {
      try { fs.unlinkSync(join(lockPath, LOCK_OWNER)) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      fs.rmdirSync(lockPath)
    }
  } catch (error) {
    if (throwOnError && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function withImmediateDirectoryLock<T>(lockPath: string, operation: () => T): T {
  let held: DirectoryLockIdentity
  try { held = acquireFreshLock(lockPath) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    throw error
  }
  try { return operation() } finally { releaseLock(lockPath, held, true) }
}

export function withSyncDirectoryLock<T>(
  lockPath: string,
  options: { attempts: number; staleMs: number; ownerlessMs?: number; onBusy: () => Error },
  operation: () => T,
): T {
  let held: DirectoryLockIdentity | undefined
  for (let attempt = 0; attempt < options.attempts; attempt += 1) {
    try { held = acquireFreshLock(lockPath); break } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      tryEvictStaleLock(lockPath, options.staleMs, options.ownerlessMs)
    }
  }
  if (held === undefined) throw options.onBusy()
  try { return operation() } finally { releaseLock(lockPath, held) }
}

function tryAcquireWithEviction(lockPath: string, staleMs: number, ownerlessMs?: number): DirectoryLockIdentity | undefined {
  try { return acquireFreshLock(lockPath) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !tryEvictStaleLock(lockPath, staleMs, ownerlessMs)) return undefined
    try { return acquireFreshLock(lockPath) } catch { return undefined }
  }
}

function runHoldingAsyncLock<T>(lockPath: string, held: DirectoryLockIdentity, operation: () => T | Promise<T>): Promise<T> {
  let outcome: T | Promise<T>
  try { outcome = operation() } catch (error) {
    releaseLock(lockPath, held)
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
  if (typeof outcome !== 'object' || outcome === null || typeof (outcome as PromiseLike<T>).then !== 'function') {
    releaseLock(lockPath, held)
    return Promise.resolve(outcome)
  }
  return Promise.resolve(outcome).finally(() => { releaseLock(lockPath, held) })
}

export function withAsyncDirectoryLock<T>(
  lockPath: string,
  options: { timeoutMs: number; pollMs?: number; staleMs: number; ownerlessMs?: number; onBusy: () => Error },
  operation: () => T | Promise<T>,
): Promise<T> {
  const immediate = tryAcquireWithEviction(lockPath, options.staleMs, options.ownerlessMs)
  if (immediate !== undefined) return runHoldingAsyncLock(lockPath, immediate, operation)
  const pollMs = options.pollMs ?? 25
  return (async () => {
    const deadline = Date.now() + options.timeoutMs
    let held: DirectoryLockIdentity | undefined
    while (held === undefined && Date.now() < deadline) {
      await new Promise<void>(ready => setTimeout(ready, pollMs))
      held = tryAcquireWithEviction(lockPath, options.staleMs, options.ownerlessMs)
    }
    if (held === undefined) throw options.onBusy()
    return runHoldingAsyncLock(lockPath, held, operation)
  })()
}
