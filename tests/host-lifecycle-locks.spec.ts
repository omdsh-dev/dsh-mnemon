import { Context } from '@deepseek-ai/cordis'
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type ClientRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Duplex, Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMPOSABLE_MEMORY_API_VERSION, type MemoryOperationScope } from '../src/core/contracts/index.ts'
import { canonicalMemoryJson, defineMemorySource, defineMemoryStrategy, jsonClone, normalizeMemoryJson, validatedFrozenSpan } from '../src/core/definitions.ts'
import { MemoryRuntime } from '../src/core/runtime.ts'
import { ComposableMemoryTurnManager } from '../src/core/turns.ts'
import { MnemonAutoBackupScheduler } from '../src/host/auto-backup.ts'
import { createStorageRoot, resolveConfig, WorkspaceMemoryPolicy, type Config } from '../src/host/config/index.ts'
import type { HostAgent, HostAgentsService, HostWorkspaceRegistry } from '../src/host/dsh.ts'
import { writeAtomicFileSync, writeAtomicJsonSync } from '../src/host/fs-atomic.ts'
import { MnemonGitSync, unpack } from '../src/host/git-sync.ts'
import type { MnemonGitHubAuth } from '../src/host/github-auth.ts'
import { createTunnelFetch } from '../src/host/github-transport.ts'
import { IdleReviewWatermarkStore } from '../src/host/idle-review-watermark.ts'
import { MnemonMachineStore } from '../src/host/machine-identity.ts'
import { MnemonPackManager } from '../src/host/pack.ts'
import { createPluginMessage } from '../src/host/plugin-message.ts'
import { runProcess, type ProcessRunner } from '../src/host/process.ts'
import { MnemonRemoteService } from '../src/host/remote-rpc.ts'
import { MnemonReviewLedger } from '../src/host/review-ledger.ts'
import { createReadHandler, createWriteHandler } from '../src/host/rpc.ts'
import { createRuntimeGraph, LiveMnemonRuntime } from '../src/host/runtime.ts'
import { hasCachedSummary, readCachedSummary, StorageScopeInspector } from '../src/host/storage-scope.ts'
import { sessionLog } from './fixtures/session-log.ts'
import { GONE_PID } from './helpers/git-sync-harness.ts'

const tempDirs: string[] = [], disposers: Array<() => void | Promise<void>> = []
const makeTempDir = (prefix = 'mnemon-host-'): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d }
const track = <T extends { dispose(): void | Promise<void> }>(item: T): T => { disposers.push(() => item.dispose()); return item }
const noopRunner: ProcessRunner = async () => ({ stdout: 'git version 2.44.0\n', stderr: '', exitCode: 0 })
const nestArrays = (depth: number, leaf: unknown): unknown => { let cur = leaf; for (let i = 0; i < depth; i++) cur = [cur]; return cur }
const hostAgent = (id: string, cwd?: string): HostAgent => ({ id, session: { header: cwd ? { cwd } : {}, ...sessionLog() } }) as unknown as HostAgent
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const d of disposers.splice(0).reverse()) await d(); for (const dir of tempDirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true }) })

const CAPS = ['project', 'read', 'search', 'status', 'write'] as const
function fixtureSource(typeId = 'runtime', opts: { managed?: boolean; onFacts?: (req: unknown) => Promise<void> | void; onManage?: () => Promise<void> | void } = {}) {
  return defineMemorySource({
    manifest: {
      apiVersion: COMPOSABLE_MEMORY_API_VERSION, kind: 'source', typeId, packageName: `dsh-mnemon-source-${typeId}`,
      role: 'working-context', capabilities: [...CAPS], consistency: 'exact-snapshot',
      routes: [{ id: 'search', description: 'Search.', capability: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, maxCalls: 4 }],
      actions: [{ id: 'mutate', description: 'Mutate.', capability: 'write', inputSchema: { type: 'object' } }],
      ...(opts.managed === false ? {} : { management: { label: `Fixture ${typeId}`, description: `Manage ${typeId}.` } }),
    },
    create: ctx => ({
      facts: async req => { await opts.onFacts?.(req); return { sourceInstanceKey: ctx.sourceInstanceKey, sourceTypeId: typeId, role: 'working-context', availability: 'ready', revision: `${typeId}-r1`, capabilities: [...CAPS], routeIds: ['search'], actionIds: ['mutate'] } },
      project: req => ({ fragments: [{ id: `${ctx.sourceInstanceKey}/p`, sourceInstanceKey: ctx.sourceInstanceKey, mode: req.mode, text: `p:${typeId}`, revision: `${typeId}-r1` }], readGrant: { id: `${ctx.sourceInstanceKey}/g`, sourceInstanceKey: ctx.sourceInstanceKey, schema: `${typeId}/g1`, value: {}, revision: `${typeId}-r1`, consistency: 'exact-snapshot' } }),
      ...(opts.managed === false ? {} : {
        manage: async req => {
          await opts.onManage?.()
          if (typeId === 'skills' && req.operation === 'overview') return { revision: `${typeId}-r1`, value: { counts: { skills: 3, pending: 1, drafts: 2 } } }
          if (typeId === 'memory-spaces' && (req.operation === 'status' || req.operation === 'status-summary')) return { revision: `${typeId}-r1`, value: { healthy: true, commandFound: true, cliPath: '/fake/mnemon', dataDir: '/fake/data', mnemonDefaultStore: 'default', dshActiveStores: ['default'], writeEnabled: true, defaultRecallLimit: 5 } }
          return { revision: `${typeId}-r1`, value: { ok: true, typeId, operation: req.operation } }
        },
      }),
      query: req => ({ id: `ev:${typeId}`, viewId: req.view.id, routeId: req.route.id, sourceInstanceKey: ctx.sourceInstanceKey, observedAt: '2026-09-01T00:00:00.000Z', items: [{ id: '1', text: 'matched evidence', provenance: { source: typeId } }], truncated: false }),
    }),
  })
}

