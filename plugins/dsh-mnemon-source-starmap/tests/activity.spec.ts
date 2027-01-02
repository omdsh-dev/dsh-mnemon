import { describe, expect, it } from 'vitest'
import { emptySignal, foldActivity, signalKey } from '../src/activity.ts'
import type { ActivityEvent } from '../src/activity.ts'

const now = Date.parse('2027-01-01T12:00:00Z')
const tools = (items: unknown[], opts: Record<string, unknown> = {}): ActivityEvent => ({
  type: 'tool/result', time: now, seq: 8,
  data: { meta: { schema: 'dsh-mnemon.activity/v1', kind: 'read', operationId: 'recall', sourceTypeId: 'memory-spaces', items, ...opts } },
})

describe('star-map activity projection', () => {
  it('only records successful Mnemon reads with exact result ids and keeps queries and excerpts out', () => {
    let state = emptySignal()
    for (const event of [{ type: 'tool/call', seq: 1 }, tools([]), tools([{ id: 'a' }], { sourceTypeId: 'other' }), tools([{ id: 'a' }], { schema: 'x' }), tools([{ id: 'item-1' }])]) expect(foldActivity(state, event)).toBe(state)
    const failed = tools([{ id: 'a' }])
    failed.data = { ...(failed.data as Record<string, unknown>), message: { isError: true } }
    expect(foldActivity(state, failed)).toBe(state)
    const receipt = tools([{ id: 'a', title: 'secret' }, { id: 'b', excerpt: 'secret' }])
    state = foldActivity(state, receipt)
    expect(JSON.stringify(state)).not.toContain('secret')
    expect(state.view.hits.map(hit => hit.id)).toEqual(['a', 'b'])
    const write = tools([], { kind: 'write', committed: true })
    expect(foldActivity(state, write).view.changed).toBe(9)
    expect(foldActivity(state, tools([], { kind: 'write', committed: false }))).toBe(state)
  })

  it('does not light for suggestions, empty results or budget misses', () => {
    const state = emptySignal(null, 9)
    const event = tools([{ id: 'doc' }], { sourceTypeId: 'documents', operationId: 'search' })
    event.seq = 11
    for (const result of [
      { results: [], suggestions: [{ id: 'doc' }] },
      { items: [{ id: 'doc', provenance: { kind: 'suggestion' } }] },
      { results: [{ id: 'doc' }], notRun: true },
      { results: [{ id: 'doc' }], budgetExhausted: true },
    ]) {
      event.data = { ...(event.data as Record<string, unknown>), message: { content: [{ type: 'text', text: JSON.stringify(result) }] } }
      expect(foldActivity(state, event)).toBe(state)
    }
    event.type = 'tool/call'
    expect(foldActivity(state, event)).toBe(state)
  })

  it('keeps the projection key and excludes it from summaries', async () => {
    let definition: Record<string, unknown> | undefined
    const { apply } = await import('../src/index.ts')
    await apply({ sessionProjections: { register: async (params: Record<string, unknown>) => { definition = params; return undefined } } } as never)
    expect(definition!.key).toBe(signalKey)
    expect((definition!.wire as Record<string, unknown>).summary).toBe(false)
    expect(definition!.stateVersion).toBe(2)
    const schema = definition!.stateSchema as { parse(value: unknown): Record<string, unknown> }
    const next = schema.parse(emptySignal())
    const view = (definition!.wire as { view: (state: Record<string, unknown>) => Record<string, unknown> }).view(next)
    expect('cut' in view).toBe(false)
  })
})
