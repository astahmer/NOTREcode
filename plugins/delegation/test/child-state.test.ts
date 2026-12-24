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

/**
 * Owner 2026-12-24: "seems like even some running have been for 15h+". The rows gave the age since the first turn, and
 * said "Its background work still runs" for a wait whose job had a name.
 */
describe('what a live subagent says of itself', () => {
  it('one on a newer turn works since that turn began, not since it was first started', () => {
    const reading = ChildState.of({ run: run(), placed: placed({ state: 'working' }), now })
    assert.deepStrictEqual([reading.state, reading.since, reading.waitingOn], ['running', now - 5 * 60_000, undefined])
  })

  it('one that waits does so since its last turn ended, and names the job', () => {
    const waits = placed({ state: 'waiting', endedAt: now - 60_000, backgroundJobs: 2, waitReason: 'Run the unit tests and 1 more background job' })
    const reading = ChildState.of({ run: run(), placed: waits, now })
    assert.deepStrictEqual([reading.since, reading.waitingOn], [now - 60_000, 'Run the unit tests and 1 more background job'])
    assert.strictEqual(ChildState.of({ run: run(), placed: { ...waits, waitReason: '' }, now }).waitingOn, '2 background jobs')
  })

  it('a turn that waits itself does so since its run was last written', () => {
    const waiting = run({ state: 'waiting', createdAt: now - hour, updatedAt: now - 30_000 })
    const reading = ChildState.of({ run: waiting, placed: placed({ state: 'waiting', startedAt: now - hour }), now })
    assert.deepStrictEqual([reading.since, reading.waitingOn], [now - 30_000, 'Its run gives no reason'])
  })

  it('one whose turn to start has not come has no such time: its row counts from its start', () => {
    const reading = ChildState.of({
      run: Option.none(),
      placed: placed({ state: 'waiting', startedAt: null, wake: { on: 'Its turn to start', at: null } }),
      now,
    })
    assert.deepStrictEqual([reading.since, reading.waitingOn], [undefined, 'Its turn to start'])
  })

  it('one says that it resumes by itself only when a wake that is set has a time', () => {
    const says = (over: Partial<PlacementFacts>, turn = run()) => ChildState.of({ run: turn, placed: placed({ state: 'waiting', ...over }), now }).resumesItself
    assert.deepStrictEqual([says({ wake: { on: 'timer', at: now + hour } }), says({ waitingOn: 'quota', wake: { on: 'timer', at: now + hour } })], [true, true])
    assert.deepStrictEqual([says({ backgroundJobs: 1 }), says({ inLine: true }), says({ waitingOn: 'quota' })], [false, false, false])
    const asks = run({ state: 'waiting', pendingWait: null })
    assert.deepStrictEqual(
      [says({ waitingOn: 'an approval', backgroundJobs: 1 }), says({ wake: { on: 'a message', at: null } }), says({}, asks)],
      [false, false, false],
    )
  })

  it('one whose wake will never come waits for a message, and names the wait that came to nothing', () => {
    const lost = { on: 'a message', at: null, dead: 'its timer was due and did not wake it' }
    const reading = ChildState.of({ run: run(), placed: placed({ state: 'waiting', endedAt: now - hour, wake: lost }), now })
    assert.strictEqual(reading.waitingOn, 'a message (its timer was due and did not wake it)')
    assert.strictEqual(reading.resumesItself, false)
  })
})
