import { describe, expect, it, vi } from 'vitest'
import type { HostAgent, HostSession, HostSessionEvent } from '../src/host/dsh.ts'
import { isLegacyMemoryTask } from '../src/host/task-continuation.ts'
import { archiveOrphanedIdleReviews, archiveTaskSession, cleanupAutomaticReview } from '../src/host/task-session-cleanup.ts'

function fixture(messages: Array<{ id: string; source: { kind: string } }> = []) {
  const events: HostSessionEvent[] = messages.map((message, seq) => ({ type: 'user/message', seq, data: { message } }))
  const session: HostSession = {
    seq: events.length, snapshotEvents: (from, to) => events.slice(from, to),
    eventAt: seq => events[seq], surface: { nodes: [] },
  }
  const archiveSession = vi.fn(async (_sessionId: string) => {})
  const registry = { archivedSessionIds: [] as string[], pinnedSessionIds: [] as string[], archiveSession }
  const host = { get: () => registry, agents: { get: vi.fn((): unknown => undefined) } }
  return { session, host, registry, archiveSession }
}

describe('archival of an owned completed task', () => {
  it('keeps a human takeover visible while exempting only the exact automatic review prompt', async () => {
    const f = fixture([{ id: 'review-prompt', source: { kind: 'user' } }])
    await expect(archiveTaskSession(f.host, 'task', f.session, 'review-prompt')).resolves.toBe(true)
    const continued = fixture([
      { id: 'review-prompt', source: { kind: 'user' } },
      { id: 'human-steer', source: { kind: 'user' } },
    ])
    await expect(archiveTaskSession(continued.host, 'task', continued.session, 'review-prompt')).resolves.toBe(false)
    expect(continued.archiveSession).not.toHaveBeenCalled()
  })

  it('preserves human-started roots, pinned tasks, and tasks resumed during disposal', async () => {
    const human = fixture([{ id: 'hello', source: { kind: 'user' } }])
    await expect(archiveTaskSession(human.host, 'task', human.session)).resolves.toBe(false)
    const pinned = fixture()
    pinned.registry.pinnedSessionIds.push('task')
    await expect(archiveTaskSession(pinned.host, 'task', pinned.session)).resolves.toBe(false)
    const resumed = fixture()
    resumed.host.agents.get.mockReturnValue({ id: 'task' })
    await expect(archiveTaskSession(resumed.host, 'task', resumed.session)).resolves.toBe(false)
    for (const f of [human, pinned, resumed]) expect(f.archiveSession).not.toHaveBeenCalled()
  })

  it('does not require archival support or turn an archival failure into a task failure', async () => {
    const f = fixture([{ id: 'instructions', source: { kind: 'plugin' } }])
    await expect(archiveTaskSession({}, 'task', f.session)).resolves.toBe(false)
    f.archiveSession.mockRejectedValueOnce(new Error('Host still reports activity'))
    await expect(archiveTaskSession(f.host, 'task', f.session)).resolves.toBe(false)
    await expect(archiveTaskSession(f.host, 'task', undefined)).resolves.toBe(false)
  })

  it('archives a review owner with injected user-kind digest messages only when explicitly allowed, while keeping pinned and live owners (#920)', async () => {
    const digest = [{ id: 'digest-1', source: { kind: 'user' } }]
    const guarded = fixture(digest)
    await expect(archiveTaskSession(guarded.host, 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000', guarded.session)).resolves.toBe(false)
    expect(guarded.archiveSession).not.toHaveBeenCalled()

    const allowed = fixture(digest)
    await expect(archiveTaskSession(allowed.host, 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000', allowed.session, undefined, { ignoreUserMessages: true })).resolves.toBe(true)
    expect(allowed.archiveSession).toHaveBeenCalledExactlyOnceWith('mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000')

    const pinned = fixture(digest)
    pinned.registry.pinnedSessionIds.push('mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000')
    await expect(archiveTaskSession(pinned.host, 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000', pinned.session, undefined, { ignoreUserMessages: true })).resolves.toBe(false)

    const live = fixture(digest)
    live.host.agents.get.mockReturnValue({ id: 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000' })
    await expect(archiveTaskSession(live.host, 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000', live.session, undefined, { ignoreUserMessages: true })).resolves.toBe(false)
    expect(pinned.archiveSession).not.toHaveBeenCalled()
    expect(live.archiveSession).not.toHaveBeenCalled()
  })
})

it('repairs only proven leftover idle-review records and their blank owners', async () => {
  const ids = Array.from({ length: 9 }, (_, index) => `mnemon-review-v1-01234567-89ab-4abc-8123-${String(index).padStart(12, '0')}`)
  const ownerId = 'mnemon-review-owner-v1-01234567-89ab-4abc-8123-000000000000'
  const prompt = { type: 'user/message', data: { id: 'mnemon-review-01234567-89ab-4abc-8123-000000000000', source: { kind: 'user' },
    content: [{ type: 'text', text: '[dsh-mnemon:delegated review]\nSynthetic task.' }] } }
  const readSession = vi.fn(async (id: string) => ({ session: { id }, inheritedEventCount: 0, events: id === ownerId
    ? [{ type: 'subagent/catalog', data: { childId: ids[0] } }]
    : id === ids[1] ? [prompt, { type: 'user/message', data: { source: { kind: 'user' } } }]
    : id === ids[2] ? [{ ...prompt, data: { ...prompt.data, id: 'text-but-no-ownership' } }]
    : id === ids[3] ? [prompt, { type: 'session/title', data: { source: { kind: 'user' }, title: 'My notes' } }]
    : [prompt] }))
  const { registry, archiveSession } = fixture()
  registry.archivedSessionIds.push(ids[4]!)
  registry.pinnedSessionIds.push(ids[5]!)
  const query = {
    listSessions: async () => [...ids, ownerId].map(id => ({ header: { id, ...(id === ids[8] ? { origin: 'subagent' } : {}) }, persisted: true, live: id === ids[6] })),
    readSession,
  }
  const host = { get: (name: string) => name === 'sessionQuery' ? query : { ...registry, list: () => [{ sessionIds: [ids[7]] }] } }
  await archiveOrphanedIdleReviews(host, new AbortController().signal)
  expect(archiveSession.mock.calls).toEqual([[ids[0]], [ownerId]])
  expect(readSession.mock.calls.flat()).toEqual([...ids.slice(0, 4), ownerId])
})

it('archives orphaned managed reviews, blank stubs, and interrupted delegated runs while preserving completed or human sessions', async () => {
  const uid = (n: number) => `01234567-89ab-4abc-8123-${String(n).padStart(12, '0')}`
  const parentId = 'user-conversation-1'
  const managedOwner = `mnemon-review-owner-v1-${uid(1)}`
  const managedReview = `mnemon-review-v1-${uid(2)}`
  const stubOwner = `mnemon-review-owner-v1-${uid(3)}`
  const stubReview = `mnemon-review-v1-${uid(4)}`
  const stubRun = `mnemon-run-v1-${uid(5)}`
  const crashedRun = `mnemon-run-v1-${uid(6)}`
  const disposedRun = `mnemon-run-v1-${uid(7)}`
  const parentAbortedRun = `mnemon-run-v1-${uid(19)}`
  const forkedCrashedRun = `mnemon-run-v1-${uid(8)}`
  const rootLeakedRun = `mnemon-run-v1-${uid(9)}`
  const parentlessRun = `mnemon-run-v1-${uid(10)}`
  const completedRun = `mnemon-run-v1-${uid(11)}`
  const humanContinuedRun = `mnemon-run-v1-${uid(12)}`
  const renamedRun = `mnemon-run-v1-${uid(13)}`
  const stubTask = `mnemon-task-v1-${uid(14)}`
  const interruptedTask = `mnemon-task-v1-${uid(15)}`
  const interruptedTaskChild = `mnemon-run-v1-${uid(16)}`
  const restoredCompletedTask = `mnemon-task-v1-${uid(17)}`
  const completedTaskChild = `mnemon-run-v1-${uid(18)}`
  const partiallyArchivedTask = `mnemon-task-v1-${uid(20)}`
  const previouslyArchivedChild = `mnemon-run-v1-${uid(21)}`

  const delegated = (op: string, id = 'dsh-msg-id') => ({
    type: 'user/message',
    data: { id, source: { kind: 'user' }, content: [{ type: 'text', text: `[dsh-mnemon:delegated ${op}]\nTask payload.` }] },
  })
  const initStub = [
    { type: 'permission/preset', data: { preset: 'auto' } },
    { type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    { type: 'subagent/model-selection-policy', data: { allowedModels: [] } },
  ]
  const headers: Array<{ id: string; origin?: string; parentSession?: string; delegationDepth?: number }> = [
    { id: parentId },
    { id: managedOwner },
    { id: managedReview, origin: 'subagent', parentSession: managedOwner, delegationDepth: 1 },
    { id: stubOwner },
    { id: stubReview },
    { id: stubRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: crashedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: disposedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: parentAbortedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: forkedCrashedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: rootLeakedRun },
    { id: parentlessRun, origin: 'subagent', parentSession: 'deleted-parent', delegationDepth: 1 },
    { id: completedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: humanContinuedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: renamedRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: stubTask },
    { id: interruptedTask },
    { id: interruptedTaskChild, origin: 'subagent', parentSession: interruptedTask, delegationDepth: 1 },
    { id: restoredCompletedTask },
    { id: completedTaskChild, origin: 'subagent', parentSession: restoredCompletedTask, delegationDepth: 1 },
    { id: partiallyArchivedTask },
    { id: previouslyArchivedChild, origin: 'subagent', parentSession: partiallyArchivedTask, delegationDepth: 1 },
  ]
  const logs = new Map<string, { inheritedEventCount: number; events: HostSessionEvent[] }>([
    [managedOwner, { inheritedEventCount: 0, events: [...initStub, { type: 'session/title', data: { source: { kind: 'user' }, title: 'Mnemon · Idle review' } }, { type: 'subagent/catalog', data: { childId: managedReview } }] as HostSessionEvent[] }],
    [managedReview, { inheritedEventCount: 0, events: [...initStub, delegated('review'), { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[] }],
    [stubOwner, { inheritedEventCount: 0, events: initStub as HostSessionEvent[] }],
    [stubReview, { inheritedEventCount: 0, events: initStub as HostSessionEvent[] }],
    [stubRun, { inheritedEventCount: 0, events: initStub as HostSessionEvent[] }],
    [crashedRun, { inheritedEventCount: 0, events: [...initStub, delegated('write'), { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[] }],
    [disposedRun, { inheritedEventCount: 0, events: [...initStub, delegated('skill'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }] as HostSessionEvent[] }],
    [parentAbortedRun, { inheritedEventCount: 0, events: [...initStub, delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } } }] as HostSessionEvent[] }],
    [forkedCrashedRun, { inheritedEventCount: 3, events: [
      { type: 'user/message', data: { id: 'p1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent turn.' }] } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } },
      delegated('review'),
      { type: 'turn/start', data: { turn: 2 } },
    ] as HostSessionEvent[] }],
    [rootLeakedRun, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } }] as HostSessionEvent[] }],
    [parentlessRun, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } }] as HostSessionEvent[] }],
    [completedRun, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } }] as HostSessionEvent[] }],
    [humanContinuedRun, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', data: { id: 'human', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue here' }] } }] as HostSessionEvent[] }],
    [renamedRun, { inheritedEventCount: 0, events: [delegated('write'), { type: 'session/title', data: { source: { kind: 'user' }, title: 'Keep this run' } }, { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[] }],
    [stubTask, { inheritedEventCount: 0, events: initStub as HostSessionEvent[] }],
    [interruptedTask, { inheritedEventCount: 0, events: [...initStub, { type: 'session/title', data: { source: { kind: 'user' }, title: 'Mnemon · Save to memory' } }, { type: 'subagent/catalog', data: { childId: interruptedTaskChild } }] as HostSessionEvent[] }],
    [interruptedTaskChild, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[] }],
    [restoredCompletedTask, { inheritedEventCount: 0, events: [...initStub, { type: 'session/title', data: { source: { kind: 'user' }, title: 'Mnemon · Save to memory' } }, { type: 'subagent/catalog', data: { childId: completedTaskChild } }] as HostSessionEvent[] }],
    [completedTaskChild, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } }] as HostSessionEvent[] }],
    [partiallyArchivedTask, { inheritedEventCount: 0, events: [...initStub, { type: 'subagent/catalog', data: { childId: previouslyArchivedChild } }] as HostSessionEvent[] }],
    [previouslyArchivedChild, { inheritedEventCount: 0, events: [delegated('write'), { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[] }],
  ])
  const { registry, archiveSession } = fixture()
  registry.archivedSessionIds.push(previouslyArchivedChild)
  const headerById = new Map(headers.map(header => [header.id, header]))
  const query = {
    listSessions: async () => headers.map(header => ({ header, persisted: true, live: false })),
    readSession: vi.fn(async (id: string) => ({ session: headerById.get(id)!, ...(logs.get(id) ?? { inheritedEventCount: 0, events: [] }) })),
  }
  const host = { get: (name: string) => name === 'sessionQuery' ? query : { ...registry, list: () => [] } }
  await archiveOrphanedIdleReviews(host, new AbortController().signal)
  const archived = archiveSession.mock.calls.map(([id]) => id)
  expect(archived).toEqual(expect.arrayContaining([
    managedOwner,
    managedReview,
    stubOwner,
    stubReview,
    stubRun,
    crashedRun,
    disposedRun,
    parentAbortedRun,
    forkedCrashedRun,
    rootLeakedRun,
    parentlessRun,
    stubTask,
    interruptedTask,
    interruptedTaskChild,
    partiallyArchivedTask,
  ]))
  expect(archived).toHaveLength(15)
  expect(archived).not.toContain(parentId)
  expect(archived).not.toContain(completedRun)
  expect(archived).not.toContain(humanContinuedRun)
  expect(archived).not.toContain(renamedRun)
  expect(archived).not.toContain(restoredCompletedTask)
  expect(archived).not.toContain(completedTaskChild)
})

