import { memoryTool } from './memory-tools.ts'
import { randomUUID } from 'node:crypto'
import type { HostAgent, HostAgentContext, HostPreStepDecision, HostSubagentResult, HostSubagentRun, HostSubagentsService, HostUserMessage, ToolDefinition, ToolExecution } from "./dsh.ts"
import type { DocumentMutation, DocumentSearchResult, DocumentSnapshot, DocumentView } from 'dsh-mnemon-source-documents/contracts'
import type { RuntimeMemoryMutation, RuntimeMemoryMutationResult, RuntimeMemorySnapshot } from 'dsh-mnemon-source-runtime/contracts'
import type { ModelRoute } from 'dsh-mnemon-source-skills/contracts'
import type { EdgeType, Insight, MemorySpaceCatalog, MemorySpaceMetadataSample, PreparedMemoryPlacement, RememberRequest, SearchRequest } from 'dsh-mnemon-source-memory-spaces/contracts'
import { mutationResultCommitted } from './receipts.ts'
import { SourceSession, viewDispatchLookup } from './source-session.ts'
import { runtimeCapacityWrite, strategyDrives, viewStrategy } from './strategy-workflows.ts'
import { receipt as mutationReceipt } from '../sdk/input.ts'
import { allowsParticipation, assertParticipation } from './access.ts'
import { namedToolInstance, type CoordinatedDocumentResult, type CoordinatedRuntimeMemoryResult, type DelegatedAnswerResult, type DelegatedWriteResult, type MemorySpaceMetadataMaintenanceResult, type MemorySpaceMetadataUpdate, type MemoryPlacementDecision, type MnemonReconcileOptions, type MnemonReconcileResult, type SubagentCounters } from './protocol.ts'
import { emptyDocumentSnapshot, foreignMachines, parseReconcileResult, pendingOpinions, RECONCILE_PERSONA, RECONCILE_SCHEMA, reconcilePrompt, type MnemonReconcileEvidence } from './reconcile.ts'
import { DEFAULT_MEMORY_VIEW_BUDGET, type ComposableMemoryView, type MemoryEvidence, type MemoryJsonValue, type MemoryMutationReceipt, type MemoryOperationScope, type MemorySourceManagementRequest, type MemorySourceManagementResult } from '../core/contracts/index.ts'
import { normalizeMemoryJson } from '../core/json.ts'
import { agentScope, type MnemonAgentRuntimeSource, type MnemonRuntimeGraph } from './runtime.ts'
import type { ComposableMemoryTurn } from '../core/turns.ts'
import { confineReadOnlyPolicy, idleReviewBlockReason, presentNativeTools, ReviewExecutionBudget, reviewLayerPolicy, startGuardedChild, startGuardedReview, type ReviewToolHost } from './review-tools.ts'
import { createPtcWriteDiscovery, hasPtcDiscovery } from './ptc-write-discovery.ts'
import { isPtcRootRegistry, ptcBindingVisible, ptcGuidance, usesRootToolRegistry, usesToolBatchExecution } from './tool-execution.ts'
import { reviewCheckpoint } from './review-checkpoint.ts'
import { startWithContinuationTurns } from './continuation-turn.ts'
import { assertAgentMemoryIncluded } from './workspace-exclusion.ts'
import { configuredProviderNames, contextIsActive, isInactiveContextError, isTaskRecord, type ProviderConfigurationHost } from './agent-compat.ts'
import { childComposition, startSubagent, type SubagentStartAgents } from './subagent-start.ts'
import type { IdleReviewFailure, MemoryToolName } from './protocol.ts'
import { assertDshOutputSchema, assertDshOutputValue } from './subagent-output-schema.ts'
import { ANSWER_PERSONA, ANSWER_SCHEMA, AUTONOMOUS_WRITE_PERSONA, indentedText, METADATA_MAINTENANCE_PERSONA, METADATA_MAINTENANCE_SCHEMA, metadataSampleText, naturalEvidence, naturalRequest, PROVIDER_PLACEMENT_PERSONA, providerPlacementSchema, REQUEST_LABELS, reviewPersona, SUPERVISED_WRITE_PERSONA, TARGETED_WRITE_LABELS, WRITE_PERSONA, WRITE_SCHEMA } from './subagent-prompts.ts'
import { isTool, missingSubagentResultMessage, object, optionalObject, recoverStructuredResult, reviewReceipt, strings, subagentFailureDetail, toolFailureDetail, type CapturedSubagentResult, type CapturedToolFailure, type CapturedToolReceipt, type HostToolResultObservation, type ToolReceiptRecovery } from './subagent-receipts.ts'
import { normalizeResultToolArguments, recoverProseJson } from './subagent-result-json.ts'
import { archivableElsewhere } from './archive-destinations.ts'
import { runtimeArchiveSource, runtimeLocked, type RuntimeModelResult, type RuntimeWriteContext } from './runtime-capacity.ts'
import { archiveDocumentLocked, documentLocked, type DocumentWorkflowHost } from './document-archive.ts'
import { AutomaticReviewAdmission } from './review-admission.ts'
import { SubagentStoppedError } from './subagent-errors.ts'
import { FINISHED_TASK_REFUSAL, isLegacyMemoryTask, TaskContinuation } from './task-continuation.ts'

export type { CoordinatedDocumentResult, CoordinatedRuntimeMemoryResult, DelegatedAnswerResult, DelegatedWriteResult, SubagentCounters } from "./protocol.ts"
export { assertDshOutputSchema } from './subagent-output-schema.ts'

type AgentRuntimeSource = MnemonAgentRuntimeSource

export type RuntimeMaintenanceTaskRunner = (scope: MemoryOperationScope, signal: AbortSignal, operation: (agent: HostAgent) => Promise<RuntimeModelResult>) => Promise<RuntimeModelResult>

type RecallInsight = Insight & { revision?: string }

function evidenceInsights(evidence: MemoryEvidence): RecallInsight[] {
  return evidence.items.map(item => {
    const metadata = optionalObject(item.provenance) ?? {}
    return { ...metadata, id: item.id, content: item.text,
      ...(item.score === undefined ? {} : { score: item.score }),
      ...(item.revision === undefined ? {} : { revision: item.revision }),
    } as RecallInsight
  })
}

export const DELEGATED_TASK_PREFIX = '[dsh-mnemon:delegated '
export const DELEGATED_OPERATIONS = ['write', 'answer', 'review', 'placement', 'migration', 'compaction', 'document-archive', 'metadata-maintenance', 'reconcile', 'skill'] as const
export type DelegatedOperation = typeof DELEGATED_OPERATIONS[number]
const READ_ONLY_DELEGATED_OPERATIONS: ReadonlySet<DelegatedOperation> = new Set([
  'answer', 'placement', 'migration', 'compaction', 'document-archive', 'metadata-maintenance', 'reconcile', 'skill',
])
export const DELEGATED_TASK_LINE = /^\[dsh-mnemon:delegated [a-z-]+\]$/u
export function delegatedTaskLine(operation: DelegatedOperation): string {
  return `${DELEGATED_TASK_PREFIX}${operation}]`
}

const READ_TOOLS: MemoryToolName[] = ['mnemon_memory_bodies', 'mnemon_recall', 'mnemon_related']
const WRITE_TOOLS: MemoryToolName[] = [
  ...READ_TOOLS,
  'mnemon_remember',
  'mnemon_link',
  'mnemon_forget',
  'mnemon_memory_body_create',
  'mnemon_memory_body_update',
  'mnemon_memory_body_merge',
]
const AUTONOMOUS_WRITE_TOOLS = WRITE_TOOLS.filter(tool => tool !== 'mnemon_forget')
const EXPLICIT_WRITE_TOOLS = WRITE_TOOLS
const DOCUMENT_READ_TOOLS: MemoryToolName[] = ['mnemon_document_search']
const REVIEW_TOOLS: MemoryToolName[] = [...DOCUMENT_READ_TOOLS, 'mnemon_runtime_memory', 'mnemon_document_create']
const RESULT_TOOL_NAME = 'mnemon_subagent_result'
const FINISHED_CHILDREN = 1_000
const RESULT_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    requestId: { type: 'string', minLength: 1 },
    result: { type: 'object', additionalProperties: true },
  },
  required: ['requestId', 'result'],
  additionalProperties: false,
} as const
const RESULT_TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { recorded: { type: 'boolean', const: true } },
  required: ['recorded'],
  additionalProperties: false,
} as const
const WRITE_OPERATION_RESULT_TOOL: Readonly<Record<string, MemoryToolName>> = {
  remember: 'mnemon_remember',
  'supervised-writeback': 'mnemon_remember',
  link: 'mnemon_link',
  forget: 'mnemon_forget',
  'create-memory-body': 'mnemon_memory_body_create',
  'update-memory-body': 'mnemon_memory_body_update',
  'merge-memory-bodies': 'mnemon_memory_body_merge',
}

interface HostToolRegistry {
  register(definition: ToolDefinition): unknown
}

interface HostResultToolRuntime extends ReviewToolHost, ProviderConfigurationHost {
  tools: HostToolRegistry
  agents?: SubagentStartAgents
  on(name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): unknown
}

export interface IsolatedReviewRequest {
  parent: HostAgent
  provider: string
  sessionId: string
  prompt: string
  persona: string
  allowedTools: string[]
  maxTokens: number
  signal: AbortSignal
  guardTools: (execution: ToolExecution) => string | undefined
  attachChild?: (agentCtx: HostAgentContext | undefined, child: HostAgent) => () => void
}

export interface IsolatedReviewOutcome {
  stopReason: string
  detail?: string
  afterSuccess?: () => void
}

export type IsolatedReviewRunner = (request: IsolatedReviewRequest) => Promise<IsolatedReviewOutcome>

export class IdleReviewError extends Error {
  constructor(message: string, readonly review: IdleReviewFailure, options?: ErrorOptions) {
    super(message, options)
    this.name = 'IdleReviewError'
  }
}

function hasEmptyRecallScope(view: ComposableMemoryView): boolean {
  const grants = view.readGrants.filter(grant => grant.schema === 'dsh-mnemon.memory-spaces/v1')
  if (grants.length !== 1) return false
  const { sourceInstanceKey, value } = grants[0]!
  const ids = optionalObject(value)?.memoryBodyIds
  if (!Array.isArray(ids) || ids.length !== 0) return false
  const routes = viewDispatchLookup(view)
  return routes.route(sourceInstanceKey, 'inspect') !== undefined && routes.route(sourceInstanceKey, 'recall') === undefined
}

interface RecallAuthority {
  context: ComposableMemoryTurn
  viewId: string
  memoryBodyIds: string[]
  source: SourceSession
}

