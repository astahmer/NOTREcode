import { assert, describe, it } from '@effect/vitest'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { Schema } from 'effect'
import { entries } from '../src/exposures.ts'

const text = (spec: RenderSpec, output: Schema.Json) => (renderOutput({ spec, output })?.lines ?? []).map(line => `${line.status ? '! ' : ''}${line.text}`)

/**
 * The render rows of the runs operations live beside their contracts now (composition wave 6c), so the test that pins
 * their text moved with them: a list row stays one terminal line whatever a failure reason says.
 */
describe('the runs exposures’ render specs', () => {
  it('runs list keeps long failure reasons from widening every row', () => {
    const entry = entries.find(each => each._tag === 'Tool' && each.operation === 'runs.list')
    if (entry?._tag !== 'Tool' || entry.render === undefined) return assert.fail('runs.list has a render spec')
    const lines = text(entry.render, [
      { runId: 'run-1', state: 'failed', reason: 'failure '.repeat(150), kind: 'agent', threadId: 'thread', updatedAt: 0 },
      { runId: 'run-2', state: 'completed', reason: null, kind: 'agent', threadId: 'thread', updatedAt: 0 },
    ])
    assert.isBelow(lines[1]?.length ?? 1000, 160)
    assert.include(lines[2] ?? '', 'agent')
  })

  it('runs list names the account and model each turn was routed to', () => {
    const entry = entries.find(each => each._tag === 'Tool' && each.operation === 'runs.list')
    if (entry?._tag !== 'Tool' || entry.render === undefined) return assert.fail('runs.list has a render spec')
    const [, routed, unrouted] = text(entry.render, [
      {
        runId: 'run-1',
        state: 'completed',
        kind: 'agent',
        threadId: 'thread',
        updatedAt: 0,
        agent: { id: 'claude-code', model: 'claude-code/opus', account: 'claude-lm' },
      },
      { runId: 'run-2', state: 'completed', kind: 'fixture', threadId: null, updatedAt: 0 },
    ])
    assert.match(routed ?? '', /claude-lm\s+claude-code\/opus/u)
    assert.match(unrouted ?? '', /fixture\s+-\s+-\s+-/u)
  })
})
