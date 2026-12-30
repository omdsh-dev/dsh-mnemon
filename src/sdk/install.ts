import type { Context } from '@deepseek-ai/cordis'
import type { InstallMemoryOptions, MemoryInstallContribution, MnemonMemoryService } from './service.ts'

interface LoaderLike {
  locate(fiber?: unknown): string | undefined
}

function locatedEntryId(ctx: { fiber: unknown; get(name: string, strict?: boolean): unknown }): string | undefined {
  const loader = ctx.get('loader', false) as LoaderLike | undefined
  const located = loader?.locate(ctx.fiber)?.trim()
  return located === '' ? undefined : located
}

function stableEntryId(ctx: Context, explicit: string | undefined): string {
  const configured = explicit?.trim()
  if (configured !== undefined && configured !== '') return configured
  const located = locatedEntryId(ctx)
  if (located !== undefined) return located
  throw new Error('installMemory requires a stable Loader Entry id; pass options.instanceId for direct ctx.plugin() mounts')
}

const MARKET_CLIENT_SHIM = /(?:^|:)mkt-client-[^:]*$/u

export function installMemory(ctx: Context, contribution: MemoryInstallContribution, options: InstallMemoryOptions = {}): void {
  if (MARKET_CLIENT_SHIM.test(locatedEntryId(ctx) ?? '')) return
  const entryId = stableEntryId(ctx, options.instanceId)
  const service = Reflect.get(ctx, 'mnemonMemory') as MnemonMemoryService | undefined
  if (!service) throw new Error('installMemory requires the mnemonMemory service')
  ctx.effect(() => service.installContributions(contribution, {
    ...options, instanceId: entryId,
  }), `dsh-mnemon: install ${entryId}`)
}
