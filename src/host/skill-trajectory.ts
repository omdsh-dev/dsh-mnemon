import type { TrajectoryStep, TrajectoryStats } from 'dsh-mnemon-source-skills/contracts'
import { SessionEventCursor } from './session-events.ts'
import type { HostSession, HostSessionEvent } from './dsh.ts'
import { scoreReviewActivity } from './review-activity.ts'
import type { ReviewActivityScore, TurnSkillUse } from './protocol.ts'

export const TRAJECTORY_STEP_CHARACTERS = 600
export const TRAJECTORY_INPUT_CHARACTERS = 300
export const TRAJECTORY_MAX_STEPS = 160
const TRAJECTORY_COMPACT_THRESHOLD = TRAJECTORY_MAX_STEPS * 2
const TRAILING_NEWLINE_SPACES = /\s+\n/gu

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9]{4})[A-Za-z0-9_-]+/gu, '$1***'],
  [/(Bearer\s+)[A-Za-z0-9_\-.~+/]+=*/giu, '$1***'],
  [/(Authorization:\s*)\S+/giu, '$1***'],
  [/((?:password|passwd|secret|token|api_key|apikey|access_token|refresh_token)\s*[=:]\s*)[^\s&"',;]+/giu, '$1***'],
  [/\b(AKIA[A-Z0-9]{4})[A-Z0-9]+/gu, '$1***'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[private key]'],
]

export function redact(text: string): string {
  let value = text
  for (const [pattern, replacement] of SECRET_PATTERNS) value = value.replace(pattern, replacement)
  return value
}

function clip(text: string, maximum: number): string {
  const value = redact(text.replace(TRAILING_NEWLINE_SPACES, '\n').trim())
  return value.length <= maximum ? value : value.slice(0, maximum - 1) + '…'
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const value = record(block)
    if (value.type === 'text' && typeof value.text === 'string' && value.text !== '') parts.push(value.text)
    else if (value.type === 'tool-result') {
      const nested = blocksText(value.content)
      if (nested !== '') parts.push(nested)
    }
  }
  return parts.join('\n')
}

function skillArgument(raw: unknown): string | undefined {
  const parsed = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown } catch { return undefined } })() : raw
  const name = record(parsed).name
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
}

function argumentsText(raw: unknown): string {
  const parsed = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown } catch { return raw } })() : raw
  if (typeof parsed === 'string') return clip(parsed, TRAJECTORY_INPUT_CHARACTERS)
  const fields = Object.entries(record(parsed)).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
  return clip(fields.join(' '), TRAJECTORY_INPUT_CHARACTERS)
}

export interface CapturedTurn {
  turn: number
  steps: Array<Omit<TrajectoryStep, 'index'>>
  userCharacters: number
  toolCalls: number
  toolFailures: number
  toolNames: string[]
  skills: string[]
  reason?: string
}

