import {
  MNEMON_ACTIVATION_CHANNEL,
  MNEMON_PACK_CHANNEL,
  MNEMON_READ_CHANNEL,
  MNEMON_REVIEW_CHANNEL,
  MNEMON_SYNC_CHANNEL,
  MNEMON_WRITE_CHANNEL,
  MNEMON_VIEW_CHANNEL,
  MNEMON_VIEW_WRITE_CHANNEL,
  type MemoryViewDashboard,
  type MemoryViewConfigurationRequest,
  type AssistantMessageText,
  type SkillActivitySnapshot,
  type ClientConnectionHandle,
  type JsonValue,
  type MemoryCompositionStatus,
  type MemorySourceManagementCatalog,
  type MemorySourceManagementResult,
  type MnemonPackComponent,
  type MnemonRpcChannel,
  type MnemonRpcEndpoint,
  type MnemonPackExport,
  type MnemonPackImportResult,
  type MnemonPackPreview,
  type MnemonPackTarget,
  type MnemonReconcileResult,
  type MnemonReviewApplyResult,
  type MnemonReviewEntry,
  type MnemonReviewLedgerView,
  type MnemonSyncBackupList,
  type MnemonSyncConfigView,
  type MnemonSyncDiff,
  type MnemonSyncGitHubPoll,
  type MnemonSyncGitHubRepository,
  type MnemonSyncGitHubRepositoryList,
  type MnemonSyncGitHubStatus,
  type MnemonSyncPreview,
  type MnemonSyncPullResult,
  type MnemonSyncPushResult,
  type MnemonSyncStatus,
  type StatusView,
  type SupervisedWritebackResult,
  type TaskAgentModelCatalog,
  type TurnMemoryActivity,
  type TurnMemoryActivitySnapshot,
  type VersionComponentId,
  type VersionStatus,
  type VersionUpdateResult,
} from "../host/protocol.ts"
import { callMnemonRpc } from './remote-rpc.ts'

type ComponentChannel<Mode extends 'read' | 'write'> = Mode extends 'read' ? typeof MNEMON_READ_CHANNEL : typeof MNEMON_WRITE_CHANNEL

interface TurnActivityCacheEntry {
  cursor: number
  checkedCursor: number
  emptyUntil: number
  inFlightMaxCursor: number
  activities: Map<number, TurnMemoryActivity>
  inFlight?: Promise<ReadonlyMap<number, TurnMemoryActivity>>
}

const MAX_TURN_ACTIVITY_SESSIONS = 32
const EMPTY_TURN_ACTIVITY_TTL_MS = 3_000
const turnActivityCache = new WeakMap<ClientConnectionHandle, Map<string, TurnActivityCacheEntry>>()

function touchTurnActivityEntry(
  sessions: Map<string, TurnActivityCacheEntry>,
  key: string,
  entry: TurnActivityCacheEntry,
): void {
  sessions.delete(key)
  sessions.set(key, entry)
  if (sessions.size <= MAX_TURN_ACTIVITY_SESSIONS) return
  for (const [candidateKey, candidate] of sessions) {
    if (candidateKey !== key && candidate.inFlight === undefined) {
      sessions.delete(candidateKey)
      if (sessions.size <= MAX_TURN_ACTIVITY_SESSIONS) return
    }
  }
  while (sessions.size > MAX_TURN_ACTIVITY_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined || oldest === key) break
    sessions.delete(oldest)
  }
}

async function loadTurnActivities(connection: ClientConnectionHandle, sessionId: string | undefined, requiredCursor: number): Promise<ReadonlyMap<number, TurnMemoryActivity>> {
  let sessions = turnActivityCache.get(connection)
  if (sessions === undefined) {
    sessions = new Map()
    turnActivityCache.set(connection, sessions)
  }
  const key = sessionId ?? ''
  let entry = sessions.get(key)
  if (entry === undefined) {
    entry = { cursor: -1, checkedCursor: -1, emptyUntil: 0, inFlightMaxCursor: -1, activities: new Map() }
  }
  touchTurnActivityEntry(sessions, key, entry)
  if (entry.cursor >= requiredCursor || (entry.checkedCursor >= requiredCursor && Date.now() < entry.emptyUntil)) return entry.activities
  if (entry.inFlight !== undefined) {
    entry.inFlightMaxCursor = Math.max(entry.inFlightMaxCursor, requiredCursor)
    const activities = await entry.inFlight
    return entry.cursor >= requiredCursor || entry.checkedCursor >= requiredCursor
      ? activities
      : loadTurnActivities(connection, sessionId, requiredCursor)
  }

  entry.inFlightMaxCursor = requiredCursor
  const request = callMnemonRpc(connection, MNEMON_READ_CHANNEL, 'turn-activities', sessionId === undefined ? {} : { sessionId })
    .then(response => {
      if (!response.ok) throw new Error(response.error.message)
      const snapshot = response.value as TurnMemoryActivitySnapshot
      const activities = new Map<number, TurnMemoryActivity>()
      for (const activity of snapshot.activities) activities.set(activity.turn, activity)
      const cold = snapshot.cursor === 0 && activities.size === 0
      entry!.cursor = cold ? -1 : snapshot.cursor
      entry!.activities = activities
      entry!.checkedCursor = cold ? entry!.inFlightMaxCursor : requiredCursor
      entry!.emptyUntil = cold ? Date.now() + EMPTY_TURN_ACTIVITY_TTL_MS : 0
      return activities
    })
    .finally(() => {
      delete entry!.inFlight
      entry!.inFlightMaxCursor = -1
    })
  entry.inFlight = request
  return request
}

