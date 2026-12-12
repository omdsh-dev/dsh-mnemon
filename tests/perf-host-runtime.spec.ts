import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import type {
  ComposableMemoryView,
  MemoryActionOffer,
  MemoryReadGrant,
  MemoryViewFragment,
  MemoryViewRoute,
} from '../src/core/contracts/index.ts'
import type { MemoryCompositionGeneration } from '../src/core/composition.ts'
import type { InstalledMemorySource, MemoryContributionSnapshot } from '../src/core/contributions.ts'
import type { MemoryRuntime } from '../src/core/runtime.ts'
import { createMemoryWake, type ComposableMemoryTurn, type ComposableMemoryTurnManager } from '../src/core/turns.ts'
import { TurnActivityProjection } from '../src/host/activity.ts'
import { memoryReadPresentation, memoryWritePresentation } from '../src/host/activity-presentation.ts'
import { bm25View, prepareBm25Recall, readBm25RecallState, type Bm25RecallState } from '../src/host/bm25-recall.ts'
import { resolveConfig } from '../src/host/config.ts'
import type { HostContextShape, HostSession, HostSessionEvent, ToolDefinition } from '../src/host/dsh.ts'
import { MnemonGitSync } from '../src/host/git-sync.ts'
import { hasVisibleMnemonMessage, prepareMemorySnapshot, summaryWithoutTransientMemory } from '../src/host/memory-snapshot.ts'
import { memorySnapshotState, retainsSnapshotEntries, type MemorySnapshotState } from '../src/host/memory-snapshot-state.ts'
import { createTombstoneIndex, MnemonPackManager, tombstoneCovers, type StoredRuntimeEntry } from '../src/host/pack.ts'
import * as hostProtocol from '../src/host/protocol.ts'
import { parseReconcileResult, selectReconcileOperations, type MnemonReconcileEvidence } from '../src/host/reconcile.ts'
import { MnemonReviewLedger } from '../src/host/review-ledger.ts'
import type { MnemonRuntimeGraph } from '../src/host/runtime.ts'
import { findSessionEvent, reverseSessionEvents, sessionTurnEvents } from '../src/host/session-events.ts'
import { captureTurn, TrajectoryWindow } from '../src/host/skill-trajectory.ts'
import { SourceSession } from '../src/host/source-session.ts'
import { createStorageRoot } from '../src/host/storage-root.ts'
import { archiveOrphanedIdleReviews } from '../src/host/task-session-cleanup.ts'
import { registerTools } from '../src/host/tools.ts'
import { modelMemoryWake, presentMemoryWake, unofferedViewId } from '../src/host/view-presentation.ts'

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const hex64 = (seed: string): string => sha256(seed)
const EMPTY_SCHEMA: MemoryViewRoute['inputSchema'] = { type: 'object', additionalProperties: true }
const SIZES = [1, 10, 100] as const

function countArrayReads<T>(items: T[], onRead: () => void): T[] {
  return new Proxy(items, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^(?:0|[1-9]\d*)$/u.test(prop)) onRead()
      return Reflect.get(target, prop, receiver)
    },
  })
}

function countObjectReads<T extends object>(item: T, keys: ReadonlySet<string>, onRead: () => void): T {
  return new Proxy(item, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && keys.has(prop)) onRead()
      return Reflect.get(target, prop, receiver)
    },
  })
}