export function captureTurn(events: Iterable<HostSessionEvent>, turn: number): CapturedTurn | undefined {
  let started = false
  let end: HostSessionEvent | undefined
  const steps: CapturedTurn['steps'] = []
  const calls = new Map<string, { name: string; input: string; skill?: string; at?: string }>()
  const skills = new Set<string>()
  const toolNames = new Set<string>()
  let userCharacters = 0
  let toolCalls = 0
  let toolFailures = 0
  const eventTimestamp = (event: HostSessionEvent): string | undefined =>
    typeof event.time === 'number' ? new Date(event.time).toISOString() : undefined
  for (const event of events) {
    if (steps.length >= TRAJECTORY_COMPACT_THRESHOLD) steps.splice(0, steps.length - TRAJECTORY_MAX_STEPS)
    if (event.type === 'turn/start' && event.data.turn === turn) {
      started = true; end = undefined
      steps.length = 0; calls.clear(); skills.clear(); toolNames.clear()
      userCharacters = 0; toolCalls = 0; toolFailures = 0
      continue
    }
    if (!started || end !== undefined) continue
    if (event.type === 'turn/end' && event.data.turn === turn) { end = event; continue }
    if (event.type === 'user/message') {
      const source = record(event.data.source)
      if (source.kind === 'skill-invocation' && typeof source.name === 'string') {
        skills.add(source.name)
        const at = eventTimestamp(event)
        steps.push({ turn, kind: 'skill', text: source.name, skill: { name: source.name, by: 'user' }, ...(at === undefined ? {} : { at }) })
        continue
      }
      if (source.kind !== 'user') continue
      const text = blocksText(event.data.content).trim()
      if (text === '') continue
      userCharacters += text.length
      const at = eventTimestamp(event)
      steps.push({ turn, kind: 'user', text: clip(text, TRAJECTORY_STEP_CHARACTERS), ...(at === undefined ? {} : { at }) })
      continue
    }
    if (event.type === 'tool/call' && typeof event.data.callId === 'string' && typeof event.data.name === 'string') {
      const name = event.data.name
      const skill = name === 'skill' ? skillArgument(event.data.arguments) : undefined
      const at = eventTimestamp(event)
      calls.set(event.data.callId, { name, input: argumentsText(event.data.arguments), ...(skill === undefined ? {} : { skill }), ...(at === undefined ? {} : { at }) })
      continue
    }
    if (event.type === 'tool/result') {
      const message = record(event.data.message)
      const messageSource = record(message.source)
      const callId = typeof messageSource.callId === 'string' ? messageSource.callId : typeof message.toolCallId === 'string' ? message.toolCallId : undefined
      const call = callId === undefined ? undefined : calls.get(callId)
      if (call === undefined) continue
      calls.delete(callId!)
      toolCalls++
      toolNames.add(call.name)
      const errorDetails = record(event.data.error)
      const error = event.data.error === undefined && message.isError !== true ? undefined
        : clip(typeof errorDetails.reason === 'string' ? errorDetails.reason : blocksText(message.content) || 'failed', 300)
      if (error !== undefined) toolFailures++
      if (call.skill !== undefined && error === undefined) {
        skills.add(call.skill)
        steps.push({ turn, kind: 'skill', text: call.skill, skill: { name: call.skill, by: 'model' }, ...(call.at === undefined ? {} : { at: call.at }) })
        continue
      }
      const output = error === undefined ? clip(blocksText(message.content), 240) : ''
      steps.push({
        turn, kind: 'tool', text: error === undefined ? output : error,
        tool: { name: call.name, ok: error === undefined, ...(call.input === '' ? {} : { input: call.input }), ...(error === undefined ? {} : { error }) },
        ...(call.at === undefined ? {} : { at: call.at }),
      })
      continue
    }
    if (event.type === 'assistant/message') {
      const text = blocksText(record(event.data.message).content).trim()
      if (text === '') continue
      const at = eventTimestamp(event)
      steps.push({ turn, kind: 'assistant', text: clip(text, TRAJECTORY_STEP_CHARACTERS), ...(at === undefined ? {} : { at }) })
    }
  }
  if (!started) return undefined
  if (steps.length > TRAJECTORY_MAX_STEPS) steps.splice(0, steps.length - TRAJECTORY_MAX_STEPS)
  const reason = end === undefined ? undefined : record(end.data.reason).kind
  return { turn, steps, userCharacters, toolCalls, toolFailures, toolNames: [...toolNames], skills: [...skills], ...(typeof reason === 'string' ? { reason } : {}) }
}

function skillUseAccumulator() {
  const turns = new Map<number, TurnSkillUse[]>()
  const seenByTurn = new Map<number, Set<string>>()
  const calls = new Map<string, { turn: number; name: string }>()
  let turn: number | undefined
  const use = (at: number, skill: TurnSkillUse): void => {
    let seen = seenByTurn.get(at)
    if (seen === undefined) {
      seen = new Set()
      seenByTurn.set(at, seen)
    }
    if (seen.has(skill.name)) return
    seen.add(skill.name)
    let list = turns.get(at)
    if (list === undefined) {
      list = []
      turns.set(at, list)
    }
    list.push(skill)
  }
  return {
    consume(event: HostSessionEvent): void {
      if (event.type === 'turn/start' && typeof event.data.turn === 'number') { turn = event.data.turn; return }
      if (event.type === 'turn/end') { turn = undefined; return }
      if (turn === undefined) return
      if (event.type === 'user/message') {
        const source = record(event.data.source)
        if (source.kind === 'skill-invocation' && typeof source.name === 'string' && source.name.trim() !== '') use(turn, { name: source.name.trim(), by: 'user' })
        return
      }
      if (event.type === 'tool/call' && event.data.name === 'skill' && typeof event.data.callId === 'string') {
        const name = skillArgument(event.data.arguments)
        if (name !== undefined) calls.set(event.data.callId, { turn, name })
        return
      }
      if (event.type === 'tool/result') {
        const message = record(event.data.message)
        const messageSource = record(message.source)
        const callId = typeof messageSource.callId === 'string' ? messageSource.callId : typeof message.toolCallId === 'string' ? message.toolCallId : undefined
        const call = callId === undefined ? undefined : calls.get(callId)
        if (call === undefined) return
        calls.delete(callId!)
        if (event.data.error === undefined && message.isError !== true) use(call.turn, { name: call.name, by: 'model' })
      }
    },
    reset(): void { turns.clear(); seenByTurn.clear(); calls.clear(); turn = undefined },
    result(): Array<{ turn: number; skills: TurnSkillUse[] }> {
      return [...turns].map(([number, skills]) => ({ turn: number, skills: skills.map(skill => ({ ...skill })) }))
    },
  }
}

