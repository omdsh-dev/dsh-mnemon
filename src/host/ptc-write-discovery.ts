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

export function createPtcWriteDiscovery(allowed: readonly string[]) {
  const names = allowed.filter(name => ['mnemon_memory_bodies', 'mnemon_recall', 'mnemon_remember', 'mnemon_subagent_result'].includes(name))
  const search = names.join(' ')
  let program: symbol | undefined
  const selections = new Set<string>()
  const caller = (exec: ToolExecution) => typeof exec.parent === 'object' ? exec.parent.token : exec.parent
  return {
    instructions: `Before writing, check that this child has both mnemon_remember and mnemon_subagent_result. If an allowed binding is missing and tools.ops_discover_tool is available, run this snippet alone in run_code. Use the selected tools starting on the next step.
\`\`\`js
const query = "${search}"
const found = await tools.ops_discover_tool({query, limit:16})
for (const {id, executor} of found.data?.matches ?? []) {
  if (query.split(" ").includes(executor) && typeof tools[executor] !== "function") await tools.ops_discover_tool({query:"id:"+id})
}
\`\`\`
If mnemon_memory_bodies is outside the allowed list, skip that lookup and use only the explicit Memory Space ID. If the target or required tools remain unavailable, report the limitation without writing.`,
    allows(exec: ToolExecution) {
      if (exec.name !== DISCOVER || exec.parent === undefined) return false
      const query = optionalObject(exec.arguments)?.query
      return query === search || (caller(exec) === program && typeof query === 'string' && selections.has(query))
    },
    observe(exec: ToolExecution, result: HostToolResultObservation) {
      if (exec.name !== DISCOVER || exec.parent === undefined || optionalObject(exec.arguments)?.query !== search) return
      selections.clear()
      if (result.isError) return
      const outcome = optionalObject(result.value)
      const data = optionalObject(outcome?.data)
      if (outcome?.status !== 'completed' || data?.status !== 'completed' || !Array.isArray(data.matches)) return
      program = caller(exec)
      for (const match of data.matches) {
        const item = optionalObject(match)
        if (typeof item?.id === 'string' && typeof item.executor === 'string' && names.includes(item.executor)) selections.add('id:' + item.id)
      }
    },
  }
}
