import type { HostSubagentResult, HostSubagentRun } from "./dsh.ts"
import { reverseSessionEvents } from './session-events.ts'
import { mutationResultCommitted } from './receipts.ts'
import type { IdleReviewFailure, MemoryToolName } from './protocol.ts'
import { WRITE_ACTIONS } from './subagent-prompts.ts'

export function isTool(name: string | undefined, ...tools: readonly MemoryToolName[]): boolean {
  return tools.some(tool => tool === name)
}

const WRITE_ACTION_SET = new Set<string>(WRITE_ACTIONS)

const WRITE_TOOL_FALLBACK_ACTION: Readonly<Record<string, string>> = {
  mnemon_remember: 'stored',
  mnemon_link: 'linked',
  mnemon_forget: 'forgotten',
  mnemon_memory_body_create: 'created',
  mnemon_memory_body_update: 'updated',
  mnemon_memory_body_merge: 'merged',
} satisfies Partial<Record<MemoryToolName, string>>

export interface CapturedSubagentResult {
  agentId: string
  value: unknown
}

export interface CapturedToolReceipt extends CapturedSubagentResult {
  name: string
  arguments: unknown
}

export interface HostToolResultObservation {
  isError?: boolean
  value?: unknown
  error?: {
    message?: unknown
    info?: { code?: unknown; reason?: unknown }
  }
  content?: ReadonlyArray<{ type?: unknown; text?: unknown }>
}

export interface CapturedToolFailure {
  name: string
  detail: string
}

export function reviewReceipt(receipt: CapturedToolReceipt): IdleReviewFailure['receipts'][number] | undefined {
  if (!mutationResultCommitted(receipt.value)) return undefined
  const value = object(receipt.value)
  const args = optionalObject(receipt.arguments)
  const document = optionalObject(value.document)
  return {
    tool: receipt.name,
    action: typeof value.action === 'string' ? value.action : 'committed',
    ...(typeof document?.id === 'string' ? { documentId: document.id } : {}),
    ...(typeof args?.target === 'string' ? { target: args.target } : {}),
    ...(typeof value.revision === 'string' ? { revision: value.revision } : {}),
  }
}

export interface ToolReceiptRecovery {
  terminalTools: readonly string[]
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('memory subagent returned an invalid structured result')
  return value as Record<string, unknown>
}

export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

