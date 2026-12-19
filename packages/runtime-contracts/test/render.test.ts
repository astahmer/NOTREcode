import { assert, describe, it } from '@effect/vitest'
import { renderOutput, type RenderSpec } from '../src/render.ts'

/**
 * A timeline reads by day: a row says how long ago it happened (`{at|ago}`) and a heading names each day once
 * (`group: '{at|day}'`), so the CLI's history, the TUI's rows and the web palette's rendered command all read one
 * feed the same way. Ages read against a pinned `now`, never the test's clock.
 */
const now = new Date(2026, 11, 12, 18, 0).getTime()
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()

/** One row of the list a test draws: a stamp, a kind and the words, as an operation's output holds them. */
interface Row {
  readonly at?: number
  readonly kind?: string
  readonly title?: string
}

const text = (spec: RenderSpec, output: { readonly rows: ReadonlyArray<Row> } | { readonly entries: ReadonlyArray<Row> }) =>
  (renderOutput({ spec, output, now })?.lines ?? []).map(line => line.text)

describe('the render engine a timeline needs', () => {
  it('ages a stamp in words and names the day it belongs to', () => {
    assert.deepStrictEqual(
      text(
        { _tag: 'Text', lines: [{ each: 'rows', lines: ['{at|ago} · {at|day}'] }] },
        {
          rows: [{ at: now - 30 * 60_000 }, { at: at(11, 22) }, { at: at(9, 8) }, { at: at(1, 8) }],
        },
      ),
      ['30m ago · Today', '20h ago · Yesterday', '3d ago · Dec 9', 'Dec 1 · Dec 1'],
    )
  })

  it('says how far away a future stamp is, as a quota reset reads', () => {
    assert.deepStrictEqual(
      text(
        { _tag: 'Text', lines: [{ each: 'rows', lines: ['resets {at|until}'] }] },
        { rows: [{ at: now + 3 * 3_600_000 }, { at: now - 60_000 }, { at: at(25, 8) }] },
      ),
      ['resets in 3h', 'resets now', 'resets Dec 25'],
    )
  })

  it('prints one heading per run of rows that share it, and the rows under it in the order given', () => {
    const rows = [
      { at: at(12, 17, 30), title: 'Today one' },
      { at: at(12, 9, 15), title: 'Today two' },
      { at: at(11, 22), title: 'Yesterday one' },
      { at: at(9, 8), title: 'Older one' },
    ]
    assert.deepStrictEqual(text({ _tag: 'Text', lines: [{ each: 'entries', group: '{at|day}', lines: ['{at|ago|pad:9}{title}'] }] }, { entries: rows }), [
      'Today',
      '30m ago  Today one',
      '8h ago   Today two',
      'Yesterday',
      '20h ago  Yesterday one',
      'Dec 9',
      '3d ago   Older one',
    ])
  })

  it('groups by a key that reads a field, and prints no heading for a row whose key renders to nothing', () => {
    const rows = [
      { kind: 'plan', title: 'a' },
      { kind: 'plan', title: 'b' },
      { kind: '', title: 'c' },
      { kind: 'ask', title: 'd' },
    ]
    assert.deepStrictEqual(text({ _tag: 'Text', lines: [{ each: 'rows', group: '{kind}', lines: ['  {title}'] }] }, { rows }), [
      'plan',
      '  a',
      '  b',
      '  c',
      'ask',
      '  d',
    ])
  })
})
