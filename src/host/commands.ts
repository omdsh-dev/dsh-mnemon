import type { CommandDefinition, CommandInvocation, CommandResult, CommandService } from "./dsh.ts"
import type { Insight, MemorySpacesStatus } from 'dsh-mnemon-source-memory-spaces/contracts'
import { agentScope, type MnemonAgentRuntimeSource } from './runtime.ts'
import { mutationResultCommitted } from './receipts.ts'
import { assertAgentMemoryIncluded } from './workspace-exclusion.ts'
import type { MnemonSubagentCoordinator } from './subagent.ts'
import { isChinese } from './language.ts'

interface CommandCopy {
  unembedded: string
  unembeddedNoService: string
  usage: string
  statusExtra: string
  unavailable: (error: string) => string
  nativeMissing: string
  dshActive: (stores: string) => string
  cli: (path: string) => string
  dataDir: (dir: string) => string
  stats: (total: number, edges: number, deleted: number) => string
  mode: (writeEnabled: boolean, limit: number) => string
  recallNeedsQuery: string
  recallBudget: (argument: string) => string
  recallNotRun: (argument: string) => string
  recallNone: (argument: string) => string
  recallFound: (count: number, body: string) => string
  relatedNeedsId: string
  relatedBudget: (id: string) => string
  relatedNotRun: (id: string) => string
  relatedNone: (id: string) => string
  relatedFound: (count: number, body: string) => string
  readOnlyWrite: string
  rememberNeedsContent: string
  remembered: (action: string, spaces: string, summary: string, vectorless: string) => string
  readOnlyForget: string
  forgetNeedsId: string
  forgetUnconfirmed: (id: string, action: string, summary: string) => string
  forgotten: (id: string) => string
  unknown: (verb: string) => string
  description: string
  hint: string
}

const EN: CommandCopy = {
  unembedded: 'No vector generated: embedding failed, so this memory does not participate in semantic matching for now. Once the embedding service is available, you can complete it in Mnemon Native embedding settings under "Test status".',
  unembeddedNoService: 'No vector generated for this memory yet: no embedding service is available, so it does not participate in semantic matching for now; keyword retrieval is unaffected. After connecting an embedding service, you can complete it in Mnemon Native embedding settings under "Test status".',
  usage: 'Usage: /mnemon [status|recall <query>|related <ID>|remember <content>|forget <ID>]',
  statusExtra: 'status does not accept extra arguments.',
  unavailable: error => `Mnemon unavailable: ${error}`,
  nativeMissing: 'Mnemon Native: CLI not installed (optional; other Providers are unaffected)',
  dshActive: stores => `DSH active: ${stores}`,
  cli: path => `CLI: ${path}`,
  dataDir: dir => `Data directory: ${dir}`,
  stats: (total, edges, deleted) => `Effective memories: ${total} · Connections: ${edges} · Deleted: ${deleted}`,
  mode: (writeEnabled, limit) => `Mode: ${writeEnabled ? 'read-write' : 'read-only'} · Default recall: ${limit}`,
  recallNeedsQuery: 'recall needs an explicit query.',
  recallBudget: argument => `This turn's recall budget is exhausted; "${argument}" was not queried.`,
  recallNotRun: argument => `"${argument}" was not queried.`,
  recallNone: argument => `No memories related to "${argument}" were found.`,
  recallFound: (count, body) => `Recalled ${count}:\n\n${body}`,
  relatedNeedsId: 'related needs the full ID returned by recall.',
  relatedBudget: id => `This turn's related-query budget is exhausted; ID ${id} was not queried.`,
  relatedNotRun: id => `ID ${id} was not queried: related queries only start from memories returned by recall in the same turn. Recall in the conversation first, then query related.`,
  relatedNone: id => `No related memories within two hops of ID ${id}.`,
  relatedFound: (count, body) => `Related memories ${count}:\n\n${body}`,
  readOnlyWrite: 'Mnemon is read-only right now; memories cannot be written.',
  rememberNeedsContent: 'remember needs a self-contained memory.',
  remembered: (action, spaces, summary, vectorless) => `Mnemon memory agent processed: ${action}${spaces}${summary}${vectorless}`,
  readOnlyForget: 'Mnemon is read-only right now; memories cannot be deleted.',
  forgetNeedsId: 'forget needs the exact ID of one memory.',
  forgetUnconfirmed: (id, action, summary) => `Mnemon did not confirm the deletion of memory ${id} (${action})${summary}`,
  forgotten: id => `Soft-deleted Mnemon memory: ${id}`,
  unknown: verb => `Unknown Mnemon subcommand: ${verb}`,
  description: 'View, recall, or manage Mnemon external memories',
  hint: '[status|recall <query>|related <ID>|remember <content>|forget <ID>]',
}