it('skips idle-review orphan archival when includeIdleReviews is false while still archiving crashed non-review runs and task stubs', async () => {
  const uid = (n: number) => `11234567-89ab-4abc-8123-${String(n).padStart(12, '0')}`
  const parentId = 'user-conversation-2'
  const reviewOwnerId = `mnemon-review-owner-v1-${uid(1)}`
  const reviewChildId = `mnemon-review-v1-${uid(2)}`
  const visibleReviewRun = `mnemon-run-v1-${uid(3)}`
  const parentlessReviewRun = `mnemon-run-v1-${uid(6)}`
  const crashedWriteRun = `mnemon-run-v1-${uid(4)}`
  const stubTask = `mnemon-task-v1-${uid(5)}`
  const headers = [
    { id: parentId },
    { id: reviewOwnerId },
    { id: reviewChildId, origin: 'subagent', parentSession: reviewOwnerId, delegationDepth: 1 },
    { id: visibleReviewRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: parentlessReviewRun, origin: 'subagent', parentSession: 'deleted-parent', delegationDepth: 1 },
    { id: crashedWriteRun, origin: 'subagent', parentSession: parentId, delegationDepth: 1 },
    { id: stubTask },
  ]
  const byId = new Map(headers.map(header => [header.id, header]))
  const eventsById = new Map<string, HostSessionEvent[]>([
    [visibleReviewRun, [{ type: 'user/message', data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '[dsh-mnemon:delegated review]\nReview.' }] } }, { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[]],
    [crashedWriteRun, [{ type: 'user/message', data: { id: 'm2', source: { kind: 'user' }, content: [{ type: 'text', text: '[dsh-mnemon:delegated write]\nRemember.' }] } }, { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[]],
    [stubTask, [{ type: 'permission/preset', data: { preset: 'auto' } }] as HostSessionEvent[]],
  ])
  eventsById.set(parentlessReviewRun, eventsById.get(visibleReviewRun)!)
  const { registry, archiveSession } = fixture()
  const readSession = vi.fn(async (id: string) => ({ session: byId.get(id)!, inheritedEventCount: 0, events: eventsById.get(id) ?? [] }))
  const query = {
    listSessions: async () => headers.map(header => ({ header, persisted: true, live: false })),
    readSession,
  }
  const host = { get: (name: string) => name === 'sessionQuery' ? query : { ...registry, list: () => [] } }
  await archiveOrphanedIdleReviews(host, new AbortController().signal, { includeIdleReviews: () => false })
  expect(archiveSession.mock.calls.map(([id]) => id)).toEqual([crashedWriteRun, stubTask])
  expect(readSession.mock.calls.flat()).not.toContain(reviewOwnerId)
  expect(readSession.mock.calls.flat()).not.toContain(reviewChildId)
})

it('keeps a task renamed by its user even when they retain the original Mnemon title', async () => {
  const id = 'mnemon-task-v1-01234567-89ab-4abc-8123-000000000001'
  const rename = { type: 'session/title', data: { title: 'Mnemon · Save to memory', source: { kind: 'user' } } }
  const { registry, archiveSession } = fixture()
  const query = {
    listSessions: async () => [{ header: { id }, persisted: true, live: false }],
    readSession: async () => ({ session: { id }, inheritedEventCount: 0, events: [rename, rename] }),
  }
  await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? query : registry }, new AbortController().signal)
  expect(archiveSession).not.toHaveBeenCalled()
})