const fixtureStrategy = (typeId = 'default-three-tier') => defineMemoryStrategy({
  manifest: { apiVersion: COMPOSABLE_MEMORY_API_VERSION, kind: 'strategy', typeId, packageName: `dsh-mnemon-strategy-${typeId}`, deterministic: true, supportedSourceRoles: ['working-context'], maxSources: 8, maxRoutes: 8, maxActions: 8 },
  compose: (_req, sources) => ({ strategyTypeId: typeId, explanation: 'All.', sources: sources.map(s => ({ sourceInstanceKey: s.sourceInstanceKey, projection: { mode: 'eager', maxCharacters: 500 }, routeIds: [...s.routeIds], actionIds: [...s.actionIds] })) }),
})

function mountLive(entries: Array<{ instanceId: string; source: ReturnType<typeof fixtureSource> }>, cfg: Config = {}, registry?: HostWorkspaceRegistry, agents?: Pick<HostAgentsService, 'get'>) {
  const extensions = track(new MemoryRuntime())
  extensions.service.installContributions({ strategies: [fixtureStrategy()] }, { instanceId: 'strategy' })
  for (const entry of entries) extensions.service.installContributions({ sources: [entry.source] }, { instanceId: entry.instanceId })
  const config = resolveConfig({ storageScope: 'custom', dataDir: makeTempDir('data-'), ...cfg })
  const graph = createRuntimeGraph(config, undefined, extensions)
  return { extensions, config, graph, live: track(new LiveMnemonRuntime(graph, registry, agents, extensions)) }
}

const TEST_TLS_KEY = ['-----BEGIN EC PRIVATE KEY-----', 'MHcCAQEEIM/6JNceKsG8Gf8SDgUBBrqymFQQy4I5na6IHpdUDmgZoAoGCCqGSM49', 'AwEHoUQDQgAEhCKVdmvLvLQuZjybVfh5xmVenHdejF9SwlmcXzHpEkg45Dv5CEed', 'Fqr7KaYhQvy7NHKaDXL+m50OIJ/PyAA0qg==', '-----END EC PRIVATE KEY-----'].join('\n')
const TEST_TLS_CERT = ['-----BEGIN CERTIFICATE-----', 'MIIBhDCCASqgAwIBAgIBATAKBggqhkjOPQQDAjAaMRgwFgYDVQQDDA9hcGkuZ2l0', 'aHViLnRlc3QwIBcNMjAwMTAxMDAwMDAwWhgPMjA5OTEyMzEyMzU5NTlaMBoxGDAW', 'BgNVBAMMD2FwaS5naXRodWIudGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IA', 'BIQilXZry7y0LmY8m1X4ecZlXpx3XoxfUsJZnF8x6RJIOOQ7+QhHnRaq+ymmIUL8', 'uzRymg1y/pudDiCfz8gANKqjXzBdMA8GA1UdEwEB/wQFMAMBAf8wKwYDVR0RBCQw', 'IoIPYXBpLmdpdGh1Yi50ZXN0gglsb2NhbGhvc3SHBH8AAAEwHQYDVR0OBBYEFLNq', 'Kyp1OhqSV/p4nXjLvbZ2S1oxMAoGCCqGSM49BAMCA0gAMEUCICnnSEeodJ5CH/xg', 'ypzSOq8nRCnDfS3VuXXcEn4JfQsSAiEAgZ7qxQHCpUUPFiTgpDM2Hl7kZSSGn7Mr', 'ac2O/cZCSs0=', '-----END CERTIFICATE-----'].join('\n')

