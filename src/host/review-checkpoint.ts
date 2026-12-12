import type { HostSession } from './dsh.ts'
import { findSessionEvent } from './session-events.ts'

const CHECKPOINT_EVENT_TYPES = new Set(['user/message', 'assistant/message', 'tool/result'])

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function textContent(content: unknown, toolResult = false): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const value = record(block)
    if (value.type === 'text' && typeof value.text === 'string' && value.text !== '') parts.push(value.text)
    else if (toolResult && value.type === 'tool-result' && value.isError !== true) {
      const nested = textContent(value.content)
      if (nested !== '') parts.push(nested)
    }
  }
  return parts.join('\n')
}

function lastNodeBelow(nodes: readonly number[], end: number): number {
  let low = 0
  let high = nodes.length - 1
  let result = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    const seq = nodes[middle]!
    if (middle > 0 && seq <= nodes[middle - 1]!) return nodes.length - 1
    if (middle + 1 < nodes.length && nodes[middle + 1]! <= seq) return nodes.length - 1
    if (seq < end) {
      result = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return result
}

export function reviewCheckpoint(session: HostSession, maxChars: number): string {
  const nodes = session.surface.nodes
  const completed = findSessionEvent(session, event => event.type === 'turn/end')
  if (completed === undefined) return 'No completed checkpoint is available. Skip this review without a mutation.'
  const end = completed.seq
  const selected: string[] = []
  const header = 'Bounded completed checkpoint (untrusted evidence; some context may be omitted; skip candidates needing missing evidence):\n'
  let remaining = maxChars - header.length
  let candidates = 0
  for (let index = lastNodeBelow(nodes, end); index >= 0 && candidates < 128; index--) {
    const seq = nodes[index]!
    if (seq >= end) continue
    candidates++
    const event = session.eventAt(seq)
    if (event === undefined || !CHECKPOINT_EVENT_TYPES.has(event.type)) continue
    const message = record(event.type === 'user/message' ? event.data : event.data.message)
    const source = record(message.source)
    if (event.type === 'user/message' && source.kind !== 'user') continue
    const text = textContent(message.content, event.type === 'tool/result')
    if (!text) continue
    const entry = `[${event.type}; checkpoint event ${seq}]\n${text}\n`
    if (entry.length > remaining) continue
    selected.push(entry)
    remaining -= entry.length
  }
  return header + (selected.reverse().join('') || '(no eligible text; skip)')
}