it('keeps a task pinned while startup reads its already archived child', async () => {
  const id = 'mnemon-task-v1-01234567-89ab-4abc-8123-000000000001'
  const childId = 'mnemon-run-v1-01234567-89ab-4abc-8123-000000000002'
  const { registry, archiveSession } = fixture()
  registry.archivedSessionIds.push(childId)
  const query = {
    listSessions: async () => [id, childId].map(id => ({ header: { id }, persisted: true, live: false })),
    readSession: async (sessionId: string) => {
      if (sessionId === childId) registry.pinnedSessionIds.push(id)
      return { session: { id: sessionId }, inheritedEventCount: 0,
        events: sessionId === id ? [{ type: 'subagent/catalog', data: { childId } }] : [] }
    },
  }
  await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? query : registry }, new AbortController().signal)
  expect(archiveSession).not.toHaveBeenCalled()
})

it('prefers observeSession without projections over readSession, forwards signal, and disposes every lease', async () => {
  const uid = (n: number) => `21234567-89ab-4abc-8123-${String(n).padStart(12, '0')}`
  const ownerId = `mnemon-review-owner-v1-${uid(1)}`
  const reviewId = `mnemon-review-v1-${uid(2)}`
  const crashedRunId = `mnemon-run-v1-${uid(3)}`
  const liveRunId = `mnemon-run-v1-${uid(4)}`
  const taskId = `mnemon-task-v1-${uid(5)}`
  const archivedChildId = `mnemon-run-v1-${uid(6)}`
  const delegated = (op: string) => ({
    type: 'user/message',
    data: { id: 'dsh-msg-id', source: { kind: 'user' }, content: [{ type: 'text', text: `[dsh-mnemon:delegated ${op}]\nTask payload.` }] },
  })
  const headers = [
    { id: 'user-parent' },
    { id: ownerId },
    { id: reviewId, origin: 'subagent', parentSession: ownerId, delegationDepth: 1 },
    { id: crashedRunId, origin: 'subagent', parentSession: 'user-parent', delegationDepth: 1 },
    { id: liveRunId, origin: 'subagent', parentSession: 'user-parent', delegationDepth: 1 },
    { id: taskId },
    { id: archivedChildId, origin: 'subagent', parentSession: taskId, delegationDepth: 1 },
  ]
  const headerById = new Map(headers.map(header => [header.id, header]))
  const eventsById = new Map<string, HostSessionEvent[]>([
    [ownerId, [{ type: 'subagent/catalog', data: { childId: reviewId } }] as HostSessionEvent[]],
    [reviewId, [delegated('review'), { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[]],
    [crashedRunId, [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }] as HostSessionEvent[]],
    [liveRunId, [delegated('write'), { type: 'turn/start', data: { turn: 1 } }] as HostSessionEvent[]],
    [taskId, [{ type: 'subagent/catalog', data: { childId: archivedChildId } }] as HostSessionEvent[]],
    [archivedChildId, [delegated('write'), { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }] as HostSessionEvent[]],
  ])
  const activeLeases = new Set<string>()
  const disposedLeases: string[] = []
  const archiveSession = vi.fn(async (_sessionId: string) => {
    expect(activeLeases.size).toBe(0)
  })
  const registry = { archivedSessionIds: [archivedChildId], pinnedSessionIds: [] as string[], archiveSession, list: () => [] }
  const readSession = vi.fn(async () => { throw new Error('readSession should not be called when observeSession is available') })
  const controller = new AbortController()
  const observeSession = vi.fn(async (id: string, options?: { signal?: AbortSignal; projectionMode?: 'all' | 'none' }) => {
    expect(options).toEqual({ signal: controller.signal, projectionMode: 'none' })
    activeLeases.add(id)
    return {
      source: id === liveRunId ? 'live' as const : 'prepared' as const,
      header: headerById.get(id)!,
      inheritedEventCount: 0,
      events: eventsById.get(id) ?? [],
      [Symbol.dispose]() {
        activeLeases.delete(id)
        disposedLeases.push(id)
      },
    }
  })
  const query = {
    listSessions: async () => headers.map(header => ({ header, persisted: true, live: false })),
    observeSession,
    readSession,
  }
  await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? query : registry }, controller.signal)
  expect(readSession).not.toHaveBeenCalled()
  expect(archiveSession.mock.calls.map(([id]) => id)).toEqual([ownerId, reviewId, crashedRunId, taskId])
  expect(activeLeases.size).toBe(0)
  expect(disposedLeases).toEqual([ownerId, reviewId, crashedRunId, liveRunId, taskId, archivedChildId])
})