describe('core JSON normalization, turn trimming, and generation reconciliation', () => {
  it('normalizes JSON trees in one pass with frozen span hits and enforces depth 48 across omitted array slots', () => {
    const sparse: unknown[] = []
    sparse[1] = 'present'; sparse[2] = undefined; sparse[3] = Number.NaN; sparse[4] = -0
    const raw: Record<string, unknown> = { keep: 'ok', dropUndef: undefined, dropFn: () => 1, dropSym: Symbol('s'), negZero: -0, inf: Number.POSITIVE_INFINITY, nested: { items: sparse } }
    Object.defineProperty(raw, '__proto__', { value: { safe: true }, enumerable: true, configurable: true, writable: true })
    const normalized = normalizeMemoryJson(raw) as Record<string, unknown>
    expect(validatedFrozenSpan(normalized)).toBe(3)
    expect(Object.isFrozen(normalized) && Object.is(normalized.negZero, 0) && Object.hasOwn(normalized, '__proto__')).toBe(true)
    expect(normalized).toEqual(JSON.parse(JSON.stringify(raw)))
    expect(({} as { safe?: unknown }).safe).toBeUndefined()
    expect(jsonClone(normalized, 'downstream')).toBe(normalized)
    expect(normalizeMemoryJson(normalized)).toBe(normalized)

    const withToJson = normalizeMemoryJson({ at: new Date('2026-09-01T12:34:56.000Z'), custom: { toJSON: () => ({ ok: 42, omit: undefined }) } })
    expect(withToJson).toEqual({ at: '2026-09-01T12:34:56.000Z', custom: { ok: 42 } })
    expect(validatedFrozenSpan(withToJson)).toBe(2)

    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic
    for (const bad of [undefined, { n: 10n }, cyclic]) expect(() => normalizeMemoryJson(bad)).toThrow(TypeError)
    for (const leaf of [[null], [undefined], [Symbol('d')], [() => 1], new Array<unknown>(1)]) expect(() => normalizeMemoryJson(nestArrays(48, leaf))).toThrow('is nested too deeply')
    for (const valid of [nestArrays(47, [undefined]), nestArrays(48, []), nestArrays(48, { omitted: undefined })]) {
      const out = normalizeMemoryJson(valid)
      expect(validatedFrozenSpan(out)).toBe(48); expect(() => canonicalMemoryJson(out)).not.toThrow()
    }
  })

  it('trims turnId across all turn operations, refreshes revived generation diagnostics, and settles batch hosts on error', async () => {
    const runtime = track(new MemoryRuntime())
    runtime.service.installContributions({ sources: [fixtureSource('runtime')], strategies: [fixtureStrategy()] }, { instanceId: 'base' })
    const options: { strategyTypeId?: string; strategyFallback: 'sole-strategy' } = { strategyTypeId: 'default-three-tier', strategyFallback: 'sole-strategy' }
    const attachment = track(runtime.attachGeneration(options)), turns = track(new ComposableMemoryTurnManager(attachment.host))
    const scope: MemoryOperationScope = { storage: 'global', sessionId: 's1', agentId: 'a1' }
    const created = await turns.beginTurn('  padded-turn  ', scope)
    expect(created.turnId).toBe('padded-turn')
    expect(turns.turn('  padded-turn  ')).toBe(created)
    expect((await turns.executeRoute('  padded-turn  ', created.view.routes[0]!.id, { query: 'q' })).items[0]?.text).toBe('matched evidence')
    const pinned = turns.pinTurn('  padded-pin  ', { storage: 'global', sessionId: 's2', agentId: 'a2' }, created.view.id)
    expect(turns.turn('  padded-pin  ')).toBe(pinned)
    expect(turns.endTurn('  padded-pin  ') && turns.endTurn('  padded-turn  ')).toBe(true)

    const snap1 = runtime.contributionSnapshot(), gen1 = attachment.host.inspect().servingGenerationId, lease = attachment.host.acquire()
    const removeDocs = runtime.service.installContributions({ sources: [fixtureSource('documents')] }, { instanceId: 'docs' })
    expect(attachment.host.inspect().drainingGenerationIds).toEqual([gen1])
    options.strategyTypeId = 'missing-strategy'
    expect(attachment.host.reconcile(snap1).diagnostics.some(d => d.code === 'strategy-fallback')).toBe(true)
    expect(attachment.host.inspect().evaluation.diagnostics.some(d => d.code === 'strategy-fallback')).toBe(true)
    lease.release(); removeDocs()
    expect(attachment.host.inspect().drainingGenerationIds).toEqual([])

    let committed = 0
    runtime.onCommittedContributionsChanged(() => { committed += 1 })
    const failing = track(runtime.attachGeneration()), trailing = track(runtime.attachGeneration())
    vi.spyOn(failing.host, 'reconcile').mockImplementationOnce(() => { throw new Error('reconcile-boom') })
    await expect(runtime.batch(async () => {
      const unchanged = runtime.attachGeneration(), spy = vi.spyOn(unchanged.host, 'reconcile')
      unchanged.release(); expect(spy).not.toHaveBeenCalled()
      runtime.service.installContributions({ sources: [fixtureSource('documents')] }, { instanceId: 'batch-docs' })
    })).rejects.toThrow('reconcile-boom')
    expect(committed).toBe(1)
    expect(trailing.host.current()?.sourceInstances().some(s => s.sourceTypeId === 'documents')).toBe(true)
  })
})

