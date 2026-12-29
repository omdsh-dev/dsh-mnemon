import type { HostAgent, ToolExecution } from './dsh.ts'
import { optionalObject, type HostToolResultObservation } from './subagent-receipts.ts'
import { agentPresetName, isPtcRootRegistry, ptcBindingVisible } from './tool-execution.ts'

const DISCOVER = 'ops_discover_tool'

export function hasPtcDiscovery(parent: HostAgent): boolean {
  const tools = parent.ctx?.tools
  if (tools === undefined) return false
  if (isPtcRootRegistry(tools, parent)) return ptcBindingVisible(tools, parent, DISCOVER) === true
  return typeof tools.setExecutor === 'function' && agentPresetName(parent) === 'ops-ptc' && tools.get?.(DISCOVER, parent) !== undefined
}

export function createPtcWriteDiscovery(parent: HostAgent, writeTool: string, canUse: (name: string) => boolean) {
  const selections = new Map<string, string>()
  const queryOf = (exec: ToolExecution) => {
    if (exec.name !== DISCOVER || exec.parent === undefined) return
    const query = optionalObject(exec.arguments)?.query
    return typeof query === 'string' ? query.trim() : undefined
  }
  const isSearch = (query: string) => query.split(/\s+/u).every(canUse)
  return {
    instructions: `Before writing, check that this child has both ${writeTool} and mnemon_subagent_result. Use existing bindings first. For missing bindings, call tools.ops_discover_tool inside run_code with one or more allowed tool names separated by spaces. Select only matches with an allowed executor using query "id:<id>" in this or a later step. Use selected tools from the next step. If mnemon_memory_bodies is outside the allowed list, skip that lookup and rely only on an explicit Memory Space ID. If the target or required tools remain unavailable, report the limitation without writing.`,
    allows(exec: ToolExecution) {
      const query = queryOf(exec)
      if (!query || !hasPtcDiscovery(parent)) return false
      const executor = selections.get(query)
      return executor === undefined ? isSearch(query) : canUse(executor)
    },
    observe(exec: ToolExecution, result: HostToolResultObservation) {
      const query = queryOf(exec)
      if (!query || result.isError || !isSearch(query)) return
      const outcome = optionalObject(result.value)
      const data = optionalObject(outcome?.data)
      if (outcome?.status !== 'completed' || data?.status !== 'completed' || !Array.isArray(data.matches)) return
      for (const match of data.matches) {
        const item = optionalObject(match)
        if (typeof item?.id !== 'string' || !item.id || typeof item.executor !== 'string') continue
        const key = 'id:' + item.id
        if (canUse(item.executor)) selections.set(key, item.executor)
        else selections.delete(key)
      }
    },
  }
}