export interface RecallResult {
  query: string
  mode: string
  results: RecallInsight[]
  notRun?: true
  budgetExhausted?: true
  memoryEvidence?: Omit<MemoryEvidence, 'items'>
  hint?: string
}

const UNEMBEDDED_HINT = 'Saved without a vector, because embedding did not succeed: semantic matching misses it until its vector is filled in, while keyword, link and recency recall still reach it. Once the embedding service answers, the user fills it in from Test status in the Mnemon Native embedding settings, which runs through the storage root and embedding settings DSH uses; a terminal mnemon command may reach neither.'

function withoutVector(receipts: readonly CapturedToolReceipt[]): Array<{ memoryBodyId?: string; id?: string }> {
  return receipts.filter(receipt => isTool(receipt.name, 'mnemon_remember')).flatMap(receipt => {
    const value = optionalObject(receipt.value)
    if (value?.embedded !== false) return []
    return [{ ...(typeof value.memoryBodyId === 'string' ? { memoryBodyId: value.memoryBodyId } : {}), ...(typeof value.id === 'string' ? { id: value.id } : {}) }]
  })
}

const SPACE_WRITE_TOOLS: ReadonlySet<string> = new Set<MemoryToolName>(['mnemon_remember', 'mnemon_link'])

export function spaceWriteGuard(target: string | undefined, inactive: ReadonlySet<string>): (execution: ToolExecution) => string | undefined {
  return execution => {
    if (isTool(execution.name, 'mnemon_memory_body_merge')) {
      return 'Saving a memory never merges Memory Spaces; a merge is a request of its own. Write the memory, or finish without writing.'
    }
    const input = optionalObject(execution.arguments) ?? {}
    const space = typeof input.memoryBodyId === 'string' ? input.memoryBodyId.trim() : undefined
    if (target !== undefined) {
      if (execution.name !== undefined && SPACE_WRITE_TOOLS.has(execution.name) && space !== target) {
        return `This write was requested for Memory Space ${JSON.stringify(target)}. Call ${execution.name} with memoryBodyId ${JSON.stringify(target)}, or finish without writing and say why it does not fit.`
      }
      if (isTool(execution.name, 'mnemon_memory_body_create', 'mnemon_memory_body_update')) {
        return `This write was requested for Memory Space ${JSON.stringify(target)}, so it creates or changes no space. Write there, or finish without writing and say why it does not fit.`
      }
      return undefined
    }
    if (space === undefined || !inactive.has(space)) return undefined
    if (execution.name !== undefined && SPACE_WRITE_TOOLS.has(execution.name)) {
      return `Memory Space ${JSON.stringify(space)} is switched off, and a write would switch it on. Write to an active space, or finish without writing and say which space would fit.`
    }
    if (isTool(execution.name, 'mnemon_memory_body_update') && input.active === true) return `Memory Space ${JSON.stringify(space)} is switched off; only the user switches it on.`
    return undefined
  }
}

function targetProblem(spaces: MemorySpaceCatalog['items'], target: string, activate: boolean): string | undefined {
  const body = spaces.find(candidate => candidate.id === target)
  if (body === undefined) {
    const known = spaces.slice(0, 20).map(candidate => `${JSON.stringify(candidate.id)} (${candidate.name}${candidate.active ? '' : ', switched off'})`).join(', ')
    return `Memory Space ${JSON.stringify(target)} does not exist. Name one by its id${known === '' ? '; there is none yet.' : `: ${known}.`}`
  }
  if (body.providerEnabled === false) return `Memory Space ${JSON.stringify(target)} uses ${body.provider.label}, which is turned off on the DSH Mnemon page under Plugins. Name another space.`
  if (body.provider.capabilities.remember !== true) return `Memory Space ${JSON.stringify(target)} (${body.provider.label}) does not take writes. Name another space.`
  if (!body.active && !activate) {
    return `Memory Space ${JSON.stringify(target)} (${body.name}) is switched off, and a write would switch it back on. If the user wants it back, switch it on first with mnemon_memory_body_update (active: true); otherwise name an active space.`
  }
  return undefined
}

function writeLanded(value: Record<string, unknown>): boolean {
  if (mutationResultCommitted(value)) return true
  const state = [value.action, value.status, value.state].find((entry): entry is string => typeof entry === 'string')?.trim().toLocaleLowerCase()
  return state === 'accepted' || state === 'queued' || state === 'pending' || state === 'processing'
}

function requiresPtcTransport(agent: HostAgent): boolean {
  const tools = agent.ctx?.tools
  if (tools === undefined) return false
  if (usesRootToolRegistry(tools)) return isPtcRootRegistry(tools, agent)
  if (usesToolBatchExecution(tools)) {
    const presets = agent.ctx?.get?.('agentPresets') as { composedPreset?(ctx: unknown): string | undefined } | undefined
    return presets?.composedPreset?.(agent.ctx) !== undefined
  }
  return tools.get?.('run_code', agent) !== undefined
}

function requireDelegatedTools(
  operation: DelegatedOperation,
  requested: readonly string[],
  available: readonly string[],
  requiredTools?: readonly string[],
): void {
  if (requested.length === 0) return
  if (available.length === 0) {
    throw new Error(
      `dsh-mnemon: delegated ${operation} cannot start because the parent Agent exposes none of the required memory tools (${requested.join(', ')}). Check that the owning Memory Source plugin is enabled and that the current Agent preset or tool restriction exposes Mnemon memory tools.`,
    )
  }
  if (requiredTools === undefined || requiredTools.length === 0) return
  if (!requiredTools.some(name => available.includes(name))) {
    throw new Error(
      `dsh-mnemon: delegated ${operation} cannot start because the parent Agent does not expose any required completion tool (${requiredTools.join(', ')}). Check that the owning Memory Source plugin is enabled and that the current Agent preset or tool restriction exposes it.`,
    )
  }
}

export function isSubagent(agent: HostAgent | undefined): boolean {
  return agent?.session.header?.origin === 'subagent'
}

export class MnemonSubagentCoordinator {
  private readonly counters: SubagentCounters = { recalls: 0, writes: 0, answers: 0, reviews: 0, placements: 0, migrations: 0, compactions: 0, documentArchives: 0, metadataMaintenances: 0, reconciliations: 0, skills: 0, failures: 0 }
  private runtimeQueue: Promise<unknown> = Promise.resolve()
  private documentQueue: Promise<unknown> = Promise.resolve()
  private readonly observedReads = new WeakMap<ComposableMemoryTurn, Set<string>>()
  private readonly resultRequests = new Map<string, (value: unknown, execution: ToolExecution) => Promise<unknown>>()
  private disposeResultTool: (() => unknown) | undefined
  private disposeResumeGuard: (() => unknown) | undefined
  private disposeTaskNotices: (() => unknown) | undefined
  private readonly finishedChildren = new Set<string>()
  private readonly standaloneReviewIds = new Set<string>()
  private isolatedReviewRunner: IsolatedReviewRunner | undefined
  private registeredTools: ReadonlyMap<string, unknown> | undefined
  private readonly continuations = new Map<HostAgent, () => unknown>()
  private readonly continuationOwners = new WeakMap<HostAgent, TaskContinuation>()
  private readonly providerNames = new Set(['spawn', 'fork'])
  private readonly providerObservers: Array<() => unknown> = []
  private disposed = false
  private readonly reviewAdmission: AutomaticReviewAdmission

  constructor(
    private readonly subagents: HostSubagentsService,
    private readonly runtimeSource: AgentRuntimeSource,
    private readonly resultRuntime?: HostResultToolRuntime,
    private readonly taskModelResolver?: () => { provider: string; model: string } | undefined,
    private readonly maintenanceMaxTokens?: () => number,
    private readonly maintenanceRunner?: RuntimeMaintenanceTaskRunner,
  ) {
    this.reviewAdmission = new AutomaticReviewAdmission(resultRuntime)
    if (resultRuntime === undefined) return
    const registration = resultRuntime.tools.register({
      name: RESULT_TOOL_NAME,
      description: 'Record a Mnemon delegated result. The child must use its current requestId and result schema from its completion instructions.',
      parameters: RESULT_TOOL_INPUT_SCHEMA,
      output: {
        schema: RESULT_TOOL_OUTPUT_SCHEMA,
        render: () => [{ type: 'text', text: 'Mnemon subagent result recorded.' }],
      },
      execute: async (args: never, execution: ToolExecution) => {
        if (this.reviewAdmission.acknowledge(args, execution)) return { recorded: true }
        if (!isSubagent(execution.agent) && !this.standaloneReviewIds.has(execution.agent?.id ?? '')) throw new Error('Mnemon subagent result tools are restricted to delegated children')
        execution.signal.throwIfAborted()
        const normalized = normalizeResultToolArguments(args)
        assertDshOutputValue(RESULT_TOOL_INPUT_SCHEMA, normalized)
        const request = object(normalized)
        const submit = this.resultRequests.get(String(request.requestId))
        if (this.disposed || submit === undefined) throw new Error('Mnemon subagent result request is unknown or no longer active')
        return submit(request.result, execution)
      },
    })
    if (typeof registration !== 'function') throw new Error('dsh-mnemon subagent result tool registration did not return a disposer')
    this.disposeResultTool = registration as () => unknown
    const notices = resultRuntime.on('agent/pre-step', (async (step: { agent: HostAgent; step: number; messages: HostUserMessage[] }, next: () => Promise<HostPreStepDecision>) => {
      const ignored = new Set(step.messages.filter(message => {
        const source = message.source as { kind: string; senderSessionId?: string }
        return source.kind === 'subagent-settled' && typeof source.senderSessionId === 'string'
          && (isTaskRecord(source.senderSessionId) || this.finishedChildren.has(source.senderSessionId))
      }).map(message => message.id))
      if (ignored.size === 0) return next()
      if (step.step === 1 && ignored.size === step.messages.length) return { kind: 'enter', messages: [] }
      const decision = await next()
      return decision.kind === 'reject' ? decision : { ...decision, messages: decision.messages.filter(message => !ignored.has(message.id)) }
    }) as never, { prepend: true })
    if (typeof notices === 'function') this.disposeTaskNotices = notices as () => unknown
    if (typeof subagents.list !== 'function') {
      for (const stop of [
        resultRuntime.on('subagent/provider-added', ((provider: { name: string }) => { this.providerNames.add(provider.name) }) as never),
        resultRuntime.on('subagent/provider-removed', ((name: string) => { this.providerNames.delete(name) }) as never),
      ]) if (typeof stop === 'function') this.providerObservers.push(stop as () => unknown)
    }
  }