describe('atomic file writes and shared directory lock ownership', () => {
  it('skips redundant rmSync on atomic rename, preserves primary write errors, and writes machine identity atomically', () => {
    const dir = makeTempDir('atomic-'), target = join(dir, 'config.json'), rmCalls: string[] = []
    writeAtomicFileSync(target, '{"ok":true}\n', { fs: { mkdirSync, writeFileSync, renameSync: (from, to) => { writeFileSync(to, readFileSync(from)); rmSync(from) }, rmSync: p => { rmCalls.push(String(p)) } } })
    expect(rmCalls).toEqual([])
    const enospc = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    expect(() => writeAtomicJsonSync(target, { fail: true }, { fs: { mkdirSync, writeFileSync: () => { throw enospc }, renameSync: () => {}, rmSync: () => { throw new Error('EIO') } } })).toThrow(enospc)
    const store = new MnemonMachineStore({ effectiveDataDir: () => dir })
    expect(store.rename('Host Alpha')).toMatchObject({ source: 'custom', identity: { label: 'Host Alpha' } })
    expect(readdirSync(store.directory()).filter(n => n.endsWith('.tmp'))).toEqual([])
  })

  it('enforces inode/token lock ownership, .evict ABA serialization, zero-ino token checks, and post-mkdir cleanup', async () => {
    const dir = makeTempDir('locks-'), staleDate = new Date(Date.now() - 60_000)
    const replaceLock = (lockPath: string, token = 'foreign-token') => {
      rmSync(lockPath, { recursive: true, force: true }); mkdirSync(lockPath, { mode: 0o700 })
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() }) + '\n')
      return lstatSync(lockPath).ino
    }

    const ledger = new MnemonReviewLedger({ effectiveDataDir: () => dir }), ledgerLock = `${ledger.path()}.lock`
    mkdirSync(ledger.directory(), { recursive: true, mode: 0o700 }); mkdirSync(ledgerLock, { mode: 0o700 })
    utimesSync(ledgerLock, staleDate, staleDate)
    const entry = ledger.create({ title: 'T', summary: 'S', machine: { id: 'm1', label: 'M1' }, foreignMachines: [], operations: [] })
    expect(existsSync(ledgerLock)).toBe(false)

    let foreignIno = -1
    const origSave = (ledger as unknown as { save: (e: unknown[]) => void }).save.bind(ledger)
    vi.spyOn(ledger as unknown as { save: (e: unknown[]) => void }, 'save').mockImplementationOnce(e => { origSave(e); foreignIno = replaceLock(ledgerLock) })
    ledger.addOpinion(entry.id, 'user', 'keep foreign lock')
    expect(lstatSync(ledgerLock).ino).toBe(foreignIno)

    utimesSync(ledgerLock, staleDate, staleDate)
    const realMkdir = fs.mkdirSync.bind(fs)
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      const res = realMkdir(target, options as never); if (String(target) === `${ledgerLock}.evict`) replaceLock(ledgerLock, 'active-b-token'); return res
    }) as typeof fs.mkdirSync)
    expect(() => ledger.create({ title: 'C', summary: 'S', machine: { id: 'm2', label: 'M2' }, foreignMachines: [], operations: [] })).toThrow(/review ledger is busy/)
    vi.spyOn(fs, 'mkdirSync').mockRestore()
    expect(existsSync(`${ledgerLock}.evict`)).toBe(false)
    expect(JSON.parse(readFileSync(join(ledgerLock, 'owner.json'), 'utf8')).token).toBe('active-b-token')
    rmSync(ledgerLock, { recursive: true, force: true })

    const watermarkDir = join(dir, 'state', 'idle-review'), watermark = new IdleReviewWatermarkStore(dir, 'post-mkdir-cleanup')
    vi.spyOn(fs, 'lstatSync').mockImplementationOnce(() => { throw Object.assign(new Error('lstat EIO'), { code: 'EIO' }) })
    expect(() => watermark.reserve({ maxPerSession: 3, minIntervalMs: 1_000, now: 10_000 })).toThrow(/Idle review watermark unavailable \(EIO\)/)
    expect(readdirSync(watermarkDir).filter(n => n.endsWith('.lock'))).toEqual([])
    expect(watermark.reserve({ maxPerSession: 3, minIntervalMs: 1_000, now: 10_000 })?.attempts).toBe(1)

    const realLstat = fs.lstatSync.bind(fs)
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, opts?: unknown) => {
      const stat = realLstat(target, opts as never)
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: 0, ino: 0 })
    }) as typeof fs.lstatSync)
    const zeroIno = new IdleReviewWatermarkStore(dir, 'zero-ino-session')
    expect(zeroIno.reserve({ maxPerSession: 5, minIntervalMs: 1_000, now: 20_000 })?.attempts).toBe(1)
    const origLoad = zeroIno.load.bind(zeroIno)
    vi.spyOn(zeroIno, 'load').mockImplementationOnce(() => { const loaded = origLoad(); replaceLock(join(watermarkDir, readdirSync(watermarkDir).find(n => n.endsWith('.lock'))!), 'foreign-zero-ino'); return loaded })
    expect(zeroIno.reserve({ maxPerSession: 5, minIntervalMs: 1_000, now: 25_000 })?.attempts).toBe(2)
    const keptLock = readdirSync(watermarkDir).find(n => n.endsWith('.lock'))!
    expect(JSON.parse(readFileSync(join(watermarkDir, keptLock, 'owner.json'), 'utf8')).token).toBe('foreign-zero-ino')
    rmSync(join(watermarkDir, keptLock), { recursive: true, force: true })
    vi.spyOn(fs, 'lstatSync').mockRestore()

    const syncConfig = resolveConfig({ storageScope: 'custom', dataDir: dir }), syncRoot = createStorageRoot(syncConfig)
    const sync = new MnemonGitSync(syncRoot, syncConfig, new MnemonPackManager(syncRoot, syncConfig), noopRunner)
    const syncLock = join(sync.settings().directory(), '.sync.lock'), origWrite = sync.settings().write.bind(sync.settings())
    vi.spyOn(sync.settings(), 'write').mockImplementationOnce(s => { origWrite(s); foreignIno = replaceLock(syncLock) })
    await sync.configure({ branch: 'mnemon-sync' })
    expect(lstatSync(syncLock).ino).toBe(foreignIno)
    writeFileSync(join(syncLock, 'owner.json'), JSON.stringify({ token: 'dead', pid: GONE_PID, startedAt: '2026-08-01T00:00:00.000Z' }))

    let active = 0, maxActive = 0
    vi.spyOn(sync.settings(), 'write').mockImplementation(next => { active += 1; if (active > maxActive) maxActive = active; try { return origWrite(next) } finally { active -= 1 } })
    await Promise.all([sync.configure({ branch: 'sync-a' }), sync.configure({ branch: 'sync-b' })])
    expect(maxActive).toBe(1)
    expect(existsSync(syncLock) || existsSync(`${syncLock}.evict`)).toBe(false)
  })
})

