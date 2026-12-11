// @vitest-environment jsdom
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createElement, useEffect } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MnemonClient } from '../src/client/api.ts'
import { componentCopy } from '../src/client/component-copy.ts'
import { componentModel, relationsOf, sourceOf, switchPlan, unmetRequirements } from '../src/client/component-model.ts'
import { ComponentOptions } from '../src/client/component-options.tsx'
import { CompositionBoard, type LayerSettings } from '../src/client/CompositionBoard.tsx'
import type { MnemonSessionListState, MnemonSessionSummary } from '../src/client/dsh-context.ts'
import { localeFallbackChain, pickLocalizedText, resolveMnemonLocale, type LocaleSelection } from '../src/client/localized-text.ts'
import { translateEn } from '../src/client/locales.ts'
import { MnemonReviewSection } from '../src/client/MnemonReviewSection.tsx'
import { turnItems } from '../src/client/MnemonTurnTail.tsx'
import { invalidateSkillActivity, SkillTurnTail } from '../src/client/SkillTurnTail.tsx'
import type { MemorySourcePageEntry } from '../src/client/source-pages.tsx'
import { createScopedUseSessions, scopeSubagentTokenUsage } from '../src/client/subagent-token-usage.tsx'
import { useSourceCatalog } from '../src/client/use-source-catalog.ts'
import { useWorkspaceNavigation } from '../src/client/use-workspace-navigation.ts'
import { MnemonViewStore, reconfiguredEntries, switchedEntries } from '../src/client/view-store.ts'
import type {
  ClientConnectionHandle,
  MemorySourceManagementCatalog,
  MemorySourceManagementInstance,
  MnemonReviewEntry,
  SkillActivitySnapshot,
  TurnMemoryActivity,
} from '../src/host/protocol.ts'
import type { MemoryPluginEntryView, MemoryViewDashboard } from '../src/host/view-protocol.ts'

globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
} as unknown as typeof ResizeObserver

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SIZES = [1, 10, 100] as const

interface TimingRecord {
  name: string
  n: number
  iterations: number
  medianMs: number
  p95Ms: number
}

async function measureTiming(
  timings: TimingRecord[],
  name: string,
  n: number,
  iterations: number,
  run: () => unknown | Promise<unknown>,
  prepare?: () => void | Promise<void>,
): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await prepare?.()
    await run()
  }
  await new Promise<void>(done => setImmediate(done))
  const samples: number[] = []
  for (let sample = 0; sample < 9; sample += 1) {
    let elapsed = 0
    for (let i = 0; i < iterations; i += 1) {
      await prepare?.()
      const start = performance.now()
      await run()
      elapsed += performance.now() - start
    }
    samples.push(elapsed / iterations)
    await new Promise<void>(done => setImmediate(done))
  }
  const sorted = [...samples].sort((a, b) => a - b)
  timings.push({
    name,
    n,
    iterations,
    medianMs: Number(sorted[4]!.toFixed(4)),
    p95Ms: Number(sorted[8]!.toFixed(4)),
  })
}

function createSessionSummary(index: number, tick = 0, counter?: { projectionReads: number }): MnemonSessionSummary {
  const usage = {
    uncachedInputTokens: 100 + index + tick,
    outputTokens: 20 + tick,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
  }
  const rawProjections: Record<string, unknown> = {
    tokenUsage: { uncachedInputTokens: 9000, outputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0 },
    mnemonSubagentTokenUsage: usage,
  }
  const projectionValues = counter === undefined
    ? rawProjections
    : new Proxy(rawProjections, {
        get(target, prop, receiver) {
          if (prop === 'mnemonSubagentTokenUsage') counter.projectionReads += 1
          return Reflect.get(target, prop, receiver)
        },
      })
  return {
    id: `session-${index}`,
    displayTitle: `Subagent ${index}`,
    origin: 'subagent',
    parentId: 'parent-root',
    running: false,
    blank: false,
    updatedAt: 1000 + tick,
    projectionValues: projectionValues as NonNullable<MnemonSessionSummary['projectionValues']>,
  }
}

function buildSessionState(n: number, counter?: { projectionReads: number }): MnemonSessionListState {
  const ids: string[] = []
  const byId: Record<string, MnemonSessionSummary> = {}
  for (let i = 0; i < n; i += 1) {
    const id = `session-${i}`
    const summary = createSessionSummary(i, 0, counter)
    ids.push(id)
    byId[id] = summary
  }
  return {
    ids,
    current: 'session-0',
    phase: 'ready',
    subagentsByParent: {},
    byId,
  } as MnemonSessionListState
}