it('aborts startup cleanup promptly when signal aborts during observeSession', async () => {
  const uid = (n: number) => `31234567-89ab-4abc-8123-${String(n).padStart(12, '0')}`
  const first = `mnemon-run-v1-${uid(1)}`
  const second = `mnemon-run-v1-${uid(2)}`
  const controller = new AbortController()
  const { registry, archiveSession } = fixture()
  const observeSession = vi.fn(async (id: string) => {
    controller.abort()
    return {
      source: 'prepared' as const,
      header: { id },
      inheritedEventCount: 0,
      events: [] as HostSessionEvent[],
      [Symbol.dispose]() {},
    }
  })
  const query = {
    listSessions: async () => [first, second].map(id => ({ header: { id }, persisted: true, live: false })),
    observeSession,
  }
  await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? query : registry }, controller.signal)
  expect(observeSession).toHaveBeenCalledTimes(1)
  expect(archiveSession).not.toHaveBeenCalled()
})

it('archives interrupted DSH 0.3.0 agent-message delegated runs while preserving human follow-ups', async () => {
  const uid = (n: number) => `41234567-89ab-4abc-8123-${String(n).padStart(12, '0')}`
  const taskId = `mnemon-task-v1-${uid(1)}`
  const interruptedRunId = `mnemon-run-v1-${uid(2)}`
  const followedUpRunId = `mnemon-run-v1-${uid(3)}`
  const { registry, archiveSession } = fixture()
  const relayPrompt = (senderSessionId: string, body: string): HostSessionEvent => ({
    type: 'user/message',
    data: {
      source: { kind: 'agent-message', form: 'relay', senderSessionId },
      content: [
        { type: 'text', text: `Agent ${senderSessionId} sent a message: ` },
        { type: 'text', text: `[dsh-mnemon:delegated write]\n${body}` },
      ],
    },
  })
  const logs = new Map<string, { header: { id: string; origin?: string; parentSession?: string; delegationDepth?: number }; events: HostSessionEvent[] }>([
    [taskId, {
      header: { id: taskId },
      events: [{ type: 'subagent/catalog', data: { childId: interruptedRunId } }],
    }],
    [interruptedRunId, {
      header: { id: interruptedRunId, origin: 'subagent', parentSession: taskId, delegationDepth: 1 },
      events: [
        relayPrompt(taskId, 'Interrupted DSH 0.3.0 delegated write.'),
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } } },
      ],
    }],
    [followedUpRunId, {
      header: { id: followedUpRunId, origin: 'subagent', parentSession: 'plain', delegationDepth: 1 },
      events: [
        relayPrompt('plain', 'Delegated write followed up by human.'),
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } } },
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue with this note.' }] } },
      ],
    }],
  ])
  const query = {
    listSessions: async () => [...logs.values()].map(entry => ({ header: entry.header, persisted: true, live: false })),
    observeSession: async (id: string) => ({
      source: 'prepared' as const,
      header: logs.get(id)!.header,
      inheritedEventCount: 0,
      events: logs.get(id)!.events,
      [Symbol.dispose]() {},
    }),
  }
  await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? query : registry }, new AbortController().signal)
  expect(archiveSession.mock.calls.map(([id]) => id)).toEqual([interruptedRunId, taskId])
})

