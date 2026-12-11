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
    if (message !== undefined && (taskMessageId === undefined || message.id !== taskMessageId)) return false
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

function hasCustomUserTitle(events: readonly HostSessionEvent[], allowed: (title: unknown) => boolean): boolean {
  let titled = false
  for (const event of events) {
    if (event.type !== 'session/title') continue
    if ((event.data.source as { kind?: string } | undefined)?.kind === 'user' && (titled || !allowed(event.data.title))) return true
    titled = true
  }
  return false
}

function hasAssistantMessage(events: readonly HostSessionEvent[]): boolean {
  return events.some(event => event.type === 'assistant/message')
}

function turnState(events: readonly HostSessionEvent[]): { starts: number; ends: number; interruptedTurn: boolean } {
  let starts = 0
  let ends = 0
  let lastReason: unknown
  for (const event of events) {
    if (event.type === 'turn/start') starts += 1
    else if (event.type === 'turn/end') {
      ends += 1
      lastReason = event.data.reason
    }
  }
  const reason = typeof lastReason === 'object' && lastReason !== null
    ? lastReason as { kind?: unknown; reason?: { kind?: unknown } }
    : undefined
  const abortKind = reason?.kind === 'aborted' ? reason.reason?.kind : undefined
  return {
    starts,
    ends,
    interruptedTurn: reason?.kind === 'interrupted' || abortKind === 'disposed' || abortKind === 'parent',
  }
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

function catalogChildIds(events: readonly HostSessionEvent[]): string[] {
  const ids: string[] = []
  for (const event of events) {
    if (event.type === 'subagent/catalog' && typeof event.data.childId === 'string') ids.push(event.data.childId)
  }
  return ids
}

function catalogHasForeignChild(events: readonly HostSessionEvent[], valid: (id: string) => boolean): boolean {
  return events.some(event => event.type === 'subagent/catalog'
    && (typeof event.data.childId !== 'string' || !valid(event.data.childId)))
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
  const ownEvents = log.events.slice(log.inheritedEventCount)
  if (hasCustomUserTitle(ownEvents, isMnemonTitle)) return undefined
  const messages = ownEvents.flatMap(event => runPromptMessage(event) ?? [])
  const turns = turnState(ownEvents)
  const blankStub = messages.length === 0 && turns.starts === 0 && turns.ends === 0 && !hasAssistantMessage(ownEvents)
  const operation = messages.length === 1 ? delegatedOperationOf(messages[0]) : undefined
  if (!blankStub && operation === undefined) return undefined
  return {
    ...(operation === undefined ? {} : { operation }),
    interrupted: blankStub || turns.starts === 0 || turns.ends < turns.starts || turns.interruptedTurn,
  }
}

export async function archiveOrphanedIdleReviews(
  host: TaskSessionArchiveHost,
  signal: AbortSignal,
  options: OrphanArchivalOptions = {},
): Promise<void> {
  const registry = host.get?.('workspaceRegistry') as WorkspaceRegistryArchiveHost | undefined
  const query = host.get?.('sessionQuery') as (SessionQueryReadHost & {
    listSessions?(signal: AbortSignal): Promise<Array<{ header: SessionHeader; live: boolean; persisted: boolean }>>
  }) | undefined
  if (typeof registry?.archiveSession !== 'function' || typeof query?.listSessions !== 'function'
    || (typeof query.observeSession !== 'function' && typeof query.readSession !== 'function')) return
  const archiveSession = registry.archiveSession.bind(registry)
  const listSessions = query.listSessions.bind(query)
  const inspectPersisted = <T>(id: string, inspect: (log: SessionLog) => T): Promise<T | undefined> =>
    withObservedSessionLog(query, id, (log, source) => source === 'live' ? undefined : inspect(log), signal)
  const includeIdleReviews = options.includeIdleReviews ?? (() => true)
  const agents = liveAgentLookup(host)
  const isBlocked = (id: string): boolean => Boolean(registry.pinnedSessionIds?.includes(id)
    || registry.list?.().some(workspace => workspace.sessionIds?.includes(id)) || agents?.get?.(id) !== undefined)
  const userOwned = (id: string): boolean => Boolean(registry.archivedSessionIds?.includes(id) || isBlocked(id))
  const listed = await listSessions(signal)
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
          if (!includeIdleReviews() || log.session.id !== header.id || !isReviewCandidate(log.session) || log.inheritedEventCount !== 0 || userOwned(header.id)) return false
          if (hasCustomUserTitle(log.events, title => title === IDLE_REVIEW_TITLE)) return false
          const messages = log.events.flatMap(event => (isIdleReviewOwner(header.id) ? userMessage(event) : runPromptMessage(event)) ?? [])
          const turns = turnState(log.events)
          const blankStub = messages.length === 0 && turns.starts === 0 && turns.ends === 0 && !hasAssistantMessage(log.events)
          return isIdleReviewOwner(header.id)
            ? blankStub && !catalogHasForeignChild(log.events, id => reviewSession.test(id))
            : blankStub || (messages.length === 1 && delegatedOperationOf(messages[0]) === 'review'
              && (isManagedReviewHeader(log.session) || reviewPrompt.test(messages[0]?.id ?? '')))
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
          if (userOwned(header.id)) return undefined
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
    if (!registry.archivedSessionIds?.includes(childId) || isBlocked(childId)) return false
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
        if (hasCustomUserTitle(log.events, isMnemonTitle)) return undefined
        const messages = log.events.flatMap(event => userMessage(event) ?? [])
        const turns = turnState(log.events)
        if (messages.length !== 0 || turns.starts !== 0 || turns.ends !== 0 || hasAssistantMessage(log.events)) return undefined
        if (catalogHasForeignChild(log.events, id => runSession.test(id))) return undefined
        return catalogChildIds(log.events)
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
