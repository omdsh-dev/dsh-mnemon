import type { MemoryCompositionDiagnostic } from './contracts/index.ts'

type SourceReadPhase = 'facts' | 'project'

const SAFE_ERRNO_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENOSPC', 'EROFS',
  'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'EEXIST', 'ENOTEMPTY',
  'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
])

const SAFE_REASON_CODES = new Set([
  'workspace-unavailable',
  'invalid-index',
  'invalid-json',
  'lock-timeout',
])

function safeFailureReasonCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && (SAFE_ERRNO_CODES.has(code) || SAFE_REASON_CODES.has(code))) return code
  }
  if (cause instanceof SyntaxError) return 'invalid-json'
  return undefined
}

export class SourceReadFailure extends Error {
  readonly diagnostic: MemoryCompositionDiagnostic
  readonly reasonCode: string | undefined

  constructor(sourceInstanceKey: string, phase: SourceReadPhase, timeout: boolean, cause?: unknown) {
    const reasonCode = timeout ? undefined : safeFailureReasonCode(cause)
    const suffix = reasonCode === undefined ? '' : ` (${reasonCode})`
    super(
      `Memory Source ${sourceInstanceKey} ${phase}() ${timeout ? 'timed out' : 'failed'}${suffix}`,
      cause === undefined ? undefined : { cause },
    )
    this.reasonCode = reasonCode
    this.diagnostic = {
      code: `source-${phase}-${timeout ? 'timeout' : 'failed'}`,
      message: this.message,
      contributionInstanceKey: sourceInstanceKey,
    }
  }
}

export async function readSource<T>(
  sourceInstanceKey: string,
  phase: SourceReadPhase,
  timeoutMs: number,
  execute: (signal: AbortSignal) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted()
  const controller = new AbortController()
  let interrupt!: (reason: unknown) => void
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject })
  const cancel = (reason: unknown) => {
    interrupt(reason)
    controller.abort(reason)
  }
  const abort = () => cancel(signal!.reason)
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => cancel(new SourceReadFailure(sourceInstanceKey, phase, true)), timeoutMs)
  try {
    const operation = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return execute(controller.signal)
    }).catch(error => {
      if (controller.signal.aborted) throw controller.signal.reason
      throw new SourceReadFailure(sourceInstanceKey, phase, false, error)
    })
    return await Promise.race([operation, interrupted])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
