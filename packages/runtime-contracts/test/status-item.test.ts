import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { StatusItems } from '../src/status-items.ts'
import { uiStatusItems } from '../src/status-items.ts'
import { contributeUi } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'
import { uiHostPlugin } from '../src/ui-host.ts'

/**
 * A status-bar item as data (additions A7, golden rule 16): a query, the label its answer fills and the page command a
 * press runs, which the web status bar, the TUI status line and `notre status` all draw from the one declaration.
 */

const watchtower = {
  _tag: 'StatusItem',
  plugin: 'watchtower',
  id: 'new',
  title: 'Watchtower',
  query: { operation: 'watchtower.diff', field: 'newCommits' },
  label: ['Watchtower · {count} new'],
  command: { command: 'page.panel.open', input: { kind: 'watchtower' } },
} as const

const decode = Schema.decodeUnknownResult(UiContribution)

describe('StatusItem', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(watchtower), watchtower)
    const bare = { _tag: 'StatusItem', plugin: 'x', id: 'branch', title: 'Branch', query: { operation: 'x.branch' }, label: ['⎇ {name}'] } as const
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(bare), bare)
  })

  it('names a query, at least one label and a page command', () => {
    assert.isTrue(decode({ ...watchtower, label: [] })._tag === 'Failure', 'an item has a label')
    assert.isTrue(decode({ ...watchtower, command: { command: 'watchtower.scan', input: {} } })._tag === 'Failure', 'a press runs a page.* command')
    assert.isTrue(decode({ ...watchtower, query: { operation: '' } })._tag === 'Failure', 'an item reads a query')
  })

  it('draws the first label its answer fills, and nothing while its field counts zero', () => {
    assert.strictEqual(StatusItems.text({ item: watchtower, answer: { newCommits: 3 } }), 'Watchtower · 3 new')
    assert.strictEqual(StatusItems.text({ item: watchtower, answer: { newCommits: 0 } }), null)
    assert.strictEqual(StatusItems.text({ item: { ...watchtower, query: { operation: 'x', field: 'rows' } }, answer: { rows: [1, 2] } }), 'Watchtower · 2 new')
    const branch = { ...watchtower, query: { operation: 'x.branch' }, label: ['⎇ {name} · {ahead}↑', '⎇ {name}'] }
    assert.strictEqual(StatusItems.text({ item: branch, answer: { name: 'main', ahead: 2 } }), '⎇ main · 2↑')
    assert.strictEqual(StatusItems.text({ item: branch, answer: { name: 'main' } }), '⎇ main')
    assert.strictEqual(StatusItems.text({ item: branch, answer: {} }), null)
  })
})

/** The read every client shares (`StatusItems.read`), on a real kernel: `ui.contributions`, then each item's query. */
describe('reading the status items', () => {
  const count = defineOperation({
    id: 'demo.count',
    kind: 'query',
    description: 'A count.',
    input: Schema.Struct({}),
    output: Schema.Struct({ waiting: Schema.Int }),
  })
  const items: ReadonlyArray<UiContribution> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'waiting',
      title: 'Waiting',
      query: { operation: 'demo.count', field: 'waiting' },
      label: ['{count} waiting'],
      tone: 'warning',
    },
    { _tag: 'StatusItem', plugin: 'demo', id: 'broken', title: 'Broken', query: { operation: 'demo.off' }, label: ['never'] },
    { _tag: 'StatusItem', plugin: 'demo', id: 'idle', title: 'Idle', query: { operation: 'demo.count', field: 'missing' }, label: ['{count} idle'] },
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'away',
      title: 'Away',
      query: { operation: 'demo.count', field: 'waiting' },
      label: ['{count} away'],
      section: 'Elsewhere',
    },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [count],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(count).impl({ name: 'demo', strength: 'default', run: () => Effect.succeed({ waiting: 2 }) }),
    ]),
  })

  it.effect('reads each item once, keeps the ones with a text, and drops a query nobody serves and a zero count', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      const read = yield* StatusItems.read((operation, input) => kernel.invokeEncoded(operation, input))
      assert.deepStrictEqual(read, [
        { id: 'demo.waiting', text: '2 waiting', tone: 'warning' },
        { id: 'demo.away', text: '2 away', tone: null, section: 'Elsewhere' },
      ])
      const none = yield* StatusItems.read(() => Effect.fail('unserved'))
      assert.deepStrictEqual(none, [])
      // `ui.statusItems` is that read served by the kernel: one call for a client that knows no plugin's query.
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, {}), read)
    }).pipe(Effect.scoped),
  )
})