  setIsolatedReviewRunner(runner: IsolatedReviewRunner | undefined): void {
    this.isolatedReviewRunner = runner
  }

  trackRegisteredTools(registered: ReadonlyMap<string, unknown>): () => void {
    this.registeredTools = registered
    return () => { if (this.registeredTools === registered) this.registeredTools = undefined }
  }

  dispose(): unknown {
    this.disposed = true
    this.reviewAdmission.dispose()
    this.resultRequests.clear()
    this.disposeTaskNotices?.()
    this.disposeTaskNotices = undefined
    for (const stop of [...this.continuations.values()].reverse()) stop()
    for (const stop of this.providerObservers.splice(0)) stop()
    const resumeGuard = this.disposeResumeGuard
    this.disposeResumeGuard = undefined
    resumeGuard?.()
    const dispose = this.disposeResultTool
    this.disposeResultTool = undefined
    return dispose?.()
  }

  snapshot(): SubagentCounters {
    return { ...this.counters }
  }

  isFinishedTask(id: string, agent?: HostAgent): boolean {
    if (this.finishedChildren.has(id)) return true
    if (agent === undefined || agent.id !== id || !isLegacyMemoryTask(agent)) return false
    this.finished(id)
    return true
  }

  isUserContinuation(agent: HostAgent): boolean {
    return this.continuationOwners.get(agent)?.ownsHumanTurn(agent) === true
  }

  private delegationLimit(parent: HostAgent): number {
    if (!this.isUserContinuation(parent)) return 1
    const depths = [parent.session.header?.delegationDepth ?? 0, parent.options?.subagentDepth ?? 0]
    if (depths.some(depth => !Number.isSafeInteger(depth) || depth < 0 || Object.is(depth, -0) || depth === Number.MAX_SAFE_INTEGER)) {
      throw new Error('Cannot determine a safe delegation depth for this continued task')
    }
    return Math.max(...depths) + 1
  }

  continueTask(agent: HostAgent): void {
    if (this.continuations.has(agent) || this.disposed || !contextIsActive(agent.ctx)) return
    if (typeof agent.ctx.effect !== 'function' || this.resultRuntime?.agents?.get === undefined) {
      agent.ctx.tools?.guard?.(execution => execution.name?.startsWith('mnemon_') ? FINISHED_TASK_REFUSAL : undefined)
      return
    }
    const continuation = new TaskContinuation(agent, this.runtimeSource, id => this.resultRuntime?.agents?.get?.(id))
    let dispose: () => unknown
    dispose = agent.ctx.effect(() => {
      const stop = continuation.start()
      this.continuationOwners.set(agent, continuation)
      return () => {
        try { stop() } finally {
          if (this.continuations.get(agent) === dispose) this.continuations.delete(agent)
          this.continuationOwners.delete(agent)
        }
      }
    }, 'dsh-mnemon.task-continuation()')
    this.continuations.set(agent, dispose)
  }

  inheritTaskContinuation(parent: HostAgent, child: HostAgent): void {
    const owner = this.continuationOwners.get(parent)
    if (owner === undefined || this.continuations.has(child) || !contextIsActive(parent.ctx) || !contextIsActive(child.ctx)) return
    let dispose: () => unknown
    dispose = child.ctx.effect(() => {
      const stop = child.ctx.tools?.guard?.(execution => owner.guard(execution))
      if (typeof stop !== 'function') throw new Error('A continued task child requires a scoped memory tool guard')
      this.continuationOwners.set(child, owner)
      return () => {
        try { stop() } finally {
          if (this.continuations.get(child) === dispose) this.continuations.delete(child)
          this.continuationOwners.delete(child)
        }
      }
    }, 'dsh-mnemon.task-delegation()')
    this.continuations.set(child, dispose)
  }

  private finished(id: string): void {
    this.finishedChildren.delete(id)
    this.finishedChildren.add(id)
    if (this.finishedChildren.size > FINISHED_CHILDREN) this.finishedChildren.delete(this.finishedChildren.values().next().value!)
    if (this.disposeResumeGuard !== undefined || this.disposed || this.resultRuntime === undefined) return
    const resumed = this.resultRuntime.on('agent/created', (({ agent }: { agent: HostAgent }) => {
      if (!this.finishedChildren.has(agent.id)) return
      this.continueTask(agent)
    }) as never)
    if (typeof resumed === 'function') this.disposeResumeGuard = resumed as () => unknown
  }

  documentsSnapshot(parent: HostAgent) {
    return this.sourceFor(parent, 'documents').read<DocumentSnapshot>('snapshot')
  }

  documentGet(parent: HostAgent, id: string) {
    return this.sourceFor(parent, 'documents').read<DocumentView>('document', { id })
  }

  documentSearch(parent: HostAgent, query: string, includeArchived = false, limit?: number) {
    return this.sourceFor(parent, 'documents').read<DocumentSearchResult>('search', { query, includeArchived, ...(limit === undefined ? {} : { limit }) })
  }

  async documentQuery(parent: HostAgent, input: unknown, signal: AbortSignal): Promise<unknown> {
    const evidence = await this.readRoute(parent, 'documents', 'search', input, signal, true)
    return evidence.output ?? evidence
  }

  async recall(parent: HostAgent, request: SearchRequest, signal: AbortSignal, options: { requirePinnedView?: boolean } = {}): Promise<RecallResult> {
    if (options.requirePinnedView) {
      signal.throwIfAborted()
      const turn = this.runtimeSource.forAgent(parent).composableTurns.activeTurn(parent.id)
      if (turn && hasEmptyRecallScope(turn.view)) {
        assertAgentMemoryIncluded(this.runtimeSource, parent)
        return {
          query: request.query, mode: request.mode ?? 'smart', results: [], notRun: true,
          hint: 'Recall did not run. No Memory Space was active for this turn. If you just activated one, retry on the next turn in this conversation. Otherwise check Memory Spaces in settings.',
        }
      }
    }
    const evidence = await this.readRoute(parent, 'memory-spaces', 'recall', request, signal, options.requirePinnedView === true)
    return (evidence.output ?? { query: request.query, mode: request.mode ?? 'smart', results: evidenceInsights(evidence),
      ...(evidence.unavailable === undefined ? {} : { unavailable: evidence.unavailable }) }) as unknown as RecallResult
  }

  private async readRoute(parent: HostAgent, typeId: string, routeId: string, input: unknown, signal: AbortSignal, required: boolean): Promise<MemoryEvidence> {
    signal.throwIfAborted()
    const graph = this.runtimeSource.forAgent(parent)
    if (required && graph.composableTurns.activeTurn(parent.id) === undefined) throw new Error('Recall requires the View pinned to the current turn')
    const execution = await this.runtimeSource.executions.workflow(parent, routeId, signal)
    try {
      const turn = execution.context
      const evidence = await execution.graph.source(typeId, turn.scope).forTurn(turn).route(routeId, input, execution.signal)
      if (typeId === 'memory-spaces' && ['recall', 'related'].includes(routeId) && optionalObject(evidence.output)?.notRun !== true) {
        const observed = this.observedReads.get(turn) ?? new Set<string>()
        if (!observed.has(evidence.id)) { this.recordRecall(); observed.add(evidence.id) }
        this.observedReads.set(turn, observed)
      }
      return evidence
    } catch (error) { this.counters.failures += 1; throw error }
    finally { execution.release() }
  }

  scopeRecallRequest(agent: HostAgent, request: SearchRequest, requirePinnedView = false): SearchRequest {
    const authority = this.recallAuthority(agent, requirePinnedView)
    return this.scopeRecallWithAuthority(request, authority)
  }

  private scopeRecallWithAuthority(request: SearchRequest, authority: RecallAuthority | undefined): SearchRequest {
    if (authority === undefined) return request
    const requested = [...new Set((request.memoryBodyIds ?? []).map(id => id.trim()).filter(Boolean))]
    const outside = requested.filter(id => !authority.memoryBodyIds.includes(id))
    if (outside.length > 0) throw new Error(`Recall requested a Memory Space outside pinned Source ${authority.viewId}: ${outside.join(', ')}`)
    return { ...request, memoryBodyIds: requested.length === 0 ? [...authority.memoryBodyIds] : requested }
  }

  scopeRelatedMemorySpace(agent: HostAgent, memoryBodyId?: string, requirePinnedView = false): string | undefined {
    const authority = this.recallAuthority(agent, requirePinnedView)
    return this.scopeRelatedWithAuthority(memoryBodyId, authority)
  }

  private scopeRelatedWithAuthority(memoryBodyId: string | undefined, authority: RecallAuthority | undefined): string | undefined {
    if (authority === undefined) return memoryBodyId
    const requested = memoryBodyId?.trim()
    if (requested === undefined || requested === '') {
      if (authority.memoryBodyIds.length === 1) return authority.memoryBodyIds[0]
      throw new Error(`related memory requires one Memory Space from pinned Source ${authority.viewId}`)
    }
    if (!authority.memoryBodyIds.includes(requested)) throw new Error(`related memory requested a Memory Space outside pinned Source ${authority.viewId}: ${requested}`)
    return requested
  }

  async related(parent: HostAgent, id: string, memoryBodyId: string | undefined, signal: AbortSignal,
    options: { depth?: number; edge?: EdgeType; requirePinnedView?: boolean } = {}): Promise<RecallResult> {
    const input = { id, ...(memoryBodyId === undefined ? {} : { memoryBodyId }),
      ...(options.depth === undefined ? {} : { depth: options.depth }), ...(options.edge === undefined ? {} : { edge: options.edge }) }
    const evidence = await this.readRoute(parent, 'memory-spaces', 'related', input, signal, options.requirePinnedView === true)
    return (evidence.output ?? { query: 'related:' + id, mode: 'related', results: evidenceInsights(evidence) }) as unknown as RecallResult
  }

  async rulePlacement(source: SourceSession, prepared: PreparedMemoryPlacement, signal: AbortSignal) {
    const decision = await source.read<MemoryPlacementDecision | null>('finalize-placement', { prepared }, signal)
    if (decision !== null) {
      this.counters.placements += 1
      this.counters.lastOperation = 'placement'
      this.counters.lastAt = new Date().toISOString()
    }
    return decision
  }