const ZH: CommandCopy = {
  unembedded: '未生成向量：嵌入没有成功，这条记忆暂时不参与语义匹配。嵌入服务可用后，可在 Mnemon Native 嵌入设置的「测试状态」中补齐。',
  unembeddedNoService: '这条记忆暂未生成向量：当前没有可用的嵌入服务，它暂不参与语义匹配，关键词检索不受影响。连接嵌入服务后，可在 Mnemon Native 嵌入设置的「测试状态」中补齐。',
  usage: '用法：/mnemon [status|recall <查询>|related <ID>|remember <内容>|forget <ID>]',
  statusExtra: 'status 不接受额外参数。',
  unavailable: error => `Mnemon 不可用：${error}`,
  nativeMissing: 'Mnemon Native: 未安装 CLI（可选，其他 Provider 不受影响）',
  dshActive: stores => `DSH 已激活: ${stores}`,
  cli: path => `CLI: ${path}`,
  dataDir: dir => `数据目录: ${dir}`,
  stats: (total, edges, deleted) => `有效记忆: ${total} · 连接: ${edges} · 已删除: ${deleted}`,
  mode: (writeEnabled, limit) => `模式: ${writeEnabled ? '读写' : '只读'} · 默认召回: ${limit}`,
  recallNeedsQuery: 'recall 需要一个明确查询。',
  recallBudget: argument => `本回合的召回次数已用完，“${argument}”没有查询。`,
  recallNotRun: argument => `“${argument}”没有查询。`,
  recallNone: argument => `没有找到与“${argument}”相关的记忆。`,
  recallFound: (count, body) => `召回 ${count} 条：\n\n${body}`,
  relatedNeedsId: 'related 需要 recall 返回的完整 ID。',
  relatedBudget: id => `本回合的关联查询次数已用完，ID ${id} 没有查询。`,
  relatedNotRun: id => `ID ${id} 没有查询：关联查询只从同一回合召回返回的记忆出发，请在对话中召回后再查关联。`,
  relatedNone: id => `ID ${id} 的两跳内没有关联记忆。`,
  relatedFound: (count, body) => `关联记忆 ${count} 条：\n\n${body}`,
  readOnlyWrite: 'Mnemon 当前为只读模式，不能写入记忆。',
  rememberNeedsContent: 'remember 需要一条自包含的记忆内容。',
  remembered: (action, spaces, summary, vectorless) => `Mnemon 记忆 Agent 已处理：${action}${spaces}${summary}${vectorless}`,
  readOnlyForget: 'Mnemon 当前为只读模式，不能删除记忆。',
  forgetNeedsId: 'forget 需要一条记忆的精确 ID。',
  forgetUnconfirmed: (id, action, summary) => `Mnemon 未确认删除记忆：${id}（${action}）${summary}`,
  forgotten: id => `已软删除 Mnemon 记忆：${id}`,
  unknown: verb => `未知 Mnemon 子命令：${verb}`,
  description: '查看、召回或管理 Mnemon 外置记忆',
  hint: '[status|recall <查询>|related <ID>|remember <内容>|forget <ID>]',
}

function error(text: string, copy: CommandCopy): CommandResult {
  return { kind: 'error', text: `${text}\n${copy.usage}` }
}

function clip(value: string, max = 600): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function insightLine(insight: Insight, index: number): string {
  const meta = [
    insight.memoryBodyId === undefined ? undefined : `space=${insight.memoryBodyId}`,
    insight.category,
    insight.score === undefined ? undefined : `score=${insight.score.toFixed(3)}`,
    insight.depth === undefined ? undefined : `depth=${insight.depth}`,
  ].filter((value): value is string => value !== undefined).join(' · ')
  return `${index + 1}. ${clip(insight.content)}\n   ID: ${insight.id}${meta === '' ? '' : ` · ${meta}`}`
}

function splitInput(rawInput: string): { verb: string; argument: string } {
  const input = rawInput.trim()
  if (input === '') return { verb: 'status', argument: '' }
  const separator = input.search(/\s/u)
  return separator < 0
    ? { verb: input.toLowerCase(), argument: '' }
    : { verb: input.slice(0, separator).toLowerCase(), argument: input.slice(separator).trim() }
}

