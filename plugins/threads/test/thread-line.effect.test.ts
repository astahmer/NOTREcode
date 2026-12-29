// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Component, Subscription } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { ThreadBandView } from '@notrecode/runtime-contracts/thread-bands'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Stream } from 'effect'
import { lineCards } from '../src/ui/line-views.ts'
import { ThreadLine, ThreadLineEvents, ThreadLineMessage } from '../src/ui/thread-line.ts'

/**
 * The one line the bands above the composer fold into (owner 2026-12-22, plans/work/web-thread-ux.md RM-2, RM-3): the
 * facts at the left, the counts of what is quiet at the right, and a press that shows the bands again.
 */

const none: KernelClient['Service'] = {
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: operation => Effect.die(`no ${operation} in this test`),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
}
const Line = ThreadLine.pipe(Component.provide(Layer.succeed(KernelClient, KernelClient.of(none))))

const line = Locator.attr('data-part', 'thread-line')
const wide = Locator.attr('data-facts', '2')
const narrow = Locator.attr('data-facts', '1')
const band = (id: string, state: ThreadBandView['state'], text: string): ThreadBandView => ({ id, title: id, state, text })

const views = [
  band('goals.goal', 'quiet', '1 goal paused'),
  band('triggers.automations', 'quiet', '2 automations'),
  band('processes.processes', 'live', '1 process running'),
  band('checks.checks', 'needs', 'Checks failed'),
  band('agent-loop.queue', 'quiet', '3 queued'),
]

/** A band whose own row says its number once the bands are open. */
const reviews: ThreadBandView = { ...band('agent-loop.reviews', 'needs', '4 visual reviews to answer'), foldedOnly: true }

/** Each case is its own thread: the page remembers a thread's last answer. */
const scene = (threadId: string, open = false) => HtmlScene.make(Line, { threadId, version: '0', open, id: 'line', controls: 'status' })

const answered = (threadId: string, said: ReadonlyArray<ThreadBandView>, open = false) =>
  Effect.gen(function* () {
    const s = yield* scene(threadId, open)

    s.subscription(Subscription.keyOf('read', [threadId, '0', 0] as const), ThreadLineMessage.Read({ threadId, views: said }))
    return s
  })