it('recognizes both DSH 0.2.x user prompts and DSH 0.3.0 agent-message relays in isLegacyMemoryTask', () => {
  const buildAgent = (promptEvent: HostSessionEvent): HostAgent => {
    const events: HostSessionEvent[] = [
      { type: 'subagent/descriptor', seq: 0, data: { label: 'Mnemon Save to memory' } },
      { ...promptEvent, seq: 1 },
      {
        type: 'system/message',
        seq: 2,
        data: {
          message: {
            content: [{ type: 'text', text: 'Completion protocol: call `mnemon_subagent_result` exactly once with requestId `req-1`.' }],
          },
        },
      },
    ]
    const session: HostSession = {
      header: { origin: 'subagent' },
      inheritedEventCount: 0,
      seq: events.length,
      snapshotEvents: (from, to) => events.slice(from, to),
      eventAt: seq => events[seq],
      surface: { nodes: [] },
    }
    return {
      id: 'child-1',
      session,
    } as unknown as HostAgent
  }

  expect(isLegacyMemoryTask(buildAgent({
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[dsh-mnemon:delegated write]\nRemember SQLite.' }] },
  }))).toBe(true)

  expect(isLegacyMemoryTask(buildAgent({
    type: 'user/message',
    data: {
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent-1' },
      content: [
        { type: 'text', text: 'Agent parent-1 sent a message: ' },
        { type: 'text', text: '[dsh-mnemon:delegated write]\nRemember SQLite.' },
      ],
    },
  }))).toBe(true)

  expect(isLegacyMemoryTask(buildAgent({
    type: 'user/message',
    data: {
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent-1' },
      content: [
        { type: 'text', text: 'Agent parent-1 sent a message: ' },
        { type: 'text', text: 'Not a Mnemon delegated task.' },
      ],
    },
  }))).toBe(false)
})

