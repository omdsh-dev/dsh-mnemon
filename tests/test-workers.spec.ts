import { availableParallelism, totalmem } from 'node:os'
import { describe, expect, it } from 'vitest'
import config from '../vitest.config.ts'
import { testWorkerLimit } from '../scripts/test-workers.ts'

const GiB = 1024 ** 3

describe('root Vitest workers', () => {
  it('keeps one worker per spare CPU up to six workers on high-memory machines', () => {
    expect([1, 2, 4, 5, 7, 8, 12, 64].map(cpus => testWorkerLimit(cpus, 64 * GiB))).toEqual([1, 1, 3, 4, 6, 6, 6, 6])
  })

  it('caps workers by total memory to avoid OOM on 15 GiB laptops (issue #798)', () => {
    expect(testWorkerLimit(12, 15 * GiB)).toBe(4)
    expect(testWorkerLimit(16, 16 * GiB)).toBe(4)
    expect(testWorkerLimit(16, 8 * GiB)).toBe(2)
    expect(testWorkerLimit(16, 1 * GiB)).toBe(1)
  })

  it('applies the limit and threads pool to the root config', () => {
    expect(config.test?.pool).toBe('threads')
    expect(config.test?.maxWorkers).toBe(testWorkerLimit(availableParallelism(), totalmem()))
  })
})