describe("the thread's one line", () => {
  it.effect('draws nothing while no band has something to say', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-none', [])

      s.expect(line).toBeAbsent()
    }),
  )

  it.effect('says two facts, one where it is narrow, and counts what is quiet with the queue kept longest', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-facts', views)

      s.expect(line).toHaveAttribute('aria-expanded', 'false')
      s.expect(line).toHaveAttribute('aria-controls', 'status')
      s.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, 1 process running, 1 goal paused, 2 automations, 3 queued')
      s.expect(wide).toHaveText('Checks failed1 process running')
      s.expect(narrow).toHaveText('Checks failed1 more')
      // First in the DOM is last on the line and the last to go when it is too narrow (RM-3).
      s.expect(Locator.attr('data-part', 'line-counts')).toHaveText('3 queued2 automations1 goal paused')
    }),
  )

  it.effect('a press asks for the bands; Escape folds them only while they show', () =>
    Effect.gen(function* () {
      const folded = yield* answered('t-press', views)

      folded.click(line).emitted(ThreadLineEvents.Pressed())
      const open = yield* answered('t-press', views, true)

      open.expect(line).toHaveAttribute('aria-expanded', 'true')
      open.keydown(line, 'Escape').emitted(ThreadLineEvents.Left())
    }),
  )

  it.effect('says once what an open band counts on its own row, and still folds the bands', () =>
    Effect.gen(function* () {
      const folded = yield* answered('t-own-row', [reviews])
      folded.expect(wide).toHaveText('4 visual reviews to answer')
      const open = yield* answered('t-own-row', [reviews], true)
      open.expect(line).toHaveText('Hide status')
      open.click(line).emitted(ThreadLineEvents.Pressed())
      const beside = yield* answered('t-own-row-2', [reviews, band('agent-loop.questions', 'needs', '1 question to answer')], true)
      beside.expect(wide).toHaveText('1 question to answer')
      beside.expect(Locator.attr('data-part', 'line-fold')).toBeAbsent()
    }),
  )

  // The orchestrator's pictures of 2026-12-25: after the last answer a lone arrow stayed over the message box.
  it.effect('goes when nothing is left to say though its bands show, and tells so once that lasts', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-open', [band('agent-loop.questions', 'needs', '3 questions to answer')], true)
      s.expect(line).toExist()
      s.subscription(Subscription.keyOf('drawn', 't-open'), ThreadLineMessage.Drawn({ threadId: 't-open', views: [] }))

      s.expect(line).toBeAbsent()
      s.subscription(Subscription.keyOf('emptied', 't-open'), ThreadLineMessage.Emptied()).emitted(ThreadLineEvents.Emptied())
    }),
  )

  it.effect('leaves out a card the thread’s foot already shows, keeps a working turn, and is not drawn when nothing else is left', () =>
    Effect.gen(function* () {
      const review: ThreadBandView = { id: 'reviews.review', title: 'Review', state: 'needs', text: 'Review: default · round 1 · 3 files' }
      const checks = band('project-checks.checks', 'needs', 'Checks failed')
      const props = { threadId: 't-foot', version: '0', open: false, id: 'line', controls: 'status', omit: ['reviews.review'] }
      const working = { clock: '32m', tool: '', thought: '' }
      const s = yield* HtmlScene.make(Line, { ...props, working })
      s.subscription(Subscription.keyOf('read', ['t-foot', '0', 0] as const), ThreadLineMessage.Read({ threadId: 't-foot', views: [review, checks] }))
      s.expect(narrow).toHaveText('Checks failedWorking32m')
      s.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, Working for 32m')
      // Without the flag the review is the need the line leads with.
      const { omit: _omit, ...bare } = props
      const shown = yield* HtmlScene.make(Line, { ...bare, threadId: 't-foot-shown', working })
      shown.subscription(Subscription.keyOf('read', ['t-foot-shown', '0', 0] as const), ThreadLineMessage.Read({ threadId: 't-foot-shown', views: [review] }))
      shown.expect(narrow).toHaveText('Review: default · round 1 · 3 filesWorking32m')
      // Nothing else left: the line is not drawn at all.
      const alone = yield* HtmlScene.make(Line, props)
      alone.subscription(Subscription.keyOf('read', ['t-foot', '0', 0] as const), ThreadLineMessage.Read({ threadId: 't-foot', views: [review] }))
      alone.expect(line).toBeAbsent()
    }),
  )

  it.effect('stays with its bands open while this page has a message queued that the server has not counted yet', () =>
    Effect.gen(function* () {
      const own = (text: string | null) => ({ id: 'agent-loop.queue', title: 'Queue', text })
      const props = { threadId: 't-own', version: '0', open: true, id: 'line', controls: 'status' }
      const queued = yield* HtmlScene.make(Line, { ...props, own: own('1 queued') })
      queued.expect(line).toExist()
      assert.notInclude([...queued.subscriptions], Subscription.keyOf('emptied', 't-own'))

      const none = yield* HtmlScene.make(Line, { ...props, own: own(null) })
      none.expect(line).toBeAbsent()
      assert.include([...none.subscriptions], Subscription.keyOf('emptied', 't-own'))
    }),
  )

  it.effect('leaves out a live band that stands as its own jump-row button, and shows it again with no band configured', () =>
    Effect.gen(function* () {
      const subagents: ThreadBandView = {
        id: 'delegation.subagents',
        title: 'Subagents',
        state: 'live',
        text: '3 subagents running',
        edge: { icon: 'users', text: '3 subagents', strip: 'subagents' },
      }
      const show = (threadId: string, edgeBands?: ReadonlyArray<string>, said: ReadonlyArray<ThreadBandView> = [subagents]) =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(Line, {
            threadId,
            version: '0',
            open: false,
            id: 'line',
            controls: 'status',
            ...(edgeBands === undefined ? {} : { edgeBands }),
          })
          s.subscription(Subscription.keyOf('read', [threadId, '0', 0] as const), ThreadLineMessage.Read({ threadId, views: said }))

          return s
        })
      const checks = band('project-checks.checks', 'needs', 'Checks failed')
      const standing = yield* show('t-edge', ['delegation.subagents'], [checks, subagents])
      standing.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed')
      standing.expect(wide).toHaveText('Checks failed')
      standing.expect(narrow).toHaveText('Checks failed')
      standing.expect(Locator.attr('data-band', 'delegation.subagents')).toBeAbsent()
      const unset = yield* show('t-edge-unset', [], [checks, subagents])
      unset.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, 3 subagents running')
      unset.expect(Locator.attr('data-facts', '2')).toHaveText('Checks failed3 subagents running')
      unset.expect(Locator.attr('data-facts', '1')).toHaveText('Checks failed1 more')
      // Only waiting: no edge button, so the line still names it even with the setting on.
      const waiting: ThreadBandView = { id: 'delegation.subagents', title: 'Subagents', state: 'live', text: '1 subagent waiting' }
      const said = yield* show('t-edge-waiting', ['delegation.subagents'], [waiting])
      said.expect(line).toHaveAttribute('aria-label', 'Status, 1 subagent waiting')
    }),
  )

  // The owner's picture of 2026-12-24: one line says the turn, and what needs the person leads it.
  it.effect('says the turn at work after what needs the person, and alone with its whole time', () =>
    Effect.gen(function* () {
      const working = { clock: '4m 12s', tool: '', thought: 'Reading the tests' }
      const s = yield* answered('t-working', views)
      s.props(current => ({ ...current, working }))

      s.expect(wide).toHaveText('Checks failedWorking4m 12sReading the tests1 process running')
      // One need and the turn fill a phone's line: what else runs is a press away.
      s.expect(narrow).toHaveText('Checks failedWorking4m 12s')
      s.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, Working for 4m 12s, 1 process running, 1 goal paused, 2 automations, 3 queued')

      const alone = yield* answered('t-alone', [])
      alone.props(current => ({ ...current, working }))
      alone.expect(narrow).toHaveText('Workingfor 4m 12s')
    }),
  )

  it.effect('over a question on the message box, what runs steps aside: the run’s own by its prop, a docked one by its tab', () =>
    Effect.gen(function* () {
      const working = { clock: '4m 12s', tool: '', thought: '' }
      const calm = views.filter(view => view.state !== 'needs')
      const s = yield* answered('t-asks', calm)
      s.props(current => ({ ...current, working, asks: true }))
      s.expect(wide).toHaveText('')
      s.expect(Locator.attr('data-part', 'line-counts')).toHaveText('3 queued2 automations1 goal paused')
      s.props(current => ({ ...current, asks: false }))
      s.expect(Locator.attr('data-part', 'line-working')).toExist()
      s.subscription(Subscription.keyOf('docked', ''), ThreadLineMessage.Docked({ docked: true }))
      s.expect(Locator.attr('data-part', 'line-working')).toBeAbsent()
      // Opened, the line says everything again.
      s.props(current => ({ ...current, open: true }))
      s.expect(Locator.attr('data-part', 'line-working')).toExist()
    }),
  )

  // The owner's nine answers of 2026-12-24: the server said "none left" each time, and the next change cancelled that read.
  it.effect('a change while the bands are read lets that read answer, then reads once more', () =>
    Effect.gen(function* () {
      const asked = band('agent-loop.questions', 'needs', '9 questions to answer')
      const s = yield* answered('t-busy', [asked])
      const first = ['t-busy', '1', 0] as const
      s.props(current => ({ ...current, version: '1' }))
      s.subscription(Subscription.keyOf('read', first), ThreadLineMessage.Began({ asked: first }))

      // The queue moved, then a band's watch reported a change.
      s.props(current => ({ ...current, version: '2' }))
      s.subscription(Subscription.keyOf('watched', 't-busy'), ThreadLineMessage.Refresh())
      s.expect(wide).toHaveText('9 questions to answer')
      s.subscription(Subscription.keyOf('read', first), ThreadLineMessage.Read({ threadId: 't-busy', views: [] }))
      s.expect(line).toBeAbsent()

      const second = ['t-busy', '2', 1] as const
      s.subscription(Subscription.keyOf('read', second), ThreadLineMessage.Began({ asked: second }))
      s.subscription(Subscription.keyOf('read', second), ThreadLineMessage.Ended({ threadId: 't-busy' }))
    }),
  )

  it.effect('draws what it last said at once when its thread is opened again', () =>
    Effect.gen(function* () {
      yield* answered('t-again', views)
      const s = yield* scene('t-again')

      s.expect(line).toExist()
    }),
  )
})

