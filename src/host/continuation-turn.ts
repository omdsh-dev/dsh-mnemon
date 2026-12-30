import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostAgent, HostPreStepDecision, HostSubagentRun, HostUserMessage, ToolExecution } from './dsh.ts'
import { createPluginMessage } from './plugin-message.ts'
import { activationOwned, assertContextLive, contextIsActive, isReservedChild, reservedChildId, withReservedChild, type ActivationOwnership } from './agent-compat.ts'
import { ptcBindingVisible, usesPtcToolInvocation } from './tool-execution.ts'
import type { HostToolResultObservation } from './subagent-receipts.ts'

export const CONTINUATION_TEXT = 'Continue from the tool results above.'

const NO_USER_QUERY = /no user query found in messages/iu
const MALFORMED_RESULT = /^Tool call "mnemon_subagent_result": /u
const TRAILING_JSON_CHARACTER = /\bunexpected non-whitespace character after json\b/iu
const MISSING_PROPERTY_SEPARATOR = /\bexpected ',' or '\}' after property value\b/iu
const DIRECT_RUN_CODE_HINT = /\bonly `?run_code`? is callable directly\b|\btools you can call directly:\s*run_code\b|\bcall it (?:inside|through|via)\s+run_code\b|\bfrom inside a `?run_code`? program\b/iu
const MAX_PTC_DIRECT_CALL_HINTS = 2
export const RESULT_RETRY_TEXT = 'The model adapter rejected the mnemon_subagent_result arguments before executing the call. Submit only the result again, using the same requestId and the required result schema. Use complete valid JSON: after the last value in result, write one closing brace for result and one more for the outer arguments object (when result ends with an array, end with ]}}, never ]} or ]}}}). Do not repeat completed writes or other work. Do not return a plain-text answer.'
export const RESULT_RETRY_TRAILING_TEXT = 'The model adapter rejected the mnemon_subagent_result arguments because of an extra trailing character after valid JSON (such as an extra closing brace). Submit only the result again, using the same requestId and the required result schema. Do not add an extra closing brace: after the last value in result, write one closing brace for result and one more for the outer arguments object (when result ends with an array, end with ]}}, never ]}}}). Do not repeat completed writes or other work. Do not return a plain-text answer.'

function resultRetryText(failureMessage: string): string {
  const header = failureMessage.split(/\r?\n/u, 1)[0] ?? ''
  if (MISSING_PROPERTY_SEPARATOR.test(header)) {
    return 'The model adapter rejected the mnemon_subagent_result arguments before executing the call. Submit only the result again, using the same requestId and the required result schema. Use a comma between properties of the same JSON object. Close each nested object with } before continuing its parent, then close both result and the outer arguments object. Do not repeat completed writes or other work. Do not return a plain-text answer.'
  }
  return TRAILING_JSON_CHARACTER.test(header) ? RESULT_RETRY_TRAILING_TEXT : RESULT_RETRY_TEXT
}

export interface ContinuationTurnOptions {
  ptcTools?: readonly string[]
  resultToolName?: string
}

export interface ContinuationHost {
  agents?: { isOwnedBy?(id: string, parent: HostAgent): boolean; get?(id: string): HostAgent | undefined }
  subagents?: ActivationOwnership
  on(name: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): unknown
}

interface PreStepPayload {
  messages: HostUserMessage[]
  step: number
  signal: AbortSignal
}

interface RequestErrorPayload {
  turn: number
  step: number
  failure?: { message?: string; code?: string }
  signal: AbortSignal
}

interface RequestFinishPayload extends Omit<RequestErrorPayload, 'failure'> {
  reason: { kind: string; failure?: RequestErrorPayload['failure'] }
}

const startingChild = new AsyncLocalStorage<symbol>()

