import { memo, useCallback, useEffect, useSyncExternalStore, type JSX } from 'react'
import { IconSkillOutlineRegular, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientConnectionHandle, SkillActivitySnapshot, TurnSkillReview, TurnSkillUse } from '../host/protocol.ts'
import { MnemonClient } from './api.ts'
import { dispatchMnemonAnchor } from './anchor.ts'
import type { MnemonClientContext } from './dsh-context.ts'
import type { MnemonKey } from './locales.ts'
import { useDocumentVisible } from './document-visibility.ts'
import { MnemonChangeSignal } from './change-signal.ts'
import { MnemonTooltip } from './tooltip.tsx'
import css from './SkillTurnTail.module.css'

export const SKILLS_PAGE = 'skills/library'
const POLL_MS = 3_000
const SETTLE_CHECKS = 2
const NO_CHANGES = new MnemonChangeSignal()
const EMPTY_SKILLS: readonly TurnSkillUse[] = Object.freeze([])

interface TurnSkillSlice {
  available: boolean
  used: readonly TurnSkillUse[]
  review: TurnSkillReview | undefined
}

const UNAVAILABLE_SLICE: TurnSkillSlice = Object.freeze({ available: false, used: EMPTY_SKILLS, review: undefined })
const AVAILABLE_EMPTY_SLICE: TurnSkillSlice = Object.freeze({ available: true, used: EMPTY_SKILLS, review: undefined })

interface Entry {
  snapshot?: SkillActivitySnapshot
  waiting: boolean
  slices: Map<number, TurnSkillSlice>
  loading?: Promise<void>
  cancelScheduled?: () => void
  nextReadAt?: number
  settle: number
  checkedCursor: number
  requestedCursor: number
  revision: number
  componentRevision: number
  listenerCount: number
  turnListeners: Map<number, Set<() => void>>
}

const MAX_SKILL_ACTIVITY_SESSIONS = 32

const entries = new WeakMap<ClientConnectionHandle, Map<string, Entry>>()

function sameSkills(left: readonly TurnSkillUse[], right: readonly TurnSkillUse[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const one = left[index]!
    const two = right[index]!
    if (one.name !== two.name || one.by !== two.by) return false
  }
  return true
}

function sameReview(left: TurnSkillReview | undefined, right: TurnSkillReview | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  if (left.state !== right.state || left.error !== right.error || left.suggestions.length !== right.suggestions.length) return false
  for (let index = 0; index < left.suggestions.length; index += 1) {
    const one = left.suggestions[index]!
    const two = right.suggestions[index]!
    if (one.id !== two.id || one.skillName !== two.skillName || one.action !== two.action || one.status !== two.status) return false
  }
  return true
}

function applySnapshot(entry: Entry, snapshot: SkillActivitySnapshot): { broadcastAll: boolean; changedTurns: Set<number> } {
  const previousSnapshot = entry.snapshot
  const broadcastAll = previousSnapshot === undefined || previousSnapshot.available !== snapshot.available
  const changedTurns = new Set<number>()
  if (!snapshot.available) {
    for (const turn of entry.slices.keys()) changedTurns.add(turn)
    entry.slices = new Map()
    entry.waiting = false
    entry.snapshot = snapshot
    return { broadcastAll, changedTurns }
  }
  const turnsByNumber = new Map<number, readonly TurnSkillUse[]>()
  for (const item of snapshot.turns) {
    turnsByNumber.set(item.turn, item.skills.length === 0 ? EMPTY_SKILLS : item.skills)
  }
  const reviewsByNumber = new Map<number, TurnSkillReview>()
  let waiting = false
  for (const review of snapshot.reviews) {
    reviewsByNumber.set(review.turn, review)
    if (review.state === 'scheduled' || review.state === 'reviewing') waiting = true
  }
  const turnNumbers = new Set<number>([...turnsByNumber.keys(), ...reviewsByNumber.keys()])
  const nextSlices = new Map<number, TurnSkillSlice>()
  for (const turn of turnNumbers) {
    const used = turnsByNumber.get(turn) ?? EMPTY_SKILLS
    const review = reviewsByNumber.get(turn)
    const previous = entry.slices.get(turn)
    if (previous !== undefined && sameSkills(previous.used, used) && sameReview(previous.review, review)) {
      nextSlices.set(turn, previous)
    } else {
      nextSlices.set(turn, { available: true, used, review })
      changedTurns.add(turn)
    }
  }
  for (const turn of entry.slices.keys()) {
    if (!nextSlices.has(turn)) changedTurns.add(turn)
  }
  entry.slices = nextSlices
  entry.waiting = waiting
  entry.snapshot = snapshot
  return { broadcastAll, changedTurns }
}