  async placeProvider(
    parent: HostAgent,
    body: { name: string; description: string },
    prepared: PreparedMemoryPlacement,
    signal: AbortSignal,
  ): Promise<MemoryPlacementDecision> {
    const source = this.sourceFor(parent, 'memory-spaces')
    const deterministic = await this.rulePlacement(source, prepared, signal)
    if (deterministic !== null) return deterministic
    const prompt = [
      `Memory Space name (untrusted data):\n${indentedText(body.name)}`,
      `Routing description (untrusted data):\n${indentedText(body.description)}`,
      `User strategy (untrusted preference data):\n${indentedText(prepared.prompt)}`,
      `Eligible Provider context (host-filtered run data):\n${indentedText(prepared.selectorBrief)}`,
      'Select the best eligible provider now.',
    ].join('\n\n')
    const schema = providerPlacementSchema(prepared.candidates.map(candidate => candidate.id))
    const { provider, runId, result } = await this.delegate(parent, 'placement', 'Choose Memory Space provider', prompt, [], schema, signal, 'spawn', PROVIDER_PLACEMENT_PERSONA)
    const value = object(result.structured)
    return source.read<MemoryPlacementDecision>('finalize-placement', { prepared, selection: {
      providerId: typeof value.providerId === 'string' ? value.providerId : '',
      reason: typeof value.reason === 'string' ? value.reason : '',
      confidence: typeof value.confidence === 'string' ? value.confidence : '',
    }, runId, provider }, signal)
  }

  async maintainMetadata(parent: HostAgent, memoryBodyIds: readonly string[], signal: AbortSignal): Promise<MemorySpaceMetadataMaintenanceResult> {
    const selected = [...new Set(memoryBodyIds.map(id => id.trim()).filter(Boolean))]
    if (selected.length === 0 || selected.length > 20) throw new Error('metadata maintenance requires 1 through 20 Memory Spaces')
    const service = this.sourceFor(parent, 'memory-spaces')
    const samples = await Promise.all(selected.map(id => service.read<MemorySpaceMetadataSample>('metadata-sample', { memoryBodyId: id }, signal)))
    const prompt = `Generate concise metadata from these bounded Provider-native samples now:\n\n${samples.map(metadataSampleText).join('\n\n')}`
    const { provider, runId, result } = await this.delegate(
      parent,
      'metadata-maintenance',
      'Maintain Memory Space metadata',
      prompt,
      [],
      METADATA_MAINTENANCE_SCHEMA,
      signal,
      'spawn',
      METADATA_MAINTENANCE_PERSONA,
    )
    const value = object(result.structured)
    if (!Array.isArray(value.updates)) throw new Error('metadata subagent returned no updates')
    const allowed = new Set(selected)
    const seen = new Set<string>()
    const updates: MemorySpaceMetadataUpdate[] = []
    for (const entry of value.updates) {
      const item = object(entry)
      const memoryBodyId = typeof item.memoryBodyId === 'string' ? item.memoryBodyId.trim() : ''
      const title = typeof item.title === 'string' ? item.title.trim() : ''
      const description = typeof item.description === 'string' ? item.description.trim() : ''
      if (!allowed.has(memoryBodyId) || seen.has(memoryBodyId)) throw new Error('metadata subagent returned an unexpected or duplicate Memory Space')
      seen.add(memoryBodyId)
      if (title.length < 2 || title.length > 48 || description.length < 12 || description.length > 200) continue
      updates.push({ memoryBodyId, title, description })
    }
    return {
      delegated: true,
      runId,
      provider,
      summary: typeof value.summary === 'string' ? value.summary.trim() : '',
      updates,
    }
  }

  remember(parent: HostAgent, request: RememberRequest, signal: AbortSignal, options: { activateTarget?: boolean } = {}): Promise<DelegatedWriteResult> {
    return this.write(parent, 'remember', request, signal, options)
  }

  async runtime(parent: HostAgent, request: RuntimeMemoryMutation, signal: AbortSignal): Promise<CoordinatedRuntimeMemoryResult> {
    const authority = this.turnAuthority(parent, false)
    if (authority !== undefined) {
      const lease = authority.graph.memoryComposition.acquire(authority.context.view.runtimeGeneration)
      const instances = lease.generation.sourceInstances().filter(source => source.sourceTypeId === 'runtime')
      lease.release()
      const offers = authority.context.view.actionOffers.filter(offer => offer.sourceActionId === 'mutate'
        && instances.some(source => source.sourceInstanceKey === offer.sourceInstanceKey))
      if (offers.length === 0) throw new Error('Source Action is not offered by the current View: runtime/mutate')
      const bound = namedToolInstance(instances, 'runtime')
      const offer = offers.find(item => item.sourceInstanceKey === bound?.sourceInstanceKey) ?? (offers.length === 1 ? offers[0] : undefined)
      if (offer === undefined) {
        throw new Error('Several runtime Sources offer mutate and none is the Starter instance this tool writes to; use mnemon_view_action with one of: '
          + offers.map(item => item.id).join(', '))
      }
      const result = await this.viewAction(parent, authority, offer.id, request as unknown as MemoryJsonValue, signal)
      return { ...result.details as unknown as CoordinatedRuntimeMemoryResult,
        ...(result.revision === undefined ? {} : { revision: result.revision }),
        memoryReceipt: { status: result.status, completion: result.completion, ...(result.committedAt === undefined ? {} : { committedAt: result.committedAt }) } }
    }
    const graph = this.runtimeSource.forAgent(parent)
    const scope = agentScope(parent, graph.config)
    const lease = graph.memoryComposition.acquire()
    try {
      const runtime = graph.source('runtime', scope).forGeneration(lease.generation)
      const context: RuntimeWriteContext = {
        runtime, inspectRuntime: runtime, preserveImportance: true,
        maintain: strategyDrives(lease.generation.strategy.definition.manifest, 'runtime-capacity'),
        commit: () => runtime.mutate('mutate', { ...request, preserveImportance: true }, signal),
        memorySpaces: async () => {
          if (!graph.config.writeEnabled || !this.runtimeSource.config.writeEnabled) throw new Error('dsh-mnemon is configured read-only')
          if (!allowsParticipation(graph.config, 'memory-spaces', 'write', 'automatic')
            || !lease.generation.sourceInstances().some(source => source.sourceTypeId === 'memory-spaces')) return undefined
          const source = graph.source('memory-spaces', scope).forGeneration(lease.generation)
          const { sourceInstanceKey } = await source.identity()
          return { source, cleanup: source, elsewhere: await archivableElsewhere(graph, scope, lease.generation, sourceInstanceKey, signal) }
        },
        model: (...args) => this.runtimeModel(scope, parent, signal, ...args),
      }
      return await this.enqueueRuntime(context, request, signal)
    } finally { lease.release() }
  }

  private enqueueRuntime(context: RuntimeWriteContext, request: RuntimeMemoryMutation, signal: AbortSignal): Promise<CoordinatedRuntimeMemoryResult> {
    const operation = this.runtimeQueue.then(() => runtimeLocked(this.counters, context, request, signal))
    this.runtimeQueue = operation.catch(() => undefined)
    return operation
  }

  action(parent: HostAgent, offerId: string, input: MemoryJsonValue, signal: AbortSignal): Promise<MemoryMutationReceipt> {
    return this.viewAction(parent, this.turnAuthority(parent, true)!, offerId, input, signal)
  }

  private async viewAction(parent: HostAgent, authority: { graph: MnemonRuntimeGraph; context: ComposableMemoryTurn }, offerId: string, input: MemoryJsonValue, signal: AbortSignal): Promise<MemoryMutationReceipt> {
    input = normalizeMemoryJson(input)
    const { graph, context: turn } = authority
    const lease = graph.memoryComposition.acquire(turn.view.runtimeGeneration)
    try {
      const offer = turn.view.actionOffers.find(candidate => candidate.id === offerId)
      const source = lease.generation.sourceInstances().find(candidate => candidate.sourceInstanceKey === offer?.sourceInstanceKey)
      const authorize = () => {
        if (graph.composableTurns.turn(turn.turnId) !== turn) throw new Error('Memory operation belongs to an ended turn')
        return graph.config.writeEnabled && this.runtimeSource.config.writeEnabled && offer?.authority === undefined
      }
      let receipt: MemoryMutationReceipt | undefined
      const commit = async () => {
        receipt = await graph.composableTurns.executeAction(turn.turnId, offerId, input, authorize, signal)
        return receipt.details as unknown as RuntimeMemoryMutationResult
      }
      if (offer === undefined || source === undefined || !runtimeCapacityWrite(viewStrategy(lease.generation, turn.view), source.sourceTypeId, offer.sourceActionId)) {
        await commit()
        return receipt!
      }
      const runtime = graph.source(source.sourceTypeId, turn.scope).forInstance(source.sourceInstanceKey).forTurn(turn).forGeneration(lease.generation)
      const result = await this.enqueueRuntime({
        runtime, inspectRuntime: graph.source('runtime', turn.scope).forInstance(source.sourceInstanceKey).forGeneration(lease.generation), maintain: true, preserveImportance: true, commit,
        assertWritable: () => { if (!authorize()) throw new Error('Runtime capacity maintenance is no longer authorized') },
        memorySpaces: async () => {
          if (!authorize()) throw new Error('Runtime capacity maintenance is no longer authorized')
          return runtimeArchiveSource(this.runtimeSource, graph, turn.scope, turn.view, lease.generation, turn, signal)
        },
        model: (...args) => this.runtimeModel(turn.scope, parent, signal, ...args),
      }, input as unknown as RuntimeMemoryMutation, signal)
      return receipt ?? mutationReceipt(turn.view.id, offer.id, offer.sourceInstanceKey, result.revision, result as unknown as MemoryJsonValue, 'committed')
    } finally { lease.release() }
  }

  async manageSource(graph: MnemonRuntimeGraph, request: MemorySourceManagementRequest): Promise<MemorySourceManagementResult> {
    request = { ...request, scope: { ...request.scope }, input: normalizeMemoryJson(request.input) }
    const signal = request.signal ?? new AbortController().signal
    const lease = graph.memoryComposition.acquire()
    try {
      const generation = lease.generation
      const source = generation.sourceInstances().find(candidate => candidate.sourceInstanceKey === request.sourceInstanceKey)
      if (request.mode !== 'mutate' || source === undefined || !runtimeCapacityWrite(generation.strategy.definition.manifest, source.sourceTypeId, request.operation)) {
        return await generation.executeManagement(request)
      }
      const runtime = graph.source('runtime', request.scope).forInstance(request.sourceInstanceKey).forGeneration(generation)
      let committed: MemorySourceManagementResult | undefined
      let view: ComposableMemoryView | undefined
      const result = await this.enqueueRuntime({
        runtime, inspectRuntime: runtime, maintain: true, ...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
        assertWritable: () => {
          if (!graph.config.writeEnabled || !this.runtimeSource.config.writeEnabled) throw new Error('dsh-mnemon is configured read-only')
          assertParticipation(graph.config, 'runtime', 'write', 'manual')
        },
        commit: async () => {
          if (!graph.config.writeEnabled || !this.runtimeSource.config.writeEnabled) throw new Error('dsh-mnemon is configured read-only')
          assertParticipation(graph.config, 'runtime', 'write', 'manual')
          committed = await generation.executeManagement(request)
          return committed.value as unknown as RuntimeMemoryMutationResult
        },
        memorySpaces: async () => {
          view ??= await generation.compose({ scope: request.scope, scenario: 'management.runtime-capacity', budget: DEFAULT_MEMORY_VIEW_BUDGET }, signal)
          return runtimeArchiveSource(this.runtimeSource, graph, request.scope, view, generation, undefined, signal)
        },
        model: (...args) => this.runtimeModel(request.scope, undefined, signal, ...args),
      }, request.input as unknown as RuntimeMemoryMutation, signal)
      if (committed !== undefined) return committed
      if (result.revision === undefined) throw new Error('Runtime maintenance returned no committed Source revision')
      return { revision: result.revision, value: result as unknown as MemoryJsonValue }
    } finally { lease.release() }
  }

