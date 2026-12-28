import type { HostSession, HostSessionEvent } from './dsh.ts'
import { sessionEvents } from './session-events.ts'
import { DELEGATED_OPERATIONS } from './subagent.ts'

const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const reviewSession = new RegExp(`^mnemon-review-v1-${UUID_V4}$`, 'u')
const reviewOwner = new RegExp(`^mnemon-review-owner-v1-${UUID_V4}$`, 'u')
const reviewPrompt = new RegExp(`^mnemon-review-${UUID_V4}$`, 'u')
const taskSession = new RegExp(`^mnemon-task-v1-${UUID_V4}$`, 'u')
const runSession = new RegExp(`^mnemon-run-v1-${UUID_V4}$`, 'u')
const delegatedPrompt = new RegExp(`^\\[dsh-mnemon:delegated (${DELEGATED_OPERATIONS.join('|')})\\]\\n`, 'u')
const IDLE_REVIEW_TITLE = 'Mnemon · Idle review'

export function isIdleReviewOwner(id: string): boolean { return reviewOwner.test(id) }

export interface WorkspaceRegistryArchiveHost {
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  list?(): ReadonlyArray<{ sessionIds?: readonly string[] }>
  deleteSession?(sessionId: string): Promise<readonly string[]>
  archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
}

export interface TaskSessionArchiveHost {
  get?(name: string): unknown
  agents?: { get?(id: string): unknown }
}

export interface OrphanArchivalOptions {
  includeIdleReviews?: () => boolean
}

type UserMessageRecord = { id?: string; source?: { kind?: string }; content?: Array<{ type?: string; text?: string }> }

const AGENT_RELAY_PREFIX = /^Agent .+ sent a message: $/u

function userMessage(event: HostSessionEvent): UserMessageRecord | undefined {
  if (event.type !== 'user/message') return undefined
  const message = (event.data.message ?? event.data) as UserMessageRecord
  return message.source?.kind === 'user' ? message : undefined
}

function runPromptMessage(event: HostSessionEvent): UserMessageRecord | undefined {
  if (event.type !== 'user/message') return undefined
  const message = (event.data.message ?? event.data) as UserMessageRecord
  return message.source?.kind === 'user' || message.source?.kind === 'agent-message' ? message : undefined
}

function liveAgentLookup(host: TaskSessionArchiveHost | undefined): { get?(id: string): unknown } | undefined {
  const service = host?.get?.('agents') as { get?(id: string): unknown } | undefined
  if (typeof service?.get === 'function') return service
  try {
    const direct = host?.agents
    return typeof direct?.get === 'function' ? direct : undefined
  } catch {
    return undefined
  }
}

export function isReviewOwnerDigest(message: UserMessageRecord): boolean {
  const block = message.content?.[0]
  return message.content?.length === 1 && block?.type === 'text'
    && typeof block.text === 'string' && block.text.startsWith('[Thread digest: grouped by who must act;')
}

export async function archiveTaskSession(
  host: TaskSessionArchiveHost | undefined,
  sessionId: string,
  session: HostSession | undefined,
  taskMessageId?: string,
): Promise<boolean> {
  const id = sessionId.trim()
  if (id === '' || session === undefined) return false
  const registry = host?.get?.('workspaceRegistry') as WorkspaceRegistryArchiveHost | undefined
  if (typeof registry?.archiveSession !== 'function') return false
  if (registry.archivedSessionIds?.includes(id) || registry.pinnedSessionIds?.includes(id)) return false
  for (const event of sessionEvents(session)) {
    const message = userMessage(event)
    if (message === undefined || (taskMessageId !== undefined && message.id === taskMessageId)) continue
    if (!isIdleReviewOwner(id) || !isReviewOwnerDigest(message)) return false
  }
  if (liveAgentLookup(host)?.get?.(id) !== undefined) return false
  try {
    await registry.archiveSession(id)
    return true
  } catch {
    return false
  }
}

type SessionHeader = { id: string; origin?: string; parentSession?: string; delegationDepth?: number; cwd?: string; agentPreset?: string }

