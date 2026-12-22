import { assert, describe, it } from '@effect/vitest'
import { StatusScreen } from '../src/commands/status.ts'

/** `notre status` prints a plugin's status item under the block its `StatusItem.section` names, never a hard-coded one. */
describe('status sections', () => {
  it('puts an item without a section under Activity and keeps each heading in declared order', () => {
    assert.deepStrictEqual(
      StatusScreen.sections([
        { id: 'a.one', text: 'one', tone: null },
        { id: 'b.fleet', text: 'worker w1', tone: null, section: 'Elsewhere' },
        { id: 'c.budget', text: '3 € left', tone: 'warning', section: 'Budgets' },
        { id: 'a.two', text: 'two', tone: null },
      ]),
      [
        { title: 'Activity', lines: ['  one', '  two'] },
        { title: 'Elsewhere', lines: ['  worker w1'] },
        { title: 'Budgets', lines: ['  3 € left'] },
      ],
    )
  })

  it("prints an item's rows instead of its bar text, and no heading for an item with none", () => {
    assert.deepStrictEqual(
      StatusScreen.sections([
        { id: 'runs.here', text: '2 at work', tone: null, lines: ['thread a running', 'thread b queued'] },
        { id: 'runs.elsewhere', text: '0 elsewhere', tone: null, section: 'Elsewhere', lines: [] },
      ]),
      [{ title: 'Activity', lines: ['  thread a running', '  thread b queued'] }],
    )
  })

  it('has no section when no item has a text', () => {
    assert.deepStrictEqual(StatusScreen.sections([]), [])
  })

  /**
   * What Activity answers, one case each: work prints its rows, a quiet machine says so, and a row that did not answer is
   * never absent (golden rule 19) — the row that timed out may be the runs one, and claiming "nothing runs here" then
   * would be a lie over a working machine.
   */
  it('answers with the rows when something answered as work', () => {
    assert.deepStrictEqual(
      StatusScreen.activity([
        { id: 'runs.here', text: '1 at work', tone: null, lines: ['thread a running'] },
        { id: 'leftovers.count', text: 'Leftovers ?', tone: null, unknown: true },
        { id: 'runs.elsewhere', text: '1 elsewhere', tone: null, section: 'Elsewhere' },
      ]),
      { _tag: 'Work', rows: ['  thread a running', '  Leftovers ?'] },
    )
  })

  it('says nothing runs here only when every row answered and none of them is work', () => {
    assert.deepStrictEqual(
      StatusScreen.activity([
        { id: 'runs.here', text: '0 at work', tone: null, lines: [] },
        { id: 'processes.running', text: '0 processes', tone: null, lines: [] },
      ]),
      { _tag: 'Idle' },
    )
  })

  it('names the rows that did not answer instead of claiming nothing runs here', () => {
    assert.deepStrictEqual(
      StatusScreen.activity([
        { id: 'runs.here', text: 'Running here ?', tone: null, unknown: true },
        { id: 'leftovers.count', text: 'Leftovers ?', tone: null, unknown: true },
        { id: 'processes.running', text: '0 processes', tone: null, lines: [] },
      ]),
      { _tag: 'Unread', rows: ['  Running here ?', '  Leftovers ?'] },
    )
  })

  // An item whose read did not answer in time draws `Title ?` (`unknown`): counting it as activity left the screen silent
  // about an idle machine, and on a loaded host the answer to "what runs here" depended on how busy the host was (main's
  // check of 7624e1e9488d, 2026-12-22).
  it("counts an Activity row that answered as work, never an unread one and never another block's", () => {
    assert.isTrue(StatusScreen.countsAsWork({ id: 'runs.here', text: '1 at work', tone: null }))
    assert.isFalse(
      StatusScreen.countsAsWork({ id: 'leftovers.count', text: 'Leftovers ?', tone: null, unknown: true }),
      'a read that did not answer is no work',
    )
    assert.isFalse(
      StatusScreen.countsAsWork({ id: 'runs.elsewhere', text: '1 elsewhere', tone: null, section: 'Elsewhere' }),
      "another block's row is not Activity",
    )
    assert.isTrue(StatusScreen.countsAsWork({ id: 'verdict', text: 'ready', tone: null, section: 'Activity' }))
    // An item whose rows are an empty list prints nothing, so counting it as work would show neither a row nor the line.
    assert.isFalse(StatusScreen.countsAsWork({ id: 'runs.here', text: '0 at work', tone: null, lines: [] }), 'an item with no row is no work')
    assert.isTrue(StatusScreen.countsAsWork({ id: 'runs.here', text: '2 at work', tone: null, lines: ['thread a running'] }))
  })
})