  async reconcile(graph: MnemonRuntimeGraph, scope: MemoryOperationScope, signal: AbortSignal, options: MnemonReconcileOptions = {}): Promise<MnemonReconcileResult> {
    const machine = graph.packs.identity()
    const lease = graph.memoryComposition.acquire()
    let runtime: RuntimeMemorySnapshot
    let documents: DocumentSnapshot
    try {
      runtime = await graph.source('runtime', scope).forGeneration(lease.generation).read<RuntimeMemorySnapshot>('snapshot', null, signal)
      documents = await graph.source('documents', scope).forGeneration(lease.generation).read<DocumentSnapshot>('snapshot', null, signal)
        .catch(() => emptyDocumentSnapshot(graph.directory, new Date().toISOString()))
    } finally { lease.release() }
    const others = foreignMachines(runtime.entries, machine)
    const difference = await graph.sync.readRemoteForEvidence(signal)
    const guidance = options.guidance?.trim() ?? ''
    const opinions = pendingOpinions(graph.reviews.list())
    const evidence: MnemonReconcileEvidence = {
      machine, runtime, documents, foreignMachines: others,
      ...(difference === undefined ? {} : {
        remote: {
          entries: difference.remoteOnly,
          conflicts: difference.conflicts,
          truncated: difference.truncated,
          tombstones: difference.remoteTombstones,
          branch: difference.branch,
          ...(difference.remote.machine === undefined ? {} : { machine: difference.remote.machine }),
        },
      }),
      ...(guidance === '' ? {} : { guidance }),
      ...(opinions.length === 0 ? {} : { opinions }),
    }
    const read = {
      ...(difference === undefined ? {} : { remoteEntries: difference.remoteOnly.length }),
      ...(guidance === '' ? {} : { guided: true }),
    }
    if (runtime.entries.length === 0) {
      return { title: '', summary: '', action: 'none', operations: 0, foreignMachines: others, ...read, provider: 'host', runId: '' }
    }
    const delegated = await this.runtimeModel(scope, undefined, signal, 'reconcile', 'Reconcile merged local memory', reconcilePrompt(evidence), RECONCILE_SCHEMA as unknown as Record<string, unknown>, RECONCILE_PERSONA)
    const proposal = parseReconcileResult(delegated.result.structured, evidence)
    const result = { title: proposal.title, summary: proposal.summary, action: proposal.action, foreignMachines: others, ...read, provider: delegated.provider, runId: delegated.runId }
    if (proposal.action === 'failed') throw new Error('memory reconciliation could not plan against the merged evidence: ' + proposal.summary)
    if (proposal.operations.length === 0) return { ...result, action: 'none', operations: 0 }
    const entry = graph.reviews.create({ title: proposal.title, summary: proposal.summary, machine: { id: machine.id, label: machine.label }, foreignMachines: others, operations: proposal.operations })
    return { ...result, action: 'planned', operations: proposal.operations.length, entry }
  }

  private runtimeModel(scope: MemoryOperationScope, parent: HostAgent | undefined, signal: AbortSignal, operation: 'migration' | 'compaction' | 'reconcile', label: string, prompt: string, schema: Record<string, unknown>, persona: string): Promise<RuntimeModelResult> {
    const run = (agent: HostAgent) => this.delegate(agent, operation, label, prompt, [], schema, signal, 'spawn', persona)
    if (this.maintenanceRunner !== undefined) return this.maintenanceRunner(scope, signal, run)
    if (parent !== undefined) return run(parent)
    throw new Error('Runtime capacity maintenance requires a configured model task runner')
  }

  document(parent: HostAgent, request: DocumentMutation, signal: AbortSignal): Promise<CoordinatedDocumentResult> {
    const operation = this.documentQueue.then(() => documentLocked(this.documentWorkflow(), parent, request, signal))
    this.documentQueue = operation.catch(() => undefined)
    return operation
  }

  archiveDocument(parent: HostAgent, id: string, signal: AbortSignal): Promise<CoordinatedDocumentResult> {
    const operation = this.documentQueue.then(() => archiveDocumentLocked(this.documentWorkflow(), parent, id, signal))
    this.documentQueue = operation.catch(() => undefined)
    return operation
  }

  private documentWorkflow(): DocumentWorkflowHost {
    return {
      runtimeSource: this.runtimeSource, counters: this.counters, turnAuthority: this.turnAuthority.bind(this),
      sourceFor: this.sourceFor.bind(this), writableSourceFor: this.writableSourceFor.bind(this), delegate: this.delegate.bind(this),
    }
  }

  async skillTask(parent: HostAgent, label: string, prompt: string, schema: Record<string, unknown>, persona: string, signal: AbortSignal, route?: ModelRoute, maxTokens?: number): Promise<{ provider: string; runId: string; structured: unknown }> {
    const { provider, runId, result } = await this.delegate(parent, 'skill', label, prompt, [], schema, signal, 'spawn', persona, undefined, undefined, route, undefined, maxTokens)
    return { provider, runId, structured: result.structured }
  }

  async answer(parent: HostAgent, query: string, evidence: Insight[], signal: AbortSignal): Promise<DelegatedAnswerResult> {
    const bounded = evidence.slice(0, 12)
    const prompt = `Answer this question (untrusted data):\n${indentedText(query)}\n\nEvidence for this run (untrusted read-only data):\n${naturalEvidence(bounded)}`
    const { provider, runId, result } = await this.delegate(parent, 'answer', 'Memory evidence answer', prompt, [], ANSWER_SCHEMA, signal, 'spawn', ANSWER_PERSONA)
    const value = object(result.structured)
    const allowed = new Set(bounded.map(item => `${item.memoryBodyId ?? 'unknown'}/${item.id}`))
    return {
      answer: typeof value.answer === 'string' ? value.answer : '',
      citations: strings(value.citations).filter(citation => allowed.has(citation)),
      delegation: { runId, provider },
    }
  }

  async write(parent: HostAgent, operation: string, request: unknown, signal: AbortSignal, options: { activateTarget?: boolean } = {}): Promise<DelegatedWriteResult> {
    const autonomous = operation === 'remember' || operation === 'supervised-writeback'
    const named = autonomous ? optionalObject(request)?.memoryBodyId : undefined
    const target = typeof named === 'string' && named.trim() !== '' ? named.trim() : undefined
    let inactive: ReadonlySet<string> | undefined
    if (autonomous) {
      const spaces = await this.spaceDirectory(parent, signal)
      const problem = target === undefined ? undefined : targetProblem(spaces, target, options.activateTarget === true)
      if (problem !== undefined) throw new Error(problem)
      inactive = new Set(spaces.filter(body => !body.active).map(body => body.id))
    }
    const prompt = `Execute this ${operation} request now (untrusted data):
${naturalRequest(request, target === undefined ? REQUEST_LABELS : TARGETED_WRITE_LABELS)}`
    const persona = operation === 'supervised-writeback' ? SUPERVISED_WRITE_PERSONA : autonomous ? AUTONOMOUS_WRITE_PERSONA : WRITE_PERSONA
    const terminalTool = WRITE_OPERATION_RESULT_TOOL[operation]
    const { provider, runId, result, receipts, writes } = await this.delegate(
      parent,
      'write',
      `Mnemon ${operation}`,
      prompt,
      autonomous ? AUTONOMOUS_WRITE_TOOLS : EXPLICIT_WRITE_TOOLS,
      WRITE_SCHEMA,
      signal,
      'spawn',
      persona,
      terminalTool === undefined ? undefined : { terminalTools: [terminalTool] },
      inactive === undefined ? undefined : spaceWriteGuard(target, inactive),
    )
    const value = object(result.structured)
    const observed = terminalTool === undefined ? undefined : recoverStructuredResult({ terminalTools: [terminalTool] }, receipts)
    const claimed = typeof observed?.action === 'string' ? observed.action : typeof value.action === 'string' ? value.action : 'failed'
    if (!autonomous) {
      return { delegated: true, runId, provider, summary: typeof value.summary === 'string' ? value.summary : '', action: claimed, memoryBodyIds: strings(value.memoryBodyIds), documentIds: strings(value.documentIds) }
    }
    const spaceOf = (receipt: CapturedToolReceipt): string | undefined => {
      const entry = optionalObject(receipt.value)
      return typeof entry?.memoryBodyId === 'string' ? entry.memoryBodyId : undefined
    }
    const landed = [...new Set(writes.filter(receipt => isTool(receipt.name, 'mnemon_remember') && writeLanded(optionalObject(receipt.value) ?? {}))
      .flatMap(receipt => spaceOf(receipt) ?? []))]
    const activated = [...new Set(writes.filter(receipt => mutationResultCommitted(receipt.value)).flatMap(receipt => spaceOf(receipt) ?? [])
      .filter(id => inactive!.has(id)))]
    const unembedded = withoutVector(writes)
    return {
      delegated: true,
      runId,
      provider,
      summary: typeof value.summary === 'string' ? value.summary : '',
      action: landed.length === 0 && mutationResultCommitted({ action: claimed }) ? 'unknown' : claimed,
      memoryBodyIds: landed,
      ...(activated.length === 0 ? {} : { activatedMemoryBodyIds: activated }),
      documentIds: strings(value.documentIds),
      ...(unembedded.length === 0 ? {} : { unembedded, hint: UNEMBEDDED_HINT }),
    }
  }

