import { SessionEventCursor } from './session-events.ts'
import type { HostSession, HostSessionEvent } from "./dsh.ts"
import { memoryTool, type TurnMemoryActivity, type TurnMemoryActivitySnapshot } from "./protocol.ts"
import { parseMnemonActivityMeta } from './activity-presentation.ts'

export type { TurnMemoryActivity, TurnMemoryActivitySnapshot } from "./protocol.ts"

interface PendingCall {
  turn: number
  name: string
}

interface PendingPtcCall extends PendingCall {
  rootCallId: string
}

function counter(name: string): 'recalls' | 'writes' | 'documentSearches' | 'inspections' | undefined {
  const tool = memoryTool(name)
  if (tool?.sourceTypeId === undefined) return undefined
  if (tool.kind === 'write') return 'writes'
  if (tool.kind === 'inspect') return 'inspections'
  return tool.sourceTypeId === 'documents' ? 'documentSearches' : 'recalls'
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function eventTurn(event: HostSessionEvent): number | undefined {
  return typeof event.data.turn === 'number' ? event.data.turn : undefined
}

function resultCallId(event: HostSessionEvent): string | undefined {
  const message = event.data.message as { source?: { callId?: unknown } } | undefined
  return nonEmptyString(message?.source?.callId)
}

function resultIsError(event: HostSessionEvent): boolean {
  if (event.data.error !== undefined) return true
  const message = event.data.message as { isError?: unknown } | undefined
  return message?.isError === true
}

function ptcRootCallId(event: HostSessionEvent): string | undefined {
  return nonEmptyString(event.data.rootCallId) ?? nonEmptyString(event.data.parentCallId)
}

function emptyActivity(turn: number): TurnMemoryActivity {
  return { turn, count: 0, names: [], recalls: 0, writes: 0, documentSearches: 0, inspections: 0, failures: 0,
    retrieved: [], writebacks: [] }
}

export class TurnActivityProjection {
  private readonly cursor = new SessionEventCursor()
  private eventCount = 0
  private lastEventSeq: number | undefined
  private readonly callTurns = new Map<string, number>()
  private readonly pending = new Map<string, PendingCall>()
  private readonly pendingPtc = new Map<string, PendingPtcCall>()
  private readonly byTurn = new Map<number, TurnMemoryActivity>()
  private readonly snapshotCache = new Map<number, TurnMemoryActivity>()
  private maxTurn = -Infinity
  private monotonicTurns = true

  reset(): void {
    this.eventCount = 0
    this.lastEventSeq = undefined
    this.callTurns.clear()
    this.pending.clear()
    this.pendingPtc.clear()
    this.byTurn.clear()
    this.snapshotCache.clear()
    this.maxTurn = -Infinity
    this.monotonicTurns = true
  }

  snapshot(events: readonly HostSessionEvent[]): TurnMemoryActivitySnapshot {
    const currentLastSeq = events.length === 0 ? undefined : events[events.length - 1]!.seq
    if (events.length < this.eventCount || (events.length === this.eventCount && this.lastEventSeq !== currentLastSeq)) this.reset()

    for (let index = this.eventCount; index < events.length; index += 1) this.consume(events[index]!)
    this.eventCount = events.length
    this.lastEventSeq = currentLastSeq

    return this.result(typeof currentLastSeq === 'number' ? currentLastSeq : events.length)
  }

  snapshotSession(session: HostSession): TurnMemoryActivitySnapshot {
    return this.result(this.cursor.consume(session, event => this.consume(event), () => this.reset()))
  }

  turnSnapshot(session: HostSession, turn: number): TurnMemoryActivity | undefined {
    this.cursor.consume(session, event => this.consume(event), () => this.reset())
    const activity = this.byTurn.get(turn)
    return activity === undefined ? undefined : this.cloneActivity(activity)
  }

  private cloneActivity(activity: TurnMemoryActivity): TurnMemoryActivity {
    let cached = this.snapshotCache.get(activity.turn)
    if (cached === undefined) {
      cached = {
        ...activity,
        names: [...activity.names],
        retrieved: activity.retrieved.map(read => ({ ...read, items: read.items.map(item => ({ ...item })) })),
        writebacks: activity.writebacks.map(write => ({ ...write, item: { ...write.item } })),
      }
      this.snapshotCache.set(activity.turn, cached)
    }
    return cached
  }

  private result(cursor: number): TurnMemoryActivitySnapshot {
    const ordered = [...this.byTurn.values()]
    if (!this.monotonicTurns) ordered.sort((left, right) => left.turn - right.turn)
    return {
      cursor,
      activities: ordered.map(activity => this.cloneActivity(activity)),
    }
  }

  private recordSettled(turn: number, callId: string, name: string, failed: boolean, meta: unknown): void {
    let activity = this.byTurn.get(turn)
    if (activity === undefined) {
      activity = emptyActivity(turn)
      this.byTurn.set(turn, activity)
      if (turn < this.maxTurn) this.monotonicTurns = false
      else this.maxTurn = turn
    } else {
      this.snapshotCache.delete(turn)
    }
    activity.count += 1
    activity.names.push(name)
    if (failed) {
      activity.failures += 1
      return
    }
    const semantic = parseMnemonActivityMeta(meta, callId, name)
    if (semantic.read !== undefined) activity.retrieved.push(semantic.read)
    if (semantic.writeback !== undefined) activity.writebacks.push(semantic.writeback)
    const counted = counter(name)
    if (counted !== undefined) activity[counted] += 1
  }

  private resolvePtcCall(event: HostSessionEvent): PendingPtcCall | undefined {
    const name = nonEmptyString(event.data.name)
    const rootCallId = ptcRootCallId(event)
    if (name === undefined || !name.startsWith('mnemon_') || rootCallId === undefined) return undefined
    const turn = this.callTurns.get(rootCallId)
    return turn === undefined ? undefined : { turn, name, rootCallId }
  }

  private consume(event: HostSessionEvent): void {
    if (event.type === 'tool/call') {
      const turn = eventTurn(event)
      const callId = nonEmptyString(event.data.callId)
      const name = nonEmptyString(event.data.name)
      if (turn !== undefined && callId !== undefined) {
        this.callTurns.set(callId, turn)
        if (name !== undefined && name.startsWith('mnemon_')) this.pending.set(callId, { turn, name })
      }
      return
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      const subCallId = nonEmptyString(event.data.subCallId)
      const call = subCallId === undefined ? undefined : this.resolvePtcCall(event)
      if (subCallId !== undefined && call !== undefined) this.pendingPtc.set(subCallId, call)
      return
    }
    if (event.type === 'tool/ptc-dispatch') {
      const subCallId = nonEmptyString(event.data.subCallId)
      if (subCallId === undefined) return
      const call = this.pendingPtc.get(subCallId)
      if (call !== undefined) this.pendingPtc.delete(subCallId)
      const resolved = call ?? this.resolvePtcCall(event)
      if (resolved === undefined) return
      this.recordSettled(resolved.turn, subCallId, resolved.name, event.data.isError === true || event.data.error !== undefined, event.data.meta)
      return
    }
    if (event.type !== 'tool/result') return
    const callId = resultCallId(event)
    if (callId === undefined) return
    this.callTurns.delete(callId)
    if (this.pendingPtc.size > 0) {
      for (const [subCallId, pending] of this.pendingPtc) {
        if (pending.rootCallId === callId) this.pendingPtc.delete(subCallId)
      }
    }
    const call = this.pending.get(callId)
    if (call === undefined) return
    this.pending.delete(callId)
    this.recordSettled(call.turn, callId, call.name, resultIsError(event), event.data.meta)
  }
}
