import { resolve } from 'node:path'

export type MemoryStorageLockMode = 'exclusive' | 'shared'

export interface MemoryStorageLockOptions {
  mode?: MemoryStorageLockMode
}

interface LockWaiter {
  mode: MemoryStorageLockMode
  grant: () => void
}

interface LockState {
  activeReaders: number
  writerActive: boolean
  waiters: LockWaiter[]
}

const locks = new Map<string, LockState>()

function acquire(key: string, mode: MemoryStorageLockMode): Promise<void> {
  let state = locks.get(key)
  if (state === undefined) {
    state = { activeReaders: 0, writerActive: false, waiters: [] }
    locks.set(key, state)
  }
  if (mode === 'shared') {
    if (!state.writerActive && state.waiters.length === 0) {
      state.activeReaders += 1
      return Promise.resolve()
    }
  } else if (!state.writerActive && state.activeReaders === 0 && state.waiters.length === 0) {
    state.writerActive = true
    return Promise.resolve()
  }
  return new Promise<void>(grant => {
    state.waiters.push({ mode, grant })
  })
}

function release(key: string, mode: MemoryStorageLockMode): void {
  const state = locks.get(key)
  if (state === undefined) return
  if (mode === 'shared') state.activeReaders -= 1
  else state.writerActive = false

  if (!state.writerActive && state.activeReaders === 0 && state.waiters[0]?.mode === 'exclusive') {
    const next = state.waiters.shift()!
    state.writerActive = true
    next.grant()
    return
  }
  if (!state.writerActive) {
    while (state.waiters[0]?.mode === 'shared') {
      const next = state.waiters.shift()!
      state.activeReaders += 1
      next.grant()
    }
  }
  if (!state.writerActive && state.activeReaders === 0 && state.waiters.length === 0) {
    locks.delete(key)
  }
}

export async function withMemoryStorageLock<T>(
  directory: string,
  operation: () => T | Promise<T>,
  options?: MemoryStorageLockOptions,
): Promise<T> {
  const key = resolve(directory)
  const mode: MemoryStorageLockMode = options?.mode === 'shared' ? 'shared' : 'exclusive'
  await acquire(key, mode)
  try {
    return await operation()
  } finally {
    release(key, mode)
  }
}
