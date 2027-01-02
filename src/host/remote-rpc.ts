import type { Context } from '@deepseek-ai/cordis'
import { bindTypertRemote, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { extendContext, hasServiceSlots, provideService } from '../core/cordis.ts'
import type { HostRpcHandler, RpcResult } from './dsh.ts'
import { MNEMON_REMOTE_NAMESPACE, type MNEMON_SETTINGS_CHANNEL, type MnemonRpcEndpoint } from './protocol.ts'

export interface MnemonRemoteHandlers {
  readonly read: HostRpcHandler
  readonly activation: HostRpcHandler
  readonly write: HostRpcHandler
  readonly pack: HostRpcHandler
  readonly sync: HostRpcHandler
  readonly review: HostRpcHandler
  readonly settings: HostRpcHandler
  readonly view: HostRpcHandler
  readonly viewWrite: HostRpcHandler
  readonly management: boolean | (() => boolean)
}

function denied(): RpcResult<unknown> {
  return {
    ok: false,
    error: {
      code: 'bad-request',
      message: 'remote Mnemon management requires remoteAccess: trusted-host',
      details: { issues: [] },
    },
  }
}

const REMOTE_SETTINGS: Readonly<Record<MnemonRpcEndpoint<typeof MNEMON_SETTINGS_CHANNEL>, 'read' | 'management'>> = { get: 'read', mutate: 'management' }

function unknownSettingsEndpoint(endpoint: string): RpcResult<unknown> {
  return {
    ok: false,
    error: {
      code: 'bad-request',
      message: `unknown remote Mnemon settings endpoint: ${endpoint}`,
      details: { issues: [] },
    },
  }
}

export class MnemonRemoteService {
  readonly name = 'mnemonRemote'
  readonly typertRemote = bindTypertRemote(this, this.name, { namespace: MNEMON_REMOTE_NAMESPACE })

  constructor(ctx: Context, private readonly handlers: MnemonRemoteHandlers) {
    const install = (owner: Context) => provideService(owner, this.name, this)
    if (hasServiceSlots(ctx)) {
      ctx.plugin({ provide: [this.name], apply: install })
    } else {
      const root = Reflect.get(ctx, Symbol.for('cordis.root'))
      install(root ? extendContext(ctx, { root }) : ctx)
    }
  }

  private get managementAllowed(): boolean {
    return typeof this.handlers.management === 'function' ? this.handlers.management() : this.handlers.management
  }

  @Remote('read')
  read(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    return this.handlers.read(endpoint, payload, signal)
  }

  @Remote('activation')
  activation(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    return this.handlers.activation(endpoint, payload, signal)
  }

  @Remote('write')
  write(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    if (!this.managementAllowed) return Promise.resolve(denied())
    return this.handlers.write(endpoint, payload, signal)
  }

  @Remote('pack')
  pack(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    if (!this.managementAllowed) return Promise.resolve(denied())
    return this.handlers.pack(endpoint, payload, signal)
  }

  @Remote('sync')
  sync(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    if (!this.managementAllowed) return Promise.resolve(denied())
    return this.handlers.sync(endpoint, payload, signal)
  }

  @Remote('review')
  review(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    if (!this.managementAllowed) return Promise.resolve(denied())
    return this.handlers.review(endpoint, payload, signal)
  }

  @Remote('settings')
  async settings(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    const management = this.managementAllowed
    const access = typeof endpoint === 'string' && Object.hasOwn(REMOTE_SETTINGS, endpoint) ? REMOTE_SETTINGS[endpoint as keyof typeof REMOTE_SETTINGS] : undefined
    if (access === 'management' && !management) return denied()
    if (access === undefined) return unknownSettingsEndpoint(endpoint)
    const response = await this.handlers.settings(endpoint, payload, signal)
    if (endpoint !== 'get' || management || !response.ok || typeof response.value !== 'object' || response.value === null || Array.isArray(response.value)) return response
    const value = response.value as Record<string, unknown>
    const rawIncluded = value.included
    const included = typeof rawIncluded === 'object' && rawIncluded !== null && !Array.isArray(rawIncluded)
      ? Object.fromEntries(Object.entries(rawIncluded as Record<string, unknown>).map(([key, item]) => [
        key,
        typeof item === 'object' && item !== null && !Array.isArray(item)
          ? { ...(item as Record<string, unknown>), writable: false }
          : item,
      ]))
      : undefined
    return { ...response, value: { ...value, writable: false, ...(included === undefined ? {} : { included }) } }
  }

  @Remote('view')
  view(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    return this.handlers.view(endpoint, payload, signal)
  }

  @Remote('viewWrite')
  viewWrite(endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> {
    if (!this.managementAllowed) return Promise.resolve(denied())
    return this.handlers.viewWrite(endpoint, payload, signal)
  }
}
