import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type { ToolExecutionInput, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createDshHostRequire } from '../../scripts/dsh-host-packages.ts'

/**
 * The DSH a real-host spec composes: the repository's pinned one, or the installation
 * DSH_HOST_ROOT names when `pnpm run test:installed-dsh` runs the root tests against it.
 */
const hostAnchor = process.env.DSH_HOST_ROOT === undefined
  ? realpathSync(new URL('../../node_modules/@deepseek-ai/dsh/package.json', import.meta.url))
  : realpathSync(process.env.DSH_HOST_ROOT + '/package.json')
export const requireDsh = createDshHostRequire(hostAnchor)

/** The version of the DSH the specs compose. */
export const dshVersion = (requireDsh('@deepseek-ai/dsh/package.json') as { version: string }).version

/**
 * Whether a DSH version is 0.2.1 or later, prereleases included. DSH 0.2.1 starts every child through
 * `startActivation`, has no `both` tools mode and refuses a filtered tool inside `run_code` before it
 * runs; DSH 0.2.0, the other supported host, does none of these.
 */
export function isDsh021(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/u).slice(0, 3).map(Number)
  return major > 0 || minor > 2 || (minor === 2 && patch >= 1)
}

/** Whether the DSH the specs compose is 0.2.1 or later. */
export const dsh021 = isDsh021(dshVersion)

/**
 * Compose the published tool stack, including the separate executor plugins introduced in
 * DSH 0.2.2-alpha.2. Return the scoped PTC selection used by native/PTC real-host fixtures.
 * This changes test composition only: shipped DSH profiles own their executor selection.
 */
export async function loadTools(ctx: Context, mode: 'native' | 'both' = 'native', host: NodeJS.Require = requireDsh): Promise<(scope: Context) => Promise<void>> {
  const { default: ToolRuntime } = await import(host.resolve('@deepseek-ai/dsh-tools'))
  const prototype = ToolRuntime.prototype as { setExecutor?: unknown; setRoot?: unknown }
  if (typeof prototype.setRoot === 'function') {
    const [native, ptc] = await Promise.all([
      import(host.resolve('@deepseek-ai/dsh-tool-registry-native')),
      import(host.resolve('@deepseek-ai/dsh-tool-registry-ptc')),
    ])
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(native)
    return async scope => { await scope.plugin(ptc) }
  }
  if (typeof prototype.setExecutor !== 'function') {
    await ctx.plugin(ToolRuntime, { mode })
    return async scope => { scope.tools.presentAs('ptc') }
  }
  const [native, ptc] = await Promise.all([
    import(host.resolve('@deepseek-ai/dsh-tool-executor-native')),
    import(host.resolve('@deepseek-ai/dsh-tool-executor-ptc')),
  ])
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(native)
  return async scope => { await scope.plugin(ptc) }
}

/** Execute a single fixture probe through the Host's real guarded execution pipeline. */
export async function executeTool(ctx: Context, input: ToolExecutionInput): Promise<ToolExecutionResult> {
  const tools = ctx.tools as typeof ctx.tools & { setExecutor?: unknown; setRoot?: unknown }
  if (typeof tools.setExecutor !== 'function' && typeof tools.setRoot !== 'function') return tools.execute(input)
  // The executor-based Host accepts model-call batches, including for calls outside a turn.
  const batchTools = tools as unknown as {
    execute(input: unknown): Promise<{ results: { callId: string; result: ToolExecutionResult }[] }>
    resolve?(input: unknown): Promise<{ dispose(): void }>
  }
  // Master admits conditional Team tools per model step. Reproduce that admission
  // for this synthetic call; an unadmitted out-of-turn call correctly rejects them.
  const toolSet = input.agent === undefined ? undefined : await batchTools.resolve?.({
    agent: input.agent, modelSelection: input.agent.options, signal: input.signal,
  })
  try {
    const batch = await batchTools.execute({
      calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }],
      agent: input.agent,
      signal: input.signal,
      ...(toolSet === undefined ? {} : { toolSet }),
    })
    const result = batch.results.find(result => result.callId === input.callId)
    if (!result) throw new Error(`DSH omitted the result of fixture call ${input.callId}`)
    return result.result
  } finally { toolSet?.dispose() }
}

export async function loadSessionStore(
  ctx: { get(name: string): unknown; plugin(plugin: never, config?: never): unknown },
  host: NodeJS.Require = requireDsh,
  options: { persisted?: boolean } = {},
): Promise<void> {
  const sessionMod = await import(host.resolve('@deepseek-ai/dsh-session')) as { default?: unknown; buildSessionHeader?: (id: unknown, meta?: unknown) => unknown }
  if (sessionMod.default !== undefined) {
    await ctx.plugin(sessionMod.default as never)
    return
  }
  if (ctx.get('sessionData') === undefined) {
    if (options.persisted !== false) {
      const persisted = await import(host.resolve('@deepseek-ai/dsh-session-data-persisted')) as { default: unknown }
      await ctx.plugin(persisted.default as never)
    } else {
      const { ArraySessionData, SessionDataService } = await import(host.resolve('@deepseek-ai/dsh-session-data')) as {
        ArraySessionData: new (log: unknown, service: unknown) => unknown
        SessionDataService: new (context: unknown) => object
      }
      class InMemorySessionData extends SessionDataService {
        async create(id: unknown, meta?: unknown) {
          return new ArraySessionData({ header: sessionMod.buildSessionHeader!(id, meta), inheritedEventCount: 0, events: [] }, this)
        }
      }
      await ctx.plugin(InMemorySessionData as never)
    }
  }
  const store = await import(host.resolve('@deepseek-ai/dsh-session-store')) as { default: unknown }
  await ctx.plugin(store.default as never)
}