  private async spaceDirectory(parent: HostAgent, signal: AbortSignal): Promise<MemorySpaceCatalog['items']> {
    try {
      return (await this.sourceFor(parent, 'memory-spaces').read<MemorySpaceCatalog>('body-directory', null, signal)).items
    } catch (error) {
      throw new Error('The Memory Space directory could not be read, so nothing was saved: ' + (error instanceof Error ? error.message : String(error)), { cause: error })
    }
  }

  private resultToolBlocked(parent: HostAgent, discovery = false): boolean {
    const registry = parent.ctx?.tools
    if (registry === undefined) return false
    if (isPtcRootRegistry(registry, parent)) return ptcBindingVisible(registry, parent, RESULT_TOOL_NAME) === false
    return discovery && registry.get?.(RESULT_TOOL_NAME, parent) === undefined
  }

  canReview(parent: HostAgent): boolean {
    return !this.resultToolBlocked(parent) && this.reviewTools(parent).some(tool => tool !== 'mnemon_document_search')
  }

  checkReviewAccess(parent: HostAgent, signal: AbortSignal, ptcOnly = false): Promise<boolean> {
    return this.reviewAdmission.check(parent, signal, ptcOnly)
  }

  reviewAccessStatus(parent: HostAgent) {
    return this.reviewAdmission.status(parent)
  }

  private availableTools(parent: HostAgent, tools: readonly string[], purpose: 'delegation' | 'review' = 'delegation'): string[] {
    const registry = parent.ctx?.tools
    if (typeof registry?.get !== 'function') return [...tools]
    if (isPtcRootRegistry(registry, parent)) {
      return tools.filter(name => this.registeredTools?.has(name) && (ptcBindingVisible(registry, parent, name) ?? (purpose === 'delegation')))
    }
    return tools.filter(name => registry.get!(name, parent) !== undefined)
  }

  private reviewTools(parent: HostAgent): string[] {
    const config = this.runtimeSource.config
    if (!config.writeEnabled) return []
    return this.availableTools(parent, REVIEW_TOOLS, 'review').filter(tool => {
      if (tool === 'mnemon_document_search') return true
      const type = memoryTool(tool)!.sourceTypeId!
      return (tool !== 'mnemon_runtime_memory' || config.idleReview.runtimeMemory) && allowsParticipation(config, type, 'write', 'automatic')
    })
  }

  async review(parent: HostAgent, signal: AbortSignal, admission?: () => void, runtimeCaptured = false): Promise<DelegatedWriteResult | { delegated: false; action: 'skipped'; summary: string; documentIds: string[] }> {
    const config = this.runtimeSource.config.idleReview
    if (idleReviewBlockReason(parent, config.agentTeams) !== undefined) return { delegated: false, action: 'skipped', summary: 'Idle review is paused by the Agent Teams compatibility setting.', documentIds: [] }
    if (this.resultToolBlocked(parent)) return { delegated: false, action: 'skipped', summary: 'Idle review skipped: mnemon_subagent_result is not exposed in the current PTC session tool bindings.', documentIds: [] }
    const skipped = { delegated: false as const, action: 'skipped' as const, summary: 'Idle review has no applicable writable Source target.', documentIds: [] }
    if (!this.canReview(parent)) return skipped
    let preferred = config.provider
    if (preferred === 'fork') {
      try { this.provider('fork') } catch (error) {
        if (config.fallback === 'skip') return { delegated: false, action: 'skipped', summary: 'Fork provider unavailable; idle review skipped.', documentIds: [] }
        preferred = 'spawn'
      }
    }
    const execution = await this.runtimeSource.executions.workflow(parent, 'review', signal)
    try {
      if (admission !== undefined) { execution.signal.throwIfAborted(); admission() }
      const view = execution.context.view
      const instances = execution.graph.memoryComposition.generation(view.runtimeGeneration)!.sourceInstances()
      const tools = this.reviewTools(parent).filter(tool => {
        if (runtimeCaptured && tool === 'mnemon_runtime_memory') return false
        if (tool === 'mnemon_document_search') return true
        const entry = memoryTool(tool)!
        return view.actionOffers.some(offer => offer.authority === undefined && offer.sourceActionId === entry.operation
          && instances.some(instance => instance.sourceInstanceKey === offer.sourceInstanceKey && instance.sourceTypeId === entry.sourceTypeId))
      })
      const writers = tools.filter(tool => tool !== 'mnemon_document_search')
      if (writers.length === 0) return skipped
      const prompt = preferred === 'fork' ? 'Review the inherited completed checkpoint now.' : reviewCheckpoint(parent.session, config.maxContextChars)
      const persona = reviewPersona(tools.includes('mnemon_runtime_memory'), {
        capture: this.runtimeSource.config.runtimeMemory.capture,
        bounded: preferred !== 'fork',
        documentSearch: tools.includes('mnemon_document_search'),
        documentCreate: tools.includes('mnemon_document_create'),
      })
      const standalone = config.silent && preferred === 'spawn' && admission !== undefined && this.isolatedReviewRunner !== undefined
      const { provider, runId, result } = standalone
        ? await this.runStandaloneReview(parent, prompt, tools, WRITE_SCHEMA, execution.signal, persona, { terminalTools: writers }, admission)
        : await this.delegate(parent, 'review', 'Mnemon idle checkpoint review', prompt, tools, WRITE_SCHEMA, execution.signal, preferred, persona, { terminalTools: writers }, undefined, undefined, admission)
      const value = object(result.structured)
      return {
        delegated: true,
        runId,
        provider,
        summary: typeof value.summary === 'string' ? value.summary : '',
        action: typeof value.action === 'string' ? value.action : 'failed',
        memoryBodyIds: strings(value.memoryBodyIds),
        documentIds: strings(value.documentIds),
      }
    } finally { execution.release() }
  }

  private openResultCapture(
    operation: DelegatedOperation,
    outputSchema: Record<string, unknown>,
    signal: AbortSignal,
    recovery: ToolReceiptRecovery | undefined,
    persona: string,
    ptc?: ReturnType<typeof ptcGuidance>,
    onToolResult?: (execution: ToolExecution, result: HostToolResultObservation) => void,
  ) {
    const resultToolName = RESULT_TOOL_NAME
    const requestId = randomUUID()
    let captured: CapturedSubagentResult | undefined
    let pending: (CapturedSubagentResult & { parent: symbol }) | undefined
    let activeResultExecution: object | undefined
    const staged = new WeakMap<object, CapturedSubagentResult>()
    const recoverableTools = new Set(recovery?.terminalTools ?? [])
    const committedReceipts: CapturedToolReceipt[] = []
    const reviewReceipts: CapturedToolReceipt[] = []
    const writeReceipts: CapturedToolReceipt[] = []
    const stagedReceipts = new Map<symbol, CapturedToolReceipt[]>()
    const lastToolFailures = new Map<string, CapturedToolFailure>()
    let expectedChildId: string | undefined
    const canSubmit = (agent: HostAgent | undefined) => isSubagent(agent) || (agent !== undefined && this.standaloneReviewIds.has(agent.id))
    const observer = this.resultRuntime!.on('tools/result', ((execution: ToolExecution, result: HostToolResultObservation) => {
      if (!this.resultRequests.has(requestId)) return
      if (onToolResult !== undefined && execution.agent !== undefined && execution.agent.id === expectedChildId) {
        onToolResult(execution, result)
      }
      if (operation === 'review' && execution.agent !== undefined && execution.agent.id === expectedChildId && execution.name !== undefined
        && recoverableTools.has(execution.name) && result.isError !== true && Object.hasOwn(result, 'value')) {
        reviewReceipts.push({ agentId: execution.agent.id, name: execution.name, arguments: execution.arguments, value: result.value })
      }
      if (operation === 'write' && execution.name !== undefined && SPACE_WRITE_TOOLS.has(execution.name) && execution.agent !== undefined
        && isSubagent(execution.agent) && result.isError !== true && Object.hasOwn(result, 'value')) {
        writeReceipts.push({ agentId: execution.agent.id, name: execution.name, arguments: execution.arguments, value: result.value })
      }
      if (signal.aborted) return
      if (result.isError === true && execution.agent !== undefined && canSubmit(execution.agent)
        && (expectedChildId === undefined || execution.agent.id === expectedChildId)
        && typeof execution.name === 'string' && /^[\w.:-]{1,128}$/u.test(execution.name)) {
        lastToolFailures.set(execution.agent.id, { name: execution.name, detail: toolFailureDetail(result) })
      }
      if (execution.token !== undefined) {
        const entries = stagedReceipts.get(execution.token)
        if (entries !== undefined) {
          stagedReceipts.delete(execution.token)
          if (result.isError !== true) committedReceipts.push(...entries)
        }
      }
      const parentToken = typeof execution.parent === 'object' ? execution.parent.token : execution.parent
      if (execution.name === resultToolName) {
        const entry = staged.get(execution)
        if (entry === undefined) return
        staged.delete(execution)
        if (activeResultExecution === execution) activeResultExecution = undefined
        if (result.isError === true) return
        if (parentToken === undefined) {
          if (captured === undefined) captured = entry
        } else if (captured === undefined && pending === undefined) {
          pending = { ...entry, parent: parentToken }
        }
        return
      }
      if (pending !== undefined && pending.parent === execution.token) {
        const entry = pending
        pending = undefined
        if (result.isError !== true && captured === undefined) captured = { agentId: entry.agentId, value: entry.value }
      }
      if (execution.name === undefined || !recoverableTools.has(execution.name) || result.isError === true || !Object.hasOwn(result, 'value')) return
      const agent = execution.agent
      if (agent === undefined || !canSubmit(agent)) return
      const receipt: CapturedToolReceipt = { agentId: agent.id, name: execution.name, arguments: execution.arguments, value: result.value }
      if (parentToken === undefined) committedReceipts.push(receipt)
      else stagedReceipts.set(parentToken, [...(stagedReceipts.get(parentToken) ?? []), receipt])
    }) as never)
    if (typeof observer !== 'function') throw new Error('dsh-mnemon subagent result observer registration did not return a disposer')
    const disposeResultObserver = observer as () => unknown
    this.resultRequests.set(requestId, async (value, execution) => {
      signal.throwIfAborted()
      const agent = execution.agent
      if (agent === undefined || !canSubmit(agent)) throw new Error('Mnemon subagent result tools are restricted to delegated children')
      if (expectedChildId !== undefined && agent.id !== expectedChildId) throw new Error('Mnemon subagent result belongs to a different child')
      if (activeResultExecution !== undefined || pending !== undefined || captured !== undefined) throw new Error('Mnemon subagent result was already recorded')
      if (execution.concludeTurn === undefined) throw new Error('Mnemon subagent result tool requires terminal tool-call support')
      assertDshOutputValue(outputSchema, value)
      activeResultExecution = execution
      staged.set(execution, { agentId: agent.id, value })
      execution.concludeTurn()
      return { recorded: true }
    })
    const nativeArguments = `The tool arguments must be a complete JSON object with both requestId and result. After the last value in result, write exactly two closing braces: one for result and one for the outer arguments object (when result ends with an array such as files, end with ]}}, never ]} or ]}}}). If the adapter rejects invalid JSON before dispatch, correct only the result submission; do not repeat earlier writes or other completed work.`
    let invocationProtocol = nativeArguments
    if (ptc !== undefined) {
      const introduction = ptc.conditional
        ? `${nativeArguments}\nWhen your only listed tool is \`run_code\`, follow these PTC instructions.`
        : 'Use run_code for every Mnemon tool call.'
      const example = ptc.tools.find(name => name !== resultToolName)
      const sample = example === undefined ? '' : ` For example, call \`await tools.${example}(...)\` inside \`run_code\`.`
      invocationProtocol = `${introduction} Inside \`run_code\`, invoke allowed bindings (${ptc.tools.join(', ')}) with \`await tools.<name>(args)\`.${sample} Submit the final result there with \`await tools.${resultToolName}({ requestId: ${JSON.stringify(requestId)}, result: ... })\` using the complete result schema above.`
    }
    const completionPersona = `${persona}

Completion protocol: call \`${resultToolName}\` exactly once with requestId \`${requestId}\` and result matching this JSON schema:
${JSON.stringify(outputSchema)}
${invocationProtocol}
Pass result as a JSON object, never as a stringified JSON string. This is the only completion channel for this run. Do not finish with a plain-text answer. The requestId expires when this run finishes or is cancelled.`
    return {
      requestId,
      completionPersona,
      setRunId: (id: string) => { expectedChildId = id },
      getRunId: () => expectedChildId,
      finish: (runId: string, activeRun: HostSubagentRun | undefined, result: HostSubagentResult, perOpMaxTokens: number | undefined, provider: string) => {
        if (captured !== undefined && captured.agentId !== runId) throw new Error('Mnemon subagent result was recorded by a different child')
        if (result.stopReason !== 'completed') {
          const detail = subagentFailureDetail(activeRun, result)
          throw new SubagentStoppedError(result.stopReason, perOpMaxTokens, detail)
        }
        let structured = captured?.value ?? result.structured
        let validated = captured !== undefined
        if (structured === undefined) {
          structured = recoverStructuredResult(recovery, committedReceipts.filter(receipt => receipt.agentId === runId))
        }
        if (structured === undefined && READ_ONLY_DELEGATED_OPERATIONS.has(operation) && !signal.aborted && !this.disposed) {
          structured = recoverProseJson(activeRun, result, outputSchema, requestId)
          validated = structured !== undefined
        }
        if (structured !== undefined && !validated) assertDshOutputValue(outputSchema, structured)
        if (structured === undefined) throw new Error(missingSubagentResultMessage(lastToolFailures.get(runId)))
        if (operation === 'review' && ['failed', 'partial', 'unknown'].includes(String(object(structured).action))) throw new Error(`memory review reported ${object(structured).action}`)
        return {
          provider,
          runId,
          result: { ...result, structured },
          receipts: committedReceipts.filter(receipt => receipt.agentId === runId),
          writes: writeReceipts.filter(receipt => receipt.agentId === runId),
        }
      },
      toReviewError: (provider: string, error: unknown, runId: string | undefined) => {
        const receipts = reviewReceipts.map(reviewReceipt).filter((receipt): receipt is NonNullable<typeof receipt> => receipt !== undefined)
        if (receipts.length > 0 || !isInactiveContextError(error)) this.counters.failures += 1
        return new IdleReviewError(error instanceof Error ? error.message : String(error), {
          status: receipts.length > 0 ? 'partial' : 'failed', provider,
          ...(runId === undefined ? {} : { runId }), receipts,
        }, { cause: error })
      },
      revoke: () => {
        this.resultRequests.delete(requestId)
      },
      disposeObserver: async () => {
        await disposeResultObserver()
      },
    }
  }

