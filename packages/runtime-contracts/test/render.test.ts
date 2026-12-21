import { assert, describe, it } from '@effect/vitest'
import type { RenderSpec } from '../src/exposure-presentation.ts'
import { renderOutput, TableLayout } from '../src/render.ts'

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

/**
 * A pipe has no width, so the CLI lays a table out at 80 columns there. `notre multiplayer exposure` holds five prose
 * columns beside a timestamp and an id that are never cut: at 80 every prose cell came out one or two characters long,
 * and the piped text said nothing (M56 review). Squeezed like that, a piped table prints one block per row instead.
 */
describe('a table laid out for a pipe', () => {
  const spec: RenderSpec = {
    _tag: 'Table',
    rows: 'rows',
    columns: [
      { label: 'kind', value: '{kind}' },
      { label: 'thread', value: '{title|default:-}' },
      { label: 'shared by', value: '{sharedBy}' },
      { label: 'audience', value: '{audience}' },
      { label: 'role', value: '{role}' },
      { label: 'expires', value: '{expiresAt|default:never}' },
      { label: 'id', value: '{id}' },
    ],
    after: ['{@count} shared'],
  }
  const rows = [
    {
      kind: 'public-page',
      title: 'Release notes for the spring launch',
      sharedBy: 'Josselin · josselin',
      audience: 'Anyone with the link',
      role: 'view (live)',
      expiresAt: '2026-12-28T10:00:00.000Z',
      id: 'sl_7f3a9c2e41b84d0f9e6a',
    },
    { kind: 'rule', title: 'Project: web', sharedBy: 'local', audience: 'Everyone in Acme (acme)', role: 'viewer', id: 'web' },
  ]

  it('prints one block per row, every cell whole, when the table would squeeze its prose to a few characters', () => {
    const rendered = renderOutput({ spec, output: { rows }, now })
    if (rendered?.table === undefined) return assert.fail('a Table spec renders a table')
    const squeezed = TableLayout.lines({ table: rendered.table, after: rendered.after, width: 80 })
    assert.isTrue(
      squeezed.some(line => line.text.includes('R…')),
      'the terminal layout at 80 columns cuts the title to a letter: the text this replaces',
    )

    assert.deepStrictEqual(
      TableLayout.piped({ table: rendered.table, after: rendered.after, width: 80 }).map(line => line.text),
      [
        'kind       public-page',
        'thread     Release notes for the spring launch',
        'shared by  Josselin · josselin',
        'audience   Anyone with the link',
        'role       view (live)',
        'expires    2026-12-28T10:00:00.000Z',
        'id         sl_7f3a9c2e41b84d0f9e6a',
        '',
        'kind       rule',
        'thread     Project: web',
        'shared by  local',
        'audience   Everyone in Acme (acme)',
        'role       viewer',
        'expires    never',
        'id         web',
        '',
        '2 shared',
      ],
    )
  })

  it('keeps the one-line table when its prose still reads at that width', () => {
    const narrow: RenderSpec = {
      _tag: 'Table',
      rows: 'rows',
      columns: [
        { label: 'kind', value: '{kind}' },
        { label: 'role', value: '{role}' },
        { label: 'id', value: '{id}' },
      ],
      after: ['{@count} shared'],
    }
    const rendered = renderOutput({ spec: narrow, output: { rows }, now })
    if (rendered?.table === undefined) return assert.fail('a Table spec renders a table')
    const piped = TableLayout.piped({ table: rendered.table, after: rendered.after, width: 80 })
    assert.deepStrictEqual(piped, TableLayout.lines({ table: rendered.table, after: rendered.after, width: 80 }))
    assert.strictEqual(piped[0]?.text, 'kind         role         id')
  })
})
