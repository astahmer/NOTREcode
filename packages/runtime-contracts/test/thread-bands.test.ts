import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema, Stream } from 'effect'
import { type ThreadBand, type ThreadBandView, ThreadBands, uiThreadBands } from '../src/thread-bands.ts'
import { contributeUi } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'
import { uiHostPlugin } from '../src/ui-host.ts'

/**
 * The bands above the composer fold into one line (owner 2026-12-22, plans/work/web-thread-ux.md RM-2, RM-3, RM-8): each
 * plugin declares what its band says as data, and the host picks what is said and what is only counted.
 */

const queue = {
  _tag: 'ThreadBand',
  plugin: 'demo',
  id: 'queue',
  title: 'Queue',
  rank: 900,
  query: { operation: 'demo.queue', input: { threadId: '{threadId}' } },
  list: 'messages',
  failed: [{ where: { field: 'state', equals: 'failed' }, text: ['{count|plural:message|messages} not sent'] }],
  counts: [{ text: ['{count} queued'] }],
} as const satisfies ThreadBand

const goal = {
  _tag: 'ThreadBand',
  plugin: 'demo',
  id: 'goal',
  title: 'Goal',
  rank: 100,
  query: { operation: 'demo.goal', input: { threadId: '{threadId}' } },
  needs: [{ when: { field: 'goal.reason', equals: 'budget' }, text: ['Goal out of budget'] }],
  counts: [{ when: { field: 'goal.phase', equals: 'paused' }, text: ['1 goal paused'] }],
} as const satisfies ThreadBand

const said = (view: ThreadBandView | null) => (view === null ? null : [view.state, view.text])
const fact = (state: ThreadBandView['state'], text: string): ThreadBandView => ({ id: `demo.${text}`, title: text, state, text })

describe('ThreadBand', () => {
  it('is a contribution any plugin may declare', () => {
    assert.strictEqual(Schema.decodeUnknownResult(UiContribution)(queue)._tag, 'Success')
  })

  it('counts its entries, leaves a zero out, and says a failure instead of the count', () => {
    const messages = (...states: ReadonlyArray<string>) => ({ messages: states.map(state => ({ state })) })
    assert.deepStrictEqual(said(ThreadBands.view(queue, messages('waiting', 'waiting'))), ['quiet', '2 queued'])
    assert.isNull(ThreadBands.view(queue, messages()))
    assert.deepStrictEqual(said(ThreadBands.view(queue, messages('waiting', 'failed'))), ['failed', '1 message not sent'])
  })

  // RM-4: a goal that ran out of budget needs the person, one they paused is quiet.
  it('needs the person only for the state that names their action', () => {
    assert.deepStrictEqual(said(ThreadBands.view(goal, { goal: { phase: 'paused', reason: 'user' } })), ['quiet', '1 goal paused'])
    assert.deepStrictEqual(said(ThreadBands.view(goal, { goal: { phase: 'paused', reason: 'budget' } })), ['needs', 'Goal out of budget'])
    assert.isNull(ThreadBands.view(goal, { goal: null }))
  })
})

describe('ThreadBands.pick', () => {
  const views = [
    fact('quiet', '1 goal paused'),
    fact('live', '2 processes running'),
    fact('needs', 'Checks failed'),
    fact('failed', '1 message not sent'),
    fact('quiet', '3 queued'),
  ]

  it('says what failed, then what needs the person, then what runs, and only counts what is quiet', () => {
    const line = ThreadBands.pick(views, 2)
    assert.deepStrictEqual(
      line.facts.map(each => each.state),
      ['failed', 'needs'],
    )
    assert.strictEqual(line.more, '1 more')
    assert.deepStrictEqual(
      line.counts.map(each => each.text),
      ['1 goal paused', '3 queued'],
    )
  })

  it('says that a fact it had no room for needs the person', () => {
    assert.strictEqual(ThreadBands.pick(views, 1).more, '1 needs you')
    assert.isNull(ThreadBands.pick(views, 3).more)
  })
})

const demoQueue = defineOperation({
  id: 'demo.queue',
  kind: 'query',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({ messages: Schema.Array(Schema.Struct({ state: Schema.String })) }),
})
const demoGoal = defineOperation({ id: 'demo.goal', kind: 'query', input: Schema.Struct({ threadId: Schema.String }), output: Schema.Json })

describe('ui.threadBands', () => {
  it.effect('reads every band for the thread, in rank order, and leaves out one whose query dies or that nobody serves', () =>
    Effect.gen(function* () {
      const demo = definePlugin({
        id: 'demo',
        version: '1.0.0',
        operations: [demoQueue, demoGoal],
        setup: Effect.succeed([
          contribute(demoQueue).impl({
            name: 'queue',
            run: ({ threadId }) => Effect.succeed({ messages: [{ state: threadId }, { state: 'waiting' }] }),
          }),
          contribute(demoGoal).impl({ name: 'goal', run: () => Effect.die('broken') }),
          contributeUi({ plugin: 'demo', entries: [queue, goal, { ...queue, id: 'missing', query: { operation: 'demo.nobody' } }] }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual(yield* kernel.invoke(uiThreadBands, { threadId: 't9' }), [{ id: 'demo.queue', title: 'Queue', state: 'quiet', text: '2 queued' }])
      assert.deepStrictEqual(yield* kernel.invoke(uiThreadBands, { threadId: 'failed' }), [
        { id: 'demo.queue', title: 'Queue', state: 'failed', text: '1 message not sent' },
      ])
    }).pipe(Effect.scoped),
  )
})

describe('ThreadBands.changes', () => {
  it.effect('names the band at each change, not at the state its watch opens with', () =>
    Effect.gen(function* () {
      const watched = { ...goal, query: { ...goal.query, watch: 'demo.watch' } }
      const seen = yield* Stream.runCollect(ThreadBands.changes(() => Stream.make('now', 'changed'), [queue, watched], 't9'))
      assert.deepStrictEqual([...seen], [{ band: 'demo.goal' }])
    }),
  )
})
