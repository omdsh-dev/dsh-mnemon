import { describe, expect, it } from 'vitest'
import { DEFAULT_MEMORY_VIEW_BUDGET } from 'dsh-mnemon/contracts'
import { memoryPlugin, MNEKO_SOURCE_ROLE, MNEKO_SOURCE_TYPE_ID, topics } from '../src/index.ts'

describe('dsh-mnemon-source-mneko', () => {
  it('declares localized plugin metadata and session-topics source role', () => {
    expect(memoryPlugin.packageName).toBe('dsh-mnemon-source-mneko')
    expect(memoryPlugin.roles).toEqual(['source'])
    expect(memoryPlugin.provides).toEqual([
      { id: 'source' },
      { id: `source.${MNEKO_SOURCE_ROLE}` },
    ])
    expect(memoryPlugin.label?.en).toBe('Mneko')
    expect(memoryPlugin.label?.['zh-CN']).toBe('Mneko')
  })

  it('keeps session content out of background projection, routes, actions, and remote management', () => {
    const source = topics.create({
      sourceInstanceKey: 'mneko-test',
      provenance: {
        packageName: 'dsh-mnemon-source-mneko',
        entryId: 'mnemon-source-mneko',
      },
    })
    const scope = { storage: 'global' as const }
    expect(source.facts({ scope, scenario: 'management.read', budget: DEFAULT_MEMORY_VIEW_BUDGET })).toMatchObject({
      sourceTypeId: MNEKO_SOURCE_TYPE_ID,
      role: MNEKO_SOURCE_ROLE,
      availability: 'ready',
      actionIds: [],
      routeIds: [],
    })
    expect(source.facts({ scope, scenario: 'agent.root-turn', budget: DEFAULT_MEMORY_VIEW_BUDGET }).availability).toBe('unavailable')
    expect(source.facts({ scope, scenario: 'turn.context', budget: DEFAULT_MEMORY_VIEW_BUDGET }).availability).toBe('unavailable')
    expect(source.project({
      scope,
      sourceInstanceKey: 'mneko-test',
      expectedRevision: 'local-panel-v1',
      includeProjection: true,
      mode: 'eager',
      maxCharacters: 4000,
    })).toEqual({ fragments: [] })
    expect(source.manage!({
      scope,
      sourceInstanceKey: 'mneko-test',
      mode: 'read',
      operation: 'status',
      input: null,
      confirmed: false,
    })).toMatchObject({
      value: { localOnly: true },
    })
    expect(() => source.manage!({
      scope,
      sourceInstanceKey: 'mneko-test',
      mode: 'read',
      operation: 'topics',
      input: null,
      confirmed: false,
    })).toThrow()
    expect(() => source.manage!({
      scope,
      sourceInstanceKey: 'mneko-test',
      mode: 'mutate',
      operation: 'status',
      input: null,
      confirmed: true,
    })).toThrow()
  })
})