async function execute(serviceOrSource: MnemonAgentRuntimeSource, coordinator: MnemonSubagentCoordinator, invocation: CommandInvocation, language: string): Promise<CommandResult> {
  assertAgentMemoryIncluded(serviceOrSource, invocation.agent)
  const graph = serviceOrSource.forAgent(invocation.agent)
  const source = graph.source('memory-spaces', agentScope(invocation.agent, graph.config))
  const copy = isChinese(language) ? ZH : EN
  const { verb, argument } = splitInput(invocation.rawInput)
  switch (verb) {
    case 'status': {
      if (argument !== '') return error(copy.statusExtra, copy)
      const status = await source.read<MemorySpacesStatus>('status', null, invocation.signal)
      if (!status.healthy) return { kind: 'error', text: copy.unavailable(status.error ?? (isChinese(language) ? '未知错误' : 'unknown error')) }
      const stats = status.stats
      const nativeInstalled = status.commandFound !== false
      return {
        kind: 'success',
        text: [
          nativeInstalled ? `Mnemon ${status.version ?? ''} · default=${status.mnemonDefaultStore}`.trim() : copy.nativeMissing,
          copy.dshActive(status.dshActiveStores.join(', ') || 'none'),
          ...(nativeInstalled ? [copy.cli(status.cliPath)] : []),
          copy.dataDir(status.dataDir),
          copy.stats(stats?.totalInsights ?? 0, stats?.edgeCount ?? 0, stats?.deletedInsights ?? 0),
          copy.mode(status.writeEnabled, status.defaultRecallLimit),
        ].join('\n'),
      }
    }
    case 'recall': {
      if (argument === '') return error(copy.recallNeedsQuery, copy)
      const response = await coordinator.recall(invocation.agent, {
        query: argument,
        limit: Math.min(graph.config.defaultRecallLimit, 10),
      }, invocation.signal)
      if (response.notRun === true) return { kind: 'error', text: response.budgetExhausted === true ? copy.recallBudget(argument) : copy.recallNotRun(argument) }
      if (response.results.length === 0) return { kind: 'success', text: copy.recallNone(argument) }
      return { kind: 'success', text: copy.recallFound(response.results.length, response.results.map(insightLine).join('\n\n')) }
    }
    case 'related': {
      if (argument === '') return error(copy.relatedNeedsId, copy)
      const response = await coordinator.related(invocation.agent, argument, undefined, invocation.signal)
      const results = response.results
      if (response.notRun === true) return { kind: 'error', text: response.budgetExhausted === true ? copy.relatedBudget(argument) : copy.relatedNotRun(argument) }
      if (results.length === 0) return { kind: 'success', text: copy.relatedNone(argument) }
      return { kind: 'success', text: copy.relatedFound(results.length, results.map(insightLine).join('\n\n')) }
    }
    case 'remember': {
      if (!graph.config.writeEnabled) return { kind: 'error', text: copy.readOnlyWrite }
      if (argument === '') return error(copy.rememberNeedsContent, copy)
      const result = await coordinator.remember(invocation.agent, { content: argument, source: 'user' }, invocation.signal)
      const written = mutationResultCommitted({ action: result.action }) || result.action === 'partial'
      const vectorless = !written || (result.unembedded ?? []).length === 0 ? '' : '\n' + (graph.config.embedding.enabled ? copy.unembedded : copy.unembeddedNoService)
      const spaces = result.memoryBodyIds.length === 0 ? '' : (isChinese(language) ? ` · 记忆空间 ${result.memoryBodyIds.join(', ')}` : ` · memory spaces ${result.memoryBodyIds.join(', ')}`)
      const summary = result.summary === '' ? '' : `\n${result.summary}`
      return { kind: 'success', text: copy.remembered(result.action, spaces, summary, vectorless) }
    }
    case 'forget': {
      if (!graph.config.writeEnabled) return { kind: 'error', text: copy.readOnlyForget }
      if (argument === '' || /\s/u.test(argument)) return error(copy.forgetNeedsId, copy)
      const result = await coordinator.write(invocation.agent, 'forget', { id: argument }, invocation.signal)
      if (result.action !== 'forgotten') return { kind: 'error', text: copy.forgetUnconfirmed(argument, result.action, result.summary === '' ? '' : `\n${result.summary}`) }
      return { kind: 'success', text: copy.forgotten(argument) }
    }
    default:
      return error(copy.unknown(verb), copy)
  }
}

export function createMnemonCommand(service: MnemonAgentRuntimeSource, coordinator: MnemonSubagentCoordinator, language = 'zh'): CommandDefinition {
  const copy = isChinese(language) ? ZH : EN
  return {
    name: 'mnemon',
    description: copy.description,
    input: { hint: copy.hint },
    handler: invocation => execute(service, coordinator, invocation, language).catch((reason: unknown) => ({
      kind: 'error',
      text: reason instanceof Error ? reason.message : String(reason),
    })),
  }
}

export function registerCommands(commands: CommandService, service: MnemonAgentRuntimeSource, coordinator: MnemonSubagentCoordinator, language = 'zh'): () => void {
  const registered = commands.register(createMnemonCommand(service, coordinator, language))
  return typeof registered === 'function' ? registered as () => void : () => undefined
}