export function safeFailureDetail(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[private key]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, '[redacted]')
    .replace(/\b((?:authorization|password|passwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token)["']?\s*[=:]\s*)(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')/giu, '$1[redacted]')
    .replace(/\b(Authorization:\s*(?:Bearer|Basic|Token|ApiKey)\s+)\S+/giu, '$1[redacted]')
    .replace(/\b(Authorization:\s*)(?!(?:Bearer|Basic|Token|ApiKey)\s)\S+/giu, '$1[redacted]')
    .replace(/\b(Bearer\s+)\S+/giu, '$1[redacted]')
    .replace(/\b((?:password|passwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token)\s*[=:]\s*)[^\s&"',;]+/giu, '$1[redacted]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 500)
}

function toolContentText(content: HostToolResultObservation['content']): string {
  if (!Array.isArray(content)) return ''
  const diagnostic = content.find(block => block?.type === 'text'
    && typeof block.text === 'string' && block.text.trimStart().startsWith('Error:'))
  return typeof diagnostic?.text === 'string' ? diagnostic.text.trimStart().slice('Error:'.length).trim() : ''
}

export function toolFailureDetail(result: HostToolResultObservation): string {
  const error = optionalObject(result.error)
  const info = optionalObject(error?.info)
  const code = typeof info?.code === 'string' ? info.code.trim() : ''
  const message = typeof error?.message === 'string' && error.message.trim() !== ''
    ? error.message.trim()
    : typeof info?.reason === 'string' && info.reason.trim() !== ''
      ? info.reason.trim()
      : toolContentText(result.content)
  const combined = code === ''
    ? message
    : message === ''
      ? code
      : message === code || message.startsWith(`${code}:`)
        ? message
        : `${code}: ${message}`
  return safeFailureDetail(combined)
}

export function missingSubagentResultMessage(failure: CapturedToolFailure | undefined): string {
  const base = 'memory subagent completed without recording its result'
  if (failure === undefined) return base
  const name = safeFailureDetail(failure.name)
  return failure.detail === ''
    ? `${base} (last tool error in ${name})`
    : `${base} (last tool error in ${name}: ${failure.detail})`
}

function stripReceivedArguments(value: string): string {
  const index = value.search(/\r?\n\r?\nReceived arguments:\r?\n/u)
  return index < 0 ? value : value.slice(0, index)
}

const GENERIC_SUBAGENT_ERROR_DIAGNOSTIC = /^Subagent failure \(code: [^)]+\)$/u

export function subagentFailureDetail(run: HostSubagentRun | undefined, result: HostSubagentResult): string | undefined {
  const diagnostic = typeof result.diagnostic === 'string'
    ? safeFailureDetail(stripReceivedArguments(result.diagnostic))
    : ''
  if (diagnostic !== '' && !GENERIC_SUBAGENT_ERROR_DIAGNOSTIC.test(diagnostic)) return diagnostic
  const events = run?.localAgent === undefined ? [] : reverseSessionEvents(run.localAgent.session)
  for (const { event } of events) {
    if (event?.type !== 'turn/end') continue
    const reason = event.data.reason
    if (typeof reason !== 'object' || reason === null || Array.isArray(reason)) continue
    const error = (reason as Record<string, unknown>).error
    if (typeof error !== 'object' || error === null || Array.isArray(error)) continue
    const code = typeof (error as Record<string, unknown>).code === 'string' ? String((error as Record<string, unknown>).code) : ''
    const message = typeof (error as Record<string, unknown>).message === 'string' ? stripReceivedArguments(String((error as Record<string, unknown>).message)) : ''
    if (diagnostic !== '' && message.trim() === '') return diagnostic
    const detail = safeFailureDetail([code, message].filter(Boolean).join(': '))
    if (detail !== '') return detail
  }
  return diagnostic !== '' ? diagnostic : undefined
}

export function optionalObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function addString(target: Set<string>, value: unknown): void {
  if (typeof value === 'string' && value.trim() !== '') target.add(value)
}

function addStrings(target: Set<string>, value: unknown): void {
  if (Array.isArray(value)) for (const entry of value) addString(target, entry)
}

function receiptMemorySpaceIds(receipt: CapturedToolReceipt): string[] {
  const ids = new Set<string>()
  const args = optionalObject(receipt.arguments)
  const value = optionalObject(receipt.value)
  for (const record of [args, value]) {
    addString(ids, record?.memoryBodyId)
    addString(ids, record?.targetMemoryBodyId)
    addStrings(ids, record?.memoryBodyIds)
    addStrings(ids, record?.sourceMemoryBodyIds)
  }
  if (isTool(receipt.name, 'mnemon_memory_body_create', 'mnemon_memory_body_update')) addString(ids, value?.id)
  return [...ids]
}

function recoverWriteResult(receipts: readonly CapturedToolReceipt[]): Record<string, unknown> | undefined {
  const receipt = receipts.at(-1)
  if (receipt === undefined) return undefined
  const value = optionalObject(receipt.value)
  const completion = optionalObject(value?.memoryReceipt)?.completion
  const candidateAction = typeof value?.action === 'string' && WRITE_ACTION_SET.has(value.action) ? value.action : undefined
  const action = typeof completion === 'string' && completion !== 'committed'
    ? WRITE_ACTION_SET.has(completion) ? completion : 'unknown'
    : candidateAction ?? WRITE_TOOL_FALLBACK_ACTION[receipt.name]
  if (action === undefined) return undefined
  const memoryBodyIds = new Set<string>()
  const documentIds = new Set<string>()
  for (const entry of receipts) {
    for (const id of receiptMemorySpaceIds(entry)) memoryBodyIds.add(id)
    addStrings(documentIds, optionalObject(entry.value)?.documentIds)
  }
  const summary = typeof value?.summary === 'string'
    ? value.summary
    : typeof value?.message === 'string' ? value.message : ''
  return {
    summary,
    action,
    memoryBodyIds: [...memoryBodyIds],
    ...(documentIds.size === 0 ? {} : { documentIds: [...documentIds] }),
  }
}

export function recoverStructuredResult(recovery: ToolReceiptRecovery | undefined, receipts: readonly CapturedToolReceipt[]): Record<string, unknown> | undefined {
  if (recovery === undefined) return undefined
  const terminalTools = new Set(recovery.terminalTools)
  const matching = receipts.filter(receipt => terminalTools.has(receipt.name))
  return recoverWriteResult(matching)
}