function hasUserText(message: HostUserMessage): boolean {
  return message.role === 'user' && message.content.some(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
}

function resultMentionsRunCode(result: HostToolResultObservation): boolean {
  const message = typeof result.error?.message === 'string' ? result.error.message : ''
  if (DIRECT_RUN_CODE_HINT.test(message)) return true
  return Array.isArray(result.content)
    && result.content.some(block => block?.type === 'text' && typeof block.text === 'string' && DIRECT_RUN_CODE_HINT.test(block.text))
}

function isPtcUnknownTool(agent: HostAgent, result: HostToolResultObservation, name: string): boolean {
  const error = result.error as (HostToolResultObservation['error'] & { code?: unknown }) | undefined
  const code = typeof error?.info?.code === 'string' ? error.info.code : typeof error?.code === 'string' ? error.code : undefined
  if (code !== 'UNKNOWN_TOOL') return false
  const tools = agent.ctx?.tools
  if (!usesPtcToolInvocation(tools, agent) && !resultMentionsRunCode(result)) return false
  return tools === undefined || ptcBindingVisible(tools, agent, name) !== false
}

function ptcDirectCallRetryText(names: readonly string[], resultToolName: string): string {
  const calls = names.map(name => name === resultToolName
    ? `await tools.${name}({ requestId, result })`
    : `await tools.${name}(...)`).join(', ')
  const completion = names.includes(resultToolName)
    ? ' Submit only the result using the same requestId and required result schema; do not repeat completed writes or other work.'
    : ` Finish by calling await tools.${resultToolName}({ requestId, result }) inside run_code.`
  return `Direct calls to ${names.join(', ')} are rejected in PTC mode because only run_code can be called directly. Invoke each allowed Mnemon tool inside run_code instead (for example: ${calls}).${completion} Do not call Mnemon tools directly at the top level and do not finish with a plain-text answer.`
}

function continueAfterRefusal(agent: HostAgent, options?: ContinuationTurnOptions): Array<() => unknown> {
  if (typeof agent.ctx?.on !== 'function' || !contextIsActive(agent.ctx)) return []
  let refused = false
  let retriedResult = false
  let ptcHints = 0
  const retried = new Set<string>()
  const allowedPtc = new Set(options?.ptcTools ?? [])
  const resultToolName = options?.resultToolName ?? 'mnemon_subagent_result'
  const pendingPtcTools = new Set<string>()
  const turn = () => createPluginMessage(CONTINUATION_TEXT, 'instructions')
  const retryRequest = async (payload: RequestErrorPayload, next: () => Promise<unknown>) => {
    const step = `${payload.turn}:${payload.step}`
    const session = agent.session
    if (payload.signal.aborted || typeof session.append !== 'function') return next()
    const failureMessage = payload.failure?.message ?? ''
    if ((payload.failure?.code === 'MALFORMED_RESPONSE' || payload.failure?.code === 'INVALID_TOOL_ARGUMENTS') && MALFORMED_RESULT.test(failureMessage)) {
      if (retriedResult) return next()
      retriedResult = true
      const ptc = allowedPtc.has(resultToolName) ? ` Call await tools.${resultToolName}({ requestId, result }) inside run_code.` : ''
      session.append('user/message', createPluginMessage(resultRetryText(failureMessage) + ptc, 'instructions'), { surfaceOp: 'append' })
      return { kind: 'retry' }
    }
    if (payload.step < 2 || retried.has(step)
      || !NO_USER_QUERY.test(failureMessage)) return next()
    retried.add(step)
    refused = true
    session.append('user/message', turn(), { surfaceOp: 'append' })
    return { kind: 'retry' }
  }
  const stops: Array<() => unknown> = [
    agent.ctx.on('agent/request-error', retryRequest as never, { prepend: true }),
    agent.ctx.on('agent/request-finish', (({ turn, step, signal, reason }: RequestFinishPayload, next: () => Promise<unknown>) => {
      if (reason.kind !== 'error' || !reason.failure) return next()
      return retryRequest({ turn, step, signal, failure: reason.failure }, next)
    }) as never, { prepend: true }),
    agent.ctx.on('agent/pre-step', (async (payload: PreStepPayload, next: () => Promise<HostPreStepDecision>) => {
      const decision = await next()
      if (payload.step === 1 || payload.signal.aborted || decision.kind !== 'enter') return decision
      const extra: HostUserMessage[] = []
      if (pendingPtcTools.size > 0 && ptcHints < MAX_PTC_DIRECT_CALL_HINTS) {
        const names = [...pendingPtcTools]
        pendingPtcTools.clear()
        ptcHints += 1
        extra.push(createPluginMessage(ptcDirectCallRetryText(names, resultToolName), 'instructions'))
      }
      const needsContinuation = refused
        && !(payload.messages.length > 0 && decision.messages.length === 0)
        && !decision.messages.some(hasUserText)
        && extra.length === 0
      if (needsContinuation) extra.push(turn())
      return extra.length === 0 ? decision : { ...decision, messages: [...decision.messages, ...extra] }
    }) as never, { prepend: true }),
  ]
  if (allowedPtc.size > 0) {
    stops.push(agent.ctx.on('tools/result', ((execution: ToolExecution, result: HostToolResultObservation) => {
      if (execution.agent !== agent || execution.parent !== undefined || result.isError !== true) return
      if (typeof execution.name !== 'string' || !allowedPtc.has(execution.name) || ptcHints >= MAX_PTC_DIRECT_CALL_HINTS) return
      if (!isPtcUnknownTool(agent, result, execution.name)) return
      pendingPtcTools.add(execution.name)
    }) as never))
  }
  return stops
}

export function attachContinuationTurns(agent: HostAgent, options?: ContinuationTurnOptions): () => void {
  const stops = continueAfterRefusal(agent, options)
  return () => { for (const stop of stops.splice(0)) stop() }
}

export async function startWithContinuationTurns(
  host: ContinuationHost,
  parent: HostAgent,
  start: () => Promise<HostSubagentRun>,
  options?: ContinuationTurnOptions,
): Promise<HostSubagentRun> {
  assertContextLive(parent.ctx)
  const reserved = activationOwned(host.subagents)
  const pending = Symbol('Mnemon delegated start')
  const stops: Array<() => unknown> = []
  let expectedChildId: string | undefined
  const listener = host.on('agent/created', (({ agent }: { agent: HostAgent }) => {
    if (startingChild.getStore() !== pending) return
    if (!contextIsActive(parent.ctx) || !contextIsActive(agent.ctx)) return
    if (reserved && (agent.id !== expectedChildId || !isReservedChild(host.agents, parent, agent))) return
    if (typeof host.agents?.isOwnedBy === 'function' && !host.agents.isOwnedBy(agent.id, parent)) return
    for (const stop of continueAfterRefusal(agent, options)) if (typeof stop === 'function') stops.push(stop)
  }) as never, { prepend: true })
  const release = async () => { for (const stop of stops.splice(0)) await stop() }
  let run: HostSubagentRun
  try {
    run = await startingChild.run(pending, () => reserved ? withReservedChild(parent, () => {
      expectedChildId = reservedChildId(parent)
      return start()
    }) : start())
  } catch (error) {
    await release()
    throw error
  } finally {
    if (typeof listener === 'function') await listener()
  }
  const active = run
  return { id: active.id, ...(active.localAgent === undefined ? {} : { localAgent: active.localAgent }), result: active.result, async dispose() {
    try { await active.dispose() } finally { await release() }
  } }
}
