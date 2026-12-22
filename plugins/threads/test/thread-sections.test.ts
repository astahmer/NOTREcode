import { assert, describe, it } from '@effect/vitest'
import { emptyFacts, type ThreadFacts } from '../src/facts-contracts.ts'
import { ThreadSections } from '../src/thread-sections.ts'

const facts = (overrides: Partial<ThreadFacts>): ThreadFacts => ({ ...emptyFacts('a'), ...overrides })
const sectionOf = (each: ThreadFacts) => ThreadSections.sectionOf({ archived: false, state: each.state, facts: each })

/**
 * Owner 2026-12-20: a turn hung 24h on a Bash call ("Working Bash 24h") and one the loop guard parked two days before
 * ("Unknown tool loop · paused") sat under Active for good. A turn that works or waits, not on the person, with nothing
 * written in its thread for the settle delay stopped moving: it is stalled, under Failed until marked done.
 */
describe('a turn that stopped moving leaves Active', () => {
  it('a working or parked turn with no write for the settle delay is under Failed; a fresh one stays Active', () => {
    assert.strictEqual(sectionOf(facts({ state: 'working', activity: 'Using Bash', settled: true })), 'failed')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', activity: 'Waiting', settled: true })), 'failed')
    assert.strictEqual(sectionOf(facts({ state: 'working', settled: false })), 'active')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', settled: false })), 'active')
  })

  it('a stalled turn marked done is Done, pinned stays pinned, and one waiting on the person still needs them', () => {
    assert.strictEqual(sectionOf(facts({ state: 'working', settled: true, done: true })), 'done')
    assert.strictEqual(sectionOf(facts({ state: 'working', pinned: true })), 'pinned')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', waitingOn: 'question', settled: true })), 'needs-you')
  })

  it('counts a stalled turn under Failed and names no stalled subagent under Active', () => {
    const stalled = facts({ thread: 'hung', state: 'working', settled: true })
    const child = facts({ thread: 'child', parent: 'root', state: 'working', settled: true })
    const root = facts({ thread: 'root', state: 'working' })
    const counted = ThreadSections.count({ facts: [stalled, root, child], open: [] })
    assert.deepStrictEqual([counted.active, counted.failed], [1, 1])
    assert.deepStrictEqual(ThreadSections.activeSubagents([stalled, root, child]), [])
  })

  it('a CLI background wait reads as waiting only while its run waits, and stays under Active', () => {
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.external.claude-code.background', state: 'waiting' }), 'waiting')
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.external.claude-code.background', state: 'running' }), null)
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.external.claude-code.background', state: 'queued' }), null)
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.external.claude-code.background', state: 'paused' }), null)
    assert.strictEqual(ThreadSections.runRowState({ kind: 'fixture.parked', state: 'waiting' }), 'working')
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.external.claude-code.background', state: 'completed' }), null)
    assert.strictEqual(sectionOf(facts({ state: 'waiting', backgroundJobs: 2 })), 'active')
  })
})
