import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Schema, Stream, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import type { ContextCard } from '../src/context-cards.ts'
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

  it('gives the number its words count, from the same reading, for what needs the person and nothing else', () => {
    const asks = { ...queue, needs: [{ where: { field: 'state', equals: 'open' }, text: ['{count|plural:question|questions} to answer'] }] } as const
    const view = (band: ThreadBand, answer: Schema.Json) => {
      const { text, count } = ThreadBands.view(band, answer) ?? {}
      return [text, count]
    }
    const open = (count: number) => ({ messages: [{ state: 'waiting' }, ...Array.from({ length: count }, () => ({ state: 'open' }))] })
    assert.deepStrictEqual(view(asks, open(7)), ['7 questions to answer', 7])
    assert.deepStrictEqual(view(asks, open(6)), ['6 questions to answer', 6])
    assert.deepStrictEqual(view(asks, open(1)), ['1 question to answer', 1])
    // Counted by the plugin's own answer, not by a list.
    const items = { ...goal, needs: [{ when: { field: 'counts.mine' }, text: ['{counts.mine|plural:work item needs|work items need} you'] }] } as const
    assert.deepStrictEqual(view(items, { counts: { mine: 3 } }), ['3 work items need you', 3])
    assert.deepStrictEqual(view(items, { counts: { mine: 1.5 } }), ['1.5 work items need you', undefined], 'a part of one is no count')
    assert.deepStrictEqual(view(goal, { goal: { reason: 'budget' } }), ['Goal out of budget', undefined])
    assert.deepStrictEqual(view(asks, { messages: [{ state: 'failed' }] }), ['1 message not sent', undefined])
  })
})

const edgeBand = {
  _tag: 'ThreadBand',
  plugin: 'demo',
  id: 'subagents',
  title: 'Subagents',
  query: { operation: 'demo.subagents', input: { threadId: '{threadId}' } },
  live: [{ when: { field: 'running' }, text: ['{running|plural:subagent|subagents} running'] }],
  edge: { icon: 'users', when: { field: 'running' }, text: ['{running|plural:subagent|subagents}'], strip: 'subagents' },
} as const satisfies ThreadBand