export type SessionQueryObservation = {
  readonly source?: 'live' | 'prepared'
  readonly header: SessionHeader
  readonly inheritedEventCount: number
  readonly events: readonly HostSessionEvent[]
  [Symbol.dispose]?(): void
}

export type SessionQueryReadHost = {
  listSessions?(signal?: AbortSignal): Promise<Array<{ header: SessionHeader; live: boolean; persisted: boolean }>>
  observeSession?(id: string, options?: { signal?: AbortSignal; projectionMode?: 'all' | 'none' }): Promise<SessionQueryObservation>
  readSession?(id: string): Promise<SessionLog>
}

function isRootHeader(header: SessionHeader): boolean {
  return header.origin === undefined && header.parentSession === undefined && (header.delegationDepth ?? 0) === 0
}

function isManagedReviewHeader(header: SessionHeader): boolean {
  return reviewSession.test(header.id) && header.origin === 'subagent'
    && typeof header.parentSession === 'string' && isIdleReviewOwner(header.parentSession)
    && (header.delegationDepth ?? 0) === 1
}

function isReviewCandidate(header: SessionHeader): boolean {
  return (isRootHeader(header) && (reviewSession.test(header.id) || isIdleReviewOwner(header.id)))
    || isManagedReviewHeader(header)
}

function isTaskRootHeader(header: SessionHeader): boolean {
  return taskSession.test(header.id) && isRootHeader(header)
}

function isMnemonTitle(title: unknown): boolean {
  return typeof title === 'string' && title.startsWith('Mnemon ')
}

function interruptedTurnReason(lastReason: unknown): boolean {
  const reason = typeof lastReason === 'object' && lastReason !== null
    ? lastReason as { kind?: unknown; reason?: { kind?: unknown } }
    : undefined
  const abortKind = reason?.kind === 'aborted' ? reason.reason?.kind : undefined
  return reason?.kind === 'interrupted' || abortKind === 'disposed' || abortKind === 'parent'
}

