import { totalmem } from 'node:os'

const workerCap = 6
const gbPerWorker = 3.5
const bytesPerGiB = 1024 ** 3

export function testWorkerLimit(parallelism: number, totalMemoryBytes: number = totalmem()): number {
  const cpuLimit = Math.max(parallelism - 1, 1)
  const memoryLimit = Math.max(1, Math.floor(totalMemoryBytes / (gbPerWorker * bytesPerGiB)))
  return Math.min(workerCap, cpuLimit, memoryLimit)
}
