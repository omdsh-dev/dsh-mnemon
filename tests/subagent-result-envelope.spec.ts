import { describe, expect, it } from 'vitest'
import type { HostSubagentResult } from '../src/host/dsh.ts'
import { recoverProseJson } from '../src/host/subagent-result-json.ts'

const schema = {
  type: 'object',
  properties: { outcome: { type: 'string' } },
  required: ['outcome'],
  additionalProperties: false,
}

function recover(value: unknown): unknown {
  const result = { stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(value) }] } as unknown as HostSubagentResult
  return recoverProseJson(undefined, result, schema, 'run-1')
}

describe('prose recovery of a result tool envelope', () => {
  it('returns the inner result for the matching requestId', () => {
    expect(recover({ requestId: 'run-1', result: { outcome: 'suggest' } })).toEqual({ outcome: 'suggest' })
  })

  it.each([
    ['another requestId', { requestId: 'run-2', result: { outcome: 'suggest' } }],
    ['a missing requestId', { result: { outcome: 'suggest' } }],
    ['an extra envelope key', { requestId: 'run-1', result: { outcome: 'suggest' }, note: 'x' }],
    ['a stringified result', { requestId: 'run-1', result: '{"outcome":"suggest"}' }],
    ['an invalid result', { requestId: 'run-1', result: { summary: 'x' } }],
  ])('rejects %s', (_name, value) => {
    expect(recover(value)).toBeUndefined()
  })
})