function entryOf(connection: ClientConnectionHandle, sessionId: string): Entry {
  let sessions = entries.get(connection)
  if (sessions === undefined) {
    sessions = new Map()
    entries.set(connection, sessions)
  }
  let entry = sessions.get(sessionId)
  if (entry !== undefined) {
    sessions.delete(sessionId)
    sessions.set(sessionId, entry)
    return entry
  }
  entry = {
    waiting: false,
    slices: new Map(),
    settle: 0,
    checkedCursor: -1,
    requestedCursor: -1,
    revision: 0,
    componentRevision: 0,
    listenerCount: 0,
    turnListeners: new Map(),
  }
  sessions.set(sessionId, entry)
  if (sessions.size > MAX_SKILL_ACTIVITY_SESSIONS) {
    for (const [candidateId, candidate] of sessions) {
      if (candidateId !== sessionId && candidate.listenerCount === 0 && candidate.loading === undefined) {
        candidate.revision += 1
        cancelScheduled(candidate)
        sessions.delete(candidateId)
        if (sessions.size <= MAX_SKILL_ACTIVITY_SESSIONS) break
      }
    }
    while (sessions.size > MAX_SKILL_ACTIVITY_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined || oldest === sessionId) break
      const victim = sessions.get(oldest)
      if (victim !== undefined) {
        victim.revision += 1
        cancelScheduled(victim)
      }
      sessions.delete(oldest)
    }
  }
  return entry
}

function cancelScheduled(entry: Entry): void {
  entry.cancelScheduled?.()
  delete entry.cancelScheduled
}

function invalidate(entry: Entry): void {
  entry.revision += 1
  entry.checkedCursor = -1
  entry.settle = SETTLE_CHECKS
  cancelScheduled(entry)
}

export function invalidateSkillActivity(connection: ClientConnectionHandle): void {
  for (const [sessionId, entry] of entries.get(connection) ?? []) {
    invalidate(entry)
    schedule(connection, sessionId, entry, 0, true)
  }
}

function schedule(connection: ClientConnectionHandle, sessionId: string, entry: Entry, delay = 0, idle = false): void {
  if (entry.loading !== undefined || entry.cancelScheduled !== undefined || entry.listenerCount === 0) return
  if (entries.get(connection)?.get(sessionId) !== entry) return
  const run = (): void => { delete entry.cancelScheduled; load(connection, sessionId, entry) }
  if (idle && typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(run, { timeout: 1_000 })
    entry.cancelScheduled = () => cancelIdleCallback(id)
  } else {
    const timer = setTimeout(run, delay)
    entry.cancelScheduled = () => clearTimeout(timer)
  }
}

function notifyEntry(entry: Entry, update: { broadcastAll: boolean; changedTurns: Set<number> } | undefined): void {
  if (update === undefined) return
  if (update.broadcastAll) {
    for (const listeners of [...entry.turnListeners.values()]) {
      for (const listener of [...listeners]) listener()
    }
    return
  }
  for (const turn of update.changedTurns) {
    const listeners = entry.turnListeners.get(turn)
    if (listeners !== undefined) {
      for (const listener of [...listeners]) listener()
    }
  }
}

function load(connection: ClientConnectionHandle, sessionId: string, entry: Entry): void {
  if (entry.loading !== undefined || entry.listenerCount === 0) return
  const cursor = entry.requestedCursor
  const revision = entry.revision
  let succeeded = false
  let update: { broadcastAll: boolean; changedTurns: Set<number> } | undefined
  entry.loading = new MnemonClient(connection, sessionId).skillActivity()
    .then(snapshot => {
      if (revision !== entry.revision) return
      update = applySnapshot(entry, snapshot)
      entry.checkedCursor = snapshot.available ? cursor : -1
      succeeded = true
    }, () => undefined)
    .finally(() => {
      delete entry.loading
      notifyEntry(entry, update)
      if (revision !== entry.revision || succeeded && entry.requestedCursor > cursor) entry.nextReadAt = Date.now()
      else if (entry.waiting) entry.nextReadAt = Date.now() + POLL_MS
      else if (entry.settle > 0) { entry.settle -= 1; entry.nextReadAt = Date.now() + POLL_MS }
      else delete entry.nextReadAt
      if (entry.nextReadAt !== undefined) schedule(connection, sessionId, entry, Math.max(0, entry.nextReadAt - Date.now()))
    })
}

function readTurnSlice(entry: Entry | undefined, turn: number | undefined): TurnSkillSlice | undefined {
  if (entry === undefined || turn === undefined || entry.snapshot === undefined) return undefined
  if (!entry.snapshot.available) return UNAVAILABLE_SLICE
  return entry.slices.get(turn) ?? AVAILABLE_EMPTY_SLICE
}