describe('subprocess, auto-backup scheduler, proxy tunnel, and remote authorization', () => {
  it('guards pre-aborted spawns, >32-bit timers, detached pipe ECONNRESET errors, and overflowed backup intervals', async () => {
    await expect(runProcess('/nonexistent-binary', [], { timeoutMs: 1_000, signal: AbortSignal.abort('canceled'), label: 'probe' })).rejects.toThrow('probe command aborted: canceled')
    expect(await runProcess(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("ok"), 20)'], { timeoutMs: 5_000_000_000, label: 'huge' })).toEqual({ stdout: 'ok', stderr: '', exitCode: 0 })

    let detachedPipes = 0
    const origResume = Readable.prototype.resume
    const resumeSpy = vi.spyOn(Readable.prototype, 'resume').mockImplementation(function (this: Readable) {
      const res = origResume.call(this)
      if (this.listenerCount('data') === 0 && this.listenerCount('error') > 0) { detachedPipes += 1; this.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })) }
      return res
    })
    await expect(runProcess(process.execPath, ['-e', 'process.stdout.write("0123456789"); setTimeout(() => process.exit(0), 35)'], { timeoutMs: 2_000, killGraceMs: 5_000_000_000, maxOutputBytes: 4, label: 'overflow' })).rejects.toThrow('overflow output exceeded 4 bytes')
    resumeSpy.mockRestore()
    expect(detachedPipes).toBeGreaterThanOrEqual(2)

    vi.useFakeTimers()
    let clockMs = Date.parse('2026-09-01T00:00:00.000Z')
    const push = vi.fn(async () => ({ repoUrl: 'https://github.com/example/m.git', branch: 'mnemon-sync', subdir: 'mnemon/', commit: 'a'.repeat(40), committed: false, pushed: false, message: 'noop', files: 0, bytes: 0, summary: [] }))
    const makeScheduler = (autoBackupMinutes: number) => new MnemonAutoBackupScheduler({
      config: { syncEnabled: true, writeEnabled: true },
      sync: { settings: () => ({ read: () => ({ autoBackupMinutes, repoUrl: 'https://github.com/example/m.git' }) }), lastRun: () => undefined, push },
    } as never, () => new Date(clockMs))

    const stopLong = makeScheduler(40_000).start(); disposers.push(stopLong)
    for (const step of [1_000, 2_147_483_647]) { clockMs += step; await vi.advanceTimersByTimeAsync(step); expect(push).not.toHaveBeenCalled() }
    clockMs += 252_516_353; await vi.advanceTimersByTimeAsync(252_516_353); expect(push).toHaveBeenCalledOnce()
    stopLong(); push.mockClear()

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]) {
      const sched = makeScheduler(bad), stop = sched.start()
      expect(sched.snapshot().nextAt).toBeUndefined()
      await vi.advanceTimersByTimeAsync(5_000); expect(push).not.toHaveBeenCalled(); stop()
    }
  })

  it('handles premature proxy closes, refreshes tunnel inactivity timers across streamed chunks, and cleans up listeners', async () => {
    const sockets = new Set<Duplex>(), trackSocket = (s: Duplex) => { sockets.add(s); s.once('close', () => sockets.delete(s)) }
    const abruptProxy = createServer(s => { trackSocket(s); s.once('data', () => { s.write('HTTP/1.1 200 Connection Established\r\n\r\n'); s.end() }) })
    await new Promise<void>(r => abruptProxy.listen(0, '127.0.0.1', r))
    disposers.push(() => new Promise<void>(r => abruptProxy.close(() => r())))
    await expect(createTunnelFetch({ url: `http://127.0.0.1:${(abruptProxy.address() as { port: number }).port}`, source: 'environment' }, 150)('https://api.github.com/user')).rejects.toThrow()

    const upstream = createHttpsServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (req, res) => {
      if (req.url === '/stall') {
        res.writeHead(200); res.write('part-')
        const t = setTimeout(() => res.end('late'), 400); t.unref?.(); res.once('close', () => clearTimeout(t)); return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      const parts = ['{"a":1,', '"b":2,', '"c":3,', '"d":4}']
      let i = 0
      const next = () => { if (i >= parts.length) res.end(); else { res.write(parts[i++]!); const t = setTimeout(next, 45); t.unref?.() } }
      const first = setTimeout(next, 35); first.unref?.()
    })
    upstream.on('connection', trackSocket)
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
    disposers.push(() => new Promise<void>(r => { for (const s of sockets) s.destroy(); upstream.close(() => r()) }))

    const proxy = createHttpServer()
    proxy.on('connection', trackSocket)
    proxy.on('connect', (_req, client, head) => {
      const target = netConnect((upstream.address() as { port: number }).port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length > 0) target.write(head)
        target.pipe(client); client.pipe(target)
      })
      trackSocket(target); target.on('error', () => client.destroy()); client.on('error', () => target.destroy())
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    disposers.push(() => new Promise<void>(r => proxy.close(() => r())))

    const reqs: ClientRequest[] = [], resps: IncomingMessage[] = []
    const origAdd = (HttpsAgent.prototype as unknown as { addRequest: (req: ClientRequest, opts: unknown) => void }).addRequest
    vi.spyOn(HttpsAgent.prototype as unknown as { addRequest: (req: ClientRequest, opts: unknown) => void }, 'addRequest')
      .mockImplementation(function (this: unknown, req: ClientRequest, opts: unknown) { reqs.push(req); req.once('response', r => { resps.push(r) }); return origAdd.call(this, req, opts) })

    const fetchViaProxy = createTunnelFetch({ url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, source: 'environment' }, 100, { ca: TEST_TLS_CERT })
    expect(await (await fetchViaProxy('https://api.github.test/stream')).json()).toEqual({ a: 1, b: 2, c: 3, d: 4 })
    await expect(fetchViaProxy('https://api.github.test/stall')).rejects.toThrow('the proxy tunnel timed out after 100ms')
    await vi.waitFor(() => {
      for (const index of [0, 1]) {
        for (const ev of ['socket', 'response', 'close', 'error'] as const) expect(reqs[index]!.listenerCount(ev)).toBe(0)
        for (const ev of ['data', 'close', 'error'] as const) expect(resps[index]!.listenerCount(ev)).toBe(0)
        expect(resps[index]!.listeners('end').every(fn => fn.name === 'responseOnEnd')).toBe(true)
      }
    })
  })

  it('evaluates live remoteAccess transitions dynamically on MnemonRemoteService', async () => {
    let trusted = false
    const handler = vi.fn(async (ep: string) => ({ ok: true as const, value: { ep, writable: true, included: { skills: { writable: true } } } }))
    const svc = new MnemonRemoteService(new Context(), { read: handler, activation: handler, write: handler, pack: handler, sync: handler, review: handler, settings: handler, view: handler, viewWrite: handler, management: () => trusted })
    const sig = new AbortController().signal

    expect((await svc.write('runtime-memory', {}, sig)).ok).toBe(false)
    expect((await svc.settings('mutate', {}, sig)).ok).toBe(false)
    expect(await svc.settings('get', {}, sig)).toMatchObject({ ok: true, value: { writable: false, included: { skills: { writable: false } } } })
    trusted = true
    for (const call of [svc.write('runtime-memory', {}, sig), svc.pack('import', {}, sig), svc.sync('push', {}, sig), svc.review('decide', {}, sig), svc.viewWrite('mutate', {}, sig)]) expect((await call).ok).toBe(true)
    expect(await svc.settings('get', {}, sig)).toMatchObject({ ok: true, value: { writable: true, included: { skills: { writable: true } } } })
    trusted = false
    expect((await svc.write('runtime-memory', {}, sig)).ok || (await svc.viewWrite('mutate', {}, sig)).ok).toBe(false)
  })
})

