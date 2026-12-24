import { assert, describe, it } from '@effect/vitest'
import { emptyFacts, type PlacementFacts } from '@notrecode/threads/facts'
import { Option } from 'effect'
import { ChildState } from '../src/child-state.ts'

const now = 200_000_000
const hour = 3_600_000
type ChildRun = Parameters<typeof ChildState.of>[0]['run'] extends Option.Option<infer Run> ? Run : never

const run = (over: Partial<ChildRun> = {}): Option.Option<ChildRun> =>
  Option.some({ kind: 'agent.turn', state: 'completed', createdAt: now - 19 * hour, updatedAt: now - 18 * hour, pendingWait: null, ...over })
const placed = (over: Partial<PlacementFacts>): PlacementFacts => ({
  ...emptyFacts('child'),
  newestSeq: 0,
  startedAt: now - 5 * 60_000,
  endedAt: null,
  ...over,
})

describe('what a live subagent says of itself', () => {
  it('one whose wake will never come waits for a message, and names the wait that came to nothing', () => {
    const lost = { on: 'a message', at: null, dead: 'its timer was due and did not wake it' }
    const reading = ChildState.of({ run: run(), placed: placed({ state: 'waiting', endedAt: now - hour, wake: lost }), now })
    assert.strictEqual(reading.waitingOn, 'a message (its timer was due and did not wake it)')
  })
})