export function turnSkillUses(events: Iterable<HostSessionEvent>): Array<{ turn: number; skills: TurnSkillUse[] }> {
  const projection = skillUseAccumulator()
  for (const event of events) projection.consume(event)
  return projection.result()
}

export class TurnSkillUseProjection {
  private readonly cursor = new SessionEventCursor()
  private readonly projection = skillUseAccumulator()

  snapshot(session: HostSession): Array<{ turn: number; skills: TurnSkillUse[] }> {
    this.cursor.consume(session, event => this.projection.consume(event), () => this.projection.reset())
    return this.projection.result()
  }
}

export function sessionTitle(events: readonly HostSessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'session/title' && typeof event.data.title === 'string' && event.data.title.trim() !== '') return event.data.title.trim().slice(0, 200)
  }
  return undefined
}

export class TrajectoryWindow {
  private turns: CapturedTurn[] = []
  private readonly seenTurns = new Set<number>()
  private readonly toolNames = new Set<string>()
  private readonly skillNames = new Set<string>()
  private maxTurn: number | undefined
  private totalUserCharacters = 0
  private totalToolCalls = 0
  private totalToolFailures = 0
  startedAt: string | undefined

  add(turn: CapturedTurn, now: Date): void {
    const id = turn.turn
    if (this.seenTurns.has(id)) return
    this.seenTurns.add(id)
    this.turns.push(turn)
    this.startedAt ??= now.toISOString()
    if (this.maxTurn === undefined || id > this.maxTurn) this.maxTurn = id
    this.totalUserCharacters += turn.userCharacters
    this.totalToolCalls += turn.toolCalls
    this.totalToolFailures += turn.toolFailures
    for (const name of turn.toolNames) this.toolNames.add(name)
    for (const skill of turn.skills) this.skillNames.add(skill)
  }

  get size(): number {
    return this.turns.length
  }

  get lastTurn(): number | undefined {
    return this.maxTurn
  }

  captured(): readonly CapturedTurn[] {
    return this.turns
  }

  score(): ReviewActivityScore {
    return scoreReviewActivity({
      totalUserTextLength: this.totalUserCharacters,
      turnCount: this.turns.length,
      toolCallCount: this.totalToolCalls,
      uniqueToolCount: this.toolNames.size,
    })
  }

  steps(): TrajectoryStep[] {
    let remaining = TRAJECTORY_MAX_STEPS
    let firstTurnIndex = this.turns.length
    let firstStepOffset = 0
    while (firstTurnIndex > 0 && remaining > 0) {
      firstTurnIndex -= 1
      const turnSteps = this.turns[firstTurnIndex]!.steps
      if (turnSteps.length <= remaining) {
        remaining -= turnSteps.length
        firstStepOffset = 0
      } else {
        firstStepOffset = turnSteps.length - remaining
        remaining = 0
      }
    }
    const selected: TrajectoryStep[] = []
    let index = 1
    for (let turnIndex = firstTurnIndex; turnIndex < this.turns.length; turnIndex += 1) {
      const turnSteps = this.turns[turnIndex]!.steps
      const start = turnIndex === firstTurnIndex ? firstStepOffset : 0
      for (let stepIndex = start; stepIndex < turnSteps.length; stepIndex += 1) {
        selected.push({ ...turnSteps[stepIndex]!, index })
        index += 1
      }
    }
    return selected
  }

  stats(): TrajectoryStats {
    return {
      turns: this.turns.length,
      userCharacters: this.totalUserCharacters,
      toolCalls: this.totalToolCalls,
      toolFailures: this.totalToolFailures,
      uniqueTools: this.toolNames.size,
      skills: [...this.skillNames],
    }
  }

  reset(): void {
    this.turns = []
    this.seenTurns.clear()
    this.toolNames.clear()
    this.skillNames.clear()
    this.maxTurn = undefined
    this.totalUserCharacters = 0
    this.totalToolCalls = 0
    this.totalToolFailures = 0
    this.startedAt = undefined
  }
}