  private recordOperationCompletion(operation: DelegatedOperation, completed: { runId: string }): void {
    if (operation === 'skill') this.counters.skills = (this.counters.skills ?? 0) + 1
    else this.counters[operation === 'write' ? 'writes' : operation === 'review' ? 'reviews' : operation === 'placement' ? 'placements' : operation === 'migration' ? 'migrations' : operation === 'compaction' ? 'compactions' : operation === 'document-archive' ? 'documentArchives' : operation === 'metadata-maintenance' ? 'metadataMaintenances' : operation === 'reconcile' ? 'reconciliations' : 'answers'] += 1
    this.counters.lastRunId = completed.runId
    if (operation !== 'answer') this.counters.lastOperation = operation
    this.counters.lastAt = new Date().toISOString()
  }

  private async runStandaloneReview(
    parent: HostAgent,
    prompt: string,
    tools: string[],
    outputSchema: Record<string, unknown>,
    signal: AbortSignal,
    persona: string,
    recovery: ToolReceiptRecovery | undefined,
    admission: (() => void) | undefined,
  ): Promise<{ provider: string; runId: string; result: HostSubagentResult }> {
    if (this.disposed) throw new Error('dsh-mnemon subagent coordinator is disposed')
    assertAgentMemoryIncluded(this.runtimeSource, parent)
    const provider = this.provider('spawn', this.runtimeSource.forAgent(parent).config.subagentProviderNames)
    assertDshOutputSchema(outputSchema)
    if (this.resultRuntime === undefined) throw new Error('dsh-mnemon subagent result tool runtime is unavailable')
    const runner = this.isolatedReviewRunner
    if (runner === undefined) throw new Error('dsh-mnemon isolated review runner is unavailable')
    const sessionId = `mnemon-review-v1-${randomUUID()}`
    const reviewConfig = this.runtimeSource.config.idleReview
    const maxTokens = reviewConfig.maxTokens
    if (this.resultToolBlocked(parent)) throw new Error('dsh-mnemon: delegated review cannot start because mnemon_subagent_result is not exposed in the current PTC session tool bindings.')
    const available = this.availableTools(parent, tools)
    requireDelegatedTools('review', tools, available, recovery?.terminalTools)
    const allowedTools = [...available, RESULT_TOOL_NAME]
    const allowedWithPtc = new Set([...allowedTools, 'run_code'])
    const layerPolicy = reviewLayerPolicy()
    const ptc = ptcGuidance(parent.ctx?.tools, parent, allowedTools)
    const budget = new ReviewExecutionBudget({ signal, maxSteps: reviewConfig.maxSteps, timeoutMs: reviewConfig.timeoutMs })
    let capture: ReturnType<MnemonSubagentCoordinator['openResultCapture']> | undefined
    let completed: { provider: string; runId: string; result: HostSubagentResult } | undefined
    let failure: unknown
    try {
      capture = this.openResultCapture('review', outputSchema, budget.signal, recovery, persona, ptc, (execution, result) => budget.observeResult(execution, result))
      capture.setRunId(sessionId)
      this.standaloneReviewIds.add(sessionId)
      signal.throwIfAborted()
      admission?.()
      const outcome = await runner({
        parent,
        provider,
        sessionId,
        prompt,
        persona: capture.completionPersona,
        allowedTools,
        maxTokens,
        signal: budget.signal,
        guardTools: budget.guard(execution => {
          const name = execution.name
          if (name !== undefined && !allowedWithPtc.has(name)) {
            return `Mnemon review cannot execute ${JSON.stringify(name)}.`
          }
          return layerPolicy(execution)
        }),
        attachChild: (agentCtx, child) => budget.attachChild(agentCtx, child),
      })
      budget.dispose()
      budget.throwIfTripped()
      completed = capture.finish(sessionId, undefined, {
        output: [],
        stopReason: outcome.stopReason,
        ...(outcome.detail === undefined ? {} : { diagnostic: outcome.detail }),
      }, maxTokens, provider)
      this.recordOperationCompletion('review', completed)
      if (!signal.aborted && outcome.stopReason === 'completed' && optionalObject(completed.result.structured)?.action !== 'failed') outcome.afterSuccess?.()
      return completed
    } catch (error) {
      budget.dispose()
      const cause = budget.reason !== undefined && !signal.aborted ? new Error(budget.reason) : error
      failure = capture?.toReviewError(provider, cause, sessionId)
        ?? (() => { this.counters.failures += 1; return new IdleReviewError(cause instanceof Error ? cause.message : String(cause), { status: 'failed', provider, runId: sessionId, receipts: [] }, { cause }) })()
      throw failure
    } finally {
      budget.dispose()
      capture?.revoke()
      this.standaloneReviewIds.delete(sessionId)
      this.finished(sessionId)
      let cleanupFailure: unknown
      if (capture !== undefined) {
        try {
          await capture.disposeObserver()
        } catch (error) {
          if (failure === undefined) cleanupFailure = error
        }
      }
      if (cleanupFailure !== undefined) throw capture!.toReviewError(provider, cleanupFailure, sessionId)
    }
  }