describe('ThreadBand edge', () => {
  it('stands as a jump-row button only while its when holds, with its icon, short words and strip', () => {
    const edge = (running: number, waiting: number) => ThreadBands.view(edgeBand, { running, waiting })?.edge
    assert.deepStrictEqual(edge(1, 2), { icon: 'users', text: '1 subagent', strip: 'subagents' })
    assert.deepStrictEqual(edge(3, 0), { icon: 'users', text: '3 subagents', strip: 'subagents' })
    assert.isUndefined(edge(0, 2), 'waiting alone keeps the live band off the jump row')
    assert.isUndefined(edge(0, 0))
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

  it('leaves out a band that already stands as its own button in the jump row', () => {
    const standing: ThreadBandView = {
      id: 'delegation.subagents',
      title: 'Subagents',
      state: 'live',
      text: '3 subagents running',
      edge: { icon: 'users', text: '3 subagents', strip: 'subagents' },
    }
    const line = ThreadBands.pick([standing, ...views], 3, ['delegation.subagents'])
    assert.notInclude(
      line.facts.map(each => each.id),
      'delegation.subagents',
    )
    assert.notInclude(
      line.counts.map(each => each.id),
      'delegation.subagents',
    )
    assert.include(
      ThreadBands.pick([standing, ...views], 3).facts.map(each => each.id),
      'delegation.subagents',
    )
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

describe('ThreadBands.read', () => {
  // Read one after the other, a slow band and then a slow card held the line for the sum of both (live 2026-12-25: p95 5.0 s).
  it.effect('asks the cards that need the person beside the bands, not after them', () =>
    Effect.gen(function* () {
      const [bandAsked, cardAsked] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const checks = {
        _tag: 'ContextCard',
        plugin: 'other',
        id: 'checks',
        title: 'Checks',
        query: { operation: 'other.checks' },
        needs: { field: 'red', reason: ['{red} red'] },
        summary: ['{red}'],
      } as const satisfies ContextCard
      // Each answers only once the other was asked: neither may wait for the other's answer.
      const answer = (operation: string): Effect.Effect<Schema.Json> => {
        if (operation === 'ui.contributions') return Effect.succeed([queue, checks])
        if (operation === 'demo.queue')
          return Deferred.succeed(bandAsked, undefined).pipe(Effect.andThen(Deferred.await(cardAsked)), Effect.as({ messages: [{ state: 'waiting' }] }))

        return Deferred.succeed(cardAsked, undefined).pipe(Effect.andThen(Deferred.await(bandAsked)), Effect.as({ red: 2 }))
      }
      const views = yield* ThreadBands.read(answer, 't9')
      assert.deepStrictEqual(
        views.map(each => [each.state, each.text]),
        [
          ['quiet', '1 queued'],
          ['needs', 'Checks: 2 red'],
        ],
      )
    }),
  )

  // A read another caller already started leaves no span of its own, so a slow line did not say which band it waited for.
  it.effect('gives every band and the cards a span that lasts as long as the line waits for it, also a band left out', () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = []
      const tracer = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const late = { ...queue, id: 'late', query: { operation: 'demo.late' } }
      const answer = (operation: string): Effect.Effect<Schema.Json> => {
        if (operation === 'ui.contributions') return Effect.succeed([queue, late])

        return operation === 'demo.late' ? Effect.never : Effect.succeed({ messages: [{ state: 'waiting' }] })
      }
      const line = yield* Effect.forkChild(ThreadBands.read(answer, 't9').pipe(Effect.withTracer(tracer)), { startImmediately: true })
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(
        (yield* Fiber.join(line)).map(each => each.id),
        ['demo.queue'],
      )
      const waits = spans.map(({ name, attributes, status }) => [
        name,
        attributes.get('band') ?? attributes.get('cards'),
        status._tag === 'Ended' ? Number((status.endTime - status.startTime) / 1_000_000n) : null,
      ])
      assert.sameDeepMembers(waits, [
        ['thread band read', 'demo.queue', 0],
        ['thread band read', 'demo.late', 5000],
        ['thread band cards read', 0, 0],
      ])
    }),
  )
})

// The page asks the two parts at once and draws each as it answers (orchestrator's decision, 2026-12-28): a late card never holds a band.
describe('ThreadBands.read by part', () => {
  const checks = {
    _tag: 'ContextCard',
    plugin: 'other',
    id: 'checks',
    title: 'Checks',
    query: { operation: 'other.checks' },
    needs: { field: 'red', reason: ['{red} red'] },
    summary: ['{red}'],
  } as const satisfies ContextCard
  const contributions = (operation: string): Effect.Effect<Schema.Json> | undefined =>
    operation === 'ui.contributions' ? Effect.succeed([queue, checks]) : undefined
  const waiting = Effect.succeed({ messages: [{ state: 'waiting' }] })

  it.effect('a: with the cards that never answer, the bands are all there at once and the card is a quiet fact at its cut-off', () =>
    Effect.gen(function* () {
      const answer = (operation: string): Effect.Effect<Schema.Json> => contributions(operation) ?? (operation === 'demo.queue' ? waiting : Effect.never)
      const bands = yield* ThreadBands.read(answer, 't9', 'bands')
      assert.deepStrictEqual(
        bands.map(each => [each.state, each.text]),
        [['quiet', '1 queued']],
      )
      const cards = yield* Effect.forkChild(ThreadBands.read(answer, 't9', 'cards'), { startImmediately: true })
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(
        (yield* Fiber.join(cards)).map(each => [each.state, each.text]),
        [['quiet', 'Checks: still reading']],
      )
      // Without a part the same reading says nothing of a card still reading, as before.
      const both = yield* Effect.forkChild(ThreadBands.read(answer, 't9'), { startImmediately: true })
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(
        (yield* Fiber.join(both)).map(each => each.text),
        ['1 queued'],
      )
    }),
  )

  it.effect('b: with the bands that never answer, a card that needs the person is still drawn', () =>
    Effect.gen(function* () {
      const answer = (operation: string): Effect.Effect<Schema.Json> =>
        contributions(operation) ?? (operation === 'other.checks' ? Effect.succeed({ red: 2 }) : Effect.never)
      const bands = yield* Effect.forkChild(ThreadBands.read(answer, 't9', 'bands'), { startImmediately: true })
      const cards = yield* ThreadBands.read(answer, 't9', 'cards')
      assert.deepStrictEqual(
        cards.map(each => [each.state, each.text]),
        [['needs', 'Checks: 2 red']],
      )
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(yield* Fiber.join(bands), [])
    }),
  )

  it('c: a late need leads the line, and the bands keep their order among themselves', () => {
    const live = fact('live', '2 processes running')
    const failed = fact('failed', '1 message not sent')
    const card: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'needs', text: 'Checks: 2 red' }
    // Before the card joins: the line is the bands alone.
    assert.deepStrictEqual(
      ThreadBands.pick([live], 2).facts.map(each => each.text),
      ['2 processes running'],
    )
    // Joined: the need leads, as a band's need would, and the live band keeps its place after it.
    assert.deepStrictEqual(
      ThreadBands.pick([live, card], 2).facts.map(each => each.text),
      ['Checks: 2 red', '2 processes running'],
    )
    // A failed band still comes first; the bands keep the order they were given.
    assert.deepStrictEqual(
      ThreadBands.pick([live, failed, card], 3).facts.map(each => each.text),
      ['1 message not sent', 'Checks: 2 red', '2 processes running'],
    )
    // A narrow line shows the need and counts the band it leaves out.
    const narrow = ThreadBands.pick([live, card], 1)
    assert.deepStrictEqual(
      narrow.facts.map(each => each.text),
      ['Checks: 2 red'],
    )
    assert.strictEqual(narrow.more, '1 more')
    // The counts keep the order they were given: the line passes a card still reading first, so it is the first count.
    // It is never a fact.
    const reading: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'quiet', text: 'Checks: still reading' }
    const counted = ThreadBands.pick([reading, fact('quiet', '3 queued')], 1)
    assert.deepStrictEqual(
      counted.counts.map(each => each.text),
      ['Checks: still reading', '3 queued'],
    )
    assert.deepStrictEqual(counted.facts, [])
  })

  it.effect('the operation answers each part, and both when no part is named', () =>
    Effect.gen(function* () {
      const demo = definePlugin({
        id: 'demo',
        version: '1.0.0',
        operations: [demoQueue, demoGoal],
        setup: Effect.succeed([
          contribute(demoQueue).impl({ name: 'queue', run: () => Effect.succeed({ messages: [{ state: 'waiting' }, { state: 'waiting' }] }) }),
          contribute(demoGoal).impl({ name: 'goal', run: () => Effect.die('broken') }),
          contributeUi({ plugin: 'demo', entries: [queue] }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual(yield* kernel.invoke(uiThreadBands, { threadId: 't9', part: 'bands' }), [
        { id: 'demo.queue', title: 'Queue', state: 'quiet', text: '2 queued' },
      ])
      assert.deepStrictEqual(yield* kernel.invoke(uiThreadBands, { threadId: 't9', part: 'cards' }), [])
      assert.deepStrictEqual(yield* kernel.invoke(uiThreadBands, { threadId: 't9' }), [{ id: 'demo.queue', title: 'Queue', state: 'quiet', text: '2 queued' }])
    }).pipe(Effect.scoped),
  )
})

describe('ThreadBands.changes', () => {
  it.effect('opens a watch that takes a list of threads with the thread in it', () =>
    Effect.gen(function* () {
      const inputs: Array<Schema.Json> = []
      const watched = { ...goal, query: { operation: 'demo.goal', input: { threads: ['{threadId}'], limit: 1 }, watch: 'demo.watch' } }
      const open = (_: string, input: Schema.Json) => {
        inputs.push(input)
        return Stream.make('now')
      }
      yield* Stream.runDrain(ThreadBands.changes(open, [watched], 't9'))
      assert.deepStrictEqual(inputs, [{ threads: ['t9'], limit: 1 }])
      const own = { ...watched, query: { ...watched.query, watchInput: { thread: '{threadId}' } } }
      yield* Stream.runDrain(ThreadBands.changes(open, [own], 't9'))
      assert.deepStrictEqual(inputs.slice(1), [{ thread: 't9' }], 'a watch with its own input')
    }),
  )

  it.effect('names the band at each change, not at the state its watch opens with', () =>
    Effect.gen(function* () {
      const watched = { ...goal, query: { ...goal.query, watch: 'demo.watch' } }
      const seen = yield* Stream.runCollect(ThreadBands.changes(() => Stream.make('now', 'changed'), [queue, watched], 't9'))
      assert.deepStrictEqual([...seen], [{ band: 'demo.goal' }])
      const bare = { ...watched, query: { ...watched.query, watchSnapshot: false } }
      const first = yield* Stream.runCollect(ThreadBands.changes(() => Stream.make('changed'), [bare], 't9'))
      assert.deepStrictEqual([...first], [{ band: 'demo.goal' }], 'a watch that opens with no state: its first event is a change')
    }),
  )
})