function blockedOrDisposedTurnReason(value: unknown): boolean {
  const reason = typeof value === 'object' && value !== null
    ? value as { kind?: unknown; reason?: { kind?: unknown } }
    : undefined
  return reason?.kind === 'blocked' || (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')
}

function delegatedOperationOf(message: UserMessageRecord | undefined): string | undefined {
  const first = message?.content?.[0]
  if (first?.type !== 'text' || typeof first.text !== 'string') return undefined
  const direct = delegatedPrompt.exec(first.text)?.[1]
  if (direct !== undefined) return direct
  if (message?.source?.kind !== 'agent-message' || !AGENT_RELAY_PREFIX.test(first.text)) return undefined
  const relayed = message.content?.[1]
  if (relayed?.type !== 'text' || typeof relayed.text !== 'string') return undefined
  return delegatedPrompt.exec(relayed.text)?.[1]
}

interface FoldedLogSummary {
  customUserTitle: boolean
  messageCount: number
  soleMessage: UserMessageRecord | undefined
  starts: number
  ends: number
  steps: number
  emptyEnds: number
  interruptedTurn: boolean
  assistantMessage: boolean
  foreignChild: boolean
  childIds: string[]
}

function hasOnlyEmptyOwnerTurns(summary: Pick<FoldedLogSummary, 'starts' | 'ends' | 'steps' | 'emptyEnds'>): boolean {
  return summary.steps === 0 && summary.starts === summary.ends && summary.emptyEnds === summary.ends
}

function foldSessionEvents(
  events: readonly HostSessionEvent[],
  fromIndex: number,
  allowedTitle: (title: unknown) => boolean,
  readMessage: (event: HostSessionEvent) => UserMessageRecord | undefined,
  validChild?: (id: string) => boolean,
  collectChildren = false,
): FoldedLogSummary {
  let titled = false
  let customUserTitle = false
  let messageCount = 0
  let soleMessage: UserMessageRecord | undefined
  let starts = 0
  let ends = 0
  let steps = 0
  let emptyEnds = 0
  let lastReason: unknown
  let assistantMessage = false
  let foreignChild = false
  const childIds: string[] = []

  for (let index = fromIndex; index < events.length; index += 1) {
    const event = events[index]!
    switch (event.type) {
      case 'session/title': {
        if ((event.data.source as { kind?: string } | undefined)?.kind === 'user' && (titled || !allowedTitle(event.data.title))) {
          customUserTitle = true
          return { customUserTitle, messageCount, soleMessage, starts, ends, steps, emptyEnds, interruptedTurn: false, assistantMessage, foreignChild, childIds }
        }
        titled = true
        break
      }
      case 'user/message': {
        const message = readMessage(event)
        if (message !== undefined) {
          messageCount += 1
          soleMessage = messageCount === 1 ? message : undefined
        }
        break
      }
      case 'turn/start':
        starts += 1
        break
      case 'step/start':
        steps += 1
        break
      case 'turn/end':
        ends += 1
        lastReason = event.data.reason
        if (blockedOrDisposedTurnReason(lastReason)) emptyEnds += 1
        break
      case 'assistant/message':
        assistantMessage = true
        break
      case 'subagent/catalog': {
        const childId = event.data.childId
        if (validChild !== undefined && (typeof childId !== 'string' || !validChild(childId))) {
          foreignChild = true
        } else if (collectChildren && typeof childId === 'string') {
          childIds.push(childId)
        }
        break
      }
    }
  }
  return {
    customUserTitle,
    messageCount,
    soleMessage,
    starts,
    ends,
    steps,
    emptyEnds,
    interruptedTurn: interruptedTurnReason(lastReason),
    assistantMessage,
    foreignChild,
    childIds,
  }
}

type SessionLog = { session: SessionHeader; inheritedEventCount: number; events: readonly HostSessionEvent[] }

export async function withObservedSessionLog<T>(
  query: SessionQueryReadHost,
  id: string,
  inspect: (log: SessionLog, source: 'live' | 'prepared' | undefined) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (typeof query.observeSession === 'function') {
    const observation = await query.observeSession(id, signal === undefined ? { projectionMode: 'none' } : { signal, projectionMode: 'none' })
    try {
      if (signal?.aborted) return undefined
      return await inspect({
        session: observation.header,
        inheritedEventCount: observation.inheritedEventCount,
        events: observation.events,
      }, observation.source)
    } finally {
      observation[Symbol.dispose]?.()
    }
  }
  if (typeof query.readSession !== 'function') return undefined
  const log = await query.readSession(id)
  if (signal?.aborted) return undefined
  return await inspect(log, undefined)
}

function inspectRunLog(log: SessionLog, expectedId: string): { operation?: string; interrupted: boolean } | undefined {
  if (log.session.id !== expectedId || !runSession.test(log.session.id)) return undefined
  if (!Number.isSafeInteger(log.inheritedEventCount) || log.inheritedEventCount < 0 || log.inheritedEventCount > log.events.length) return undefined
  const folded = foldSessionEvents(log.events, log.inheritedEventCount, isMnemonTitle, runPromptMessage)
  if (folded.customUserTitle) return undefined
  const blankStub = folded.messageCount === 0 && folded.starts === 0 && folded.ends === 0 && !folded.assistantMessage
  const operation = folded.messageCount === 1 ? delegatedOperationOf(folded.soleMessage) : undefined
  if (!blankStub && operation === undefined) return undefined
  return {
    ...(operation === undefined ? {} : { operation }),
    interrupted: blankStub || folded.starts === 0 || folded.ends < folded.starts || folded.interruptedTurn,
  }
}

function reviewCleanupServices(host: TaskSessionArchiveHost) {
  const registry = host.get?.('workspaceRegistry') as WorkspaceRegistryArchiveHost | undefined
  if (typeof registry?.deleteSession !== 'function') return
  const query = host.get?.('sessionQuery') as SessionQueryReadHost | undefined
  const persistence = host.get?.('sessionPersistence') as { capabilities?(): { delete?: boolean } } | undefined
  if (!query?.observeSession || !query.listSessions || !persistence?.capabilities?.().delete) return
  return { registry, query, list: query.listSessions.bind(query), remove: registry.deleteSession.bind(registry) }
}

export function supportsReviewCleanup(host: TaskSessionArchiveHost): boolean {
  return reviewCleanupServices(host) !== undefined
}

export async function cleanupAutomaticReview(
  host: TaskSessionArchiveHost,
  kind: 'review' | 'skill',
  ownerId: string,
  childId: string,
  enabled: () => boolean,
): Promise<void> {
  try {
    if (!enabled()) return
    const idle = kind === 'review'
    if (!(idle ? reviewOwner : taskSession).test(ownerId) || !(idle ? reviewSession : runSession).test(childId)) return
    const services = reviewCleanupServices(host)
    const agents = liveAgentLookup(host)
    if (!services || !agents?.get) return
    const { registry, query } = services
    const eligible = () => enabled() && registry.archivedSessionIds?.includes(ownerId)
      && (!idle || registry.archivedSessionIds.includes(childId))
      && [ownerId, childId].every(id => registry.pinnedSessionIds?.includes(id) === false && !agents.get?.(id))
    if (!eligible()) return
    const sessions = await services.list()
    let members = 0
    for (const { header, live, persisted } of sessions) {
      if (header.id === ownerId || header.id === childId) {
        if (live || !persisted) return
        members++
      }
      if (header.parentSession === childId || (header.parentSession === ownerId && header.id !== childId)) return
    }
    if (members !== 2) return
    const owner = await withObservedSessionLog(query, ownerId, (log, source) => {
      if (source !== 'prepared' || log.session.id !== ownerId || !isRootHeader(log.session) || log.inheritedEventCount !== 0) return false
      const state = foldSessionEvents(log.events, 0, title => title === (idle ? IDLE_REVIEW_TITLE : 'Mnemon · Skills'),
        runPromptMessage, id => id === childId, true)
      return !state.customUserTitle && !state.foreignChild && state.childIds.includes(childId)
        && !state.messageCount && !state.assistantMessage
        && (idle ? hasOnlyEmptyOwnerTurns(state) : !state.starts && !state.ends)
    })
    if (!owner) return
    const child = await withObservedSessionLog(query, childId, (log, source) => {
      const header = log.session
      if (source !== 'prepared' || header.id !== childId || header.origin !== 'subagent' || header.parentSession !== ownerId
        || header.delegationDepth !== 1 || log.inheritedEventCount !== 0) return false
      const state = foldSessionEvents(log.events, 0, title => title === (idle ? IDLE_REVIEW_TITLE : 'Mnemon skill review'),
        runPromptMessage, () => false)
      return !state.customUserTitle && !state.foreignChild && state.messageCount === 1
        && state.soleMessage?.source?.kind === 'agent-message' && delegatedOperationOf(state.soleMessage) === kind
    })
    if (child && eligible()) await services.remove(ownerId)
  } catch {}
}

interface EpochIdIndex {
  epoch: number
  source: readonly string[] | undefined
  length: number
  first: string | undefined
  last: string | undefined
  set: Set<string>
}

interface EpochWorkspaceIndex {
  epoch: number
  sources: Array<{ ref: readonly string[] | undefined; length: number }>
  set: Set<string>
}

function refreshIdIndex(index: EpochIdIndex, epoch: number, readList: () => readonly string[] | undefined): Set<string> {
  if (index.epoch === epoch) return index.set
  index.epoch = epoch
  const list = readList()
  if (list === undefined || list.length === 0) {
    index.source = list
    index.length = 0
    index.first = undefined
    index.last = undefined
    if (index.set.size > 0) index.set = new Set()
    return index.set
  }
  const canAppendTail = list.length >= index.length
    && (index.source === list || index.length === 0 || (list[0] === index.first && list[index.length - 1] === index.last))
  if (canAppendTail) {
    if (index.length === 0) index.first = list[0]
    for (let offset = index.length; offset < list.length; offset += 1) {
      const item = list[offset]!
      index.set.add(item)
      index.last = item
    }
    index.source = list
    index.length = list.length
    return index.set
  }
  const set = new Set<string>()
  for (let offset = 0; offset < list.length; offset += 1) set.add(list[offset]!)
  index.source = list
  index.length = list.length
  index.first = list[0]
  index.last = list[list.length - 1]
  index.set = set
  return set
}

function refreshWorkspaceIndex(
  index: EpochWorkspaceIndex,
  epoch: number,
  listWorkspaces: (() => ReadonlyArray<{ sessionIds?: readonly string[] }>) | undefined,
): Set<string> {
  if (index.epoch === epoch || listWorkspaces === undefined) return index.set
  index.epoch = epoch
  const workspaces = listWorkspaces()
  if (workspaces.length === index.sources.length) {
    let unchanged = true
    for (let i = 0; i < workspaces.length; i += 1) {
      const ids = workspaces[i]!.sessionIds
      const prev = index.sources[i]!
      if (prev.ref !== ids || prev.length !== (ids?.length ?? 0)) {
        unchanged = false
        break
      }
    }
    if (unchanged) return index.set
  }
  const set = new Set<string>()
  const sources = new Array<{ ref: readonly string[] | undefined; length: number }>(workspaces.length)
  for (let i = 0; i < workspaces.length; i += 1) {
    const ids = workspaces[i]!.sessionIds
    sources[i] = { ref: ids, length: ids?.length ?? 0 }
    if (ids !== undefined) {
      for (let j = 0; j < ids.length; j += 1) set.add(ids[j]!)
    }
  }
  index.sources = sources
  index.set = set
  return set
}

export async function archiveOrphanedIdleReviews(
  host: TaskSessionArchiveHost,
  signal: AbortSignal,
  options: OrphanArchivalOptions = {},
): Promise<void> {
  const registry = host.get?.('workspaceRegistry') as WorkspaceRegistryArchiveHost | undefined
  const query = host.get?.('sessionQuery') as SessionQueryReadHost | undefined
  if (typeof registry?.archiveSession !== 'function' || typeof query?.listSessions !== 'function'
    || (typeof query.observeSession !== 'function' && typeof query.readSession !== 'function')) return
  const rawArchive = registry.archiveSession.bind(registry)
  const listSessions = query.listSessions.bind(query)
  const listWorkspaces = typeof registry.list === 'function' ? registry.list.bind(registry) : undefined
  let epoch = 0
  const pinnedIndex: EpochIdIndex = { epoch: -1, source: undefined, length: 0, first: undefined, last: undefined, set: new Set() }
  const archivedIndex: EpochIdIndex = { epoch: -1, source: undefined, length: 0, first: undefined, last: undefined, set: new Set() }
  const workspaceIndex: EpochWorkspaceIndex = { epoch: -1, sources: [], set: new Set() }
  const locallyArchived = new Set<string>()

  const archiveSession = async (id: string): Promise<void> => {
    epoch += 1
    await rawArchive(id)
    locallyArchived.add(id)
    epoch += 1
  }
  const inspectPersisted = async <T>(id: string, inspect: (log: SessionLog) => T): Promise<T | undefined> => {
    epoch += 1
    const result = await withObservedSessionLog(query, id, (log, source) => {
      epoch += 1
      return source === 'live' ? undefined : inspect(log)
    }, signal)
    epoch += 1
    return result
  }
  const includeIdleReviews = options.includeIdleReviews ?? (() => true)
  const agents = liveAgentLookup(host)
  const isArchived = (id: string): boolean => locallyArchived.has(id) || refreshIdIndex(archivedIndex, epoch, () => registry.archivedSessionIds).has(id)
  const isBlocked = (id: string): boolean => Boolean(
    refreshIdIndex(pinnedIndex, epoch, () => registry.pinnedSessionIds).has(id)
    || refreshWorkspaceIndex(workspaceIndex, epoch, listWorkspaces).has(id)
    || agents?.get?.(id) !== undefined,
  )
  const userOwned = (id: string): boolean => isArchived(id) || isBlocked(id)
  const listed = await listSessions(signal)
  epoch += 1
  if (signal.aborted) return
  const entryById = new Map(listed.map(entry => [entry.header.id, entry]))
  const archivedInterruptedRuns = new Set<string>()
  const archivedChildResults = new Map<string, boolean>()
  const taskCandidates: SessionHeader[] = []

  for (const { header, live, persisted } of listed) {
    if (signal.aborted) return
    if (live || !persisted) continue
    if (isReviewCandidate(header)) {
      if (!includeIdleReviews() || userOwned(header.id)) continue
      try {
        const owned = await inspectPersisted(header.id, log => {
          if (!includeIdleReviews() || log.session.id !== header.id || !isReviewCandidate(log.session) || log.inheritedEventCount !== 0) return false
          const ownerMode = isIdleReviewOwner(header.id)
          const folded = foldSessionEvents(
            log.events,
            0,
            title => title === IDLE_REVIEW_TITLE,
            ownerMode ? userMessage : runPromptMessage,
            ownerMode ? id => reviewSession.test(id) : undefined,
          )
          if (folded.customUserTitle) return false
          const blankStub = folded.messageCount === 0 && folded.starts === 0 && folded.ends === 0 && !folded.assistantMessage
          const blankOwner = folded.messageCount === 0 && !folded.assistantMessage && hasOnlyEmptyOwnerTurns(folded)
          return ownerMode
            ? blankOwner && !folded.foreignChild
            : blankStub || (folded.messageCount === 1 && delegatedOperationOf(folded.soleMessage) === 'review'
              && (isManagedReviewHeader(log.session) || reviewPrompt.test(folded.soleMessage?.id ?? '')))
        })
        if (signal.aborted) return
        if (owned === true && includeIdleReviews() && !userOwned(header.id)) await archiveSession(header.id)
      } catch { }
      continue
    }
    if (runSession.test(header.id)) {
      if (userOwned(header.id)) continue
      try {
        const verdict = await inspectPersisted(header.id, log => {
          const inspected = inspectRunLog(log, header.id)
          if (inspected === undefined) return undefined
          if (inspected.operation === 'review' && !includeIdleReviews()) return undefined
          const visibleChild = log.session.origin === 'subagent' && log.session.parentSession !== undefined && entryById.has(log.session.parentSession)
          if (!inspected.interrupted && visibleChild) return undefined
          return inspected
        })
        if (signal.aborted) return
        if (verdict === undefined || userOwned(header.id)) continue
        await archiveSession(header.id)
        if (verdict.interrupted) archivedInterruptedRuns.add(header.id)
      } catch { }
      continue
    }
    if (isTaskRootHeader(header)) taskCandidates.push(header)
  }

  const isInterruptedChild = async (childId: string): Promise<boolean> => {
    if (archivedInterruptedRuns.has(childId)) return true
    const cached = archivedChildResults.get(childId)
    if (cached !== undefined) return cached
    if (!isArchived(childId) || isBlocked(childId)) return false
    const entry = entryById.get(childId)
    if (entry === undefined || entry.live || !entry.persisted) return false
    try {
      const interrupted = await inspectPersisted(childId, log => inspectRunLog(log, childId)?.interrupted === true)
      if (signal.aborted) return false
      if (interrupted === true) {
        archivedInterruptedRuns.add(childId)
        return true
      }
      if (interrupted === false) archivedChildResults.set(childId, false)
    } catch { }
    return false
  }

  for (const header of taskCandidates) {
    if (signal.aborted) return
    if (userOwned(header.id)) continue
    try {
      const children = await inspectPersisted(header.id, log => {
        if (log.session.id !== header.id || !isTaskRootHeader(log.session) || log.inheritedEventCount !== 0 || userOwned(header.id)) return undefined
        const folded = foldSessionEvents(log.events, 0, isMnemonTitle, userMessage, id => runSession.test(id), true)
        if (folded.customUserTitle) return undefined
        if (folded.messageCount !== 0 || folded.starts !== 0 || folded.ends !== 0 || folded.assistantMessage || folded.foreignChild) return undefined
        return folded.childIds
      })
      if (signal.aborted) return
      if (children === undefined) continue
      let allInterrupted = true
      for (const childId of children) {
        if (!await isInterruptedChild(childId)) {
          allInterrupted = false
          break
        }
      }
      if (allInterrupted && !signal.aborted && !userOwned(header.id)) await archiveSession(header.id)
    } catch { }
  }
}
