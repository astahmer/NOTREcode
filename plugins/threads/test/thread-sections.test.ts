import { assert, describe, it } from '@effect/vitest'
import { emptyFacts, type ThreadFacts } from '../src/facts-contracts.ts'
import { ThreadSections } from '../src/thread-sections.ts'

const facts = (overrides: Partial<ThreadFacts>): ThreadFacts => ({ ...emptyFacts('a'), ...overrides })
const minute = 60_000
/** The list's clock ten minutes in, and the two minutes a wait lasts before its row leaves Active. */
const clock = { now: 10 * minute, waitingAfter: 2 * minute }
const sectionOf = (each: ThreadFacts, below: { readonly workingBelow?: number; readonly waitsBelow?: 'active' | 'waiting' } = {}) =>
  ThreadSections.sectionOf({ archived: false, state: each.state, facts: each, workingBelow: 0, waitsBelow: undefined, ...clock, ...below })
/** A thread whose own turn ended `minutes` ago and that waits since. */
const waitsSince = (minutes: number, overrides: Partial<ThreadFacts> = {}) =>
  facts({ state: 'waiting', backgroundJobs: 1, endedAt: clock.now - minutes * minute, ...overrides })

/**
 * Owner 2026-12-20: a turn hung 24h on a Bash call ("Working Bash 24h") and one the loop guard parked two days before
 * ("Unknown tool loop · paused") sat under Active for good. A turn that works or waits, not on the person, with nothing
 * written in its thread for the settle delay stopped moving: it is stalled, under Failed until marked done.
 */
/**
 * Owner 2026-12-23: "why are these 2 threads shown as running, thats just plain wrong". Half of the waits measured on
 * 2026-12-26 were over within two minutes, so a row leaves Active only once its wait lasted that long.
 */
describe('a thread that only waits leaves Active', () => {
  it('stands under Waiting once its wait lasted two minutes, not before', () => {
    assert.strictEqual(sectionOf(waitsSince(1)), 'active')
    assert.strictEqual(sectionOf(waitsSince(2)), 'waiting')
    assert.strictEqual(sectionOf(waitsSince(9)), 'waiting')
    assert.strictEqual(sectionOf(waitsSince(9, { state: 'working', endedAt: null })), 'active')
  })

  it('stays under Active while its own turn goes on, in line for a slot, or while something below it works or starts soon', () => {
    assert.strictEqual(sectionOf(waitsSince(9, { endedAt: null })), 'active')
    assert.strictEqual(sectionOf(waitsSince(9, { inLine: true })), 'active')
    assert.strictEqual(sectionOf(waitsSince(9), { workingBelow: 1 }), 'active')
    assert.strictEqual(sectionOf(waitsSince(9), { waitsBelow: 'active' }), 'active')
    assert.strictEqual(sectionOf(waitsSince(9), { waitsBelow: 'waiting' }), 'waiting')
  })

  it('a wait that can no longer end, or one on the person, is under Needs you', () => {
    assert.strictEqual(sectionOf(waitsSince(1, { wake: { on: 'a message', at: null, dead: 'the run it waited for ended without waking it' } })), 'needs-you')
    assert.strictEqual(sectionOf(waitsSince(9, { waitingOn: 'question' })), 'needs-you')
  })

  it('a parent whose turn ended stands with its subagents, unless the person put it away', () => {
    const parent = facts({ thread: 'root', settled: true })
    assert.strictEqual(sectionOf(parent, { waitsBelow: 'active' }), 'active')
    assert.strictEqual(sectionOf(parent, { waitsBelow: 'waiting' }), 'waiting')
    assert.strictEqual(sectionOf(parent), 'done')
    assert.strictEqual(sectionOf(facts({ done: true }), { waitsBelow: 'waiting' }), 'done')
    assert.strictEqual(sectionOf(facts({ snoozedUntil: 1 }), { waitsBelow: 'waiting' }), 'done')
    assert.strictEqual(sectionOf(facts({ state: 'failed' }), { waitsBelow: 'waiting' }), 'failed')
  })

  it('says at any depth whether what waits below a thread starts soon or only waits', () => {
    const root = facts({ thread: 'root' })
    const mid = facts({ thread: 'mid', parent: 'root' })
    const long = waitsSince(9, { thread: 'long', parent: 'mid' })
    const below = (all: ReadonlyArray<ThreadFacts>) => Object.fromEntries(ThreadSections.waitsBelow(all, clock))
    assert.deepStrictEqual(below([root, mid, long]), { root: 'waiting', mid: 'waiting' })
    assert.deepStrictEqual(below([root, mid, long, waitsSince(1, { thread: 'fresh', parent: 'root' })]), { root: 'active', mid: 'waiting' })
    assert.deepStrictEqual(below([root, waitsSince(9, { thread: 'line', parent: 'root', inLine: true })]), { root: 'active' })
    assert.deepStrictEqual(below([root, waitsSince(9, { thread: 'quota', parent: 'root', waitingOn: 'quota' })]), { root: 'waiting' })
    assert.deepStrictEqual(below([root, waitsSince(9, { thread: 'asks', parent: 'root', waitingOn: 'question' })]), {})
  })

  it('counts them under Waiting, a subagent never as a row of its own', () => {
    const rows = [waitsSince(9, { thread: 'own' }), facts({ thread: 'root' }), waitsSince(9, { thread: 'child', parent: 'root' })]
    const counted = ThreadSections.count({ facts: rows, open: [], byProject: false, ...clock })
    assert.deepStrictEqual([counted.active, counted.waiting, counted.idle], [0, 2, 0])
  })

  it('names the subagents that work before the ones that wait, so a full list never drops one that works', () => {
    const waiting = Array.from({ length: 100 }, (_, index) => waitsSince(9, { thread: `waits-${index}`, parent: 'root' }))
    const named = ThreadSections.activeSubagents([...waiting, facts({ thread: 'works', parent: 'root', state: 'working' })])
    assert.deepStrictEqual([named.length, named[0]?.thread], [100, 'works'])
  })
})

