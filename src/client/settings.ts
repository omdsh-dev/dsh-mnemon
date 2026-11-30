import {
  MNEMON_SETTINGS_CHANNEL,
  MNEMON_SETTINGS_NAMESPACE,
  type ClientConnectionHandle,
  type ClientSettingsScope,
  type ClientSettingsSnapshot,
  type SettingsOperation,
} from "../host/protocol.ts"
import { callMnemonRpc } from './remote-rpc.ts'

const LOAD_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000]

export class MnemonSettingsScope<T extends object> implements ClientSettingsScope<T> {
  private snapshot: ClientSettingsSnapshot<T> = { status: 'loading', writable: false, mode: 'host' }
  private readonly listeners = new Set<() => void>()
  private tail = Promise.resolve()
  private pendingRead: Promise<void> | undefined

  constructor(
    private readonly connection: ClientConnectionHandle,
    private readonly namespace = MNEMON_SETTINGS_NAMESPACE,
    private readonly requestTimeoutMs = 12_000,
  ) {
    void this.retry()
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

  retry(): Promise<void> {
    this.pendingRead ??= this.load(LOAD_RETRY_DELAYS_MS).finally(() => { this.pendingRead = undefined })
    return this.pendingRead
  }

  private async load(retryDelays: readonly number[]): Promise<void> {
    const initial = this.snapshot
    const deadline = Date.now() + this.requestTimeoutMs
    for (let attempt = 0; this.snapshot === initial; attempt += 1) {
      try {
        const response = await this.call('get', { namespace: this.namespace }, deadline - Date.now())
        if (!response.ok) throw new Error(response.error.message)
        if (this.snapshot === initial) this.publish(response.value as ClientSettingsSnapshot<T>)
        return
      } catch (error) {
        if (this.snapshot !== initial) return
        const message = error instanceof Error ? error.message : String(error)
        const delay = retryDelays[attempt]
        if (delay === undefined || Date.now() + delay >= deadline) {
          console.warn('dsh-mnemon: settings read failed', { namespace: this.namespace, message })
          this.publish({ status: 'unavailable', writable: false, mode: 'host', error: message })
          return
        }
        console.warn('dsh-mnemon: retrying settings read', { namespace: this.namespace, message })
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
  }

  private write(ops: SettingsOperation[]): Promise<void> {
    const task = this.tail.then(async () => {
      const response = await this.call('mutate', {
        namespace: this.namespace,
        ops,
        ...(this.snapshot.revision === undefined ? {} : { expectedRevision: this.snapshot.revision }),
      })
      if (!response.ok) {
        await this.load([])
        throw new Error(response.error.message)
      }
      this.publish(response.value as ClientSettingsSnapshot<T>)
    })
    this.tail = task.catch(() => {})
    return task
  }

  private async call(endpoint: 'get' | 'mutate', payload: unknown, timeoutMs = this.requestTimeoutMs) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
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
