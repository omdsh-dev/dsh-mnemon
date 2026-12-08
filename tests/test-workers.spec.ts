import { availableParallelism } from 'node:os'
import { describe, expect, it } from 'vitest'
import config from '../vitest.config.ts'
import { testWorkerLimit } from '../scripts/test-workers.ts'

describe('root Vitest workers', () => {
  it('keeps the default of one worker per spare CPU up to four workers', () => {
    expect([1, 2, 4, 5, 12, 64].map(testWorkerLimit)).toEqual([1, 1, 3, 4, 4, 4])
  })

  it('applies the limit to the root config', () => {
    expect(config.test?.maxWorkers).toBe(testWorkerLimit(availableParallelism()))
  })
})
