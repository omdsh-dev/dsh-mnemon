import type { HostSubagentResult, HostSubagentRun } from './dsh.ts'
import { findSessionEvent } from './session-events.ts'
import { assertDshOutputValue } from './subagent-output-schema.ts'
import { optionalObject } from './subagent-receipts.ts'

const SINGLE_JSON_FENCE = /^(`{3,})[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1$/iu
const OPEN_FENCE = /^(`{3,})[ \t]*([^\s`]*)(?:[ \t]+[^`]*)?$/u
const CLOSE_FENCE = /^`{3,}$/u

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  if (text === '' || !text.startsWith('{') || !text.endsWith('}')) return undefined
  try {
    return optionalObject(JSON.parse(text))
  } catch {
    return undefined
  }
}

export function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const direct = tryParseJsonObject(trimmed)
  if (direct !== undefined) return direct
  const fenced = SINGLE_JSON_FENCE.exec(trimmed)
  return fenced === null ? undefined : tryParseJsonObject(fenced[2]!.trim())
}

export function normalizeResultToolArguments(args: unknown): unknown {
  const request = optionalObject(args)
  if (request === undefined || typeof request.result !== 'string') return args
  const parsed = parseJsonObject(request.result)
  return parsed === undefined ? args : { ...request, result: parsed }
}

function matchesOutputSchema(outputSchema: Record<string, unknown>, candidate: Record<string, unknown>): boolean {
  try {
    assertDshOutputValue(outputSchema, candidate)
    return true
  } catch {
    return false
  }
}

function extractFencedBlocks(text: string): { json: string[]; plain: string[]; prose: string } {
  const json: string[] = []
  const plain: string[] = []
  const prose: string[] = []
  const lines = text.split(/\r?\n/u)
  let active: { kind: 'json' | 'plain' | 'other'; ticks: number; lines: string[] } | undefined
  for (const line of lines) {
    const trimmed = line.trim()
    if (active === undefined) {
      const open = OPEN_FENCE.exec(trimmed)
      if (open === null) {
        prose.push(line)
        continue
      }
      const language = open[2]!.toLowerCase()
      const kind = language === 'json' ? 'json' : language === '' ? 'plain' : 'other'
      active = { kind, ticks: open[1]!.length, lines: [] }
      continue
    }
    if (CLOSE_FENCE.test(trimmed) && trimmed.length >= active.ticks) {
      if (active.kind === 'json') json.push(active.lines.join('\n'))
      else if (active.kind === 'plain') plain.push(active.lines.join('\n'))
      active = undefined
      continue
    }
    active.lines.push(line)
  }
  return { json, plain, prose: prose.join('\n') }
}

function extractTopLevelBracedSpans(text: string): Array<[number, number]> {
  const openStack: number[] = []
  const maximal: Array<[number, number]> = []
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"' || ch === '\n' || ch === '\r') {
        inString = false
      }
      continue
    }
    if (ch === '"' && openStack.length > 0) {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') {
      openStack.push(index)
      continue
    }
    if ((ch === '}' || ch === ']') && openStack.length > 0) {
      const start = openStack.pop()!
      while (maximal.length > 0 && maximal[maximal.length - 1]![0] >= start) maximal.pop()
      if (text[start] === '{' && ch === '}') maximal.push([start, index])
    }
  }
  return maximal
}

function recoverJsonObjectFromText(text: string, outputSchema: Record<string, unknown>, requestId: string): Record<string, unknown> | undefined {
  // A child may print the result tool's arguments as its final text. Accept that envelope only for this run's requestId.
  const accept = (candidate: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (candidate === undefined) return undefined
    if (matchesOutputSchema(outputSchema, candidate)) return candidate
    if (candidate.requestId !== requestId || Object.keys(candidate).length !== 2) return undefined
    const inner = optionalObject(candidate.result)
    return inner !== undefined && matchesOutputSchema(outputSchema, inner) ? inner : undefined
  }
  const { json, plain, prose } = extractFencedBlocks(text)
  for (const group of [json, plain]) {
    for (let index = group.length - 1; index >= 0; index -= 1) {
      const accepted = accept(tryParseJsonObject(group[index]!.trim()))
      if (accepted !== undefined) return accepted
    }
  }
  const spans = extractTopLevelBracedSpans(prose)
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const [start, end] = spans[index]!
    const accepted = accept(tryParseJsonObject(prose.slice(start, end + 1)))
    if (accepted !== undefined) return accepted
  }
  return undefined
}

function joinTextBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    const entry = optionalObject(block)
    if (entry?.type === 'text' && typeof entry.text === 'string') {
      parts.push(entry.text)
    }
  }
  return parts.join('').trim()
}

export function recoverProseJson(
  activeRun: HostSubagentRun | undefined,
  result: HostSubagentResult,
  outputSchema: Record<string, unknown>,
  requestId: string,
): Record<string, unknown> | undefined {
  const session = activeRun?.localAgent?.session
  const last = session && findSessionEvent(session, event => event.type === 'assistant/message', session.inheritedEventCount ?? 0)?.event
  if (last?.data.interrupted === true) return undefined
  const text = joinTextBlocks(result.output) || joinTextBlocks(optionalObject(last?.data.message)?.content)
  return text === '' ? undefined : recoverJsonObjectFromText(text, outputSchema, requestId)
}