/**
 * The bands and the context cards read apart (orchestrator's decision, 2026-12-28): each is drawn as it answers, a card's need leads
 * the line as a band's need does, a card still reading is a quiet fact, and a refresh keeps what was drawn until its answer comes.
 */
describe("the line's two parts", () => {
  const read = (threadId: string, views: ReadonlyArray<ThreadBandView>) => ThreadLineMessage.Read({ threadId, views })
  const cards = (threadId: string, views: ReadonlyArray<ThreadBandView>) => ThreadLineMessage.CardsRead({ threadId, views })
  const checksNeed: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'needs', text: 'Checks: 2 red' }
  const stillReading: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'quiet', text: 'Checks: still reading' }
  const process = band('processes.processes', 'live', '1 process running')

  // Case c: a late need leads the line, and the bands keep their order among themselves.
  it.effect('a late need leads the line, and the bands keep their order among themselves', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-late', false)
      s.subscription(Subscription.keyOf('read', ['t-late', '0', 0] as const), read('t-late', [process]))
      s.expect(wide).toHaveText('1 process running')
      s.subscription(Subscription.keyOf('readCards', ['t-late', '0', 0] as const), cards('t-late', [checksNeed]))
      s.expect(wide).toHaveText('Checks: 2 red1 process running')
    }),
  )

  // Phone width: one live band and one card need, and the need is the fact drawn, never hidden behind a count of needs.
  it.effect('at phone width a card need is the fact drawn beside one live band', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-phone-need', false)
      s.subscription(Subscription.keyOf('read', ['t-phone-need', '0', 0] as const), read('t-phone-need', [process]))
      s.subscription(Subscription.keyOf('readCards', ['t-phone-need', '0', 0] as const), cards('t-phone-need', [checksNeed]))
      s.expect(narrow).toHaveText('Checks: 2 red1 more')
    }),
  )

  // Case a: the card never answers: the bands are drawn, and the card says it is still reading, as the first count, with no count or red.
  it.effect('a card that never answers says it is still reading as the first count, and the bands are not held for it', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-quiet', false)
      s.subscription(Subscription.keyOf('read', ['t-quiet', '0', 0] as const), read('t-quiet', views))
      s.expect(Locator.attr('data-part', 'line-counts')).toHaveText('3 queued2 automations1 goal paused')
      s.subscription(Subscription.keyOf('readCards', ['t-quiet', '0', 0] as const), cards('t-quiet', [stillReading]))
      s.expect(Locator.attr('data-part', 'line-counts')).toHaveText('3 queued2 automations1 goal pausedChecks: still reading')
      s.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, 1 process running, Checks: still reading, 1 goal paused, 2 automations, 3 queued')
    }),
  )

  // The still-reading card is the first count: the queue is the last one the line keeps when it is narrow (RM-3).
  it.effect('a card still reading is the first count, so the queue is the last count the line keeps', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-count-order', false)
      s.subscription(Subscription.keyOf('read', ['t-count-order', '0', 0] as const), read('t-count-order', views))
      s.subscription(Subscription.keyOf('readCards', ['t-count-order', '0', 0] as const), cards('t-count-order', [stillReading]))
      s.expect(line).toHaveAttribute('aria-label', 'Status, Checks failed, 1 process running, Checks: still reading, 1 goal paused, 2 automations, 3 queued')
    }),
  )

  // Case d: a refresh keeps what was drawn until its answer comes, and a band's change re-reads the bands alone.
  it.effect('a refresh keeps the last drawn part until its new answer, and a band change leaves the cards to their own clock', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-keep', false)
      s.subscription(Subscription.keyOf('read', ['t-keep', '0', 0] as const), read('t-keep', [process]))
      s.subscription(Subscription.keyOf('readCards', ['t-keep', '0', 0] as const), cards('t-keep', [checksNeed]))
      s.expect(wide).toHaveText('Checks: 2 red1 process running')
      s.subscription(Subscription.keyOf('watched', 't-keep'), ThreadLineMessage.BandsChanged())
      assert.include([...s.subscriptions], Subscription.keyOf('read', ['t-keep', '0', 1] as const))
      assert.include([...s.subscriptions], Subscription.keyOf('readCards', ['t-keep', '0', 0] as const))
      s.expect(wide).toHaveText('Checks: 2 red1 process running')
      s.subscription(Subscription.keyOf('watched', 't-keep'), ThreadLineMessage.Refresh())
      assert.include([...s.subscriptions], Subscription.keyOf('readCards', ['t-keep', '0', 1] as const))
    }),
  )

  // Case e: two panels on two threads keep their own parts, and a thread left draws none of the other's.
  it.effect('two panels keep their own parts, and a thread left draws none of the one it had', () =>
    Effect.gen(function* () {
      const first = yield* scene('t-panel-a', false)
      first.subscription(Subscription.keyOf('read', ['t-panel-a', '0', 0] as const), read('t-panel-a', [process]))
      const second = yield* scene('t-panel-b', false)
      second.subscription(Subscription.keyOf('readCards', ['t-panel-b', '0', 0] as const), cards('t-panel-b', [checksNeed]))
      first.expect(wide).toHaveText('1 process running')
      second.expect(wide).toHaveText('Checks: 2 red')
      first.props(current => ({ ...current, threadId: 't-panel-c' }))
      first.expect(line).toBeAbsent()
    }),
  )
})

