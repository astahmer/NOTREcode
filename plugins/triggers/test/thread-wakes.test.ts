import { assert, describe, it } from '@effect/vitest'
import type { Trigger } from '../src/contracts.ts'
import { ThreadWakes } from '../src/thread-wakes.ts'

const minute = 60_000
const now = 1_798_123_000_000
type Runs = Parameters<typeof ThreadWakes.armed>[0]['runs']

const wake = (over: Partial<Trigger>): Trigger => ({
  id: 'trg_1',
  name: 'wake',
  source: { type: 'timer', config: { after: '45m' } },
  where: [],
  action: { _tag: 'Wake', threadId: 'child', message: 'Go on.' },
  dedupKey: null,
  rateLimit: { max: 60, perSeconds: 3600 },
  onMissed: 'latest',
  once: true,
  enabled: true,
  origin: 'api',
  file: null,
  createdBy: 'agent:child',
  createdAt: now - 13 * 60 * minute,
  updatedAt: now - 13 * 60 * minute,
  summary: '45 minutes elapsed',
  fires: 0,
  lastFiredAt: null,
  ...over,
})
const onRuns = (runIds: ReadonlyArray<string>, once = true) =>
  wake({ source: { type: 'run', config: { runIds: [...runIds] } }, once, summary: 'runs all ended' })
type NamedRun = Runs extends ReadonlyMap<string, infer Run> ? Run : never
const ended: NamedRun = { state: 'completed', updatedAt: now - 600 * minute }
const going: NamedRun = { state: 'running', updatedAt: now }
const armed = (triggers: ReadonlyArray<Trigger>, runs: Runs = new Map()) =>
  ThreadWakes.armed({ stored: triggers.map(trigger => ({ trigger, cursor: null })), runs, now }).get('child')

/** Owner 2026-12-24 (ask 7ckyd2b4): some subagents waited on a wake that could no longer come, and looked like any other wait. */
describe('the wake a thread waits for', () => {
  it('a timer long past its due time waits for a message instead, and says why, also once a fire used it up', () => {
    const lost = { on: 'a message', at: null, dead: 'its timer was due and did not wake it' }
    assert.deepStrictEqual(armed([wake({})]), lost)
    const used = ThreadWakes.armed({ stored: [{ trigger: wake({}), cursor: { last: now - 12 * 60 * minute } }], runs: new Map(), now })
    assert.deepStrictEqual(used.get('child'), lost)
  })

  it('a timer a few minutes late is still being tried, and is no lost wait', () => {
    const late = armed([wake({ createdAt: now - 50 * minute })])
    assert.deepStrictEqual(late, { on: '45 minutes elapsed', at: now - 5 * minute })
  })

  it('named runs that all ended long ago wake nobody; one that still goes, or that nobody can read, says no such thing', () => {
    const both = onRuns(['a', 'b'])
    assert.strictEqual(
      armed(
        [both],
        new Map([
          ['a', ended],
          ['b', ended],
        ]),
      )?.dead,
      'the 2 runs it waited for ended without waking it',
    )
    assert.strictEqual(armed([onRuns(['a'])], new Map([['a', ended]]))?.dead, 'the run it waited for ended without waking it')
    assert.deepStrictEqual(
      armed(
        [both],
        new Map([
          ['a', ended],
          ['b', going],
        ]),
      ),
      { on: '2 runs to finish', at: null },
    )
    assert.isUndefined(armed([both], new Map([['a', ended]])), 'a run nobody can read')
    assert.isUndefined(armed([onRuns(['a'])], new Map([['a', { ...ended, updatedAt: now - minute }]])), 'its wake is on its way')
    assert.isUndefined(armed([onRuns(['a'], false)], new Map([['a', ended]])), 'a standing watch is nothing a thread waits for')
  })

  it('one wake that can still come is what the thread waits for, whichever was armed first', () => {
    const live = wake({ id: 'trg_2', createdAt: now - 15 * minute })
    const expected = { on: '45 minutes elapsed', at: now + 30 * minute }
    assert.deepStrictEqual(armed([wake({}), live]), expected)
    assert.deepStrictEqual(armed([live, wake({})]), expected)
    const landing = wake({ source: { type: 'landing', config: {} }, summary: 'l-plan-sync lands or is refused' })
    assert.deepStrictEqual(armed([wake({}), landing]), { on: 'l-plan-sync lands or is refused', at: null })
  })

  // Owner 2026-12-25: a row that waits on a repeated command read `poll ssh host 'landq status | grep …' every 60s`.
  it('a repeated command is told in the words of its wake, and the command itself is only its detail', () => {
    const summary = "poll ssh host 'landq.sh status | grep l-1278' every 60s"
    const polled = (message: string | undefined, over: Partial<Trigger> = {}) =>
      armed([
        wake({
          name: "wake child on poll ssh host 'landq.sh status",
          source: { type: 'poll', config: {} },
          action: { _tag: 'Wake', threadId: 'child', ...(message === undefined ? {} : { message }) },
          summary,
          ...over,
        }),
      ])
    assert.deepStrictEqual(polled('The clean-up dialog\n(disk/48) is on main. Check it, then mail the lead.'), {
      on: '“The clean-up dialog (disk/48) is on main”',
      at: null,
      detail: summary,
    })
    assert.strictEqual(polled('Fallback: the queue moved past place 3. Look again.')?.on, '“Fallback: the queue moved past place 3”')
    assert.strictEqual(polled('v1.2.3 of the package is out')?.on, '“v1.2.3 of the package is out”', 'a dot inside a word ends nothing')
    assert.isAtMost(polled('word '.repeat(80))?.on.length ?? 0, 92)
    assert.strictEqual(polled(undefined, { source: { type: 'poll', config: { every: '5m' } } })?.on, 'a repeated check, every 5 minutes')
    assert.strictEqual(polled(undefined, { source: { type: 'script', config: {} } })?.on, 'a line a script prints')
    assert.strictEqual(polled('Go on.', { name: 'The nightly build' })?.on, 'The nightly build', 'a name someone gave says it best')
    assert.strictEqual(polled('The log says ready', { source: { type: 'script', config: {} } })?.on, '“The log says ready”')
  })
})
