import type { HostAgent, HostAgentContext, HostToolExecutionInput } from './dsh.ts'
import { memoryTool, memoryTools } from './memory-tools.ts'

type HostTools = NonNullable<HostAgentContext['tools']>
type Outcome = { isError: boolean; error?: { code?: string; info?: { code?: string } } }

export function usesRootToolRegistry(tools: HostTools | undefined): boolean {
  return typeof tools?.setRoot === 'function'
}

export function usesToolBatchExecution(tools: HostTools): boolean {
  return typeof tools.setExecutor === 'function' || usesRootToolRegistry(tools)
}

export function isPtcRootRegistry(tools: HostTools | undefined, agent?: HostAgent): boolean {
  return usesRootToolRegistry(tools) && tools?.get?.('run_code', agent) !== undefined
}

const ALL_MEMORY_TOOL_NAMES: readonly string[] = memoryTools().map(([name]) => name)

export function sessionUsesPtcTools(agent: HostAgent | undefined): boolean {
  const schemas = agent?.session?.requestHeader?.()?.tools
  if (!Array.isArray(schemas) || schemas.length === 0) return false
  let hasRunCode = false
  for (const tool of schemas) {
    if (tool?.name === 'mnemon_subagent_result') return false
    if (tool?.name === 'run_code') hasRunCode = true
  }
  return hasRunCode
}

export function agentPresetName(agent: HostAgent | undefined): string | undefined {
  const presets = agent?.ctx?.get?.('agentPresets') as { composedPreset?(ctx: unknown): string | undefined } | undefined
  const live = presets?.composedPreset?.(agent?.ctx)
  if (typeof live === 'string' && live.trim() !== '') return live.trim()
  const header = agent?.session?.header?.agentPreset
  return typeof header === 'string' && header.trim() !== '' ? header.trim() : undefined
}

export function usesPtcToolInvocation(tools: HostTools | undefined, agent?: HostAgent): boolean {
  return tools?.get?.('run_code', agent) !== undefined || sessionUsesPtcTools(agent)
}

export function ptcGuidance(tools: HostTools | undefined, agent: HostAgent, allowed: readonly string[]) {
  if (usesPtcToolInvocation(tools, agent)) return { tools: allowed, conditional: false }
  if (typeof tools?.setExecutor === 'function' && !usesRootToolRegistry(tools)) {
    return { tools: allowed, conditional: agentPresetName(agent) !== 'ptc' }
  }
}

export function ptcBindingVisible(tools: HostTools, agent: HostAgent | undefined, name: string): boolean | undefined {
  const lookup = tools.executable ?? tools.registered ?? tools.getRegistration
  return typeof lookup === 'function' ? lookup.call(tools, name, agent) !== undefined : undefined
}

export function ptcMemoryBindings(agent?: HostAgent): string[] | undefined {
  const tools = agent?.ctx?.tools
  if (agent === undefined || tools === undefined || !isPtcRootRegistry(tools, agent)) return undefined
  return ALL_MEMORY_TOOL_NAMES.filter(name => ptcBindingVisible(tools, agent, name) === true)
}

export function readOnlyPtcMemory(agent?: HostAgent): boolean {
  const bindings = ptcMemoryBindings(agent)
  return bindings !== undefined && !bindings.some(name => memoryTool(name)?.kind === 'write')
}

export async function executeHostTool(tools: HostTools, input: HostToolExecutionInput): Promise<Outcome> {
  if (tools.execute === undefined) throw new Error('The DSH tool execution service is unavailable')
  if (!usesToolBatchExecution(tools)) return tools.execute(input)
  const batchTools = tools as unknown as {
    execute(input: {
      calls: { type: 'tool-call'; id: string; name: string; arguments: string }[]
      agent?: HostToolExecutionInput['agent']
      signal: AbortSignal
    }): Promise<{ results?: { callId?: string; result?: Outcome }[] } | undefined>
  }
  const batch = await batchTools.execute({
    calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }],
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    signal: input.signal,
  })
  const results = batch?.results
  const result = results?.[0]
  if (!Array.isArray(results) || results.length !== 1 || result?.callId !== input.callId || typeof result.result?.isError !== 'boolean') {
    throw new Error('The DSH tool batch did not return the requested call outcome')
  }
  return result.result
}
