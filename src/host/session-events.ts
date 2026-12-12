import type { HostSession, HostSessionEvent } from './dsh.ts'

export const SESSION_EVENT_PAGE_SIZE = 256
const INITIAL_REVERSE_PAGE_SIZE = 16

export function sessionLength(session: HostSession): number {
  if (typeof session.seq === 'number') return session.seq
  let low = 0, high = 1
  while (session.eventAt(high - 1) !== undefined) { low = high; high *= 2 }
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (session.eventAt(middle) === undefined) high = middle
    else low = middle + 1
  }
  return low
}

export function* sessionEvents(session: HostSession, from = 0, to = sessionLength(session)): Generator<HostSessionEvent> {
  for (let offset = from; offset < to; offset += SESSION_EVENT_PAGE_SIZE) {
    yield* session.snapshotEvents(offset, Math.min(to, offset + SESSION_EVENT_PAGE_SIZE))
  }
}

export function* reverseSessionEvents(session: HostSession, from = 0, to = sessionLength(session)): Generator<{ seq: number; event: HostSessionEvent }> {
  let step = INITIAL_REVERSE_PAGE_SIZE
  for (let end = to; end > from;) {
    const start = Math.max(from, end - step)
    const page = session.snapshotEvents(start, end)
    for (let index = page.length - 1; index >= 0; index--) yield { seq: start + index, event: page[index]! }
    end = start
    if (step < SESSION_EVENT_PAGE_SIZE) step = Math.min(SESSION_EVENT_PAGE_SIZE, step * 4)
  }
}

export function findSessionEvent(session: HostSession, predicate: (event: HostSessionEvent) => boolean, from = 0): { seq: number; event: HostSessionEvent } | undefined {
  for (const entry of reverseSessionEvents(session, from)) if (predicate(entry.event)) return entry
  return undefined
}

interface TurnBounds {
  startSeq: number
  endSeq?: number
}

interface SessionTurnIndex {
  scannedFrom: number
  scannedTo: number
  fromEvent: HostSessionEvent
  toEvent: HostSessionEvent
  turns: Map<number, TurnBounds>
  orphanEnds: Map<number, number>
}

const turnIndexes = new WeakMap<HostSession, SessionTurnIndex>()

function sameAnchor(left: HostSessionEvent | undefined, right: HostSessionEvent): boolean {
  if (left === undefined) return false
  if (left === right) return true
  return left.seq !== undefined && left.seq === right.seq && left.type === right.type
}

function resolveTurnBounds(session: HostSession, turn: number, end: number): TurnBounds | undefined {
  if (end <= 0) {
    turnIndexes.delete(session)
    return undefined
  }
  let index = turnIndexes.get(session)
  if (index !== undefined) {
    const valid = end >= index.scannedTo
      && index.scannedTo > index.scannedFrom
      && sameAnchor(session.eventAt(index.scannedFrom), index.fromEvent)
      && sameAnchor(session.eventAt(index.scannedTo - 1), index.toEvent)
    if (!valid || end - index.scannedTo > SESSION_EVENT_PAGE_SIZE * 2) {
      turnIndexes.delete(session)
      index = undefined
    } else if (end > index.scannedTo) {
      let seq = index.scannedTo
      let lastAppended: HostSessionEvent | undefined
      for (const event of sessionEvents(session, index.scannedTo, end)) {
        lastAppended = event
        if (event.type === 'turn/start' && typeof event.data.turn === 'number') {
          index.turns.set(event.data.turn, { startSeq: seq })
          index.orphanEnds.delete(event.data.turn)
        } else if (event.type === 'turn/end' && typeof event.data.turn === 'number') {
          const active = index.turns.get(event.data.turn)
          if (active !== undefined) {
            if (active.endSeq === undefined) active.endSeq = seq
          } else if (!index.orphanEnds.has(event.data.turn)) {
            index.orphanEnds.set(event.data.turn, seq)
          }
        }
        seq += 1
      }
      if (lastAppended !== undefined) {
        index.scannedTo = end
        index.toEvent = lastAppended
      }
    }
  }
  if (index !== undefined) {
    const existing = index.turns.get(turn)
    if (existing !== undefined) return existing
    if (index.scannedFrom === 0) return undefined
  }
  const turns = index?.turns ?? new Map<number, TurnBounds>()
  const orphanEnds = index?.orphanEnds ?? new Map<number, number>()
  let cursor = index?.scannedFrom ?? end
  let toEvent = index?.toEvent
  let fromEvent = index?.fromEvent
  let step = INITIAL_REVERSE_PAGE_SIZE
  while (cursor > 0) {
    const start = Math.max(0, cursor - step)
    const page = session.snapshotEvents(start, cursor)
    if (toEvent === undefined && cursor === end && page.length > 0) toEvent = page[page.length - 1]
    if (page.length > 0) fromEvent = page[0]
    for (let offset = page.length - 1; offset >= 0; offset -= 1) {
      const event = page[offset]!
      const seq = start + offset
      if (event.type === 'turn/end' && typeof event.data.turn === 'number') {
        if (!turns.has(event.data.turn)) orphanEnds.set(event.data.turn, seq)
      } else if (event.type === 'turn/start' && typeof event.data.turn === 'number') {
        if (!turns.has(event.data.turn)) {
          const matchedEnd = orphanEnds.get(event.data.turn)
          orphanEnds.delete(event.data.turn)
          turns.set(event.data.turn, matchedEnd === undefined ? { startSeq: seq } : { startSeq: seq, endSeq: matchedEnd })
        }
      }
    }
    cursor = start
    if (step < SESSION_EVENT_PAGE_SIZE) step = Math.min(SESSION_EVENT_PAGE_SIZE, step * 4)
    if (turns.has(turn)) break
  }
  if (fromEvent !== undefined && toEvent !== undefined) {
    turnIndexes.set(session, {
      scannedFrom: cursor,
      scannedTo: index?.scannedTo ?? end,
      fromEvent,
      toEvent,
      turns,
      orphanEnds,
    })
  }
  return turns.get(turn)
}

export function* sessionTurnEvents(session: HostSession, turn: number): Generator<HostSessionEvent> {
  const end = sessionLength(session)
  const bounds = resolveTurnBounds(session, turn, end)
  if (bounds === undefined) return
  const limit = bounds.endSeq === undefined ? end : Math.min(end, bounds.endSeq + 1)
  for (const event of sessionEvents(session, bounds.startSeq, limit)) {
    yield event
    if (event.type === 'turn/end' && event.data.turn === turn) break
  }
}

export class SessionEventCursor {
  private session: HostSession | undefined
  private offset = 0
  private lastSeq: number | undefined

  consume(session: HostSession, consume: (event: HostSessionEvent) => void, reset: () => void): number {
    const end = sessionLength(session)
    const last = this.offset > 0 ? session.eventAt(this.offset - 1) : undefined
    if (this.session !== session || end < this.offset || last?.seq !== this.lastSeq) {
      reset()
      this.offset = 0
      this.lastSeq = undefined
    }
    this.session = session
    for (const event of sessionEvents(session, this.offset, end)) {
      consume(event)
      this.offset++
      this.lastSeq = event.seq
    }
    return this.lastSeq ?? end
  }
}