describe('a turn that stopped moving leaves Active', () => {
  it('a working or parked turn with no write for the settle delay is under Failed; a fresh one stays Active', () => {
    assert.strictEqual(sectionOf(facts({ state: 'working', activity: 'Using Bash', settled: true })), 'failed')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', activity: 'Waiting', settled: true })), 'failed')
    assert.strictEqual(sectionOf(facts({ state: 'working', settled: false })), 'active')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', settled: false })), 'active')
  })

  it('a subagent parked on an armed wake is not stalled, however long the wake is: it waits', () => {
    assert.strictEqual(sectionOf(facts({ state: 'waiting', settled: true, wake: { on: 'in 2 days', at: 1 } })), 'waiting')
  })

  it('a stalled turn marked done is Done, pinned stays pinned, and one waiting on the person still needs them', () => {
    assert.strictEqual(sectionOf(facts({ state: 'working', settled: true, done: true })), 'done')
    assert.strictEqual(sectionOf(facts({ state: 'working', pinned: true })), 'pinned')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', waitingOn: 'question', settled: true })), 'needs-you')
    assert.strictEqual(sectionOf(facts({ state: 'waiting', waitingOn: 'review', settled: true })), 'needs-you')
  })

  it('counts a stalled turn under Failed and names no stalled subagent under Active', () => {
    const stalled = facts({ thread: 'hung', state: 'working', settled: true })
    const child = facts({ thread: 'child', parent: 'root', state: 'working', settled: true })
    const root = facts({ thread: 'root', state: 'working' })
    const counted = ThreadSections.count({ facts: [stalled, root, child], open: [], byProject: false, ...clock })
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
    const atWork = ThreadSections.count({ facts: [root, mid, works, waits], open: [], byProject: false, ...clock })
    assert.deepStrictEqual([atWork.active, atWork.done], [1, 0])
    const waiting = ThreadSections.count({ facts: [root, mid, waits], open: [], byProject: false, ...clock })
    assert.deepStrictEqual([waiting.active, waiting.waiting, waiting.done], [0, 1, 0])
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
    assert.deepStrictEqual(
      ThreadSections.subagentCounts([facts({ thread: 'root' }), waiting('spent', 'root', { waitingOn: 'quota' })]),
      [{ thread: 'root', working: 0, inLine: 0, waiting: 1, asks: 0 }],
      'a spent quota goes on by itself: the parent says one waits, not that one asks',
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
    const without = ThreadSections.count({ facts: [root, lead, executor], open: [], byProject: false, ...clock })
    assert.deepStrictEqual([without.active, without.idle], [1, 0])
    const withProject = ThreadSections.count({ facts: [root, lead, executor], open: [], byProject: true, ...clock })
    assert.deepStrictEqual([withProject.active, withProject.idle], [2, 0])
  })
})
