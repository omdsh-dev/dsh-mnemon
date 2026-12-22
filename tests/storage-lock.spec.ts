import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { withMemoryStorageLock } from '../src/sdk/storage-lock.ts'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function waitOrTimeout(promise: Promise<void>, timeoutMs = 200): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    void promise.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

describe('withMemoryStorageLock', () => {
  it('runs shared locks concurrently on the same directory', async () => {
    const dir = '/tmp/mnemon-storage-lock-shared'
    const gate = deferred()
    let active = 0
    let maximumActive = 0
    const entered = deferred()

    const task = () => withMemoryStorageLock(dir, async () => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      if (active === 3) entered.resolve()
      await gate.promise
      active -= 1
      return 'ok'
    }, { mode: 'shared' })

    const runs = Promise.all([task(), task(), task()])
    try {
      const concurrent = await waitOrTimeout(entered.promise)
      expect(concurrent).toBe(true)
      expect(maximumActive).toBe(3)
    } finally {
      gate.resolve()
    }
    await expect(runs).resolves.toEqual(['ok', 'ok', 'ok'])
  })

  it('serializes exclusive locks and prevents writer starvation behind incoming readers', async () => {
    const dir = '/tmp/mnemon-storage-lock-fairness'
    const order: string[] = []
    const reader1Gate = deferred()
    const reader1Entered = deferred()
    const writerGate = deferred()
    const writerEntered = deferred()

    const reader1 = withMemoryStorageLock(dir, async () => {
      order.push('r1:start')
      reader1Entered.resolve()
      await reader1Gate.promise
      order.push('r1:end')
    }, { mode: 'shared' })

    await reader1Entered.promise

    const writer = withMemoryStorageLock(dir, async () => {
      order.push('w:start')
      writerEntered.resolve()
      await writerGate.promise
      order.push('w:end')
    })

    const reader2 = withMemoryStorageLock(join(dir, '.'), async () => {
      order.push('r2:start')
      await Promise.resolve()
      order.push('r2:end')
    }, { mode: 'shared' })

    const reader3 = withMemoryStorageLock(dir, async () => {
      order.push('r3:start')
      await Promise.resolve()
      order.push('r3:end')
    }, { mode: 'shared' })

    try {
      await Promise.resolve()
      expect(order).toEqual(['r1:start'])

      reader1Gate.resolve()
      await writerEntered.promise
      expect(order).toEqual(['r1:start', 'r1:end', 'w:start'])
    } finally {
      reader1Gate.resolve()
      writerGate.resolve()
    }

    await Promise.all([reader1, writer, reader2, reader3])
    expect(order.slice(0, 4)).toEqual(['r1:start', 'r1:end', 'w:start', 'w:end'])
    expect(order.slice(4, 6).sort()).toEqual(['r2:start', 'r3:start'])
  })

  it('releases both shared and exclusive locks after synchronous throws and rejections', async () => {
    const dir = '/tmp/mnemon-storage-lock-errors'
    await expect(withMemoryStorageLock(dir, () => {
      throw new Error('sync shared boom')
    }, { mode: 'shared' })).rejects.toThrow('sync shared boom')

    await expect(withMemoryStorageLock(dir, async () => {
      throw new Error('async exclusive boom')
    })).rejects.toThrow('async exclusive boom')

    await expect(withMemoryStorageLock(dir, async () => 'recovered', { mode: 'shared' })).resolves.toBe('recovered')
  })
})