describe('git-sync lock snapshots, workspace symlink/exclusion routing, executions, RPC, and storage cache', () => {
  it('exports local packs inside .sync.lock for preview/diff and deduplicates status() credential lookup', async () => {
    const dir = makeTempDir('sync-race-'), config = resolveConfig({ storageScope: 'custom', dataDir: dir, syncEnabled: true })
    const root = createStorageRoot(config), packs = new MnemonPackManager(root, config), tip = 'b'.repeat(40)
    let grants = 0
    const runner: ProcessRunner = vi.fn(async (_cmd, args) => {
      if (args.includes('--version')) return { stdout: 'git version 2.44.0\n', stderr: '', exitCode: 0 }
      if (args.includes('ls-remote')) return { stdout: `${tip}\trefs/heads/mnemon-sync\n`, stderr: '', exitCode: 0 }
      if (args.includes('log')) return { stdout: `${tip}\u001f2026-09-01T00:00:00Z\u001fsync\n`, stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    const sync = new MnemonGitSync(root, config, packs, runner)
    sync.useGitHubAuth({ grant: vi.fn(async () => { grants += 1; return { accessToken: 'gho_tok', login: 'octocat' } }) } as unknown as MnemonGitHubAuth)
    await sync.configure({ repoUrl: 'https://github.com/example/mnemon.git' })
    mkdirSync(sync.settings().mirror(), { recursive: true, mode: 0o700 })

    grants = 0
    expect(await sync.status()).toMatchObject({ configured: true, remote: { reachable: true, branchExists: true, commit: tip }, config: { hasToken: true, credentialLogin: 'octocat' } })
    expect(grants).toBe(1)

    const baseline = await packs.exportPack('full'), archive = Buffer.from(baseline.base64, 'base64')
    vi.spyOn(sync as unknown as { readRemote: () => Promise<unknown> }, 'readRemote').mockResolvedValue({ commit: tip, manifest: baseline.manifest, tombstones: [], files: unpack(archive), archive })

    let stage = 'before-lock'
    const events: string[] = [], realExport = packs.exportPack.bind(packs)
    vi.spyOn(packs, 'exportPack').mockImplementation(async (...args) => { events.push(stage); return realExport(...args) })

    const syncLock = join(sync.settings().directory(), '.sync.lock')
    mkdirSync(syncLock, { mode: 0o700 })
    writeFileSync(join(syncLock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    setTimeout(() => {
      stage = 'after-lock'
      const rt = join(dir, 'runtime')
      mkdirSync(rt, { recursive: true, mode: 0o700 })
      writeFileSync(join(rt, 'memories.json'), JSON.stringify({ version: 1, entries: [{ target: 'memory', content: 'post-lock-item', importance: 'normal', created_at: '2026-09-01T00:00:00.000Z', updated_at: '2026-09-01T00:00:00.000Z' }] }))
      writeFileSync(join(rt, 'USER.md'), ''); writeFileSync(join(rt, 'MEMORY.md'), '- post-lock-item\n')
      rmSync(syncLock, { recursive: true, force: true })
    }, 35)

    expect((await sync.diff()).localOnly[0]?.content).toBe('post-lock-item')
    expect(events).toEqual(['after-lock'])
    expect((await sync.preview()).components.find(c => c.component === 'runtime')?.changed).toBe(true)
  })

  it('routes symlinked and deleted-leaf workspaces, batches exclusions, and rejects relative CWD-matching excludedWorkspaces', () => {
    expect(existsSync(join(process.cwd(), 'src'))).toBe(true)
    const base = makeTempDir('ws-routing-')
    const realProj = join(base, 'real-proj'), realExcl = join(base, 'real-excl'), realParent = join(base, 'real-parent')
    for (const d of [realProj, realExcl, realParent]) mkdirSync(d, { recursive: true })
    const regLink = join(base, 'reg-link'), sessLink = join(base, 'sess-link'), exclLink = join(base, 'excl-link'), symParent = join(base, 'sym-parent')
    symlinkSync(realProj, regLink, 'dir'); symlinkSync(realProj, sessLink, 'dir'); symlinkSync(realExcl, exclLink, 'dir'); symlinkSync(realParent, symParent, 'dir')

    const relPolicy = new WorkspaceMemoryPolicy(() => ['.', 'src', './src', realExcl])
    expect(relPolicy.forWorkspace(process.cwd())).toEqual({ excluded: false, invalidEntries: [0, 1, 2] })
    expect(relPolicy.forWorkspace(join(process.cwd(), 'src'))).toEqual({ excluded: false, invalidEntries: [0, 1, 2] })
    expect(relPolicy.forWorkspace('src')).toEqual({ excluded: false, reason: 'workspace-unavailable', invalidEntries: [0, 1, 2] })
    expect(relPolicy.forWorkspace(realExcl)).toEqual({ excluded: true, invalidEntries: [0, 1, 2] })

    const items = [{ id: 'ws-proj', title: 'Proj', path: regLink }, { id: 'ws-excl', title: 'Excl', path: realExcl }, { id: 'ws-del', title: 'Del', path: join(realParent, 'deleted-leaf') }]
    const a1 = hostAgent('a-aliased', sessLink), a2 = hostAgent('a-deleted', join(symParent, 'deleted-leaf'))
    const { live } = mountLive([{ instanceId: 'ws', source: fixtureSource('runtime') }], { storageScope: 'workspaces', dataDir: join(base, 'data'), excludedWorkspaces: [exclLink, join(base, 'absent/leaf')] }, { list: () => items, get: id => items.find(w => w.id === id) }, { get: id => (id === a1.id ? a1 : id === a2.id ? a2 : undefined) })
    expect(live.route({ sessionId: a1.id })).toMatchObject({ effectiveWorkspace: { id: 'ws-proj' }, aligned: true, participation: { excluded: false } })
    expect(live.route({ sessionId: a2.id })).toMatchObject({ effectiveWorkspace: { id: 'ws-del' }, selectedWorkspace: { id: 'ws-del' }, aligned: true })
    expect(live.workspaceParticipations()).toEqual([
      { id: 'ws-proj', participation: { excluded: false, invalidEntries: [1] } },
      { id: 'ws-excl', participation: { excluded: true, invalidEntries: [1] } },
      { id: 'ws-del', participation: { excluded: false, reason: 'workspace-unavailable', invalidEntries: [1] } },
    ])
  })

  it('rejects closing execution slots across both open() and joined-turn workflow() microtask boundaries', async () => {
    const s1 = mountLive([{ instanceId: 'exec', source: fixtureSource('runtime') }]), a1 = hostAgent('race-1')
    const origBegin1 = s1.graph.composableTurns.beginTurn.bind(s1.graph.composableTurns)
    vi.spyOn(s1.graph.composableTurns, 'beginTurn').mockImplementationOnce(async (...args) => { const turn = await origBegin1(...args); queueMicrotask(() => s1.live.dispose()); return turn })
    await expect(s1.live.executions.turn(a1, 1, new AbortController().signal)).rejects.toThrow()
    expect(s1.graph.composableTurns.activeTurn(a1.id)).toBeUndefined()

    const s2 = mountLive([{ instanceId: 'exec', source: fixtureSource('runtime') }]), a2 = hostAgent('race-2'), gate = Promise.withResolvers<void>()
    const origBegin2 = s2.graph.composableTurns.beginTurn.bind(s2.graph.composableTurns)
    vi.spyOn(s2.graph.composableTurns, 'beginTurn').mockImplementationOnce(async (...args) => { await gate.promise; return origBegin2(...args) })
    const turnP = s2.live.executions.turn(a2, 1, new AbortController().signal), joinedWf = s2.live.executions.workflow(a2, 'read', new AbortController().signal)
    const closed = turnP.then(exec => exec.release())
    gate.resolve(); await closed
    await expect(joinedWf).rejects.toThrow('memory execution ended')
    expect(s2.graph.composableTurns.activeTurn(a2.id)).toBeUndefined()
  })

  it('validates StorageScopeInspector SHA-256 summary cache, freezes objects, evicts ENOENT, and hardens status/assistance RPC', async () => {
    const dataDir = makeTempDir('rpc-storage-'), runtimeDir = join(dataDir, 'runtime'), memoriesPath = join(runtimeDir, 'memories.json')
    mkdirSync(runtimeDir, { recursive: true })
    const v1 = JSON.stringify({ version: 1, entries: [{ target: 'memory', content: 'alpha-padding-1234', importance: 'normal', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }] })
    const v2 = JSON.stringify({ version: 1, entries: [{ target: 'user', content: 'alpha-padding-123456', importance: 'normal', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z' }] })
    expect(Buffer.byteLength(v2)).toBe(Buffer.byteLength(v1))
    const fixed = new Date('2026-09-01T00:00:00.000Z')
    writeFileSync(memoriesPath, v1); writeFileSync(join(runtimeDir, 'USER.md'), '# U\n'); writeFileSync(join(runtimeDir, 'MEMORY.md'), '# M\n'); utimesSync(memoriesPath, fixed, fixed)

    const inspector = new StorageScopeInspector({ effectiveDataDir: () => dataDir }, resolveConfig({ storageScope: 'custom', dataDir }))
    const areaOf = () => inspector.catalog().scopes.find(s => s.kind === 'custom')?.areas.find(a => a.kind === 'runtime')
    expect(areaOf()?.details).toMatchObject({ memoryEntries: 1, userEntries: 0 })
    expect(hasCachedSummary('runtime', memoriesPath)).toBe(true)
    const parseSpy = vi.spyOn(JSON, 'parse'); inspector.catalog(); expect(parseSpy).not.toHaveBeenCalled(); parseSpy.mockRestore()
    const frozen = readCachedSummary('runtime', memoriesPath, v => ({ raw: v, nested: { count: 1 } }))
    expect(Object.isFrozen(frozen) && Object.isFrozen(frozen.nested)).toBe(true)
    expect(() => { (frozen as { nested: { count: number } }).nested.count = 2 }).toThrow(TypeError)

    const prevMtime = statSync(memoriesPath).mtimeMs
    writeFileSync(memoriesPath, v2); utimesSync(memoriesPath, fixed, fixed)
    expect(statSync(memoriesPath).mtimeMs).toBe(prevMtime)
    expect(areaOf()?.details).toMatchObject({ memoryEntries: 0, userEntries: 1 })
    rmSync(memoriesPath)
    expect(areaOf()?.status).toBe('missing')
    expect(hasCachedSummary('runtime', memoriesPath)).toBe(false)
    expect(() => readCachedSummary('runtime', memoriesPath, v => v)).toThrow()
    expect(hasCachedSummary('runtime', memoriesPath)).toBe(false)

    let inFlight = 0, maxConcurrent = 0, docsFacts = 0
    const delay = async () => { inFlight += 1; if (inFlight > maxConcurrent) maxConcurrent = inFlight; await new Promise(r => setTimeout(r, 20)); inFlight -= 1 }
    const { live } = mountLive([
      { instanceId: 'mnemon-source-documents', source: fixtureSource('documents', { onFacts: () => { docsFacts += 1 }, onManage: delay }) },
      { instanceId: 'mnemon-source-skills', source: fixtureSource('skills', { onManage: delay }) },
      { instanceId: 'mnemon-source-memory-spaces', source: fixtureSource('memory-spaces', { onManage: delay }) },
    ], { dataDir })
    const lifecycle = { snapshot: () => ({ taskAgentAvailable: true }), workspaceRoot: () => undefined, skills: { config: () => ({ evolution: true }) }, superviseTask: vi.fn(async () => ({ written: true })) }
    expect(await createReadHandler(live, lifecycle as never)('status', {}, new AbortController().signal)).toMatchObject({ ok: true, value: { healthy: true, skills: { evolution: true, skills: 3, waiting: 3 } } })
    expect(maxConcurrent).toBeGreaterThanOrEqual(3)

    const spacesKey = live.snapshot().memoryComposition.current()!.sourceInstances().find(s => s.sourceTypeId === 'memory-spaces')!.sourceInstanceKey
    docsFacts = 0
    expect(await createWriteHandler(live, lifecycle as never)('source-assistance', { sourceInstanceKey: spacesKey, operation: 'supervise', confirmed: true, expectedRevision: 'memory-spaces-r1', input: { content: 'Note' } }, new AbortController().signal)).toMatchObject({ ok: true, value: { revision: 'memory-spaces-r1' } })
    expect(docsFacts).toBe(1)

    for (const entries of [[{ instanceId: 'mnemon-source-memory-spaces', source: fixtureSource('memory-spaces', { managed: false }) }], [{ instanceId: 'spaces-a', source: fixtureSource('memory-spaces') }, { instanceId: 'spaces-b', source: fixtureSource('memory-spaces') }]]) {
      expect(await createReadHandler(mountLive(entries, { dataDir }).live)('status-summary', {}, new AbortController().signal)).toMatchObject({ ok: true, value: { healthy: true, commandFound: false } })
    }

    let abortFacts = 0
    const abortCtrl = new AbortController()
    const abortHost = mountLive([{ instanceId: 'mnemon-source-memory-spaces', source: fixtureSource('memory-spaces', { onFacts: req => { abortFacts += 1; if ((req as { scenario?: string }).scenario === 'management.revision') { abortCtrl.abort(new Error('aborted-rev')); throw abortCtrl.signal.reason } } }) }], { dataDir })
    const aborted = await createWriteHandler(abortHost.live, lifecycle as never)('source-assistance', { sourceInstanceKey: abortHost.live.snapshot().memoryComposition.current()!.sourceInstances()[0]!.sourceInstanceKey, operation: 'supervise', confirmed: true, expectedRevision: 'memory-spaces-r1', input: { content: 'x' } }, abortCtrl.signal)
    expect(aborted.ok).toBe(false); expect(abortFacts).toBe(2)

    const rawMeta = { runtimeRanges: [[0, 12] as [number, number]] }, msg = createPluginMessage('snapshot payload', 'memory-snapshot', rawMeta)
    rawMeta.runtimeRanges[0]![1] = 999
    expect((msg.source as { runtimeRanges?: Array<[number, number]> }).runtimeRanges?.[0]?.[1]).toBe(12)
  })
})
