import { assert, describe, it } from '@effect/vitest'
import { emptyFacts, type ThreadFacts } from '../src/facts-contracts.ts'
import { ThreadSections } from '../src/thread-sections.ts'

const facts = (overrides: Partial<ThreadFacts>): ThreadFacts => ({ ...emptyFacts('a'), ...overrides })
const sectionOf = (each: ThreadFacts) => ThreadSections.sectionOf({ archived: false, state: each.state, facts: each, workingBelow: 0 })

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

  it('a subagent parked on an armed wake is not stalled, however long the wake is', () => {
    assert.strictEqual(sectionOf(facts({ state: 'waiting', settled: true, wake: { on: 'in 2 days', at: 1 } })), 'active')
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
    const counted = ThreadSections.count({ facts: [stalled, root, child], open: [], byProject: false })
    assert.deepStrictEqual([counted.active, counted.failed], [1, 1])
    assert.deepStrictEqual(ThreadSections.activeSubagents([stalled, root, child]), [])
    const running = ThreadSections.runningThreads([stalled, root, child, facts({ thread: 'line', state: 'waiting', inLine: true })])
    assert.deepStrictEqual(
      running,
      [
        { thread: 'hung', ancestors: [] },
        { thread: 'root', ancestors: [] },
        { thread: 'child', ancestors: ['root'] },
      ],
      'the running threads are named as `working` counts them, the stalled ones too',
    )
  })

  it('counts a parent under Active while a subagent works below it, at any depth, not while they only wait', () => {
    const root = facts({ thread: 'root', settled: true })
    const mid = facts({ thread: 'mid', parent: 'root' })
    const works = facts({ thread: 'works', parent: 'mid', state: 'working' })
    const waits = facts({ thread: 'waits', parent: 'root', state: 'waiting', wake: { on: 'a timer', at: 1 } })
    assert.deepStrictEqual(
      [...ThreadSections.workingBelow([root, mid, works, waits])],
      [
        ['root', 1],
        ['mid', 1],
      ],
    )
    const atWork = ThreadSections.count({ facts: [root, mid, works, waits], open: [], byProject: false })
    assert.deepStrictEqual([atWork.active, atWork.done], [1, 0])
    const waiting = ThreadSections.count({ facts: [root, mid, waits], open: [], byProject: false })
    assert.deepStrictEqual([waiting.active, waiting.done], [0, 1])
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

  it('a turn that has not started waits: in line for a slot it is not at work, nor stalled however long the line is', () => {
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.turn', state: 'queued' }), 'waiting')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', inLine: true, settled: true })), 'active')
  })

  it('says per parent what its subagents do: work or ask at any depth, and of its own ones who waits or stands in line', () => {
    const waiting = (thread: string, parent: string, over: Partial<ThreadFacts> = {}) => facts({ thread, parent, state: 'waiting', ...over })
    const all = [
      facts({ thread: 'root', state: 'idle' }),
      facts({ thread: 'busy', parent: 'root', state: 'working' }),
      waiting('mid', 'root'),
      facts({ thread: 'deep', parent: 'mid', state: 'working' }),
      waiting('next', 'root', { inLine: true }),
      waiting('timer', 'root', { wake: { on: 'in 2 days', at: 1 }, settled: true }),
      waiting('question', 'root', { waitingOn: 'question', settled: true }),
      waiting('hung', 'root', { settled: true }),
      waiting('between', 'root'),
      waiting('asker', 'between', { waitingOn: 'approval' }),
      facts({ thread: 'alone', state: 'idle' }),
      facts({ thread: 'finished', parent: 'alone', state: 'idle' }),
    ]
    assert.deepStrictEqual(
      ThreadSections.subagentCounts(all),
      [
        { thread: 'root', working: 2, inLine: 1, waiting: 1, asks: 2 },
        { thread: 'mid', working: 1, inLine: 0, waiting: 0, asks: 0 },
        { thread: 'between', working: 0, inLine: 0, waiting: 0, asks: 1 },
      ],
      'one that waits on a working or asking one of its own is not named twice, a stalled one is no wait, and a parent with nothing moving is left out',
    )
    assert.deepStrictEqual(ThreadSections.workOf(all), { working: 2, inLine: 1, waiting: 6 })
  })

  it('a turn held back for its project never reads as working', () => {
    const held = { needsYou: true, why: '', command: '', project: null, untrusted: false }
    for (const state of ['queued', 'running', 'waiting']) assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.turn', state, held }), 'waiting')
    assert.strictEqual(ThreadSections.runRowState({ kind: 'agent.turn', state: 'running' }), 'working')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', waitingOn: 'held' })), 'needs-you')
  })
})

describe('a thread whose parent is elsewhere in a list about projects', () => {
  const listed = (listed: ReadonlyArray<string>) => (thread: string) => listed.includes(thread)

  it('keeps the archived child as a row after its live parent is known', () => {
    const child = facts({ thread: 'child', parent: 'lead' })
    assert.strictEqual(
      ThreadSections.placeOf({ facts: child, listed: listed(['lead']), emptyMarked: false, open: false, archived: true, byProject: false }),
      'row',
    )
  })

  it('placeOf keeps it a child or orphan without byProject and gives it its ordinary row or draft with it', () => {
    const elsewhere = facts({ thread: 'lead', parent: 'coordinator', parentElsewhere: true })
    assert.strictEqual(
      ThreadSections.placeOf({ facts: elsewhere, listed: listed(['coordinator']), emptyMarked: false, open: false, archived: false, byProject: false }),
      'child',
    )
    assert.strictEqual(
      ThreadSections.placeOf({ facts: elsewhere, listed: listed([]), emptyMarked: false, open: false, archived: false, byProject: false }),
      'orphan',
    )
    assert.strictEqual(
      ThreadSections.placeOf({ facts: elsewhere, listed: listed(['coordinator']), emptyMarked: false, open: false, archived: false, byProject: true }),
      'row',
    )
    assert.strictEqual(
      ThreadSections.placeOf({ facts: elsewhere, listed: listed([]), emptyMarked: false, open: false, archived: false, byProject: true }),
      'row',
    )
    const draft = facts({ thread: 'lead', parent: 'coordinator', parentElsewhere: true, empty: true })
    assert.strictEqual(
      ThreadSections.placeOf({ facts: draft, listed: listed(['coordinator']), emptyMarked: true, open: false, archived: false, byProject: true }),
      'draft',
    )
  })

  it('count counts it as a row of its own section only with byProject; a same-project child stays nested', () => {
    const lead = facts({ thread: 'lead', parent: 'coordinator', parentElsewhere: true, state: 'working' })
    const executor = facts({ thread: 'executor', parent: 'lead', state: 'working' })
    const root = facts({ thread: 'root', state: 'working' })
    const without = ThreadSections.count({ facts: [root, lead, executor], open: [], byProject: false })
    assert.deepStrictEqual([without.active, without.idle], [1, 0])
    const withProject = ThreadSections.count({ facts: [root, lead, executor], open: [], byProject: true })
    assert.deepStrictEqual([withProject.active, withProject.idle], [2, 0])
  })
})
