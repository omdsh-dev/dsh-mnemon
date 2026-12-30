import type { Context } from '@deepseek-ai/cordis'
import type { PrivateMemorySpaceProviderHost } from './host.ts'
import type { MemorySpaceProviderEntry } from './definitions.ts'
export function createMemorySpaceProviderPlugin<Config>(
  entry: MemorySpaceProviderEntry<Config>,
  host: PrivateMemorySpaceProviderHost,
) {
  return {
    ...(entry.module.Config === undefined ? {} : { Config: entry.module.Config }),
    name: `dsh-mnemon-provider-${entry.module.id}`,
    apply(ctx: Context, config: Config = entry.config) {
      return entry.module.apply(ctx, host.bind(entry.instanceId, entry.module.id, config), config)
    },
  }
}