describe('automatic review cleanup', () => {
  const owner = 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000000'
  const worker = 'mnemon-review-v1-20000000-0000-4000-8000-000000000000'

  function review() {
    const root = { id: owner }
    const child = { id: worker, parentSession: owner, origin: 'subagent', delegationDepth: 1 }
    const headers: Array<typeof root | typeof child> = [root, child]
    const events: HostSessionEvent[] = [
      { type: 'user/message', seq: 0, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: '[dsh-mnemon:delegated review]\nCheckpoint' }] } },
    ]
    const registry = { archivedSessionIds: [owner, worker], pinnedSessionIds: [] as string[], deleteSession: vi.fn() }
    const query = {
      listSessions: vi.fn(async () => headers.map(header => ({ header, persisted: true, live: false }))),
      observeSession: vi.fn(async (id: string) => ({
        source: 'prepared', header: id === owner ? root : child, inheritedEventCount: 0,
        events: id === owner ? [{ type: 'subagent/catalog', seq: 0, data: { childId: worker } }] : events,
      })),
    }
    const agents = { get: vi.fn((): unknown => undefined) }
    const sessionPersistence = { capabilities: () => ({ delete: true }) }
    const host = { get: (key: string) => ({ workspaceRegistry: registry, sessionQuery: query, agents, sessionPersistence })[key] }
    return { host, registry, agents, query, headers, child, events, sessionPersistence }
  }

  it('requires an explicit opt-in and asks DSH to remove one exact review tree', async () => {
    const f = review()
    await cleanupAutomaticReview(f.host, 'review', owner, worker, () => false)
    expect(f.query.listSessions).not.toHaveBeenCalled()
    await cleanupAutomaticReview(f.host, 'review', owner, worker, () => true)
    expect(f.registry.deleteSession).toHaveBeenCalledExactlyOnceWith(owner)
  })

  it.each(['missing API', 'unsupported storage', 'pinned', 'unarchived', 'resumed', 'renamed', 'continued', 'wrong parent', 'side chat', 'revoked'] as const)('preserves the sessions if %s', async reason => {
    const f = review()
    const remove = f.registry.deleteSession
    if (reason === 'missing API') Reflect.deleteProperty(f.registry, 'deleteSession')
    if (reason === 'unsupported storage') f.sessionPersistence.capabilities = () => ({ delete: false })
    if (reason === 'pinned') f.registry.pinnedSessionIds.push(worker)
    if (reason === 'unarchived') f.registry.archivedSessionIds.length = 0
    if (reason === 'resumed') f.agents.get.mockReturnValue({ id: owner })
    if (reason === 'wrong parent') f.child.parentSession = 'other'
    if (reason === 'renamed') f.events.push({ type: 'session/title', seq: 1, data: { title: 'My notes', source: { kind: 'user' } } })
    if (reason === 'continued') f.events.push({ type: 'user/message', seq: 1, data: { source: { kind: 'user' } } })
    if (reason === 'side chat') f.headers.push({ ...f.child, id: 'other', parentSession: worker, origin: 'side' })
    await cleanupAutomaticReview(f.host, 'review', owner, worker, () => reason !== 'revoked' || !f.query.observeSession.mock.calls.length)
    expect(remove).not.toHaveBeenCalled()
  })

  it('cleans up and orphan-archives an idle-review owner whose only turns were blocked without steps or messages (#920)', async () => {
    const f = review()
    const blockedOwnerEvents: HostSessionEvent[] = [
      { type: 'session/title', seq: 0, data: { source: { kind: 'user' }, title: 'Mnemon · Idle review' } },
      { type: 'subagent/catalog', seq: 1, data: { childId: worker } },
      { type: 'turn/start', seq: 2, data: { turn: 1 } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'blocked' } } },
    ]
    f.query.observeSession.mockImplementation(async (id: string) => ({
      source: 'prepared',
      header: id === owner ? f.headers[0]! : f.child,
      inheritedEventCount: 0,
      events: id === owner ? blockedOwnerEvents : f.events,
    }))
    await cleanupAutomaticReview(f.host, 'review', owner, worker, () => true)
    expect(f.registry.deleteSession).toHaveBeenCalledExactlyOnceWith(owner)

    const archiveSession = vi.fn(async () => {})
    const activeOwner = 'mnemon-review-owner-v1-10000000-0000-4000-8000-000000000009'
    const activeEvents: HostSessionEvent[] = [
      ...blockedOwnerEvents,
      { type: 'turn/start', seq: 4, data: { turn: 2 } },
      { type: 'step/start', seq: 5, data: { turn: 2, step: 1 } },
      { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'blocked' } } },
    ]
    const orphanQuery = {
      listSessions: async () => [owner, activeOwner].map(id => ({ header: { id }, persisted: true, live: false })),
      observeSession: async (id: string) => ({
        source: 'prepared' as const,
        header: { id },
        inheritedEventCount: 0,
        events: id === owner ? blockedOwnerEvents : activeEvents,
        [Symbol.dispose]() {},
      }),
    }
    const orphanRegistry = { archivedSessionIds: [] as string[], pinnedSessionIds: [] as string[], archiveSession, list: () => [] }
    await archiveOrphanedIdleReviews({ get: name => name === 'sessionQuery' ? orphanQuery : orphanRegistry }, new AbortController().signal)
    expect(archiveSession.mock.calls).toEqual([[owner]])
  })
})
