const workerCap = 4

export function testWorkerLimit(parallelism: number): number {
  return Math.min(workerCap, Math.max(parallelism - 1, 1))
}
