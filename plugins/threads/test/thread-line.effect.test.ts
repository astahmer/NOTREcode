// @vitest-environment happy-dom
import { HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { Component, Subscription } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import { type ThreadBandView, uiThreadBandsChanges } from '@notrecode/runtime-contracts/thread-bands'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Layer, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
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

/** Each case is its own thread: the page remembers a thread's last answer. */
const scene = (threadId: string, open = false) => HtmlScene.make(Line, { threadId, version: '0', open, id: 'line', controls: 'status' })

const answered = (threadId: string, said: ReadonlyArray<ThreadBandView>, open = false) =>
  Effect.gen(function* () {
    const s = yield* scene(threadId, open)

    s.subscription(Subscription.keyOf('read', [threadId, '0', 0] as const), ThreadLineMessage.Read({ threadId, views: said }))
    return s
  })

/** A line on a page whose server answers a read of the bands only when the test says so, and reports each change it is told. */
const slowServer = Effect.fn('slow bands server')(function* (threadId: string) {
  const changes = yield* Queue.unbounded<{ readonly band: string }>()
  const reads: Array<Deferred.Deferred<ReadonlyArray<ThreadBandView>>> = []
  const client = KernelClient.of({
    ...none,
    invoke: operation =>
      Effect.gen(function* () {
        const read = yield* Deferred.make<ReadonlyArray<ThreadBandView>>()
        reads.push(read)
        return yield* Schema.decodeUnknownEffect(operation.output)(yield* Deferred.await(read))
      }).pipe(Effect.orDie),
    stream: operation =>
      operation.id === uiThreadBandsChanges.id
        ? Stream.fromQueue(changes).pipe(Stream.mapEffect(Schema.decodeUnknownEffect(operation.output)), Stream.orDie)
        : Stream.never,
  })
  const live = ThreadLine.pipe(Component.provide(Layer.succeed(KernelClient, client)))
  const play = yield* HtmlPlay.make(live, { threadId, version: '0', open: false, id: 'line', controls: 'status' }).pipe(Effect.provide(TestHost.layer()))
  const pass = (millis: number) => Effect.repeat(TestClock.adjust(millis / 20), { times: 19 })

  return {
    play,
    reads,
    pass,
    /** A band changes, and the line has had the time to hear of it. */
    change: Queue.offer(changes, { band: 'goals.goal' }).pipe(Effect.andThen(pass(1_000))),
  }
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

  it.effect('stays while its bands show though nothing is left to say, so they can be folded', () =>
    Effect.gen(function* () {
      const s = yield* answered('t-open', [], true)

      s.expect(line).toExist()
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

  it.effect('draws what it last said at once when its thread is opened again', () =>
    Effect.gen(function* () {
      yield* answered('t-again', views)
      const s = yield* scene('t-again')

      s.expect(line).toExist()
    }),
  )

  // 2026-12-24, on the owner's server: each change cancelled the read before it, five in 17 s, and the line stayed empty.
  it.effect('keeps the read that is out while its bands change, shows its answer, and reads once more for all that changed', () =>
    Effect.gen(function* () {
      const { play, reads, pass, change } = yield* slowServer('t-slow')
      yield* pass(400)
      assert.strictEqual(reads.length, 1)
      yield* Effect.repeat(change, { times: 3 })
      assert.strictEqual(reads.length, 1, 'no change starts a second read while the first is out')

      yield* Deferred.succeed(reads[0]!, [band('goals.goal', 'quiet', '1 goal paused')])
      yield* play.expect(line).toHaveAttribute('aria-label', 'Status, 1 goal paused')
      yield* pass(400)
      assert.strictEqual(reads.length, 2, 'one more read answers every change of the wait')

      yield* Deferred.succeed(reads[1]!, [band('goals.goal', 'quiet', '2 goals paused')])
      yield* play.expect(line).toHaveAttribute('aria-label', 'Status, 2 goals paused')
      yield* pass(2_000)
      assert.strictEqual(reads.length, 2, 'nothing changed since')
    }),
  )

  it.effect('gives up a read with no answer after 15 seconds, and reads again for what changed meanwhile', () =>
    Effect.gen(function* () {
      const { play, reads, pass, change } = yield* slowServer('t-silent')
      yield* pass(400)
      yield* change
      yield* pass(15_000)
      assert.strictEqual(reads.length, 2)
      yield* Deferred.succeed(reads[1]!, [band('goals.goal', 'quiet', '1 goal paused')])
      yield* play.expect(line).toHaveAttribute('aria-label', 'Status, 1 goal paused')
    }),
  )
})
