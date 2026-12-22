import type { HostSubagentResult, HostSubagentRun } from './dsh.ts'
import { reverseSessionEvents } from './session-events.ts'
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

function extractFencedBlocks(text: string): { json: string[]; plain: string[] } {
  const json: string[] = []
  const plain: string[] = []
  const lines = text.split(/\r?\n/u)
  let active: { kind: 'json' | 'plain' | 'other'; ticks: number; lines: string[] } | undefined
  for (const line of lines) {
    const trimmed = line.trim()
    if (active === undefined) {
      const open = OPEN_FENCE.exec(trimmed)
      if (open === null) continue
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
  return { json, plain }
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
    if (ch === '{') {
      openStack.push(index)
      continue
    }
    if (ch === '}' && openStack.length > 0) {
      const start = openStack.pop()!
      while (maximal.length > 0 && maximal[maximal.length - 1]![0] >= start) maximal.pop()
      maximal.push([start, index])
    }
  }
  return maximal
}

function recoverJsonObjectFromText(text: string, outputSchema: Record<string, unknown>): Record<string, unknown> | undefined {
  const { json, plain } = extractFencedBlocks(text)
  for (const group of [json, plain]) {
    for (let index = group.length - 1; index >= 0; index -= 1) {
      const candidate = tryParseJsonObject(group[index]!.trim())
      if (candidate !== undefined && matchesOutputSchema(outputSchema, candidate)) return candidate
    }
  }
  const spans = extractTopLevelBracedSpans(text)
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const [start, end] = spans[index]!
    const candidate = tryParseJsonObject(text.slice(start, end + 1))
    if (candidate !== undefined && matchesOutputSchema(outputSchema, candidate)) return candidate
  }
  return undefined
}

function joinTextBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    const entry = optionalObject(block)
    if (entry?.type === 'text' && typeof entry.text === 'string' && entry.text.trim() !== '') {
      parts.push(entry.text)
    }
  }
  return parts.join('\n')
}

export function recoverProseJson(
  activeRun: HostSubagentRun | undefined,
  result: HostSubagentResult,
  outputSchema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const checked = new Set<string>()
  const tryText = (text: string): Record<string, unknown> | undefined => {
    const trimmed = text.trim()
    if (trimmed === '' || checked.has(trimmed)) return undefined
    checked.add(trimmed)
    return recoverJsonObjectFromText(trimmed, outputSchema)
  }
  const fromOutput = tryText(joinTextBlocks(result.output))
  if (fromOutput !== undefined) return fromOutput
  const session = activeRun?.localAgent?.session
  if (session === undefined) return undefined
  const inherited = typeof session.inheritedEventCount === 'number' && session.inheritedEventCount > 0
    ? session.inheritedEventCount
    : 0
  for (const { event } of reverseSessionEvents(session, inherited)) {
    if (event.type !== 'assistant/message' || event.data.interrupted === true) continue
    const message = optionalObject(event.data.message)
    const recovered = tryText(joinTextBlocks(message?.content))
    if (recovered !== undefined) return recovered
  }
  return undefined
}