export class MnemonClient {
  constructor(private readonly connection: ClientConnectionHandle, private readonly sessionId?: string, private readonly workspaceId?: string) {}

  private async call<T, Channel extends MnemonRpcChannel = MnemonRpcChannel>(channel: Channel, endpoint: MnemonRpcEndpoint<Channel>, payload: unknown): Promise<T> {
    const response = await callMnemonRpc(this.connection, channel, endpoint, payload)
    if (!response.ok) {
      const reason = (response.error.details as { reason?: unknown } | undefined)?.reason
      throw Object.assign(new Error(response.error.message), typeof reason === 'string' ? { reason } : {})
    }
    return response.value as T
  }

  private scoped<T extends object = Record<string, never>>(payload: T = {} as T): T & { sessionId?: string; workspaceId?: string } {
    return {
      ...payload,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      ...(this.workspaceId === undefined ? {} : { workspaceId: this.workspaceId }),
    }
  }

  status(): Promise<StatusView> {
    return this.call(MNEMON_READ_CHANNEL, 'status', this.scoped())
  }

  statusSummary(): Promise<StatusView> {
    return this.call(MNEMON_READ_CHANNEL, 'status-summary', this.scoped())
  }

  memorySystem(): Promise<MemoryCompositionStatus> {
    return this.call(MNEMON_READ_CHANNEL, 'memory-system', this.scoped())
  }

  viewDashboard(): Promise<MemoryViewDashboard> { return this.call(MNEMON_VIEW_CHANNEL, 'dashboard', this.scoped()) }
  applyView(configuration: MemoryViewConfigurationRequest): Promise<{ saved: true }> {
    return this.call(MNEMON_VIEW_WRITE_CHANNEL, 'apply', this.scoped({ configuration, confirmed: true }))
  }

  sourceManagementCatalog(): Promise<MemorySourceManagementCatalog> {
    return this.call(MNEMON_READ_CHANNEL, 'source-management-catalog', this.scoped())
  }

  readSourceManagement(sourceInstanceKey: string, operation: string, input: JsonValue = null): Promise<MemorySourceManagementResult> {
    return this.call(MNEMON_READ_CHANNEL, 'source-management-read', this.scoped({ sourceInstanceKey, operation, input }))
  }

  mutateSourceManagement(sourceInstanceKey: string, operation: string, input: JsonValue, expectedRevision: string, confirmed: boolean): Promise<MemorySourceManagementResult> {
    return this.call(MNEMON_WRITE_CHANNEL, 'source-management-mutate', this.scoped({ sourceInstanceKey, operation, input, expectedRevision, confirmed }))
  }

  assistSource(sourceInstanceKey: string, operation: string, input: JsonValue, expectedRevision: string, confirmed: boolean): Promise<MemorySourceManagementResult> {
    return this.call(operation === 'activation' ? MNEMON_ACTIVATION_CHANNEL : confirmed ? MNEMON_WRITE_CHANNEL : MNEMON_READ_CHANNEL, 'source-assistance', this.scoped({ sourceInstanceKey, operation, input, expectedRevision, confirmed }))
  }

  taskAgentModels(includeCatalog?: boolean): Promise<TaskAgentModelCatalog> {
    return this.call(MNEMON_READ_CHANNEL, 'task-agent-models', this.scoped(includeCatalog === undefined ? {} : { includeCatalog }))
  }

  versions(): Promise<VersionStatus> {
    return this.call(MNEMON_READ_CHANNEL, 'versions', {})
  }

  updateVersion(component: VersionComponentId): Promise<VersionUpdateResult> {
    return this.call(MNEMON_WRITE_CHANNEL, 'version-update', { component })
  }

  componentOperation<T, Mode extends 'read' | 'write' = 'read' | 'write'>(mode: Mode, endpoint: MnemonRpcEndpoint<ComponentChannel<Mode>>, payload: object): Promise<T> {
    return this.call(mode === 'read' ? MNEMON_READ_CHANNEL : MNEMON_WRITE_CHANNEL, endpoint, this.scoped(payload))
  }

  async turnActivity(turn: number, cursor = 0): Promise<TurnMemoryActivity | null> {
    const activities = await loadTurnActivities(this.connection, this.sessionId, cursor)
    return activities.get(turn) ?? null
  }

  skillActivity(): Promise<SkillActivitySnapshot> {
    return this.call(MNEMON_READ_CHANNEL, 'skill-activity', { sessionId: this.sessionId })
  }