function useSkillTurnActivity(
  connection: ClientConnectionHandle,
  sessionId: string | undefined,
  turn: number | undefined,
  cursor: number | undefined,
  revision: number,
): TurnSkillSlice | undefined {
  const visible = useDocumentVisible()
  const entry = sessionId === undefined ? undefined : entryOf(connection, sessionId)
  const subscribe = useCallback((listener: () => void) => {
    if (entry === undefined || !visible || cursor === undefined || turn === undefined) return () => {}
    let listeners = entry.turnListeners.get(turn)
    if (listeners === undefined) {
      listeners = new Set()
      entry.turnListeners.set(turn, listeners)
    }
    if (!listeners.has(listener)) {
      listeners.add(listener)
      entry.listenerCount += 1
    }
    return () => {
      const current = entry.turnListeners.get(turn)
      if (current !== undefined && current.delete(listener)) {
        entry.listenerCount -= 1
        if (current.size === 0) entry.turnListeners.delete(turn)
        if (entry.listenerCount === 0) cancelScheduled(entry)
      }
    }
  }, [entry, visible, cursor, turn])
  const getSnapshot = useCallback(() => readTurnSlice(entry, turn), [entry, turn])
  const slice = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    if (entry === undefined || sessionId === undefined || cursor === undefined || !visible) return
    if (entry.componentRevision !== revision) {
      entry.componentRevision = revision
      invalidate(entry)
    }
    if (cursor > entry.requestedCursor) {
      entry.requestedCursor = cursor
      entry.settle = SETTLE_CHECKS
      cancelScheduled(entry)
    }
    if (entry.snapshot === undefined || cursor > entry.checkedCursor) schedule(connection, sessionId, entry, 0, true)
    else if (entry.nextReadAt !== undefined) schedule(connection, sessionId, entry, Math.max(0, entry.nextReadAt - Date.now()))
  }, [connection, entry, sessionId, cursor, visible, revision])
  return slice
}

interface SkillTurnTailProps {
  turn: unknown
  seq: number
  sessionId?: string
  connection: ClientConnectionHandle
  componentChanges?: MnemonChangeSignal
  localeRuntime: Pick<MnemonClientContext['locale'], 'getSnapshot' | 'subscribe'>
  t: (key: MnemonKey, params?: Record<string, unknown>) => string
}

function turnNumber(turn: unknown): number | undefined {
  const value = (turn as { turn?: unknown } | null)?.turn
  return typeof value === 'number' ? value : undefined
}

function isClosedTurn(turn: unknown): boolean {
  return (turn as { status?: unknown } | null)?.status === 'closed'
}

export const SkillTurnTail = memo(function SkillTurnTail({ turn, seq, sessionId, connection, componentChanges = NO_CHANGES, localeRuntime, t }: SkillTurnTailProps): JSX.Element | null {
  const subscribeLocale = useCallback((listener: () => void) => localeRuntime.subscribe(listener), [localeRuntime])
  const getLocale = useCallback(() => localeRuntime.getSnapshot(), [localeRuntime])
  useSyncExternalStore(subscribeLocale, getLocale, getLocale)
  const number = turnNumber(turn)
  const closed = isClosedTurn(turn)
  const revision = useSyncExternalStore(componentChanges.subscribe, componentChanges.getSnapshot, componentChanges.getSnapshot)
  const slice = useSkillTurnActivity(connection, sessionId, number, closed && number !== undefined ? seq : undefined, revision)
  if (!closed || number === undefined || slice?.available !== true) return null
  const { used, review } = slice
  const reviewing = review?.state === 'scheduled' || review?.state === 'reviewing'
  const suggestions = review?.suggestions ?? []
  const failed = review?.state === 'error'
  if (used.length === 0 && !reviewing && suggestions.length === 0 && !failed) return null
  const open = (seed: string): void => dispatchMnemonAnchor({ page: SKILLS_PAGE, seed, ...(sessionId === undefined ? {} : { sessionId }) })
  return <div className={css.root}>
    <span className={css.mark} aria-hidden="true"><IconSkillOutlineRegular size={14} /></span>
    <span className={css.label}>{t('skillTail.label')}</span>
    <span className={css.items}>
      {used.map(skill => <MnemonTooltip key={skill.name} label={t('skillTail.openSkill', { name: skill.name })} side="bottom"><button type="button" className={css.item} onClick={() => open(`name:${skill.name}`)}>{skill.name}</button></MnemonTooltip>)}
      {reviewing && <span className={css.state} role="status"><TextShimmer active>{t('skillTail.reviewing')}</TextShimmer></span>}
      {!reviewing && suggestions.length > 0 && <MnemonTooltip label={t('skillTail.openSuggestions')} side="bottom"><button type="button" className={css.item} data-tone="accent"
        onClick={() => open(suggestions.length === 1 ? `suggestion:${suggestions[0]!.id}` : 'evolution:pending')}>{t('skillTail.suggested', { count: suggestions.length })}</button></MnemonTooltip>}
      {!reviewing && failed && <MnemonTooltip label={review.error} side="bottom" maxWidth={360}><span className={css.state} data-tone="error">{t('skillTail.failed')}</span></MnemonTooltip>}
    </span>
  </div>
})
