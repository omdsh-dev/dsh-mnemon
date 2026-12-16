import {
  MNEMON_SETTINGS_CHANNEL,
  MNEMON_SETTINGS_NAMESPACE,
  type ClientConnectionHandle,
  type ClientSettingsGetResponse,
  type ClientSettingsScope,
  type ClientSettingsSnapshot,
  type SettingsOperation,
} from "../host/protocol.ts"
import { callMnemonRpc } from './remote-rpc.ts'

const LOAD_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000]

export interface MnemonSettingsScopeOptions {
  readonly include?: readonly string[]
  readonly deferInitialRead?: boolean
  readonly onIncluded?: (snapshots: Readonly<Record<string, ClientSettingsSnapshot<object>>>) => void
  readonly onInitialAttempt?: (hydrated: boolean) => void
}

export class MnemonSettingsScope<T extends object> implements ClientSettingsScope<T> {
  private snapshot: ClientSettingsSnapshot<T> = { status: 'loading', writable: false, mode: 'host' }
  private readonly listeners = new Set<() => void>()
  private tail = Promise.resolve()
  private pendingRead: Promise<void> | undefined
  private pendingRefresh: Promise<void> | undefined
  private supportsInclude = false

  constructor(
    private readonly connection: ClientConnectionHandle,
    private readonly namespace = MNEMON_SETTINGS_NAMESPACE,
    private readonly requestTimeoutMs = 12_000,
    private readonly options: MnemonSettingsScopeOptions = {},
  ) {
    if (options.deferInitialRead !== true) void this.retry()
  }

  getSnapshot = (): ClientSettingsSnapshot<T> => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  mutate(ops: SettingsOperation[]): Promise<void> {
    return this.write(ops)
  }

  hydrate(snapshot: ClientSettingsSnapshot<T>): void {
    if (snapshot.revision !== undefined && this.snapshot.revision !== undefined && snapshot.revision < this.snapshot.revision) return
    this.publish(snapshot)
  }

  bundledCompanions(): boolean {
    return this.supportsInclude
  }

  refresh(): Promise<void> {
    if (this.pendingRefresh !== undefined) return this.pendingRefresh
    const task = this.tail.then(async () => {
      try {
        const response = await this.call('get', this.getPayload())
        if (response.ok) this.applyResponse(response.value, true)
      } catch {
      }
    })
    const tracked = task.finally(() => {
      if (this.pendingRefresh === tracked) this.pendingRefresh = undefined
    })
    this.pendingRefresh = tracked
    this.tail = tracked
    return tracked
  }

  async syncToRevision(revision: number): Promise<void> {
    if (this.snapshot.status === 'ready' && this.snapshot.revision === revision) return
    if (this.pendingRead !== undefined) {
      await this.pendingRead
      if (this.snapshot.status === 'ready' && this.snapshot.revision === revision) return
    }
    if (this.pendingRefresh !== undefined) {
      await this.pendingRefresh
      if (this.snapshot.status === 'ready' && this.snapshot.revision === revision) return
    }
    await this.refresh()
  }

  retry(): Promise<void> {
    this.pendingRead ??= this.load(LOAD_RETRY_DELAYS_MS).finally(() => { this.pendingRead = undefined })
    return this.pendingRead
  }

  private getPayload(): { namespace: string; include?: string[] } {
    return this.options.include !== undefined && this.options.include.length > 0
      ? { namespace: this.namespace, include: [...this.options.include] }
      : { namespace: this.namespace }
  }

  private applyResponse(raw: unknown, publishPrimary: boolean): boolean {
    const response = raw as ClientSettingsGetResponse<T>
    const included = response.included
    const hasIncluded = included !== undefined && typeof included === 'object' && included !== null && !Array.isArray(included)
    if (publishPrimary) {
      if ('included' in response) {
        const { included: _ignored, ...snapshot } = response
        this.publish(snapshot as ClientSettingsSnapshot<T>)
      } else {
        this.publish(response as ClientSettingsSnapshot<T>)
      }
    }
    if (hasIncluded) {
      this.supportsInclude = true
      this.options.onIncluded?.(included)
      return true
    }
    return false
  }

  private async load(retryDelays: readonly number[]): Promise<void> {
    const initial = this.snapshot
    const deadline = Date.now() + this.requestTimeoutMs
    let notifiedInitial = false
    const notifyInitial = (hydrated: boolean): void => {
      if (notifiedInitial) return
      notifiedInitial = true
      this.options.onInitialAttempt?.(hydrated)
    }
    for (let attempt = 0; this.snapshot === initial; attempt += 1) {
      try {
        const response = await this.call('get', this.getPayload(), deadline - Date.now())
        if (!response.ok) throw new Error(response.error.message)
        const hydrated = this.applyResponse(response.value, this.snapshot === initial)
        notifyInitial(hydrated)
        return
      } catch (error) {
        if (this.snapshot !== initial) {
          notifyInitial(false)
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        const delay = retryDelays[attempt]
        if (delay === undefined || Date.now() + delay >= deadline) {
          console.warn('dsh-mnemon: settings read failed', { namespace: this.namespace, message })
          this.publish({ status: 'unavailable', writable: false, mode: 'host', error: message })
          notifyInitial(false)
          return
        }
        console.warn('dsh-mnemon: retrying settings read', { namespace: this.namespace, message })
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
    notifyInitial(false)
  }

  private write(ops: SettingsOperation[]): Promise<void> {
    this.pendingRefresh = undefined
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
      this.applyResponse(response.value, true)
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