function wrapEntryProxy(entry: MemoryPluginEntryView, counter: { reads: number }): MemoryPluginEntryView {
  return new Proxy(entry, {
    get(target, prop, receiver) {
      if (prop === 'entryId' || prop === 'provides' || prop === 'requires' || prop === 'roles' || prop === 'typeId') {
        counter.reads += 1
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

function buildDashboard(n: number, counter?: { reads: number }): MemoryViewDashboard {
  const entries: MemoryPluginEntryView[] = []
  const sourceCount = Math.max(1, Math.ceil(n / 4))
  const mainEntry: MemoryPluginEntryView = {
    entryId: 'strategy-main',
    packageName: 'dsh-mnemon-strategy-default-three-tier',
    typeId: 'default-three-tier',
    roles: ['strategy'],
    label: { en: 'Three-Tier Strategy', 'zh-CN': '三层策略' },
    description: { en: 'Main strategy', 'zh-CN': '主策略' },
    fields: [],
    provides: [{ id: 'strategy', exclusive: false }, { id: 'strategy.default-three-tier', exclusive: false }],
    requires: ['source'],
    requiredBy: [],
    enabled: true,
    active: true,
    writable: true,
    config: { budget: 4096 },
  }
  entries.push(counter === undefined ? mainEntry : wrapEntryProxy(mainEntry, counter))
  for (let i = 0; i < sourceCount && entries.length < n; i += 1) {
    const cap = `source.cap-${i}`
    const sourceEntry: MemoryPluginEntryView = {
      entryId: `source-${i}`,
      packageName: `dsh-mnemon-source-layer-${i}`,
      typeId: `layer-${i}`,
      roles: ['source'],
      label: { en: `Source ${i}`, 'zh-CN': `数据源 ${i}` },
      description: { en: `Provides ${cap}`, 'zh-CN': `提供 ${cap}` },
      fields: [],
      provides: [{ id: 'source', exclusive: false }, { id: cap, exclusive: false }],
      requires: [],
      requiredBy: [],
      enabled: i % 3 !== 2 || sourceCount === 1,
      active: i % 3 !== 2 || sourceCount === 1,
      writable: true,
      config: { limit: 10 + i },
    }
    entries.push(counter === undefined ? sourceEntry : wrapEntryProxy(sourceEntry, counter))
  }
  let extIndex = 0
  while (entries.length < n) {
    const capIndex = extIndex % sourceCount
    const extEntry: MemoryPluginEntryView = {
      entryId: `ext-${extIndex}`,
      packageName: `dsh-mnemon-ext-${extIndex}`,
      typeId: `ext-${extIndex}`,
      roles: ['strategy-extension'],
      slot: `slot-${extIndex % Math.max(1, Math.ceil(n / 3))}`,
      strategyTypeId: 'default-three-tier',
      label: { en: `Extension ${extIndex}`, 'zh-CN': `扩展 ${extIndex}` },
      description: { en: `Enhancement ${extIndex}`, 'zh-CN': `增强 ${extIndex}` },
      fields: [],
      provides: [{ id: `ext.cap-${extIndex % Math.max(1, Math.ceil(n / 2))}`, exclusive: extIndex % 4 === 0 }],
      requires: ['strategy', `source.cap-${capIndex}`],
      requiredBy: [],
      enabled: extIndex % 2 === 0,
      active: extIndex % 2 === 0,
      writable: true,
      config: { weight: extIndex },
    }
    entries.push(counter === undefined ? extEntry : wrapEntryProxy(extEntry, counter))
    extIndex += 1
  }
  return {
    revision: 'rev-1',
    writable: true,
    strategyTypeId: 'default-three-tier',
    entries,
    sources: Array.from({ length: sourceCount }, (_, i) => ({
      sourceInstanceKey: `layer-${i}/default`,
      sourceTypeId: `layer-${i}`,
      packageName: `dsh-mnemon-source-layer-${i}`,
      role: i % 2 === 0 ? 'working-context' : 'durable-evidence',
      label: `Source ${i}`,
    })),
    diagnostics: [],
    pluginInstallation: { supported: false, suggestions: [] },
  }
}

describe('WebUI client complexity and snapshot stability across n=1, 10, 100', () => {
  it('enforces O(n) / O(1) structural work bounds and reference-stable derived snapshots', async () => {
    const outputPath = process.env.MNEMON_CLIENT_PERF_OUTPUT
    const captureTimings = outputPath !== undefined
    const workCounts: Record<string, unknown>[] = []
    const timings: TimingRecord[] = []

    for (const n of SIZES) {
      {
        const counter = { projectionReads: 0 }
        const initial = buildSessionState(n, counter)
        const scoped1 = scopeSubagentTokenUsage(initial)
        counter.projectionReads = 0
        const updated0 = createSessionSummary(0, 1, counter)
        const nextState: MnemonSessionListState = {
          ...initial,
          byId: { ...initial.byId, ['session-0']: updated0 },
        }
        const scoped2 = scopeSubagentTokenUsage(nextState)
        const incrementalReads = counter.projectionReads
        let allocatedSummaries = 0
        let unchangedStableCount = 0
        for (let i = 0; i < n; i += 1) {
          const id = `session-${i}`
          if (!Object.is(scoped1.byId[id], scoped2.byId[id])) allocatedSummaries += 1
          else if (i > 0) unchangedStableCount += 1
        }
        counter.projectionReads = 0
        const metaUpdatedState: MnemonSessionListState = { ...nextState, current: 'parent-root' }
        const scoped3 = scopeSubagentTokenUsage(metaUpdatedState)
        const sameByIdReads = counter.projectionReads
        const sameByIdStable = Object.is(scoped2.byId, scoped3.byId)
        const baseHook: SnapshotSelectorHook<MnemonSessionListState> = selector => selector(scoped2)
        const hookReferenceStable = Object.is(createScopedUseSessions(baseHook), createScopedUseSessions(baseHook))

        expect(incrementalReads).toBe(2)
        expect(allocatedSummaries).toBe(1)
        expect(unchangedStableCount).toBe(n - 1)
        expect(sameByIdReads).toBe(0)
        expect(sameByIdStable).toBe(true)
        expect(hookReferenceStable).toBe(true)

        workCounts.push({
          benchmark: 'subagentTokenUsage',
          n,
          incrementalReads,
          allocatedSummaries,
          unchangedStableCount,
          sameByIdReads,
          sameByIdStable,
          hookReferenceStable,
        })

        if (captureTimings) {
          const plainInitial = buildSessionState(n)
          scopeSubagentTokenUsage(plainInitial)
          let tick = 1
          let preparedState = plainInitial
          await measureTiming(
            timings,
            'subagentTokenUsage.incremental',
            n,
            200,
            () => scopeSubagentTokenUsage(preparedState),
            () => {
              tick += 1
              preparedState = {
                ...plainInitial,
                byId: { ...plainInitial.byId, ['session-0']: createSessionSummary(0, tick) },
              }
            },
          )
        }
      }

      {
        const counter = { reads: 0 }
        const proxiedDashboard = buildDashboard(n, counter)
        componentModel(proxiedDashboard)
        for (const entry of proxiedDashboard.entries) {
          if (entry.roles.includes('source') && entry.typeId !== undefined) sourceOf(proxiedDashboard, entry.typeId)
          relationsOf(proxiedDashboard, entry)
          unmetRequirements(proxiedDashboard, entry)
          switchPlan(proxiedDashboard, entry, !entry.enabled)
        }
        const graphProjectionReads = counter.reads

        const renderCounter = { reads: 0 }
        const renderDashboard = buildDashboard(n, renderCounter)
        const store = new MnemonViewStore(undefined)
        const view = {
          store,
          state: { status: 'ready' as const, dashboard: renderDashboard, working: null, failure: null, change: null },
        }
        const layers: LayerSettings = { set: async () => {} }
        const mounted = render(
          createElement(CompositionBoard, {
            view,
            system: null,
            layers,
            readOnly: false,
            language: 'en',
            t: translateEn,
          }),
        )
        const initialRenderReads = renderCounter.reads
        renderCounter.reads = 0
        if (n > 8) {
          const search = mounted.container.querySelector('input[type="search"]')!
          fireEvent.change(search, { target: { value: 'ext-0' } })
        } else {
          mounted.rerender(
            createElement(CompositionBoard, {
              view,
              system: null,
              layers,
              readOnly: false,
              systemPending: true,
              language: 'en',
              t: translateEn,
            }),
          )
        }
        const filterRerenderReads = renderCounter.reads
        mounted.unmount()

        expect(graphProjectionReads).toBeLessThanOrEqual(8 * n)
        expect(initialRenderReads).toBeLessThanOrEqual(15 * n)
        expect(filterRerenderReads).toBeLessThanOrEqual(n)

        workCounts.push({
          benchmark: 'componentModelAndBoard',
          n,
          graphProjectionReads,
          initialRenderReads,
          filterRerenderReads,
        })

        if (captureTimings) {
          let freshDashboard = buildDashboard(n)
          await measureTiming(
            timings,
            'componentModel.boardProjection',
            n,
            n === 100 ? 15 : 60,
            () => {
              componentModel(freshDashboard)
              for (const entry of freshDashboard.entries) {
                if (entry.roles.includes('source') && entry.typeId !== undefined) sourceOf(freshDashboard, entry.typeId)
                relationsOf(freshDashboard, entry)
                unmetRequirements(freshDashboard, entry)
                switchPlan(freshDashboard, entry, !entry.enabled)
              }
            },
            () => {
              freshDashboard = buildDashboard(n)
            },
          )

          let plainBoardDashboard = buildDashboard(n)
          await measureTiming(
            timings,
            'compositionBoard.render',
            n,
            n === 100 ? 8 : 25,
            () => {
              const instance = render(
                createElement(CompositionBoard, {
                  view: {
                    store,
                    state: { status: 'ready' as const, dashboard: plainBoardDashboard, working: null, failure: null, change: null },
                  },
                  system: null,
                  layers,
                  readOnly: false,
                  language: 'en',
                  t: translateEn,
                }),
              )
              instance.unmount()
            },
            () => {
              plainBoardDashboard = buildDashboard(n)
            },
          )

          const retainedDashboard = buildDashboard(n)
          const retainedView = {
            store,
            state: { status: 'ready' as const, dashboard: retainedDashboard, working: null, failure: null, change: null },
          }
          const retainedBoard = render(
            createElement(CompositionBoard, {
              view: retainedView,
              system: null,
              layers,
              readOnly: false,
              language: 'en',
              t: translateEn,
            }),
          )
          let filterToggle = false
          await measureTiming(
            timings,
            'compositionBoard.rerenderSameDashboard',
            n,
            n === 100 ? 20 : 50,
            () => {
              filterToggle = !filterToggle
              if (n > 8) {
                const search = retainedBoard.container.querySelector('input[type="search"]')!
                fireEvent.change(search, { target: { value: filterToggle ? 'ext-0' : '' } })
              } else {
                retainedBoard.rerender(
                  createElement(CompositionBoard, {
                    view: retainedView,
                    system: null,
                    layers,
                    readOnly: false,
                    systemPending: filterToggle,
                    language: 'en',
                    t: translateEn,
                  }),
                )
              }
            },
          )
          retainedBoard.unmount()
        }
      }

      {
        const countBefore = { reads: 0 }
        const countAfter = { reads: 0 }
        const before = buildDashboard(n, countBefore)
        const afterRaw = buildDashboard(n)
        const afterEntries = afterRaw.entries.map((entry, idx) => {
          const base = before.entries[idx]!
          if (idx === n - 1) {
            return wrapEntryProxy({ ...entry, enabled: !base.enabled, config: { ...entry.config, changed: 1 } }, countAfter)
          }
          return wrapEntryProxy({ ...entry, config: base.config }, countAfter)
        })
        const after: MemoryViewDashboard = { ...afterRaw, revision: 'rev-2', entries: afterEntries }
        countBefore.reads = 0
        countAfter.reads = 0
        const stringifySpy = vi.spyOn(JSON, 'stringify')
        const switched = switchedEntries(before, after)
        const reconfigured = reconfiguredEntries(before, after)
        const diffReads = countBefore.reads + countAfter.reads
        const stringifyCalls = stringifySpy.mock.calls.length
        stringifySpy.mockRestore()

        expect(switched).toHaveLength(1)
        expect(reconfigured).toHaveLength(1)
        expect(diffReads).toBe(3 * n)
        expect(stringifyCalls).toBe(0)

        workCounts.push({
          benchmark: 'viewStoreDiff',
          n,
          diffReads,
          stringifyCalls,
        })

        if (captureTimings) {
          let plainBefore = buildDashboard(n)
          let plainAfter = buildDashboard(n)
          await measureTiming(
            timings,
            'viewStore.diff',
            n,
            200,
            () => {
              switchedEntries(plainBefore, plainAfter)
              reconfiguredEntries(plainBefore, plainAfter)
            },
            () => {
              plainBefore = buildDashboard(n)
              const entries = plainBefore.entries.map((entry, idx) =>
                idx === n - 1 ? { ...entry, enabled: !entry.enabled, config: { ...entry.config, changed: 1 } } : { ...entry },
              )
              plainAfter = { ...plainBefore, revision: 'rev-2', entries }
            },
          )
        }
      }

      {
        let activityTurnReads = 0
        const activities: TurnMemoryActivity[] = Array.from({ length: n }, (_, i) => {
          const raw: TurnMemoryActivity = {
            turn: i + 1,
            count: 1,
            names: ['mnemon_recall'],
            recalls: 1,
            writes: 0,
            documentSearches: 0,
            inspections: 0,
            failures: 0,
            retrieved: [],
            writebacks: [],
          }
          return new Proxy(raw, {
            get(target, prop, receiver) {
              if (prop === 'turn') activityTurnReads += 1
              return Reflect.get(target, prop, receiver)
            },
          })
        })
        const connection = {
          isLoopback: true,
          rpc: {
            call: vi.fn(async () => ({ ok: true as const, value: { cursor: n, activities } })),
          },
        } as unknown as ClientConnectionHandle
        const client = new MnemonClient(connection, `perf-session-${n}`)
        await client.turnActivity(1, n)
        activityTurnReads = 0
        for (let turn = 1; turn <= n; turn += 1) {
          const found = await client.turnActivity(turn, n)
          expect(found?.count).toBe(1)
        }

        const uniqueCount = Math.max(1, Math.ceil(n / 2))
        const retrievedItems = Array.from({ length: n }, (_, i) => ({
          id: `mem-${i}`,
          title: 'Space',
          excerpt: `Recalled fact ${i % uniqueCount}`,
        }))
        const activityForItems = {
          retrieved: [
            {
              callId: 'c1',
              toolName: 'mnemon_recall',
              operationId: 'recall',
              sourceTypeId: 'memory-spaces',
              items: retrievedItems,
            },
          ],
        }
        let somePredicateChecks = 0
        const originalSome = Array.prototype.some
        Array.prototype.some = function (predicate, thisArg) {
          return originalSome.call(
            this,
            (element, index, array) => {
              somePredicateChecks += 1
              return predicate.call(thisArg, element, index, array)
            },
            thisArg,
          )
        }
        let deduplicatedCount = 0
        try {
          deduplicatedCount = turnItems(activityForItems).get('mnemon_recall')?.length ?? 0
        } finally {
          Array.prototype.some = originalSome
        }

        expect(deduplicatedCount).toBe(uniqueCount)
        expect(activityTurnReads).toBe(0)
        expect(somePredicateChecks).toBe(0)

        workCounts.push({
          benchmark: 'turnTailActivity',
          n,
          cachedTurnLookupReads: activityTurnReads,
          turnItemsLinearChecks: somePredicateChecks,
        })

        if (captureTimings) {
          const plainActivities: TurnMemoryActivity[] = Array.from({ length: n }, (_, i) => ({
            turn: i + 1,
            count: 1,
            names: ['mnemon_recall'],
            recalls: 1,
            writes: 0,
            documentSearches: 0,
            inspections: 0,
            failures: 0,
            retrieved: [],
            writebacks: [],
          }))
          const plainConnection = {
            isLoopback: true,
            rpc: {
              call: async () => ({ ok: true as const, value: { cursor: n, activities: plainActivities } }),
            },
          } as unknown as ClientConnectionHandle
          const plainClient = new MnemonClient(plainConnection, `bench-session-${n}`)
          await plainClient.turnActivity(1, n)
          await measureTiming(
            timings,
            'turnTail.lookupAndDedup',
            n,
            150,
            async () => {
              for (let turn = 1; turn <= n; turn += 1) {
                await plainClient.turnActivity(turn, n)
              }
              turnItems(activityForItems)
            },
          )
        }
      }

      {
        const prevIdle = globalThis.requestIdleCallback
        const prevCancelIdle = globalThis.cancelIdleCallback
        globalThis.requestIdleCallback = ((cb: IdleRequestCallback) => {
          let cancelled = false
          queueMicrotask(() => {
            if (!cancelled) cb({ didTimeout: false, timeRemaining: () => 50 })
          })
          return (() => {
            cancelled = true
          }) as unknown as number
        }) as typeof requestIdleCallback
        globalThis.cancelIdleCallback = ((id: number) => {
          if (typeof id === 'function') (id as unknown as () => void)()
        }) as typeof cancelIdleCallback

        try {
          let turnFieldReads = 0
          let pollStep = 0
          const makeSkillSnapshot = (step: number, proxied: boolean): SkillActivitySnapshot => {
            const turns = Array.from({ length: n }, (_, i) => {
              const item = { turn: i + 1, skills: [{ name: `skill-${i}`, by: 'model' as const }] }
              return !proxied
                ? item
                : new Proxy(item, {
                    get(target, prop, receiver) {
                      if (prop === 'turn') turnFieldReads += 1
                      return Reflect.get(target, prop, receiver)
                    },
                  })
            })
            const reviews = Array.from({ length: n }, (_, i) => {
              const item = {
                turn: i + 1,
                state: (i === n - 1 && step % 2 === 1 ? 'reviewing' : 'nothing') as 'reviewing' | 'nothing',
                suggestions: [],
              }
              return !proxied
                ? item
                : new Proxy(item, {
                    get(target, prop, receiver) {
                      if (prop === 'turn') turnFieldReads += 1
                      return Reflect.get(target, prop, receiver)
                    },
                  })
            })
            return { available: true, turns, reviews }
          }

          const connection = {
            isLoopback: true,
            rpc: {
              call: vi.fn(async () => ({ ok: true as const, value: makeSkillSnapshot(pollStep, true) })),
            },
          } as unknown as ClientConnectionHandle
          const localeSnapshot = { active: 'en', locales: [], revision: 0 }
          const localeRuntime = { getSnapshot: () => localeSnapshot, subscribe: () => () => {} }
          let translateCalls = 0
          const countingT = (key: Parameters<typeof translateEn>[0], params?: Record<string, unknown>) => {
            translateCalls += 1
            return translateEn(key, params)
          }
          const turnObjects = Array.from({ length: n }, (_, i) => ({ turn: i + 1, status: 'closed' as const }))
          const view = render(
            createElement(
              'div',
              null,
              ...turnObjects.map(turnObj =>
                createElement(SkillTurnTail, {
                  key: turnObj.turn,
                  turn: turnObj,
                  seq: 1,
                  sessionId: `skill-session-${n}`,
                  connection,
                  localeRuntime,
                  t: countingT,
                }),
              ),
            ),
          )
          await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
          })
          const initialTurnReads = turnFieldReads
          turnFieldReads = 0
          translateCalls = 0
          pollStep = 1
          await act(async () => {
            invalidateSkillActivity(connection)
            await Promise.resolve()
            await Promise.resolve()
          })
          const pollUpdateTurnReads = turnFieldReads
          const pollUpdateTranslateCalls = translateCalls
          view.unmount()

          expect(initialTurnReads).toBe(2 * n)
          expect(pollUpdateTurnReads).toBe(2 * n)
          expect(pollUpdateTranslateCalls).toBe(3)

          workCounts.push({
            benchmark: 'skillTurnTailPoll',
            n,
            initialTurnReads,
            pollUpdateTurnReads,
            pollUpdateTranslateCalls,
          })

          if (captureTimings) {
            let benchStep = 0
            const plainSkillConn = {
              isLoopback: true,
              rpc: {
                call: async () => ({ ok: true as const, value: makeSkillSnapshot(benchStep, false) }),
              },
            } as unknown as ClientConnectionHandle
            const benchView = render(
              createElement(
                'div',
                null,
                ...turnObjects.map(turnObj =>
                  createElement(SkillTurnTail, {
                    key: turnObj.turn,
                    turn: turnObj,
                    seq: 1,
                    sessionId: `skill-bench-${n}`,
                    connection: plainSkillConn,
                    localeRuntime,
                    t: translateEn,
                  }),
                ),
              ),
            )
            await act(async () => {
              await Promise.resolve()
              await Promise.resolve()
            })
            await measureTiming(
              timings,
              'skillTurnTail.pollUpdate',
              n,
              n === 100 ? 25 : 60,
              async () => {
                benchStep += 1
                await act(async () => {
                  invalidateSkillActivity(plainSkillConn)
                  await Promise.resolve()
                  await Promise.resolve()
                })
              },
            )
            benchView.unmount()
          }
        } finally {
          globalThis.requestIdleCallback = prevIdle
          globalThis.cancelIdleCallback = prevCancelIdle
        }
      }

      {
        let pageTypeReads = 0
        const makeCatalogSources = (): MemorySourceManagementInstance[] =>
          Array.from({ length: n }, (_, i) => ({
            sourceTypeId: `source-${i}`,
            sourceInstanceKey: `source-${i}/default`,
            packageName: `dsh-mnemon-source-${i}`,
            revision: 'r1',
            availability: 'ready',
            role: 'durable-evidence',
            capabilities: ['read'],
            management: { label: `Source ${i}`, description: `Desc ${i}` },
          }))
        const pageEntries: MemorySourcePageEntry[] = Array.from({ length: n }, (_, i) => {
          const raw: MemorySourcePageEntry = {
            id: `source-${i}/main`,
            sourceTypeId: `source-${i}`,
            pageId: 'main',
            label: `Source ${i}`,
            order: i,
          }
          return new Proxy(raw, {
            get(target, prop, receiver) {
              if (prop === 'sourceTypeId') pageTypeReads += 1
              return Reflect.get(target, prop, receiver)
            },
          })
        })
        const connection = {
          isLoopback: true,
          rpc: {
            call: vi.fn(async (): Promise<{ ok: true; value: MemorySourceManagementCatalog }> => ({
              ok: true,
              value: { generationId: 'gen-1', sources: makeCatalogSources() },
            })),
          },
        } as unknown as ClientConnectionHandle
        const client = new MnemonClient(connection, 's1', 'w1')
        const stopped = new Set<string>()
        const disabled = new Set<string>()
        const noop = () => {}
        const sourceName = (id: string, fallback?: string) => fallback ?? id

        const captures: Array<{
          sourceInstances: MemorySourceManagementInstance[]
          sourceManagementClients: Map<string, unknown>
          navCount: number
        }> = []

        function Harness({ rev, tick }: { rev: number; tick: number }) {
          const cat = useSourceCatalog(client, client, rev, 'ctx-1', pageEntries, true)
          const nav = useWorkspaceNavigation({
            sessionId: 's1',
            viewContextKey: 'ctx-1',
            resetViewportScroll: noop,
            sourceCatalog: cat.sourceCatalog,
            sourcePageEntries: pageEntries,
            visibleSourcePages: cat.visibleSourcePages,
            managedSourceTypes: cat.managedSourceTypes,
            stoppedTypes: stopped,
            disabledTypes: disabled,
            dashboard: null,
            sourceName,
            showWorkspaceToast: noop,
          })
          useEffect(() => {
            captures.push({
              sourceInstances: cat.sourceInstances,
              sourceManagementClients: cat.sourceManagementClients,
              navCount: nav.sourceNavigationEntries.length + tick * 0,
            })
          })
          return null
        }

        const mounted = render(createElement(Harness, { rev: 0, tick: 0 }))
        mounted.rerender(createElement(Harness, { rev: 0, tick: 1 }))
        const emptyInstancesStable = Object.is(captures[0]!.sourceInstances, captures[1]!.sourceInstances)
        pageTypeReads = 0
        await act(async () => {
          await Promise.resolve()
        })
        const readyCapture1 = captures.at(-1)!
        const projectionPageTypeReads = pageTypeReads
        mounted.rerender(createElement(Harness, { rev: 1, tick: 2 }))
        await act(async () => {
          await Promise.resolve()
        })
        const readyCapture2 = captures.at(-1)!
        const clientsMapStableOnRefresh = Object.is(readyCapture1.sourceManagementClients, readyCapture2.sourceManagementClients)
        mounted.unmount()

        expect(projectionPageTypeReads).toBe(2 * n)
        expect(emptyInstancesStable).toBe(true)
        expect(clientsMapStableOnRefresh).toBe(true)

        workCounts.push({
          benchmark: 'sourceCatalogAndNav',
          n,
          projectionPageTypeReads,
          emptyInstancesStable,
          clientsMapStableOnRefresh,
        })

        if (captureTimings) {
          const plainPages: MemorySourcePageEntry[] = Array.from({ length: n }, (_, i) => ({
            id: `source-${i}/main`,
            sourceTypeId: `source-${i}`,
            pageId: 'main',
            label: `Source ${i}`,
            order: i,
          }))
          const benchConn = {
            isLoopback: true,
            rpc: {
              call: async (): Promise<{ ok: true; value: MemorySourceManagementCatalog }> => ({
                ok: true,
                value: { generationId: 'gen-1', sources: makeCatalogSources() },
              }),
            },
          } as unknown as ClientConnectionHandle
          const benchClient = new MnemonClient(benchConn, 's1', 'w1')
          function BenchHarness({ rev }: { rev: number }) {
            const cat = useSourceCatalog(benchClient, benchClient, rev, 'ctx-bench', plainPages, true)
            useWorkspaceNavigation({
              sessionId: 's1',
              viewContextKey: 'ctx-bench',
              resetViewportScroll: noop,
              sourceCatalog: cat.sourceCatalog,
              sourcePageEntries: plainPages,
              visibleSourcePages: cat.visibleSourcePages,
              managedSourceTypes: cat.managedSourceTypes,
              stoppedTypes: stopped,
              disabledTypes: disabled,
              dashboard: null,
              sourceName,
              showWorkspaceToast: noop,
            })
            return null
          }
          let rev = 0
          const navBench = render(createElement(BenchHarness, { rev: 0 }))
          await act(async () => {
            await Promise.resolve()
          })
          await measureTiming(
            timings,
            'sourceCatalogAndNav.project',
            n,
            60,
            async () => {
              rev += 1
              navBench.rerender(createElement(BenchHarness, { rev }))
              await act(async () => {
                await Promise.resolve()
              })
            },
          )
          navBench.unmount()
        }
      }

      {
        let localeEntryReads = 0
        const locales = Array.from({ length: n }, (_, i) => {
          const item = {
            id: i === 0 ? 'custom-0' : i === n - 1 ? 'fr' : `custom-${i}`,
            fallback: i === n - 1 ? 'en' : i + 1 === n - 1 ? 'fr' : `custom-${i + 1}`,
          }
          return new Proxy(item, {
            get(target, prop, receiver) {
              if (prop === 'id' || prop === 'fallback') localeEntryReads += 1
              return Reflect.get(target, prop, receiver)
            },
          })
        })
        const selection: LocaleSelection = { active: locales[0]!.id, locales }
        localeEntryReads = 0
        const chain1 = localeFallbackChain(selection)
        const chain2 = localeFallbackChain(selection)
        const chainReadsTwoCalls = localeEntryReads
        const chainReferenceStable = Object.is(chain1, chain2)

        let recordKeyReads = 0
        const descriptors = Array.from({ length: n }, (_, i) => {
          const makeMap = (prefix: string) =>
            new Proxy(
              {
                en: `${prefix} ${i}`,
                'zh-CN': `${prefix} ${i}`,
                ja: `${prefix} ${i}`,
                es: `${prefix} ${i}`,
                fr: `${prefix} FR ${i}`,
                de: `${prefix} ${i}`,
                ru: `${prefix} ${i}`,
                pt: `${prefix} ${i}`,
              },
              {
                get(target, prop, receiver) {
                  if (typeof prop === 'string') recordKeyReads += 1
                  return Reflect.get(target, prop, receiver)
                },
              },
            )
          return { label: makeMap('Label'), description: makeMap('Hint') }
        })
        for (const descriptor of descriptors) componentCopy(descriptor, chain1)
        recordKeyReads = 0
        for (const descriptor of descriptors) {
          resolveMnemonLocale(chain1)
          componentCopy(descriptor, chain1)
          pickLocalizedText(descriptor.label, chain1)
        }
        const secondPassRecordReads = recordKeyReads

        expect(chainReadsTwoCalls).toBe(2 * n)
        expect(chainReferenceStable).toBe(true)
        expect(secondPassRecordReads).toBe(0)

        workCounts.push({
          benchmark: 'localizedText',
          n,
          chainReadsTwoCalls,
          chainReferenceStable,
          secondPassRecordReads,
        })

        if (captureTimings) {
          const plainLocales = Array.from({ length: n }, (_, i) => ({
            id: i === 0 ? 'custom-0' : i === n - 1 ? 'fr' : `custom-${i}`,
            fallback: i === n - 1 ? 'en' : i + 1 === n - 1 ? 'fr' : `custom-${i + 1}`,
          }))
          const plainSelection: LocaleSelection = { active: plainLocales[0]!.id, locales: plainLocales }
          const plainDescriptors = Array.from({ length: n }, (_, i) => ({
            label: { en: `Label ${i}`, 'zh-CN': `标签 ${i}`, ja: `ラベル ${i}`, es: `Etiqueta ${i}`, fr: `Libellé ${i}`, de: `Name ${i}`, ru: `Метка ${i}`, pt: `Rótulo ${i}` },
            description: { en: `Hint ${i}`, 'zh-CN': `提示 ${i}`, ja: `ヒント ${i}`, es: `Pista ${i}`, fr: `Indice ${i}`, de: `Hinweis ${i}`, ru: `Подсказка ${i}`, pt: `Dica ${i}` },
          }))
          await measureTiming(
            timings,
            'localizedText.resolveAndCopy',
            n,
            200,
            () => {
              const chain = localeFallbackChain(plainSelection)
              resolveMnemonLocale(chain)
              for (const descriptor of plainDescriptors) componentCopy(descriptor, chain)
            },
          )
        }
      }

      {
        let sourceReads = 0
        const sources = Array.from({ length: n }, (_, i) =>
          new Proxy(
            {
              sourceInstanceKey: `layer-${i % Math.max(1, Math.ceil(n / 2))}/inst-${i}`,
              sourceTypeId: `layer-${i % Math.max(1, Math.ceil(n / 2))}`,
              packageName: `dsh-mnemon-source-layer-${i}`,
              role: 'durable-evidence',
              label: `Source ${i}`,
            },
            {
              get(target, prop, receiver) {
                if (prop === 'sourceInstanceKey' || prop === 'sourceTypeId') sourceReads += 1
                return Reflect.get(target, prop, receiver)
              },
            },
          ),
        )
        const selectedKeys = sources.map(s => s.sourceInstanceKey)
        sourceReads = 0
        const entryWithSourceList: MemoryPluginEntryView = {
          entryId: 'strategy-scoped',
          packageName: 'dsh-mnemon-strategy-scoped',
          typeId: 'scoped',
          roles: ['strategy'],
          label: { en: 'Scoped', 'zh-CN': '范围' },
          description: { en: '', 'zh-CN': '' },
          fields: [{ key: 'sourceKeys', input: 'source-list', label: { en: 'Sources', 'zh-CN': '数据源' } }],
          provides: [],
          requires: [],
          requiredBy: [],
          enabled: true,
          active: true,
          writable: true,
          config: { sourceKeys: selectedKeys },
        }
        const optRender = render(
          createElement(ComponentOptions, {
            entry: entryWithSourceList,
            name: 'Scoped',
            dashboard: { sources, entries: [] },
            language: 'en',
            t: translateEn,
            disabled: false,
            pending: false,
            onApply: async () => true,
          }),
        )
        const optionsSourceReads = sourceReads
        optRender.unmount()

        const opCount = Math.min(n, 25)
        let appliedOpElementReads = 0
        const reviewEntries: MnemonReviewEntry[] = Array.from({ length: n }, (_, i) => {
          const appliedRaw = i === 0
            ? Array.from({ length: Math.max(1, opCount - 1) }, (__, opIdx) => opIdx)
            : i % 4 === 0
              ? Array.from({ length: opCount }, (__, opIdx) => opIdx)
              : [0]
          const appliedOperations = i === 0
            ? new Proxy(appliedRaw, {
                get(target, prop, receiver) {
                  if (typeof prop === 'string' && /^\d+$/u.test(prop)) appliedOpElementReads += 1
                  return Reflect.get(target, prop, receiver)
                },
              })
            : appliedRaw
          return {
            id: `rev-${i}`,
            title: `Review ${i}`,
            summary: `Summary ${i}`,
            status: (i === 0 || i % 2 === 0 ? 'accepted' : 'pending') as 'accepted' | 'pending',
            createdAt: '2026-10-03T00:00:00.000Z',
            updatedAt: '2026-10-03T00:00:00.000Z',
            machine: { id: 'm1', label: 'Mac' },
            foreignMachines: [],
            operations: Array.from({ length: opCount }, (__, opIdx) => ({
              kind: 'runtime-add' as const,
              target: 'memory' as const,
              content: `Entry ${opIdx}`,
              importance: 'normal' as const,
              reason: 'sync',
            })),
            appliedOperations,
            opinions: [],
          }
        })
        const reviewClient = {
          reviewLedger: async () => ({ pending: Math.floor(n / 2), entries: reviewEntries }),
        } as unknown as MnemonClient

        const revRender = render(
          createElement(MnemonReviewSection, {
            client: reviewClient,
            disabled: false,
            t: translateEn,
          }),
        )
        await act(async () => {
          await Promise.resolve()
        })
        appliedOpElementReads = 0
        const expandButtons = revRender.container.querySelectorAll('button')
        for (const btn of expandButtons) {
          if (btn.textContent === 'Details') {
            fireEvent.click(btn)
            break
          }
        }
        const expandedAppliedReads = appliedOpElementReads
        revRender.unmount()

        expect(optionsSourceReads).toBe(2 * n)
        expect(expandedAppliedReads).toBeLessThanOrEqual(2 * opCount)

        workCounts.push({
          benchmark: 'optionsAndReview',
          n,
          optionsSourceReads,
          expandedAppliedReads,
        })

        if (captureTimings) {
          const plainSources = Array.from({ length: n }, (_, i) => ({
            sourceInstanceKey: `layer-${i % Math.max(1, Math.ceil(n / 2))}/inst-${i}`,
            sourceTypeId: `layer-${i % Math.max(1, Math.ceil(n / 2))}`,
            packageName: `dsh-mnemon-source-layer-${i}`,
            role: 'durable-evidence',
            label: `Source ${i}`,
          }))
          const plainEntry: MemoryPluginEntryView = {
            ...entryWithSourceList,
            config: { sourceKeys: plainSources.map(s => s.sourceInstanceKey) },
          }
          await measureTiming(
            timings,
            'secondaryViews.optionsAndReview',
            n,
            n === 100 ? 10 : 25,
            async () => {
              const v1 = render(
                createElement(ComponentOptions, {
                  entry: plainEntry,
                  name: 'Scoped',
                  dashboard: { sources: plainSources, entries: [] },
                  language: 'en',
                  t: translateEn,
                  disabled: false,
                  pending: false,
                  onApply: async () => true,
                }),
              )
              v1.unmount()
              const v2 = render(
                createElement(MnemonReviewSection, {
                  client: reviewClient,
                  disabled: false,
                  t: translateEn,
                }),
              )
              await act(async () => {
                await Promise.resolve()
              })
              v2.unmount()
            },
          )
        }
      }
    }

    if (outputPath !== undefined) {
      const target = resolve(outputPath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, `${JSON.stringify({ workCounts, timings }, null, 2)}\n`)
    }
  }, 120_000)
})
