import { assert, describe, it } from '@effect/vitest'
import { runAnswer } from '../src/run-answer.ts'

describe('what a stopped run says it wrote', () => {
  const startedAt = 1_797_590_000_000
  const stoppedAt = startedAt + 30_000
  const run = (over: Partial<{ runId: string; kind: string; state: string; createdAt: number; updatedAt: number }> = {}) => ({
    runId: 'run-new',
    kind: 'agent.turn',
    state: 'failed',
    createdAt: startedAt,
    updatedAt: stoppedAt,
    ...over,
  })

  it('says it wrote nothing before it stopped and shows an older answer only marked as older, with its time', () => {
    const at = startedAt - 60_000
    assert.strictEqual(
      runAnswer({ answer: { text: 'apples: 3', at, run: null }, run: run() }),
      `(wrote nothing before it stopped)\n\nIts last answer is older, from ${new Date(at).toISOString()}:\napples: 3`,
    )
  })

  it('says only that it wrote nothing when the child never answered', () => {
    assert.strictEqual(runAnswer({ answer: null, run: run() }), '(wrote nothing before it stopped)')
    assert.strictEqual(runAnswer({ answer: null, run: run({ state: 'cancelled' }) }), '(wrote nothing before it stopped)')
  })

  it('keeps the text the child wrote in the run that stopped', () => {
    const answer = { text: 'pears: half', at: startedAt + 5_000, run: 'run-new' }
    assert.strictEqual(runAnswer({ answer, run: run() }), 'pears: half')
    assert.strictEqual(runAnswer({ answer, run: run({ state: 'cancelled' }) }), 'pears: half')
  })

  it('leaves a completed run as it was', () => {
    assert.strictEqual(runAnswer({ answer: { text: 'apples: 3', at: startedAt - 60_000, run: null }, run: run({ state: 'completed' }) }), 'apples: 3')
  })

  it('counts an answer exactly at the run start as written in the run', () => {
    assert.strictEqual(runAnswer({ answer: { text: 'right at the start', at: startedAt, run: null }, run: run() }), 'right at the start')
  })

  it('shows an answer of the turn before as older when it was written while this run waited in line', () => {
    const at = startedAt + 5_000
    assert.strictEqual(
      runAnswer({ answer: { text: 'apples: 3', at, run: 'run-earlier' }, run: run() }),
      `(wrote nothing before it stopped)\n\nIts last answer is older, from ${new Date(at).toISOString()}:\napples: 3`,
    )
  })

  it('does not mark an answer of a background CLI run older by its stamp: only its time counts there', () => {
    const at = startedAt + 5_000
    const background = run({ kind: 'agent.external.claude.background' })
    assert.strictEqual(runAnswer({ answer: { text: 'apples: 3', at, run: 'wake-session-1' }, run: background }), 'apples: 3')
  })

  it('does not mark an unstamped answer written after the start older', () => {
    assert.strictEqual(runAnswer({ answer: { text: 'pears: half', at: startedAt + 5_000, run: null }, run: run() }), 'pears: half')
  })

  it('does not mark an answer written by a later run after the stop older', () => {
    const answer = { text: 'plums: 2', at: stoppedAt + 10_000, run: 'run-later' }
    assert.strictEqual(runAnswer({ answer, run: run() }), 'plums: 2')
  })

  it('leaves the answer as it is when there is no run or the run still works', () => {
    const answer = { text: 'apples: 3', at: startedAt - 60_000, run: 'run-earlier' }
    assert.strictEqual(runAnswer({ answer, run: null }), 'apples: 3')
    assert.strictEqual(runAnswer({ answer, run: run({ state: 'running' }) }), 'apples: 3')
  })
})