describe('a card still reading keeps what it answered before, and alone it opens no line', () => {
  const read = (threadId: string, views: ReadonlyArray<ThreadBandView>) => ThreadLineMessage.Read({ threadId, views })
  const cards = (threadId: string, views: ReadonlyArray<ThreadBandView>) => ThreadLineMessage.CardsRead({ threadId, views })
  const checksNeed: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'needs', text: 'Checks: 2 red' }
  const stillReading: ThreadBandView = { id: 'other.checks', title: 'Checks', state: 'quiet', text: 'Checks: still reading' }
  const process = band('processes.processes', 'live', '1 process running')

  // A card that answered with no need is absent from its answer: a busy moment does not bring "still reading" back to it.
  it.effect('a card that answered with no need keeps nothing on a busy moment', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-no-need', false)
      s.subscription(Subscription.keyOf('read', ['t-no-need', '0', 0] as const), read('t-no-need', [process]))
      s.subscription(Subscription.keyOf('readCards', ['t-no-need', '0', 0] as const), cards('t-no-need', []))
      s.subscription(Subscription.keyOf('watched', 't-no-need'), ThreadLineMessage.Refresh())
      s.subscription(Subscription.keyOf('readCards', ['t-no-need', '0', 1] as const), cards('t-no-need', [stillReading]))
      assert.deepStrictEqual([...lineCards.of('t-no-need').current()], [])
      s.expect(wide).toHaveText('1 process running')
    }),
  )

  // A card that had a need keeps it while its next read is still reading.
  it.effect('a card that had a need keeps the need while it reads again', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-need-keep', false)
      s.subscription(Subscription.keyOf('read', ['t-need-keep', '0', 0] as const), read('t-need-keep', [process]))
      s.subscription(Subscription.keyOf('readCards', ['t-need-keep', '0', 0] as const), cards('t-need-keep', [checksNeed]))
      s.subscription(Subscription.keyOf('watched', 't-need-keep'), ThreadLineMessage.Refresh())
      s.subscription(Subscription.keyOf('readCards', ['t-need-keep', '0', 1] as const), cards('t-need-keep', [stillReading]))
      assert.deepStrictEqual([...lineCards.of('t-need-keep').current()], [checksNeed])
      s.expect(wide).toHaveText('Checks: 2 red1 process running')
    }),
  )

  // A thread in the background stores the kept answer, not the raw one, over the answer it kept.
  it.effect('a card still reading in a thread in the background keeps the answer its thread kept', () =>
    Effect.gen(function* () {
      const kept = yield* scene('t-bg-kept', false)
      kept.subscription(Subscription.keyOf('read', ['t-bg-kept', '0', 0] as const), read('t-bg-kept', [process]))
      kept.subscription(Subscription.keyOf('readCards', ['t-bg-kept', '0', 0] as const), cards('t-bg-kept', [checksNeed]))
      const other = yield* scene('t-bg-other', false)
      other.subscription(Subscription.keyOf('readCards', ['t-bg-other', '0', 0] as const), cards('t-bg-kept', [stillReading]))
      assert.deepStrictEqual([...lineCards.of('t-bg-kept').current()], [checksNeed])
    }),
  )

  // No band and one late card: the line stays hidden, as it has no height for a quiet fact alone.
  it.effect('a late card that is still reading alone opens no line', () =>
    Effect.gen(function* () {
      const s = yield* scene('t-alone', false)
      s.subscription(Subscription.keyOf('read', ['t-alone', '0', 0] as const), read('t-alone', []))
      s.subscription(Subscription.keyOf('readCards', ['t-alone', '0', 0] as const), cards('t-alone', [stillReading]))
      s.expect(line).toBeAbsent()
    }),
  )
})