function createSurfaceSession() {
  const events: HostSessionEvent[] = []
  let visible: number[] = []
  let replaceGeneration = 0
  let eventAtCalls = 0
  let maxPageSpan = 0
  const appendEvent = (
    type: string,
    data: unknown,
    options?: {
      surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
      sourceEventSeqs?: readonly number[]
    },
  ): HostSessionEvent => {
    const seq = events.length
    const event: HostSessionEvent = {
      type,
      seq,
      data: (typeof data === 'object' && data !== null ? data : { message: data }) as Record<string, unknown>,
      ...(options?.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
      ...(options?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
    }
    events.push(event)
    if (options?.surfaceOp === 'append') {
      visible = [...visible, seq]
    } else if (typeof options?.surfaceOp === 'object' && options.surfaceOp.op === 'replace') {
      const { startSeq, endSeq } = options.surfaceOp
      const start = visible.indexOf(startSeq)
      const end = visible.indexOf(endSeq)
      if (start < 0 || end < start) throw new Error('Invalid surface replacement range')
      visible.splice(start, end - start + 1, seq)
      replaceGeneration += 1
    }
    return event
  }
  const session: HostSession = {
    get seq() { return events.length },
    snapshotEvents(from = 0, to = events.length) {
      maxPageSpan = Math.max(maxPageSpan, to - from)
      return events.slice(from, to)
    },
    eventAt(seq: number) {
      eventAtCalls += 1
      return events[seq]
    },
    surface: {
      get nodes() { return visible },
      get replaceGeneration() { return replaceGeneration },
    },
    append: appendEvent,
  }
  return {
    session,
    events,
    appendEvent,
    resetCount() { eventAtCalls = 0 },
    truncateTo(length: number) {
      events.length = length
      visible = visible.filter(node => node < length)
    },
    get eventAtCalls() { return eventAtCalls },
    get maxPageSpan() { return maxPageSpan },
  }
}

function buildBm25ComposableView(n: number, onScan: () => void): ComposableMemoryView {
  const runtimeScope = hex64(`runtime-scope-${n}`)
  const docScope = hex64(`doc-scope-${n}`)
  const spaceScope = hex64(`space-scope-${n}`)
  const runtimeEntries = Array.from({ length: n }, (_, i) => ({
    target: 'memory',
    pinned: false,
    content: `Runtime storage architecture rule ${i}: PostgreSQL schema migration and BM25 indexing 检索策略 ${i}.`,
  }))
  const runtimeHashes = Array.from({ length: n }, (_, i) => hex64(`rt-entry-${i}`))
  const docIds = Array.from({ length: n }, (_, i) => `doc-${i}`)
  const docTitles = Array.from({ length: n }, (_, i) => ({
    id: `doc-${i}`,
    title: `Architecture Guide ${i}`,
    summary: `Durable architecture design for subsystem ${i} and rollout verification`,
  }))
  const bodyIds = Array.from({ length: n }, (_, i) => `space-${i}`)
  const spaces = Array.from({ length: n }, (_, i) => ({
    id: `space-${i}`,
    name: `Space ${i}`,
    description: `Cross-session engineering decisions for module ${i}`,
  }))
  const projection: MemoryViewFragment[] = [
    { id: 'frag-rt', sourceInstanceKey: 'source:default:mnemon-source-runtime', mode: 'eager', text: 'runtime full', revision: 'r1' },
    { id: 'frag-doc', sourceInstanceKey: 'source:default:mnemon-source-documents', mode: 'routed', text: 'docs full', revision: 'r1' },
    { id: 'frag-sp', sourceInstanceKey: 'source:default:mnemon-source-memory-spaces', mode: 'routed', text: 'spaces full', revision: 'r1' },
    ...Array.from({ length: n }, (_, i): MemoryViewFragment => ({
      id: `frag-extra-${i}`,
      sourceInstanceKey: `source:extra-${i}`,
      mode: 'routed',
      text: `extra ${i}`,
      revision: 'r1',
    })),
  ]
  const readGrants: MemoryReadGrant[] = [
    {
      id: 'grant-rt',
      sourceInstanceKey: 'source:default:mnemon-source-runtime',
      revision: 'r1',
      consistency: 'exact-snapshot',
      schema: 'dsh-mnemon.runtime/v1',
      value: { entries: runtimeEntries, bm25: { scope: runtimeScope, text: 'rt compact', entries: runtimeHashes, complete: true } },
    },
    {
      id: 'grant-doc',
      sourceInstanceKey: 'source:default:mnemon-source-documents',
      revision: 'r1',
      consistency: 'namespace-pinned-live-read',
      schema: 'dsh-mnemon.documents/v1',
      value: { documentIds: docIds, bm25: { scope: docScope, text: 'doc compact', titles: docTitles, indexPush: true } },
    },
    {
      id: 'grant-sp',
      sourceInstanceKey: 'source:default:mnemon-source-memory-spaces',
      revision: 'r1',
      consistency: 'namespace-pinned-live-read',
      schema: 'dsh-mnemon.memory-spaces/v1',
      value: { memoryBodyIds: bodyIds, bm25: { scope: spaceScope, text: 'space compact', spaces, indexPush: true } },
    },
    ...Array.from({ length: n }, (_, i): MemoryReadGrant => ({
      id: `grant-extra-${i}`,
      sourceInstanceKey: `source:extra-${i}`,
      revision: 'r1',
      consistency: 'exact-snapshot',
      schema: 'custom.extra/v1',
      value: null,
    })),
  ]
  const routes: MemoryViewRoute[] = [
    { id: 'route-rt', sourceInstanceKey: 'source:default:mnemon-source-runtime', sourceRouteId: 'search', capability: 'read', readGrantId: 'grant-rt', description: 'rt search', inputSchema: EMPTY_SCHEMA, maxCalls: 2 },
    { id: 'route-doc', sourceInstanceKey: 'source:default:mnemon-source-documents', sourceRouteId: 'search', capability: 'read', readGrantId: 'grant-doc', description: 'doc search', inputSchema: EMPTY_SCHEMA, maxCalls: 2 },
    { id: 'route-sp', sourceInstanceKey: 'source:default:mnemon-source-memory-spaces', sourceRouteId: 'recall', capability: 'read', readGrantId: 'grant-sp', description: 'space recall', inputSchema: EMPTY_SCHEMA, maxCalls: 2 },
    ...Array.from({ length: n }, (_, i): MemoryViewRoute => ({
      id: `route-extra-${i}`,
      sourceInstanceKey: `source:extra-${i}`,
      sourceRouteId: 'query',
      capability: 'read',
      readGrantId: `grant-extra-${i}`,
      description: 'extra',
      inputSchema: EMPTY_SCHEMA,
      maxCalls: 1,
    })),
  ]
  return {
    id: `view-${n}`,
    digest: hex64(`digest-${n}`),
    createdAt: '2026-10-03T00:00:00.000Z',
    runtimeGeneration: 'gen-1',
    strategyInstanceKey: 'strategy:default',
    strategyTypeId: 'default-three-tier',
    scope: { storage: 'custom', workspaceId: '/ws', sessionId: 'sess-1', agentId: 'sess-1' },
    explanation: 'perf test',
    consistency: { mode: 'mixed', sourceRevisions: {} },
    projection: countArrayReads(projection, onScan),
    readGrants: countArrayReads(readGrants, onScan),
    routes: countArrayReads(routes, onScan),
    actionOffers: [],
  }
}

describe('Host runtime structural complexity and parity regressions', () => {
  it('scales BM25 view indexing and multi-turn recall linearly across n=1, 10, 100 and isolates derived spread views', () => {
    const tokenizationsByN = new Map<number, number>()
    const readsByN = new Map<number, number>()

    for (const n of SIZES) {
      let viewArrayReads = 0
      const view = buildBm25ComposableView(n, () => { viewArrayReads += 1 })
      const origNormalize = String.prototype.normalize
      let tokenizations = 0
      const normSpy = vi.spyOn(String.prototype, 'normalize').mockImplementation(function (this: string, form?: string) {
        tokenizations += 1
        return origNormalize.call(this, form)
      })
      try {
        const prepared = bm25View(view)!
        expect(prepared).toBeDefined()
        const previous: Array<{ seq: number; state: Bm25RecallState }> = []
        for (let turn = 0; turn < n; turn += 1) {
          const recalled = prepareBm25Recall(previous, prepared, `architecture migration subsystem ${turn} 检索`, turn === n - 1)
          const state = readBm25RecallState(recalled.message?.source)
          if (state !== undefined) previous.push({ seq: turn, state })
        }
      } finally {
        normSpy.mockRestore()
      }
      tokenizationsByN.set(n, tokenizations)
      readsByN.set(n, viewArrayReads)
    }

    expect(tokenizationsByN.get(1)).toBe(4)
    expect(tokenizationsByN.get(10)).toBe(40)
    expect(tokenizationsByN.get(100)).toBe(400)
    expect(readsByN.get(100)!).toBeLessThanOrEqual(readsByN.get(10)! * 10)

    const baseView = bm25View(buildBm25ComposableView(5, () => {}))!
    const queryText = 'PostgreSQL schema migration 检索策略 0'
    const full = prepareBm25Recall([], baseView, queryText, false)
    const fullText = JSON.stringify(full.message?.content ?? '')
    expect(fullText).toContain('Runtime storage architecture rule 0:')
    const filteredView = { ...baseView, memory: baseView.memory.filter((_, idx) => idx !== 0) }
    const filtered = prepareBm25Recall([], filteredView, queryText, false)
    const filteredText = JSON.stringify(filtered.message?.content ?? '')
    expect(filteredText).not.toContain('Runtime storage architecture rule 0:')
  })

  it('scales prepareMemorySnapshot and hasVisibleMnemonMessage linearly across n=1, 10, 100 and invalidates on replace or reset', () => {
    const eventAtByN = new Map<number, number>()
    const mapSetByN = new Map<number, number>()

    for (const n of SIZES) {
      const h = createSurfaceSession()
      const entryHashes = Array.from({ length: n }, (_, i) => hex64(`snap-entry-${i}`)).sort()
      const boundary = hex64(`boundary-${n}`)
      const branchVisibility = hex64(`branch-${n}`)
      let mapSetCalls = 0
      const origSet = Map.prototype.set
      const setSpy = vi.spyOn(Map.prototype, 'set').mockImplementation(function <K, V>(this: Map<K, V>, k: K, v: V) {
        mapSetCalls += 1
        return origSet.call(this, k, v)
      })
      try {
        for (let turn = 1; turn <= n; turn += 1) {
          h.appendEvent('user/message', { id: `u-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `Turn ${turn}` }] }, { surfaceOp: 'append' })
          h.appendEvent('assistant/message', { message: { id: `a-${turn}`, role: 'assistant', content: [{ type: 'text', text: `Answer ${turn}` }] } }, { surfaceOp: 'append' })
          h.appendEvent('tool/result', { message: { id: `tr-${turn}`, role: 'tool', content: [{ type: 'text', text: `Out ${turn}` }] } }, { surfaceOp: 'append' })
          const snapState: MemorySnapshotState = { version: 1, boundary, entries: entryHashes, branchVisibility }
          const snapText = `Snapshot content rev ${Math.floor((turn - 1) / 3)}`
          const plan = prepareMemorySnapshot(h.session, snapText, snapState)
          plan.retire(turn, 1)
          if (plan.message !== undefined) {
            h.appendEvent('user/message', plan.message, { surfaceOp: 'append' })
          }
          expect(hasVisibleMnemonMessage(h.session)).toBe(true)
        }
      } finally {
        setSpy.mockRestore()
      }
      eventAtByN.set(n, h.eventAtCalls)
      mapSetByN.set(n, mapSetCalls)
    }

    expect(eventAtByN.get(1)).toBe(6)
    expect(eventAtByN.get(10)).toBe(72)
    expect(eventAtByN.get(100)!).toBeLessThanOrEqual(eventAtByN.get(10)! * 11)
    expect(mapSetByN.get(100)!).toBeLessThanOrEqual(40)

    const h = createSurfaceSession()
    expect(hasVisibleMnemonMessage(h.session)).toBe(false)
    const state: MemorySnapshotState = { version: 1, boundary: hex64('b1'), entries: [hex64('e1')] }
    const wakeText = `MNEMON RUNTIME MEMORY SNAPSHOT\nRevision: ${hex64('r1')}\n\nUSER.md (user profile)\n<runtime-memory-file name="USER.md">\nu\n</runtime-memory-file>\n\nMEMORY.md (working reference)\n<runtime-memory-file name="MEMORY.md">\nm\n</runtime-memory-file>`
    const first = prepareMemorySnapshot(h.session, wakeText, state)
    expect(first.message).toBeDefined()
    const snapEvent = h.appendEvent('user/message', first.message, { surfaceOp: 'append' })
    expect(hasVisibleMnemonMessage(h.session)).toBe(true)
    expect(prepareMemorySnapshot(h.session, wakeText, state).message).toBeUndefined()

    h.appendEvent('compaction/summary', { summary: 'collapsed' }, {
      surfaceOp: { op: 'replace', startSeq: snapEvent.seq!, endSeq: snapEvent.seq! },
    })
    expect(hasVisibleMnemonMessage(h.session)).toBe(false)
    expect(prepareMemorySnapshot(h.session, wakeText, state).message).toBeDefined()

    const secondEvent = h.appendEvent('user/message', first.message, { surfaceOp: 'append' })
    expect(secondEvent.seq).toBeGreaterThan(0)
    expect(hasVisibleMnemonMessage(h.session)).toBe(true)
    h.truncateTo(0)
    expect(hasVisibleMnemonMessage(h.session)).toBe(false)
  })

  it('filters transient memory in a single linear pass with zero allocation when unchanged', () => {
    const authority: MemorySnapshotState = { version: 1, boundary: hex64('auth-b'), entries: [hex64('e1')] }
    const rtText = 'Runtime block.\n\nDocument block.'
    const readsByN = new Map<number, number>()

    for (const n of SIZES) {
      const plainMessages: Message[] = Array.from({ length: 3 * n }, (_, i) =>
        createUserMessage({ source: { kind: 'user' } as never, content: [{ type: 'text', text: `Plain message ${i}` }] }))
      const mixedMessages: Message[] = []
      for (let i = 0; i < n; i += 1) {
        mixedMessages.push(createUserMessage({ source: { kind: 'user' } as never, content: [{ type: 'text', text: `User prompt ${i}` }] }))
        mixedMessages.push(createUserMessage({ source: { kind: 'dsh-mnemon', form: 'recall' } as never, content: [{ type: 'text', text: `Ordinary recalled passage ${i}` }] }))
        if (i % 5 === 0) {
          mixedMessages.push(createUserMessage({
            source: { kind: 'dsh-mnemon', form: 'memory-snapshot', snapshot: authority, runtimeRanges: [[0, 'Runtime block.'.length]] } as never,
            content: [{ type: 'text', text: rtText }],
          }))
        }
      }
      let reads = 0
      const proxiedPlain = countArrayReads(plainMessages, () => { reads += 1 })
      const proxiedMixed = countArrayReads(mixedMessages, () => { reads += 1 })
      const origExec = RegExp.prototype.exec
      let regexExecs = 0
      const execSpy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (this: RegExp, str: string) {
        regexExecs += 1
        return origExec.call(this, str)
      })
      try {
        expect(summaryWithoutTransientMemory(plainMessages, authority)).toBe(plainMessages)
        const stripped = summaryWithoutTransientMemory(mixedMessages, authority)
        expect(stripped).not.toBe(mixedMessages)
        expect(JSON.stringify(stripped)).not.toContain('Runtime block.')
        expect(JSON.stringify(stripped)).toContain('Document block.')
        expect(regexExecs).toBe(0)
      } finally {
        execSpy.mockRestore()
      }
      expect(summaryWithoutTransientMemory(proxiedPlain, authority)).toBe(proxiedPlain)
      summaryWithoutTransientMemory(proxiedMixed, authority)
      readsByN.set(n, reads)
    }

    expect(readsByN.get(100)!).toBeLessThanOrEqual(readsByN.get(10)! * 10)
  })

  it('computes memorySnapshotState in O(n) with cached defensive clones and retainsSnapshotEntries sorted/unsorted parity', () => {
    const grantReadsByN = new Map<number, number>()
    const stringifyByN = new Map<number, number>()

    for (const n of SIZES) {
      let grantReads = 0
      const scopeHash = hex64(`rt-scope-${n}`)
      const branchHash = hex64(`rt-branch-${n}`)
      const entryHashes = Array.from({ length: n }, (_, i) => hex64(`rt-e-${i}`))
      const projection: MemoryViewFragment[] = [
        {
          id: 'rt-frag',
          sourceInstanceKey: 'source:runtime',
          mode: 'eager',
          text: 'runtime text',
          revision: 'r1',
          provenance: {
            sourceTypeId: 'runtime',
            snapshot: { version: 1, scope: scopeHash, branchVisibility: branchHash, entries: entryHashes },
          },
        },
        ...Array.from({ length: n }, (_, i): MemoryViewFragment => ({
          id: `doc-frag-${i}`,
          sourceInstanceKey: `source:docs-${i}`,
          mode: 'routed',
          text: `docs ${i}`,
          revision: 'r1',
          provenance: { sourceTypeId: 'documents' },
        })),
      ]
      const readGrants: MemoryReadGrant[] = [
        { id: 'g-rt', sourceInstanceKey: 'source:runtime', revision: 'r1', consistency: 'exact-snapshot', schema: 'dsh-mnemon.runtime/v1', value: null },
        ...Array.from({ length: n }, (_, i): MemoryReadGrant => ({
          id: `g-doc-${i}`,
          sourceInstanceKey: `source:docs-${i}`,
          revision: `rev-${i}`,
          consistency: 'namespace-pinned-live-read',
          schema: 'dsh-mnemon.documents/v1',
          value: { workspaceRoot: `/ws/${i}`, documentIds: ['d1', 'd2'], archivedDocumentIds: ['a1'] },
        })),
      ]
      const routes: MemoryViewRoute[] = Array.from({ length: n }, (_, i): MemoryViewRoute => ({
        id: `r-doc-${i}`,
        sourceInstanceKey: `source:docs-${i}`,
        sourceRouteId: 'search',
        capability: 'read',
        readGrantId: `g-doc-${i}`,
        description: 'search',
        inputSchema: EMPTY_SCHEMA,
        maxCalls: 1,
      }))
      const view: ComposableMemoryView = {
        id: `auth-view-${n}`,
        digest: hex64(`auth-digest-${n}`),
        createdAt: '2026-10-03T00:00:00.000Z',
        runtimeGeneration: 'gen-1',
        strategyInstanceKey: 'strategy:default',
        strategyTypeId: 'default-three-tier',
        scope: { storage: 'custom', workspaceId: '/ws', sessionId: 'sess-1', agentId: 'sess-1' },
        explanation: 'authority test',
        consistency: { mode: 'mixed', sourceRevisions: {} },
        projection,
        readGrants: countArrayReads(readGrants, () => { grantReads += 1 }),
        routes,
        actionOffers: [],
      }

      const origStringify = JSON.stringify
      let stringifyCalls = 0
      const strSpy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, replacer?: never, space?: never) => {
        stringifyCalls += 1
        return origStringify(value, replacer, space)
      }) as typeof JSON.stringify)
      try {
        const first = memorySnapshotState(view, 'session-start')!
        const second = memorySnapshotState(view, 'on-change')!
        const cached = memorySnapshotState(view, 'session-start')!
        expect(cached).toEqual(first)
        cached.entries.push('mutated')
        expect(memorySnapshotState(view, 'session-start')!.entries).toHaveLength(n)
        expect(second.entries).toHaveLength(n)
      } finally {
        strSpy.mockRestore()
      }
      grantReadsByN.set(n, grantReads)
      stringifyByN.set(n, stringifyCalls)
    }

    expect(grantReadsByN.get(1)).toBe(6)
    expect(grantReadsByN.get(10)).toBe(33)
    expect(grantReadsByN.get(100)).toBe(303)
    expect(stringifyByN.get(100)!).toBeLessThanOrEqual(stringifyByN.get(10)! * 10)

    expect(retainsSnapshotEntries(['a', 'b', 'c'], ['a', 'b', 'b', 'c', 'd'])).toBe(true)
    expect(retainsSnapshotEntries(['a', 'b', 'b'], ['a', 'b', 'c'])).toBe(false)
    expect(retainsSnapshotEntries(['c', 'a', 'b'], ['d', 'b', 'a', 'c'])).toBe(true)
    expect(retainsSnapshotEntries(['c', 'a', 'c'], ['d', 'b', 'a', 'c'])).toBe(false)
  })

  it('bounds reverseSessionEvents tail paging to <= 256 and indexes sessionTurnEvents in O(1) per turn lookup', () => {
    const slicedByN = new Map<number, number>()

    for (const n of SIZES) {
      const events: HostSessionEvent[] = []
      for (let t = 1; t <= n; t += 1) {
        events.push(
          { seq: events.length, type: 'turn/start', data: { turn: t } },
          { seq: events.length + 1, type: 'user/message', data: { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `Q${t}` }] } },
          { seq: events.length + 2, type: 'step/start', data: { turn: t, step: 1 } },
          { seq: events.length + 3, type: 'tool/call', data: { turn: t, callId: `c-${t}`, name: 'read_file' } },
          { seq: events.length + 4, type: 'tool/result', data: { turn: t, message: { source: { callId: `c-${t}` } } } },
          { seq: events.length + 5, type: 'assistant/message', data: { turn: t, message: { id: `m-${t}`, content: [{ type: 'text', text: `A${t}` }] } } },
          { seq: events.length + 6, type: 'step/end', data: { turn: t, step: 1 } },
          { seq: events.length + 7, type: 'turn/end', data: { turn: t, reason: { kind: 'stop' } } },
        )
        for (let k = events.length - 8; k < events.length; k += 1) events[k]!.seq = k
      }
      let eventsSliced = 0
      let maxPage = 0
      const session: HostSession = {
        get seq() { return events.length },
        snapshotEvents(from = 0, to = events.length) {
          const span = Math.max(0, to - from)
          maxPage = Math.max(maxPage, span)
          eventsSliced += span
          return events.slice(from, to)
        },
        eventAt: seq => events[seq],
        surface: { nodes: [] },
      }
      findSessionEvent(session, event => event.type === 'turn/end')
      for (let t = n; t >= 1; t -= 1) {
        expect([...sessionTurnEvents(session, t)]).toHaveLength(8)
      }
      expect(maxPage).toBeLessThanOrEqual(256)
      slicedByN.set(n, eventsSliced)

      const reversed = [...reverseSessionEvents(session)]
      expect(reversed).toHaveLength(events.length)
      expect(reversed[0]?.seq).toBe(events.length - 1)
      expect(reversed[reversed.length - 1]?.seq).toBe(0)

      events.length = 8
      expect([...sessionTurnEvents(session, 1)]).toHaveLength(8)
      if (n > 1) expect([...sessionTurnEvents(session, 2)]).toHaveLength(0)
    }

    expect(slicedByN.get(1)).toBe(24)
    expect(slicedByN.get(10)).toBe(176)
    expect(slicedByN.get(100)).toBe(1616)
  })

  it('maintains TrajectoryWindow aggregates incrementally in O(1) per turn across n=1, 10, 100', () => {
    const readsByN = new Map<number, number>()
    const isoByN = new Map<number, number>()
    const trackedFields = new Set(['turn', 'userCharacters', 'toolCalls', 'toolFailures', 'steps', 'skills', 'toolNames'])
    const nowDate = new Date('2026-10-03T00:00:00.000Z')

    for (const n of SIZES) {
      const rawTurnEvents = (t: number): HostSessionEvent[] => [
        { type: 'turn/start', time: 1_700_000_000_000 + t * 1000, data: { turn: t } },
        { type: 'user/message', time: 1_700_000_000_100 + t * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `User instruction ${t}` }] } },
        { type: 'tool/call', time: 1_700_000_000_200 + t * 1000, data: { callId: `tc-${t}`, name: 'skill', arguments: JSON.stringify({ name: `skill-${t % 5}` }) } },
        { type: 'tool/result', time: 1_700_000_000_300 + t * 1000, data: { message: { source: { callId: `tc-${t}` }, content: [{ type: 'text', text: 'ok' }] } } },
        { type: 'assistant/message', time: 1_700_000_000_400 + t * 1000, data: { message: { content: [{ type: 'text', text: `Assistant summary ${t}` }] } } },
        { type: 'turn/end', time: 1_700_000_000_500 + t * 1000, data: { turn: t, reason: { kind: 'stop' } } },
      ]
      let turnFieldReads = 0
      let isoCalls = 0
      const origIso = Date.prototype.toISOString
      const isoSpy = vi.spyOn(Date.prototype, 'toISOString').mockImplementation(function (this: Date) {
        isoCalls += 1
        return origIso.call(this)
      })
      try {
        const window = new TrajectoryWindow()
        for (let t = 1; t <= n; t += 1) {
          const captured = captureTurn(rawTurnEvents(t), t)!
          const proxied = countObjectReads(captured, trackedFields, () => { turnFieldReads += 1 })
          window.add(proxied, nowDate)
          expect(window.score().score).toBeGreaterThanOrEqual(0)
          expect(window.lastTurn).toBe(t)
        }
        expect(window.steps().length).toBeLessThanOrEqual(160)
        expect(window.stats().turns).toBe(n)
      } finally {
        isoSpy.mockRestore()
      }
      readsByN.set(n, turnFieldReads)
      isoByN.set(n, isoCalls)
    }

    expect(readsByN.get(1)).toBe(8)
    expect(readsByN.get(10)).toBe(80)
    expect(readsByN.get(100)).toBe(708)
    expect(isoByN.get(1)).toBe(4)
    expect(isoByN.get(10)).toBe(31)
    expect(isoByN.get(100)).toBe(301)
  })

  it('reuses immutable per-turn activity snapshots without sorting monotonic turns across n=1, 10, 100', () => {
    const sortsByN = new Map<number, number>()
    const refsByN = new Map<number, number>()
    const readMeta = memoryReadPresentation('memory-spaces', 'recall')
    const writeMeta = memoryWritePresentation('memory-spaces', 'remember')

    for (const n of SIZES) {
      const events: HostSessionEvent[] = []
      const session: HostSession = {
        get seq() { return events.length },
        eventAt: seq => events[seq],
        snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
        surface: { nodes: [] },
      }
      const projection = new TurnActivityProjection()
      const seenRefs = new Set<object>()
      let sorts = 0
      const origSort = Array.prototype.sort
      const sortSpy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function <T>(this: T[], compareFn?: (a: T, b: T) => number) {
        sorts += 1
        return origSort.call(this, compareFn)
      })
      try {
        for (let t = 1; t <= n; t += 1) {
          const rMeta = readMeta({ query: `q-${t}` }, { results: [{ id: `r-${t}`, content: `Evidence ${t}` }] })
          const wMeta = writeMeta({ content: `Fact ${t}` }, { action: 'stored', id: `w-${t}` })
          events.push(
            { seq: events.length, type: 'tool/call', data: { turn: t, callId: `rc-${t}`, name: 'mnemon_recall' } },
            { seq: events.length + 1, type: 'tool/result', data: { turn: t, message: { source: { callId: `rc-${t}` } }, meta: rMeta } },
            { seq: events.length + 2, type: 'tool/call', data: { turn: t, callId: `wc-${t}`, name: 'mnemon_remember' } },
            { seq: events.length + 3, type: 'tool/result', data: { turn: t, message: { source: { callId: `wc-${t}` } }, meta: wMeta } },
          )
          for (let k = events.length - 4; k < events.length; k += 1) events[k]!.seq = k
          expect(projection.turnSnapshot(session, t)?.turn).toBe(t)
          const snap = projection.snapshotSession(session)
          expect(snap.activities).toHaveLength(t)
          for (const act of snap.activities) seenRefs.add(act)
        }
      } finally {
        sortSpy.mockRestore()
      }
      sortsByN.set(n, sorts)
      refsByN.set(n, seenRefs.size)
    }

    expect(sortsByN.get(1)).toBe(0)
    expect(sortsByN.get(10)).toBe(0)
    expect(sortsByN.get(100)).toBe(0)
    expect(refsByN.get(1)).toBe(1)
    expect(refsByN.get(10)).toBe(10)
    expect(refsByN.get(100)).toBe(100)

    const outOfOrderEvents: HostSessionEvent[] = [
      { seq: 0, type: 'tool/call', data: { turn: 3, callId: 'c3', name: 'mnemon_recall' } },
      { seq: 1, type: 'tool/result', data: { turn: 3, message: { source: { callId: 'c3' } } } },
      { seq: 2, type: 'tool/call', data: { turn: 1, callId: 'c1', name: 'mnemon_recall' } },
      { seq: 3, type: 'tool/result', data: { turn: 1, message: { source: { callId: 'c1' } } } },
      { seq: 4, type: 'tool/call', data: { turn: 2, callId: 'c2', name: 'mnemon_recall' } },
      { seq: 5, type: 'tool/result', data: { turn: 2, message: { source: { callId: 'c2' } } } },
    ]
    const unordered = new TurnActivityProjection()
    expect(unordered.snapshot(outOfOrderEvents).activities.map(a => a.turn)).toEqual([1, 2, 3])
  })

  it('archives orphaned sessions in O(n) across n=1, 10, 100 and honors mid-flight pin mutations', async () => {
    const idReadsByN = new Map<number, number>()
    const uid = (k: number) => `51234567-89ab-4abc-8123-${String(k).padStart(12, '0')}`

    for (const n of SIZES) {
      let idListReads = 0
      const pinnedIds = Array.from({ length: n }, (_, i) => `mnemon-run-v1-${uid(i + 1)}`)
      const wsSessions = Array.from({ length: n }, (_, i) => `mnemon-run-v1-${uid(n + i + 1)}`)
      const orphanRuns = Array.from({ length: n }, (_, i) => `mnemon-run-v1-${uid(2 * n + i + 1)}`)
      const archived: string[] = []
      const wrapIds = (arr: string[]) => countArrayReads(arr, () => { idListReads += 1 })
      const workspaces = Array.from({ length: n }, (_, i) => ({ sessionIds: wrapIds([wsSessions[i]!]) }))
      const padEvents: HostSessionEvent[] = [
        ...Array.from({ length: 16 }, (_, j): HostSessionEvent => ({ type: 'permission/preset', data: { step: j } })),
        { type: 'user/message', data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '[dsh-mnemon:delegated write]\nPayload.' }] } },
        { type: 'turn/start', data: { turn: 1 } },
      ]
      const headers = [...pinnedIds, ...wsSessions, ...orphanRuns].map(id => ({ id }))
      const registry = {
        get archivedSessionIds() { return wrapIds(archived) },
        pinnedSessionIds: wrapIds(pinnedIds),
        list: () => workspaces,
        archiveSession: async (id: string) => { archived.push(id) },
      }
      const query = {
        listSessions: async () => headers.map(header => ({ header, persisted: true, live: false })),
        observeSession: async (id: string) => ({
          source: 'prepared' as const,
          header: { id },
          inheritedEventCount: 0,
          events: padEvents,
          [Symbol.dispose]() {},
        }),
      }
      const host = { get: (name: string) => name === 'sessionQuery' ? query : registry }
      await archiveOrphanedIdleReviews(host, new AbortController().signal)
      expect(archived).toHaveLength(n)
      idReadsByN.set(n, idListReads)
    }

    expect(idReadsByN.get(100)!).toBeLessThanOrEqual(idReadsByN.get(10)! * 12)

    const taskId = `mnemon-task-v1-${uid(9001)}`
    const childId = `mnemon-run-v1-${uid(9002)}`
    const pinned: string[] = []
    const archived: string[] = [childId]
    const archiveSession = vi.fn(async (id: string) => { archived.push(id) })
    const registry = { archivedSessionIds: archived, pinnedSessionIds: pinned, archiveSession, list: () => [] }
    const query = {
      listSessions: async () => [taskId, childId].map(id => ({ header: { id }, persisted: true, live: false })),
      readSession: async (sessionId: string) => {
        if (sessionId === childId) pinned.push(taskId)
        return {
          session: { id: sessionId },
          inheritedEventCount: 0,
          events: sessionId === taskId ? [{ type: 'subagent/catalog', data: { childId } } as HostSessionEvent] : [],
        }
      },
    }
    await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? query : registry }, new AbortController().signal)
    expect(archiveSession).not.toHaveBeenCalled()
  })

  it('caches unchanged review ledger reads with stat invalidation and indexes reconcile evidence in O(n)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mnemon-perf-ledger-'))
    try {
      const parseByN = new Map<number, number>()
      const evidenceReadsByN = new Map<number, number>()

      for (const n of SIZES) {
        const root = join(dir, `n-${n}`)
        mkdirSync(root, { recursive: true })
        const ledger = new MnemonReviewLedger({ effectiveDataDir: () => root })
        const entryIds: string[] = []
        for (let i = 0; i < n; i += 1) {
          const created = ledger.create({
            title: `Proposal ${i}`,
            summary: `Summary ${i}`,
            machine: { id: 'm1', label: 'Mac' },
            foreignMachines: ['Other'],
            operations: [{ kind: 'runtime-add', target: 'memory', content: `Fact ${i}`, importance: 'normal', reason: 'sync' }],
          })
          entryIds.push(created.id)
        }

        let evidenceReads = 0
        const runtimeEntries = Array.from({ length: n }, (_, i) => ({
          content: `Unique local memory rule number ${i} for reconciliation`,
          target: 'memory' as const,
          importance: 'normal' as const,
          created_at: '2026-10-03T00:00:00.000Z',
          updated_at: '2026-10-03T00:00:00.000Z',
        }))
        const docs = Array.from({ length: n }, (_, i) => ({
          id: `doc-${i}`,
          filename: `doc-${i}.md`,
          relativePath: `documents/active/doc-${i}.md`,
          title: `Title ${i}`,
          description: `Desc ${i}`,
          status: 'active' as const,
          revision: 1,
          contentHash: hex64(`d-${i}`),
          sizeBytes: 100,
          sourcePaths: [],
          memoryBodyIds: [],
          sessionIds: [],
          createdAt: '2026-10-03T00:00:00.000Z',
          updatedAt: '2026-10-03T00:00:00.000Z',
          lastAccessedAt: '2026-10-03T00:00:00.000Z',
          healthy: true,
          excerpt: `Excerpt ${i}`,
        }))
        const opCount = Math.min(n, 40)
        const rawOps = Array.from({ length: opCount }, (_, i) => i % 2 === 0
          ? { kind: 'runtime-replace', target: 'memory', oldText: `Unique local memory rule number ${i} for reconciliation`, content: `Merged ${i}`, reason: 'merge' }
          : { kind: 'document-archive', documentId: `doc-${i}`, reason: 'superseded' })
        const selection = Array.from({ length: opCount * 2 }, (_, i) => i % opCount)
        const evidence: MnemonReconcileEvidence = {
          machine: { id: 'm1', label: 'Mac', createdAt: '2026-10-03T00:00:00.000Z' },
          runtime: {
            directory: root,
            sourcePath: '',
            revision: 'r1',
            generatedAt: '2026-10-03T00:00:00.000Z',
            entries: countArrayReads(runtimeEntries, () => { evidenceReads += 1 }),
            targets: {
              user: { target: 'user', used: 0, limit: 4096, entryCount: 0, markdownPath: 'USER.md' },
              memory: { target: 'memory', used: 100, limit: 8192, entryCount: n, markdownPath: 'MEMORY.md' },
            },
          },
          documents: {
            workspaceRoot: root,
            directory: root,
            indexPath: '',
            revision: 'r1',
            generatedAt: '2026-10-03T00:00:00.000Z',
            activeCount: n,
            archivedCount: 0,
            total: n,
            activeBytes: n * 100,
            limitBytes: 1024 * 1024,
            documents: countArrayReads(docs, () => { evidenceReads += 1 }),
          },
          foreignMachines: ['Other'],
        }

        const origParse = JSON.parse
        let parseCalls = 0
        const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: never) => {
          parseCalls += 1
          return origParse(text, reviver)
        }) as typeof JSON.parse)
        try {
          for (let i = 0; i < n; i += 1) {
            expect(ledger.get(entryIds[i]!)?.id).toBe(entryIds[i])
          }
          expect(ledger.view().entries).toHaveLength(n)
          const parsed = parseReconcileResult({ title: 'Merge', summary: 'Summary', action: 'planned', operations: rawOps }, evidence)
          const selected = selectReconcileOperations(parsed.operations, selection)
          expect(selected).toHaveLength(parsed.operations.length)
        } finally {
          parseSpy.mockRestore()
        }
        parseByN.set(n, parseCalls)
        evidenceReadsByN.set(n, evidenceReads)
      }

      expect(parseByN.get(1)).toBe(0)
      expect(parseByN.get(10)).toBe(0)
      expect(parseByN.get(100)).toBe(0)
      expect(evidenceReadsByN.get(1)).toBe(1)
      expect(evidenceReadsByN.get(10)).toBe(20)
      expect(evidenceReadsByN.get(100)).toBe(200)

      const extRoot = join(dir, 'external-mutation')
      mkdirSync(extRoot, { recursive: true })
      const extLedger = new MnemonReviewLedger(createStorageRoot({ dataDir: extRoot, storageScope: 'custom' }))
      const first = extLedger.create({
        title: 'Initial',
        summary: 'Initial',
        machine: { id: 'm1', label: 'Mac' },
        foreignMachines: [],
        operations: [{ kind: 'runtime-add', target: 'memory', content: 'Initial', importance: 'normal', reason: 'sync' }],
      })
      expect(extLedger.view().pending).toBe(1)

      const ledgerPath = extLedger.path()
      writeFileSync(ledgerPath, JSON.stringify({
        version: 1,
        entries: [{
          id: 'ext-2',
          createdAt: '2026-10-03T00:00:00.000Z',
          updatedAt: '2026-10-03T00:00:00.000Z',
          status: 'accepted',
          title: 'External overwrite',
          summary: 'External overwrite',
          machine: { id: 'm1', label: 'Mac' },
          foreignMachines: [],
          operations: [{ kind: 'runtime-add', target: 'memory', content: 'External overwrite capability', importance: 'normal', reason: 'sync' }],
          opinions: [],
        }],
      }, null, 2))
      const future = new Date(Date.now() + 5000)
      utimesSync(ledgerPath, future, future)
      expect(extLedger.get(first.id)).toBeUndefined()
      expect(extLedger.get('ext-2')?.status).toBe('accepted')
      expect(extLedger.view().pending).toBe(0)

      writeFileSync(ledgerPath, '{corrupted json')
      const later = new Date(Date.now() + 10000)
      utimesSync(ledgerPath, later, later)
      expect(() => extLedger.view()).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reconciles tool registrations and view dispatch in O(n) and matches createMemoryWake output identically', async () => {
    const readsByN = new Map<number, number>()

    for (const n of SIZES) {
      let dispatchReads = 0
      const wrap = <T>(arr: T[]) => countArrayReads(arr, () => { dispatchReads += 1 })
      const sourceInstances = [
        { sourceInstanceKey: 'source:runtime', sourceTypeId: 'runtime' },
        { sourceInstanceKey: 'source:documents', sourceTypeId: 'documents' },
        { sourceInstanceKey: 'source:memory-spaces', sourceTypeId: 'memory-spaces' },
        ...Array.from({ length: n }, (_, i) => ({ sourceInstanceKey: `source:custom-${i}`, sourceTypeId: `custom-${i}` })),
      ]
      const grants: MemoryReadGrant[] = [
        { id: 'g-rt', sourceInstanceKey: 'source:runtime', revision: 'r1', consistency: 'exact-snapshot', schema: 'dsh-mnemon.runtime/v1', value: null },
        { id: 'g-doc', sourceInstanceKey: 'source:documents', revision: 'r1', consistency: 'namespace-pinned-live-read', schema: 'dsh-mnemon.documents/v1', value: null },
        { id: 'g-sp', sourceInstanceKey: 'source:memory-spaces', revision: 'r1', consistency: 'namespace-pinned-live-read', schema: 'dsh-mnemon.memory-spaces/v1', value: null },
        ...Array.from({ length: n }, (_, i): MemoryReadGrant => ({
          id: `g-c-${i}`, sourceInstanceKey: `source:custom-${i}`, revision: 'r1', consistency: 'exact-snapshot', schema: `custom.${i}/v1`, value: null,
        })),
      ]
      const routes: MemoryViewRoute[] = [
        { id: 'rt/search', sourceInstanceKey: 'source:runtime', sourceRouteId: 'search', capability: 'read', readGrantId: 'g-rt', description: 's', inputSchema: EMPTY_SCHEMA, maxCalls: 1 },
        { id: 'doc/search', sourceInstanceKey: 'source:documents', sourceRouteId: 'search', capability: 'read', readGrantId: 'g-doc', description: 's', inputSchema: EMPTY_SCHEMA, maxCalls: 1 },
        { id: 'sp/recall', sourceInstanceKey: 'source:memory-spaces', sourceRouteId: 'recall', capability: 'read', readGrantId: 'g-sp', description: 'r', inputSchema: EMPTY_SCHEMA, maxCalls: 1 },
        ...Array.from({ length: n }, (_, i): MemoryViewRoute => ({
          id: `c-${i}/query`, sourceInstanceKey: `source:custom-${i}`, sourceRouteId: 'query', capability: 'read', readGrantId: `g-c-${i}`, description: 'q', inputSchema: EMPTY_SCHEMA, maxCalls: 1,
        })),
      ]
      const actionOffers: MemoryActionOffer[] = [
        { id: 'rt/mutate', sourceInstanceKey: 'source:runtime', sourceActionId: 'mutate', capability: 'write', description: 'm', inputSchema: EMPTY_SCHEMA },
        { id: 'doc/manage', sourceInstanceKey: 'source:documents', sourceActionId: 'manage', capability: 'write', description: 'm', inputSchema: EMPTY_SCHEMA },
        { id: 'sp/remember', sourceInstanceKey: 'source:memory-spaces', sourceActionId: 'remember', capability: 'write', description: 'm', inputSchema: EMPTY_SCHEMA },
        ...Array.from({ length: n }, (_, i): MemoryActionOffer => ({
          id: `c-${i}/write`, sourceInstanceKey: `source:custom-${i}`, sourceActionId: 'write', capability: 'write', description: 'w', inputSchema: EMPTY_SCHEMA,
        })),
      ]
      const projection: MemoryViewFragment[] = [
        { id: 'p-rt', sourceInstanceKey: 'source:runtime', mode: 'eager', text: 'Runtime eager block', revision: 'r1', provenance: { sourceTypeId: 'runtime' } },
        { id: 'p-doc', sourceInstanceKey: 'source:documents', mode: 'routed', text: 'Documents cover', revision: 'r1', provenance: { sourceTypeId: 'documents' } },
        { id: 'p-custom-0', sourceInstanceKey: 'source:custom-0', mode: 'routed', text: 'Custom 0 cover', revision: 'r1' },
      ]
      const view: ComposableMemoryView = {
        id: `disp-view-${n}`,
        digest: hex64(`disp-${n}`),
        createdAt: '2026-10-03T00:00:00.000Z',
        runtimeGeneration: 'gen-1',
        strategyInstanceKey: 'strategy:1',
        strategyTypeId: 'default-three-tier',
        scope: { storage: 'custom', workspaceId: '/ws', sessionId: 's1', agentId: 's1' },
        explanation: 'dispatch test',
        consistency: { mode: 'exact-snapshot', sourceRevisions: {} },
        projection: wrap(projection),
        readGrants: wrap(grants),
        routes: wrap(routes),
        actionOffers: wrap(actionOffers),
      }
      const wrappedSources = wrap(sourceInstances)
      const generation = {
        id: 'gen-1',
        sourceInstances: () => wrappedSources,
      } as unknown as MemoryCompositionGeneration
      const turn: ComposableMemoryTurn = {
        turnId: 't1',
        scope: view.scope,
        view,
        startedAt: '2026-10-03T00:00:00.000Z',
      }
      const turns = {
        turn: () => turn,
        activeTurn: () => turn,
        memoryWake: (id: string, b: Parameters<typeof createMemoryWake>[1]) => {
          expect(id).toBe(view.id)
          return createMemoryWake(view, b)
        },
        executeRoute: async () => ({ id: 'ev1', viewId: view.id, routeId: 'r', sourceInstanceKey: 's', readGrantId: 'g', items: [] }),
      } as unknown as ComposableMemoryTurnManager
      const graph = {
        memoryComposition: { generation: () => generation, acquire: () => ({ generation, release() {} }) },
        composableTurns: turns,
      } as unknown as MnemonRuntimeGraph
      let listener: ((snap: MemoryContributionSnapshot) => void) | undefined
      const snapSources: InstalledMemorySource[] = [
        { kind: 'source', instanceKey: 'source:runtime', provenance: {} as never, definition: { manifest: { typeId: 'runtime' } } as never },
        { kind: 'source', instanceKey: 'source:documents', provenance: {} as never, definition: { manifest: { typeId: 'documents' } } as never },
        { kind: 'source', instanceKey: 'source:memory-spaces', provenance: {} as never, definition: { manifest: { typeId: 'memory-spaces' } } as never },
        ...Array.from({ length: n }, (_, i): InstalledMemorySource => ({
          kind: 'source',
          instanceKey: `source:custom-${i}`,
          provenance: {} as never,
          definition: { manifest: { typeId: `custom-${i}` } } as never,
        })),
      ]
      const snap: MemoryContributionSnapshot = {
        revision: 1,
        plugins: [],
        sources: wrap(snapSources),
        strategies: [],
        strategyExtensions: [],
      }
      const contributions = {
        committedContributionSnapshot: () => snap,
        onCommittedContributionsChanged: (cb: (s: MemoryContributionSnapshot) => void) => { listener = cb; return () => {} },
      } as unknown as MemoryRuntime
      const hostCtx = {
        tools: { register: (_def: ToolDefinition) => () => {} },
      } as unknown as HostContextShape

      const stop = registerTools(
        hostCtx,
        { config: resolveConfig({ cliPath: '/fake/mnemon' }), executions: {} as never, forAgent: () => graph, bindAgentRuntime: () => () => {} },
        {} as never,
        contributions,
      )
      for (let i = 0; i < n; i += 1) listener?.(snap)
      for (let i = 0; i < Math.min(n, 20); i += 1) {
        modelMemoryWake(graph, turn, false)
        const diagnostic = unofferedViewId(graph, turn, 'route', 'missing/unknown')
        expect(diagnostic).toContain('memory View Route is unavailable')
      }
      const session = new SourceSession(graph.memoryComposition, turns, `custom-${n - 1}`, turn.scope, turn, undefined, generation)
      await session.route('query', null)
      stop()

      readsByN.set(n, dispatchReads)
      expect(presentMemoryWake(generation, view)).toEqual(modelMemoryWake(graph, turn, true))
    }

    expect(readsByN.get(100)!).toBeLessThanOrEqual(readsByN.get(10)! * 10)
  })

  it('scales pack runtime merge fitting, tombstone indexing, and git-sync conflict similarity in O(n log n) / O(n)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mnemon-perf-pack-'))
    try {
      const lowerByN = new Map<number, number>()
      const encodeByN = new Map<number, number>()

      for (const n of SIZES) {
        const rootA = join(dir, `a-${n}`)
        const rootB = join(dir, `b-${n}`)
        const makeEntries = (side: 'A' | 'B') => Array.from({ length: n }, (_, i) => ({
          content: i % 3 === 0
            ? `Shared invariant ${i}: use strict TypeScript and single boundary validation across host services.`
            : `Machine ${side} rule ${i}: PostgreSQL connection pool size is ${side === 'A' ? 16 : 32} for worker shard ${i} in production.`,
          target: (i === 0 ? 'user' : 'memory') as 'user' | 'memory',
          importance: (i % 5 === 0 ? 'critical' : 'normal') as 'critical' | 'normal',
          created_at: '2026-10-03T00:00:00.000Z',
          updated_at: `2026-10-03T00:${String(i % 60).padStart(2, '0')}:00.000Z`,
          ...(i === 1 ? { pinned: true } : {}),
        }))
        const seedRoot = (root: string, side: 'A' | 'B') => {
          mkdirSync(join(root, 'runtime'), { recursive: true })
          mkdirSync(join(root, 'documents', 'active'), { recursive: true })
          mkdirSync(join(root, 'documents', 'archived'), { recursive: true })
          writeFileSync(join(root, 'runtime', 'memories.json'), JSON.stringify({ version: 1, entries: makeEntries(side) }, null, 2))
          const docs = Array.from({ length: Math.min(n, 30) }, (_, i) => {
            const id = `doc-${i}`
            const body = `Document ${i} body on ${side} covering subsystem ${i}.`
            const contentHash = sha256(body)
            const filename = `doc-${i}.md`
            const md = `---\nid: ${JSON.stringify(id)}\ntitle: "Doc ${i}"\n---\n${body}\n`
            const bytes = Buffer.from(md, 'utf8')
            writeFileSync(join(root, 'documents', 'active', filename), bytes)
            return {
              id,
              filename,
              relativePath: `documents/active/${filename}`,
              title: `Doc ${i}`,
              description: `Description ${i}`,
              status: 'active' as const,
              revision: 1,
              contentHash,
              sizeBytes: bytes.length,
              sourcePaths: [],
              memoryBodyIds: [],
              sessionIds: [],
              createdAt: '2026-10-03T00:00:00.000Z',
              updatedAt: '2026-10-03T00:00:00.000Z',
              lastAccessedAt: '2026-10-03T00:00:00.000Z',
            }
          })
          writeFileSync(join(root, 'documents', 'index.json'), JSON.stringify({ version: 1, documents: docs }, null, 2))
        }
        seedRoot(rootA, 'A')
        seedRoot(rootB, 'B')

        const cfg = resolveConfig({
          cliPath: '/fake/mnemon',
          dataDir: rootA,
          storageScope: 'custom',
          runtimeMemory: { memoryLimitBytes: Math.max(512, n * 120), userLimitBytes: 16384 },
        })
        const bigCfg = resolveConfig({
          cliPath: '/fake/mnemon',
          dataDir: rootA,
          storageScope: 'custom',
          runtimeMemory: { memoryLimitBytes: 65536, userLimitBytes: 16384 },
        })
        const packB = new MnemonPackManager(createStorageRoot({ dataDir: rootB, storageScope: 'custom' }), bigCfg)
        const exportedB = await packB.exportPack('full', { stamp: true })
        const tombstones = Array.from({ length: Math.min(n, 25) }, (_, i) => ({
          target: 'memory' as const,
          contentHash: sha256(`memory\0Deleted obsolete entry ${i}`),
          deletedAt: '2026-10-04T00:00:00.000Z',
        }))

        const syncInstance = new MnemonGitSync(
          createStorageRoot({ dataDir: rootA, storageScope: 'custom' }),
          { ...bigCfg, syncEnabled: true },
          new MnemonPackManager(createStorageRoot({ dataDir: rootA, storageScope: 'custom' }), bigCfg),
          async () => ({ stdout: 'git version 2.44.0\n', stderr: '', exitCode: 0, timedOut: false }),
        )
        const internalSync = syncInstance as unknown as {
          requireRepository: () => { repoUrl: string; branch: string; subdir: string; authorName: string; authorEmail: string }
          readRemote: () => Promise<{
            commit: string
            manifest: typeof exportedB.manifest
            tombstones: typeof tombstones
            files: Record<string, Uint8Array>
            archive: Uint8Array
          }>
        }
        const archiveBytes = Buffer.from(exportedB.base64, 'base64')
        const { unzipSync } = await import('fflate')
        const unzippedB = unzipSync(archiveBytes)
        internalSync.requireRepository = () => ({
          repoUrl: 'https://example.com/repo.git',
          branch: 'main',
          subdir: 'mnemon/',
          authorName: 'Mnemon',
          authorEmail: 'mnemon@example.com',
        })
        internalSync.readRemote = async () => ({
          commit: 'a'.repeat(40),
          manifest: exportedB.manifest,
          tombstones,
          files: unzippedB,
          archive: archiveBytes,
        })

        let utf8Encodes = 0
        let toLowerCalls = 0
        const origEncode = TextEncoder.prototype.encode
        const origLower = String.prototype.toLowerCase
        const encSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (this: TextEncoder, input?: string) {
          utf8Encodes += 1
          return origEncode.call(this, input)
        })
        const lowSpy = vi.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (this: string) {
          toLowerCalls += 1
          return origLower.call(this)
        })
        try {
          const targetRoot = join(dir, `merge-${n}`)
          seedRoot(targetRoot, 'A')
          const packMerge = new MnemonPackManager(createStorageRoot({ dataDir: targetRoot, storageScope: 'custom' }), cfg)
          const imported = await packMerge.importPack(exportedB.base64, { mode: 'merge', tombstones: { version: 1, tombstones } })
          expect(imported.imported).toBe(true)
          const diff = await syncInstance.diff()
          if (n >= 10) expect(diff.conflicts.length).toBeGreaterThan(0)
        } finally {
          encSpy.mockRestore()
          lowSpy.mockRestore()
        }
        encodeByN.set(n, utf8Encodes)
        lowerByN.set(n, toLowerCalls)
      }

      expect(lowerByN.get(1)).toBe(0)
      expect(lowerByN.get(10)).toBe(12)
      expect(lowerByN.get(100)).toBe(132)
      expect(encodeByN.get(100)!).toBeLessThanOrEqual(encodeByN.get(10)! * 10)

      const sampleEntries: StoredRuntimeEntry[] = [
        { content: 'Alpha fact', target: 'memory', importance: 'normal', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-02T00:00:00.000Z' },
        { content: 'Beta fact', target: 'memory', importance: 'normal', created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-05T00:00:00.000Z' },
      ]
      const sampleTombstones = [
        { target: 'memory' as const, contentHash: sha256('memory\0Alpha fact'), deletedAt: '2026-10-03T00:00:00.000Z' },
        { target: 'memory' as const, contentHash: sha256('memory\0Beta fact'), deletedAt: '2026-10-03T00:00:00.000Z' },
      ]
      const idx = createTombstoneIndex(sampleTombstones)
      for (const entry of sampleEntries) {
        expect(idx.covers(entry)).toBe(sampleTombstones.some(t => tombstoneCovers(t, entry)))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves browser-safe wire DTO exports on src/host/protocol.ts', () => {
    expect(typeof hostProtocol.memoryTool).toBe('function')
    expect(typeof hostProtocol.memoryTools).toBe('function')
    expect(typeof hostProtocol.namedToolInstance).toBe('function')
    expect(Array.isArray(hostProtocol.MNEMON_PACK_COMPONENTS)).toBe(true)
    expect('MnemonPackManager' in hostProtocol).toBe(false)
    expect('MnemonGitSync' in hostProtocol).toBe(false)
  })
})
