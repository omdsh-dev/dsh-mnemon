import type { MemoryPluginDescriptor, MemorySourceDefinition, MemoryStrategyDefinition, MemoryStrategyExtensionDefinition } from '../core/contracts/index.ts'

export interface MemoryInstallContribution {
  plugin?: MemoryPluginDescriptor
  sources?: readonly MemorySourceDefinition[]
  strategies?: readonly MemoryStrategyDefinition[]
  strategyExtensions?: readonly MemoryStrategyExtensionDefinition[]
}

export interface InstallMemoryOptions {
  instanceId?: string
  artifactDigest?: string
  effectiveDigest?: string
}

export interface MnemonMemoryService {
  installContributions(
    contribution: MemoryInstallContribution,
    options: InstallMemoryOptions & { instanceId: string },
  ): () => void
}

interface MemoryServices {
  mnemonMemory: MnemonMemoryService
}

type LegacyServices = typeof import('@deepseek-ai/cordis').Context extends { services: symbol } ? {} : MemoryServices

declare module '@deepseek-ai/cordis' {
  interface Services extends MemoryServices {}
  interface Context extends LegacyServices {}
}