export async function loadSystemPrompt(
  ctx: { get(name: string): unknown; plugin(plugin: never, config?: never): unknown },
  host: NodeJS.Require = requireDsh,
): Promise<void> {
  const { default: SystemPrompt } = await import(host.resolve('@deepseek-ai/dsh-system-prompt')) as { default: { inject?: readonly string[] } }
  if (SystemPrompt.inject?.includes('sessionProjections') && ctx.get('sessionProjections') === undefined) {
    if (ctx.get('sessions') === undefined) await loadSessionStore(ctx, host, { persisted: false })
    const { default: SessionProjectionRegistry } = await import(host.resolve('@deepseek-ai/dsh-session-projection')) as { default: unknown }
    await ctx.plugin(SessionProjectionRegistry as never)
  }
  await ctx.plugin(SystemPrompt as never)
}

export async function loadAgentLoop(
  ctx: { plugin(plugin: never, config?: never): unknown },
  host: NodeJS.Require = requireDsh,
): Promise<void> {
  const { default: AgentLoop } = await import(host.resolve('@deepseek-ai/dsh-agent-loop')) as { default: unknown }
  await ctx.plugin(AgentLoop as never)
}

const dshSessionModule = await import(requireDsh.resolve('@deepseek-ai/dsh-session')) as {
  default?: unknown
  Session?: { create(id: unknown, events?: readonly unknown[], options?: unknown): unknown }
  SessionId(id: string): unknown
  buildSessionHeader?(id: unknown, meta?: unknown): unknown
}

let dshSessionStoreModule: {
  default?: unknown
  Session?: { fromData(data: unknown, options: { mode: 'create' | 'restore' }): unknown }
} | undefined
let dshSessionDataModule: {
  ArraySessionData?: new (log: unknown, service: unknown) => unknown
  SessionDataService?: new (context: unknown) => { create?: unknown }
} | undefined
if (dshSessionModule.default === undefined) {
  dshSessionStoreModule = await import(requireDsh.resolve('@deepseek-ai/dsh-session-store'))
  dshSessionDataModule = await import(requireDsh.resolve('@deepseek-ai/dsh-session-data'))
}

export function createEphemeralSession(
  id: string,
  events?: readonly unknown[],
  options?: { meta?: unknown; header?: unknown; inheritedEventCount?: number },
): unknown {
  const sessionId = dshSessionModule.SessionId(id)
  if (typeof dshSessionModule.Session?.create === 'function') {
    return dshSessionModule.Session.create(sessionId, events, options?.header ?? options?.meta)
  }
  const header = options?.header ?? dshSessionModule.buildSessionHeader!(sessionId, options?.meta)
  const data = new dshSessionDataModule!.ArraySessionData!({
    header,
    inheritedEventCount: options?.inheritedEventCount ?? 0,
    events: events === undefined ? [] : [...events],
  }, undefined)
  return dshSessionStoreModule!.Session!.fromData(data, { mode: events !== undefined && events.length > 0 ? 'restore' : 'create' })
}

/**
 * DSH 0.2.1's subagent runtime needs the working directory service, which needs fs; DSH 0.2.0 has neither.
 * `host` resolves from the DSH being composed, the one the specs compose unless a spec names another. The
 * version decides, not whether the package resolves: under `pnpm run`, NODE_PATH reaches this repository's
 * own DSH packages from any installation.
 */
export async function loadWorkingDirectory(ctx: { get(name: string): unknown; plugin(plugin: never, config?: never): unknown }, host: NodeJS.Require = requireDsh): Promise<void> {
  if (!isDsh021((host('@deepseek-ai/dsh/package.json') as { version: string }).version)) return
  if (ctx.get('fs') === undefined) {
    const fs = await import(host.resolve('@deepseek-ai/dsh-fs-local')) as { default: unknown }
    await ctx.plugin(fs.default as never, { cwd: tmpdir() } as never)
  }
  const workingDirectory = await import(host.resolve('@deepseek-ai/dsh-working-directory')) as { default: unknown }
  await ctx.plugin(workingDirectory.default as never)
  let contextPath: string | undefined
  try { contextPath = host.resolve('@deepseek-ai/dsh-working-directory-context') } catch { contextPath = undefined }
  if (contextPath !== undefined && ctx.get('systemPrompt') !== undefined) {
    const workingDirectoryContext = await import(contextPath) as { default?: unknown }
    await ctx.plugin((workingDirectoryContext.default ?? workingDirectoryContext) as never)
  }
}