/** An item with rows (`lines`) and a live check (`query.probe`): what `notre status` prints, and what `--probe` asks. */
describe('reading status rows', () => {
  const rows = defineOperation({
    id: 'demo.rows',
    kind: 'query',
    description: 'Rows, and one more when a check asks.',
    input: Schema.Struct({ live: Schema.optionalKey(Schema.Boolean) }),
    output: Schema.Struct({ rows: Schema.Array(Schema.String) }),
  })
  const items: ReadonlyArray<UiContribution> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'rows',
      title: 'Rows',
      query: { operation: 'demo.rows', field: 'rows', probe: { live: true } },
      label: ['{count} rows'],
      lines: 'rows',
      section: 'Elsewhere',
      hiddenByDefault: true,
    },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [rows],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(rows).impl({ name: 'demo', strength: 'default', run: input => Effect.succeed({ rows: input.live === true ? ['here', 'there'] : ['here'] }) }),
    ]),
  })

  it.effect('carries the rows beside the label, and sends the probe input only when a live check is asked', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      // A bar offers a hidden item off, so asking without `includeHidden` must not run its query at all: the test's own
      // assertion is what a status line pays, the `includeHidden` reads are what `notre status` pays.
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, {}), [], 'a hidden item costs no read')
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { includeHidden: true }), [
        { id: 'demo.rows', text: '1 rows', tone: null, section: 'Elsewhere', lines: ['here'], hidden: true },
      ])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { probe: true, includeHidden: true }), [
        { id: 'demo.rows', text: '2 rows', tone: null, section: 'Elsewhere', lines: ['here', 'there'], hidden: true },
      ])
    }).pipe(Effect.scoped),
  )
})

/** A thread item (`{threadId}`) draws nothing with no thread open, unless it names the input to send then. */
describe('reading thread status items', () => {
  const scoped = defineOperation({
    id: 'demo.scoped',
    kind: 'query',
    description: 'The thread it was asked for, or every thread.',
    input: Schema.Struct({ thread: Schema.optionalKey(Schema.String) }),
    output: Schema.Struct({ scope: Schema.String }),
  })
  const items: ReadonlyArray<UiContribution> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'only',
      title: 'Only',
      query: { operation: 'demo.scoped', input: { thread: '{threadId}' } },
      label: ['only {scope}'],
    },
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'any',
      title: 'Any',
      query: { operation: 'demo.scoped', input: { thread: '{threadId}' }, withoutThread: {} },
      label: ['any {scope}'],
    },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [scoped],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(scoped).impl({ name: 'demo', strength: 'default', run: input => Effect.succeed({ scope: input.thread ?? 'all' }) }),
    ]),
  })

  it.effect('fills the open thread, and sends withoutThread when none is open', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { threadId: 't-1' }), [
        { id: 'demo.only', text: 'only t-1', tone: null },
        { id: 'demo.any', text: 'any t-1', tone: null },
      ])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, {}), [{ id: 'demo.any', text: 'any all', tone: null }])
    }).pipe(Effect.scoped),
  )
})

/** One item whose query never answers draws as unknown after the timeout; the items that answered keep their text. */
describe('reading a status item that never answers', () => {
  const quick = defineOperation({
    id: 'demo.quick',
    kind: 'query',
    description: 'Answers.',
    input: Schema.Struct({}),
    output: Schema.Struct({ n: Schema.Int }),
  })
  const stuck = defineOperation({
    id: 'demo.stuck',
    kind: 'query',
    description: 'Never answers.',
    input: Schema.Struct({}),
    output: Schema.Struct({ n: Schema.Int }),
  })
  const items: ReadonlyArray<UiContribution> = [
    { _tag: 'StatusItem', plugin: 'demo', id: 'quick', title: 'Quick', query: { operation: 'demo.quick' }, label: ['quick {n}'] },
    { _tag: 'StatusItem', plugin: 'demo', id: 'stuck', title: 'Stuck', query: { operation: 'demo.stuck' }, label: ['stuck {n}'] },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [quick, stuck],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(quick).impl({ name: 'demo', strength: 'default', run: () => Effect.succeed({ n: 1 }) }),
      contribute(stuck).impl({ name: 'demo', strength: 'default', run: () => Effect.never }),
    ]),
  })

  it.live('draws it as unknown after timeoutMillis instead of holding the line', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { timeoutMillis: 20 }), [
        { id: 'demo.quick', text: 'quick 1', tone: null },
        // `unknown` marks the row a read that did not answer draws: `notre status` counts it as no work, not as activity.
        { id: 'demo.stuck', text: 'Stuck ?', tone: null, unknown: true },
      ])
    }).pipe(Effect.scoped),
  )
})