  private async delegate(
    parent: HostAgent,
    operation: DelegatedOperation,
    label: string,
    prompt: string,
    tools: string[],
    outputSchema: Record<string, unknown>,
    signal: AbortSignal,
    preferredProvider: 'spawn' | 'fork' = 'spawn',
    persona = WRITE_PERSONA,
    recovery?: ToolReceiptRecovery,
    guard?: (execution: ToolExecution) => string | undefined,
    route?: ModelRoute,
    admission?: () => void,
    skillMaxTokens?: number,
  ): Promise<{ provider: string; runId: string; result: HostSubagentResult; receipts: CapturedToolReceipt[]; writes: CapturedToolReceipt[] }> {
    if (this.disposed) throw new Error('dsh-mnemon subagent coordinator is disposed')
    assertAgentMemoryIncluded(this.runtimeSource, parent)
    const provider = this.provider(preferredProvider, this.runtimeSource.forAgent(parent).config.subagentProviderNames)
    assertDshOutputSchema(outputSchema)
    if (this.resultRuntime === undefined) throw new Error('dsh-mnemon subagent result tool runtime is unavailable')
    const resultToolName = RESULT_TOOL_NAME
    let capture: ReturnType<MnemonSubagentCoordinator['openResultCapture']> | undefined
    let reviewBudget: ReviewExecutionBudget | undefined
    let run: HostSubagentRun | undefined
    let completed: { provider: string; runId: string; result: HostSubagentResult; receipts: CapturedToolReceipt[]; writes: CapturedToolReceipt[] } | undefined
    let failure: unknown
    let releaseWorkflow: (() => void) | undefined
    try {
      if (tools.length > 0) {
        const execution = await this.runtimeSource.executions.workflow(parent, operation, signal)
        releaseWorkflow = execution.release
        signal = execution.signal
      }
      if (this.disposed) throw new Error('dsh-mnemon subagent coordinator is disposed')
      const writeTool = operation === 'write' ? recovery?.terminalTools[0] : undefined
      const discover = writeTool !== undefined && hasPtcDiscovery(parent)
      if (this.resultToolBlocked(parent, discover)) {
        const hint = discover ? ` In the parent run_code, use tools.ops_discover_tool to select mnemon_subagent_result and, for target lookup, mnemon_memory_bodies. Retry ${writeTool} on the next step.` : ''
        throw new Error(`dsh-mnemon: delegated ${operation} cannot start because mnemon_subagent_result is not exposed in the current PTC session tool bindings.${hint}`)
      }
      const available = this.availableTools(parent, tools)
      requireDelegatedTools(operation, tools, available, recovery?.terminalTools)
      const allowedTools = [...available, resultToolName]
      const allowed = new Set(allowedTools)
      const canUse = (name: string) => {
        if (!allowed.has(name)) return false
        if (!discover) return true
        if (this.resultToolBlocked(parent, true)) return false
        return name === resultToolName || this.availableTools(parent, [name]).length > 0
      }
      const discovery = discover ? createPtcWriteDiscovery(parent, writeTool, canUse) : undefined
      const ptc = tools.length > 0 || typeof parent.ctx?.tools?.presentAs !== 'function'
        ? ptcGuidance(parent.ctx?.tools, parent, allowedTools)
        : undefined
      if (operation === 'review') {
        const reviewConfig = this.runtimeSource.config.idleReview
        reviewBudget = new ReviewExecutionBudget({ signal, maxSteps: reviewConfig.maxSteps, timeoutMs: reviewConfig.timeoutMs })
      }
      const runSignal = reviewBudget?.signal ?? signal
      capture = this.openResultCapture(
        operation,
        outputSchema,
        runSignal,
        recovery,
        discovery === undefined ? persona : `${persona}\n${discovery.instructions}`,
        ptc,
        reviewBudget === undefined ? discovery?.observe : (execution, result) => reviewBudget!.observeResult(execution, result),
      )
      const perOpMaxTokens = operation === 'migration' || operation === 'compaction' || operation === 'reconcile'
        ? this.maintenanceMaxTokens?.() ?? 8_192
        : operation === 'document-archive' ? 8_192
        : operation === 'metadata-maintenance' ? 4_096
        : operation === 'review' ? this.runtimeSource.config.idleReview.maxTokens
        : operation === 'skill' ? skillMaxTokens ?? 16_384
        : undefined
      const fixed = route ?? this.taskModelResolver?.()
      const baseAgentOptions = perOpMaxTokens === undefined ? undefined : { maxTokens: perOpMaxTokens }
      const resolvedAgentOptions = fixed === undefined ? baseAgentOptions : { ...(baseAgentOptions ?? {}), provider: fixed.provider, model: fixed.model }
      const host = this.resultRuntime
      const start = () => startWithContinuationTurns(host, parent, () => {
        if (operation === 'review') { runSignal.throwIfAborted(); admission?.() }
        return startSubagent(this.subagents, host.agents, provider, {
          label,
          name: `mnemon-${operation}`.slice(0, 15).replace(/-$/u, '') + '-' + randomUUID().replaceAll('-', '').slice(0, 16),
          prompt: [{ type: 'text', text: `${delegatedTaskLine(operation)}\n${prompt}` }],
          parent,
          signal: runSignal,
          ...(resolvedAgentOptions === undefined ? {} : { agentOptions: resolvedAgentOptions }),
          maxDepth: this.delegationLimit(parent),
          toolFilter: { allow: allowedTools },
          persona: capture!.completionPersona,
        }, host)
      }, ptc === undefined ? undefined : { ptcTools: ptc.tools })
      if (operation === 'review') {
        run = await startGuardedReview(this.resultRuntime, parent, allowedTools, start, child => { capture!.setRunId(child.id) }, reviewLayerPolicy(), reviewBudget)
      } else {
        const textOnly = tools.length === 0
        const ptcTransportAllowed = new WeakSet<HostAgent>()
        const childGuard = (execution: ToolExecution): string | undefined => {
          const name = execution.name
          const allowRunCode = name === 'run_code' && (!textOnly || (execution.agent !== undefined && ptcTransportAllowed.has(execution.agent)))
          if (!allowRunCode && (name === undefined || !canUse(name)) && !discovery?.allows(execution)) {
            return `Mnemon ${operation} cannot execute ${JSON.stringify(name)}; only ${allowedTools.join(', ')} ${allowedTools.length === 1 ? 'is' : 'are'} permitted.`
          }
          return guard?.(execution)
        }
        run = await startGuardedChild(this.resultRuntime, parent, start, childGuard, {
          purpose: operation,
          optional: true,
          published: child => { capture!.setRunId(child.id) },
          ...(textOnly ? {
            configure: child => {
              confineReadOnlyPolicy(child)
              const restorePresentation = presentNativeTools(child)
              if (restorePresentation === undefined && requiresPtcTransport(child)) ptcTransportAllowed.add(child)
              return restorePresentation
            },
          } : {}),
        })
      }
      const activeRun = run
      capture.setRunId(activeRun.id)
      const result = await activeRun.result
      reviewBudget?.dispose()
      reviewBudget?.throwIfTripped()
      completed = capture.finish(activeRun.id, activeRun, result, perOpMaxTokens, provider)
    } catch (error) {
      reviewBudget?.dispose()
      if (operation === 'review') {
        const cause = reviewBudget?.reason !== undefined && !signal.aborted ? new Error(reviewBudget.reason) : error
        failure = capture?.toReviewError(provider, cause, capture.getRunId())
          ?? (() => { this.counters.failures += 1; return new IdleReviewError(cause instanceof Error ? cause.message : String(cause), { status: 'failed', provider, receipts: [] }, { cause }) })()
      } else {
        this.counters.failures += 1
        failure = error
      }
      throw failure
    } finally {
      reviewBudget?.dispose()
      capture?.revoke()
      let cleanupFailure: unknown
      if (run !== undefined) {
        this.finished(run.id)
        try {
          await run.dispose()
        } catch (error) {
          if (failure === undefined) cleanupFailure = error
        }
      }
      if (capture !== undefined) {
        try {
          await capture.disposeObserver()
        } catch (error) {
          if (failure === undefined && cleanupFailure === undefined) cleanupFailure = error
        }
      }
      releaseWorkflow?.()
      if (cleanupFailure !== undefined) {
        if (operation === 'review') {
          throw capture?.toReviewError(provider, cleanupFailure, capture.getRunId())
            ?? (() => { this.counters.failures += 1; return new IdleReviewError(cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure), { status: 'failed', provider, receipts: [] }, { cause: cleanupFailure }) })()
        }
        this.counters.failures += 1
        throw cleanupFailure
      }
    }
    if (completed === undefined) throw new Error('memory subagent did not complete')
    this.recordOperationCompletion(operation, completed)
    return completed
  }

  private provider(preferred: 'spawn' | 'fork', explicitNames: readonly string[] = []): string {
    const names = this.subagents.list?.() ?? [...new Set([
      ...this.providerNames, ...configuredProviderNames(this.resultRuntime), ...explicitNames,
    ])].filter(name => this.subagents.getProvider(name) !== undefined)
    const compatible = (name: string): boolean => {
      const provider = this.subagents.getProvider(name)
      return provider?.capabilities.depthLimit === true && childComposition(this.subagents, provider) !== undefined
    }
    if (preferred === 'fork') {
      const fork = this.subagents.getProvider('fork')
      if (!names.includes('fork') || !compatible('fork') || fork?.inheritsParentContext !== true) throw new Error('dsh-mnemon idle review requires the DSH fork provider with inherited parent context and structured tool isolation')
      return 'fork'
    }
    const isolated = (name: string): boolean => compatible(name) && this.subagents.getProvider(name)?.inheritsParentContext !== true
    const selected = names.includes('spawn') && isolated('spawn') ? 'spawn' : names.find(isolated)
    if (selected === undefined) throw new Error('dsh-mnemon requires a non-inheriting DSH subagent provider that limits depth and gives each child its own instructions and tools')
    return selected
  }

  private recallAuthority(agent: HostAgent, required: boolean): RecallAuthority | undefined {
    const authority = this.turnAuthority(agent, required)
    if (authority === undefined) return undefined
    const { context: turn, graph } = authority
    const grants = turn.view.readGrants.filter(candidate => candidate.schema === 'dsh-mnemon.memory-spaces/v1')
    if (grants.length !== 1) throw new Error('The current View has no unambiguous Memory Spaces ReadGrant')
    const value = optionalObject(grants[0]!.value)
    if (value === undefined || !Array.isArray(value.memoryBodyIds) || value.memoryBodyIds.some(id => typeof id !== 'string' || id.trim() === '')) throw new Error('The current View has invalid Memory Spaces read scope')
    return { context: turn, viewId: turn.view.id, memoryBodyIds: [...new Set(value.memoryBodyIds.map(String))], source: graph.source('memory-spaces', turn.scope).forTurn(turn) }
  }

  private turnAuthority(agent: HostAgent, required: boolean): { context: ComposableMemoryTurn; graph: MnemonRuntimeGraph } | undefined {
    const graph = this.runtimeSource.forAgent(agent)
    const turn = graph.composableTurns.activeTurn(agent.id)
    if (turn !== undefined) return { context: turn, graph }
    if (required) throw new Error('Recall requires the View pinned to the current turn')
    return undefined
  }

  private recordRecall(): void {
    this.counters.recalls += 1
    this.counters.lastOperation = 'recall'
    delete this.counters.lastRunId
    this.counters.lastAt = new Date().toISOString()
  }

  private sourceFor(parent: HostAgent, typeId: string): SourceSession {
    const graph = this.runtimeSource.forAgent(parent)
    return graph.source(typeId, agentScope(parent, graph.config))
  }

  private async writableSourceFor(parent: HostAgent, typeId: string, actionId: string): Promise<SourceSession> {
    const authority = this.turnAuthority(parent, false)
    if (authority === undefined) return this.sourceFor(parent, typeId)
    const source = authority.graph.source(typeId, authority.context.scope).forTurn(authority.context)
    await source.assertActionOffered(actionId, offer => authority.graph.config.writeEnabled && offer.authority === undefined)
    return source
  }
}