  assistantMessageText(messageId: string): Promise<AssistantMessageText | null> {
    return this.call(MNEMON_READ_CHANNEL, 'assistant-message', { sessionId: this.sessionId, messageId })
  }

  supervise(content: string, idempotencyKey?: string): Promise<SupervisedWritebackResult> {
    return this.call(MNEMON_WRITE_CHANNEL, 'supervise', this.scoped({ content, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) }))
  }

  packTarget(): Promise<MnemonPackTarget> {
    return this.call(MNEMON_PACK_CHANNEL, 'target', this.scoped())
  }

  exportPack(): Promise<MnemonPackExport> {
    return this.call(MNEMON_PACK_CHANNEL, 'export', this.scoped())
  }

  inspectPack(base64: string, fileName?: string): Promise<MnemonPackPreview> {
    return this.call(MNEMON_PACK_CHANNEL, 'inspect', this.scoped({ base64, ...(fileName === undefined ? {} : { fileName }) }))
  }

  importPack(base64: string): Promise<MnemonPackImportResult> {
    return this.call(MNEMON_PACK_CHANNEL, 'import', this.scoped({ base64 }))
  }

  reviewLedger(): Promise<MnemonReviewLedgerView> {
    return this.call(MNEMON_REVIEW_CHANNEL, 'view', {})
  }

  reconcile(guidance?: string): Promise<MnemonReconcileResult> {
    const text = guidance?.trim() ?? ''
    return this.call(MNEMON_REVIEW_CHANNEL, 'reconcile', this.scoped(text === '' ? {} : { guidance: text }))
  }

  reviewOpinion(id: string, text: string, author: 'user' | 'agent' = 'user'): Promise<MnemonReviewEntry> {
    return this.call(MNEMON_REVIEW_CHANNEL, 'opinion', { id, text, author })
  }

  decideReview(id: string, status: 'accepted' | 'rejected'): Promise<MnemonReviewEntry> {
    return this.call(MNEMON_REVIEW_CHANNEL, 'decide', { id, status })
  }

  reopenReview(id: string): Promise<MnemonReviewEntry> {
    return this.call(MNEMON_REVIEW_CHANNEL, 'reopen', { id })
  }

  applyReview(id: string, operations?: number[]): Promise<MnemonReviewApplyResult> {
    return this.call(MNEMON_REVIEW_CHANNEL, 'apply', this.scoped({ id, ...(operations === undefined ? {} : { operations }) }))
  }

  syncStatus(): Promise<MnemonSyncStatus> {
    return this.call(MNEMON_SYNC_CHANNEL, 'status', this.scoped())
  }

  configureSync(patch: { repoUrl?: string | null; branch?: string; subdir?: string; token?: string | null; authorName?: string; authorEmail?: string; autoBackupMinutes?: number; machineLabel?: string | null }): Promise<MnemonSyncConfigView> {
    return this.call(MNEMON_SYNC_CHANNEL, 'configure', this.scoped(patch))
  }

  pushSync(message?: string): Promise<MnemonSyncPushResult> {
    return this.call(MNEMON_SYNC_CHANNEL, 'push', this.scoped({ ...(message === undefined ? {} : { message }), confirmed: true }))
  }

  previewSync(): Promise<MnemonSyncPreview> {
    return this.call(MNEMON_SYNC_CHANNEL, 'preview', this.scoped())
  }

  syncBackups(limit?: number): Promise<MnemonSyncBackupList> {
    return this.call(MNEMON_SYNC_CHANNEL, 'backups', this.scoped(limit === undefined ? {} : { limit }))
  }

  syncDiff(): Promise<MnemonSyncDiff> {
    return this.call(MNEMON_SYNC_CHANNEL, 'diff', this.scoped())
  }

  pullSync(components?: MnemonPackComponent[], revive?: boolean): Promise<MnemonSyncPullResult> {
    return this.call(MNEMON_SYNC_CHANNEL, 'pull', this.scoped({
      ...(components === undefined ? {} : { components }),
      ...(revive === true ? { revive: true } : {}),
      confirmed: true,
    }))
  }

  githubStatus(): Promise<MnemonSyncGitHubStatus> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-status', this.scoped())
  }

  githubStart(): Promise<MnemonSyncGitHubStatus> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-start', this.scoped())
  }

  githubPoll(): Promise<MnemonSyncGitHubPoll> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-poll', this.scoped())
  }

  githubCancel(): Promise<MnemonSyncGitHubStatus> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-cancel', this.scoped())
  }

  githubSignOut(): Promise<MnemonSyncGitHubStatus> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-signout', this.scoped())
  }

  githubRepositories(): Promise<MnemonSyncGitHubRepositoryList> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-repositories', this.scoped())
  }

  githubCreateRepository(name: string, isPrivate: boolean): Promise<MnemonSyncGitHubRepository> {
    return this.call(MNEMON_SYNC_CHANNEL, 'github-create', this.scoped({ name, private: isPrivate }))
  }
}
