import {
  MNEMON_SETTINGS_CHANNEL,
  MNEMON_SETTINGS_NAMESPACE,
  type ClientConnectionHandle,
  type ClientSettingsScope,
  type ClientSettingsSnapshot,
  type SettingsOperation,
} from "../host/protocol.ts"
import { callMnemonRpc } from './remote-rpc.ts'

/**
 * Read delays before another attempt, in order. The first read happens as soon
 * as the scope is constructed, which can be before the desktop connection has
 * settled; a single early failure must not decide the page's state for the whole
 * session.
 */
const LOAD_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000]

export class MnemonSettingsScope<T extends object> implements ClientSettingsScope<T> {
  private snapshot: ClientSettingsSnapshot<T> = { status: 'loading', writable: false, mode: 'host' }
  private readonly listeners = new Set<() => void>()
  private tail = Promise.resolve()

  constructor(
    private readonly connection: ClientConnectionHandle,
    private readonly namespace = MNEMON_SETTINGS_NAMESPACE,
    private readonly requestTimeoutMs = 12_000,
  ) {
    void this.load()
  }

  getSnapshot = (): ClientSettingsSnapshot<T> => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  mutate(ops: SettingsOperation[]): Promise<void> {
    return this.write(ops)
  }

  refresh(): Promise<void> {
    const task = this.tail.then(async () => {
      try {
        const response = await this.call('get', { namespace: this.namespace })
        if (response.ok) this.publish(response.value as ClientSettingsSnapshot<T>)
      } catch {
      }
    })
    this.tail = task
    return task
  }

  /** Read again after publishing 'unavailable', for the page's own retry action. */
  retry(): Promise<void> {
    return this.load()
  }


  /**
   * Read the Host snapshot, retrying a temporary failure instead of publishing
   * 'unavailable' on the first one. Only a run of failures ends in
   * 'unavailable'; the real error is logged so a genuine refusal stays
   * diagnosable rather than being reported as a missing authorization.
   */
  async load(): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt <= LOAD_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        const response = await this.call('get', { namespace: this.namespace })
        if (response.ok) {
          this.publish(response.value as ClientSettingsSnapshot<T>)
          return
        }
        lastError = new Error(response.error.message)
      } catch (error) {
        lastError = error
      }
      const delay = LOAD_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) break
      console.warn('dsh-mnemon: settings read failed; retrying', {
        namespace: this.namespace,
        attempt: attempt + 1,
        message: lastError instanceof Error ? lastError.message : String(lastError),
        error: lastError,
      })
      await new Promise(resolve => setTimeout(resolve, delay))
    }
    console.warn('dsh-mnemon: settings unavailable after retries', {
      namespace: this.namespace,
      message: lastError instanceof Error ? lastError.message : String(lastError),
      error: lastError,
    })
    this.publish({ status: 'unavailable', writable: false, mode: 'host' })
  }

  private write(ops: SettingsOperation[]): Promise<void> {
    const task = this.tail.then(async () => {
      const response = await this.call('mutate', {
        namespace: this.namespace,
        ops,
        ...(this.snapshot.revision === undefined ? {} : { expectedRevision: this.snapshot.revision }),
      })
      if (!response.ok) {
        await this.load()
        throw new Error(response.error.message)
      }
      this.publish(response.value as ClientSettingsSnapshot<T>)
    })
    this.tail = task.catch(() => {})
    return task
  }

  private async call(endpoint: 'get' | 'mutate', payload: unknown) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), Math.max(1, this.requestTimeoutMs))
    try {
      return await callMnemonRpc(this.connection, MNEMON_SETTINGS_CHANNEL, endpoint, payload, controller.signal)
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Mnemon settings request timed out')
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }

  private publish(snapshot: ClientSettingsSnapshot<T>): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (error) {
        console.warn('dsh-mnemon: settings listener failed; keeping the published Host snapshot', error)
      }
    }
  }
}
