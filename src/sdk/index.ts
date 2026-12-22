export { reserveMemoryProjection } from './projection-reservation.ts'
export { installMemory } from './install.ts'
export type { MnemonMemoryService, InstallMemoryOptions, MemoryInstallContribution } from './service.ts'
export { defineMemoryPlugin, defineMemorySource, defineMemoryStrategy, defineMemoryStrategyExtension } from '../core/definitions.ts'
export { record as memoryInputRecord, text as memoryInputText, integer as memoryInputInteger, stringArray as memoryInputStringArray, truncate as truncateMemoryText, receipt as createMemoryMutationReceipt, migrationLineage as memoryInputMigrationLineage } from './input.ts'
export { memoryConfigurationDigest } from './input.ts'
export { defineMemoryStrategyConfiguration } from './strategy-configuration.ts'
export { defineMemoryViewExtension, memoryViewExtensionValues, validateMemoryViewExtension } from './view-extensions.ts'
export type {
  MemoryStrategyConfiguration,
  MemoryStrategyConfigurationField,
  MemoryStrategyConfigurationFieldOption,
  MemoryLocalizedText,
} from './strategy-configuration.ts'
export { withMemoryStorageLock, type MemoryStorageLockMode, type MemoryStorageLockOptions } from './storage-lock.ts'
export { canonicalWorkspacePath, workspaceStorageId } from './workspace-storage.ts'
export type {
  ComposableMemoryView,
  MemoryActionOffer,
  MemoryCompositionEvaluationReport,
  MemoryEvidence,
  MemoryMutationReceipt,
  MemoryPluginDescriptor,
  MemoryPluginLocalizedText,
  MemoryPluginProvidedCapability,
  MemoryPluginRole,
  MemoryMutationCompletion,
  MemoryReadGrant,
  MemorySourceDefinition,
  MemorySourceFacts,
  MemoryAvailableSource,
  MemorySourceManifest,
  MemorySourcePresentation,
  MemorySourcePresentationItem,
  MemorySourceRuntime,
  MemorySourceViewContext,
  MemoryStrategyDefinition,
  MemoryStrategyExtensionDefinition,
  MemoryStrategyExtensionManifest,
  MemoryStrategyContribution,
  MemoryStrategyTurn,
  MemoryStrategyReadRequest,
  MemoryStrategyRead,
  MemoryStrategyManifest,
  MemoryViewRequest,
  MemoryViewSourcePresentation,
  MemoryViewSpec,
  MemoryViewGuidance,
  MemoryViewExtensionSlot,
  MemoryViewExtensionValues,
} from "../core/contracts/index.ts"
