import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import {
  makePresencePlugin,
  presenceChanged,
  presenceLeave,
  presenceList,
  presenceSetVisibility,
  presenceWatch,
  presenceWhereabouts,
} from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * Present (spotlight, M12): a person's lease carries that it presents, every view answers it as `Watcher.presenting`,
 * and hiding where one is or leaving ends it. Who accepts and follows is the page's (watching.effect.test.ts).
 */
const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const sam = as('sam')
const lee = as('lee')

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const presentingIn = (watchers: ReadonlyArray<{ readonly participant: string; readonly presenting: boolean }>, participant: string) =>
  watchers.filter(watcher => watcher.participant === participant).map(watcher => watcher.presenting)

describe('presence present: who presents (M12)', () => {
  it.effect('a lease carries presenting: every view answers it, a change alone is announced, an omitted flag keeps it', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'lee-tab' }).pipe(withInvocation(lee))
      const views = yield* Queue.unbounded<ReadonlyArray<boolean>>()
      yield* kernel.stream(presenceChanged, { thread: 't1' }).pipe(
        Stream.provideService(CurrentInvocation, lee),
        Stream.runForEach(view => Queue.offer(views, presentingIn(view.watchers, 'sam'))),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), [], 'sam is not there yet')

      const joined = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab' }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn(joined.watchers, 'sam'), [false], 'nobody presents by default')
      assert.deepStrictEqual(yield* Queue.take(views), [false])

      const started = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab', presenting: true }).pipe(withInvocation(sam))
      assert.isFalse(started.joined, 'presenting is a renewal, not a join')
      assert.deepStrictEqual(presentingIn(started.watchers, 'sam'), [true], 'the presenter’s own answer says it presents')
      assert.deepStrictEqual(yield* Queue.take(views), [true], 'lee hears it at once, not at the next beat')
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'sam'), [true])

      // An omitted flag keeps it, and a heartbeat that changes nothing announces nothing.
      const kept = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab' }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn(kept.watchers, 'sam'), [true])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab', presenting: false }).pipe(withInvocation(sam))
      assert.deepStrictEqual(yield* Queue.take(views), [false], 'stopping is announced, and the renewal before it sent nothing')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a hidden presenter is never announced: hiding where ends presenting, and a hidden heartbeat cannot start it', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a', presenting: true }).pipe(withInvocation(sam))
      yield* kernel.invoke(presenceWatch, { thread: 't2', via: 'web', session: 'b', presenting: true }).pipe(withInvocation(sam))
      const views = yield* Queue.unbounded<ReadonlyArray<boolean>>()
      yield* kernel.stream(presenceChanged, { thread: 't2' }).pipe(
        Stream.provideService(CurrentInvocation, lee),
        Stream.runForEach(view => Queue.offer(views, presentingIn(view.watchers, 'sam'))),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(yield* Queue.take(views), [true])

      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(sam))
      assert.deepStrictEqual(yield* Queue.take(views), [false], 'every thread sam presented on hears that it ended')
      const seen = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))
      assert.deepStrictEqual(presentingIn(seen.watchers, 'sam'), [false], 'hiding ends presenting on every thread')
      assert.strictEqual(seen.watching, 1, 'sam is still listed: hiding is about where, not who')

      const hiddenBeat = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a', presenting: true }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn(hiddenBeat.watchers, 'sam'), [false], 'a person who hides where cannot present')

      // Showing where again does not bring a presentation back: it ended, it was not only masked.
      yield* kernel.invoke(presenceSetVisibility, { where: true }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'sam'), [false])
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't2' }).pipe(withInvocation(lee))).watchers, 'sam'), [false])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a person presents, an agent does not: an agent heartbeat asking to present is not announced as presenting', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const builder: Invocation = { participant: { id: 'builder', kind: 'agent' }, scope: {}, correlationId: 'corr-builder' }
      const answer = yield* kernel.invoke(presenceWatch, { thread: 't1', session: 'run-1', presenting: true }).pipe(withInvocation(builder))
      assert.deepStrictEqual(presentingIn(answer.watchers, 'builder'), [false])
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'builder'), [false])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('leaving ends presenting: the lease goes with it, and a new lease does not bring it back', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a', presenting: true }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'sam'), [true])

      yield* kernel.invoke(presenceLeave, { thread: 't1', session: 'a' }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'sam'), [])

      const back = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a' }).pipe(withInvocation(sam))
      assert.isTrue(back.joined)
      assert.deepStrictEqual(presentingIn(back.watchers, 'sam'), [false], 'a lease starts not presenting')

      // An expired lease ends it too: the presenter that closed the lid is no longer presenting.
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a', presenting: true }).pipe(withInvocation(sam))
      yield* TestClock.adjust(30_000)
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'lee' }).pipe(withInvocation(lee))
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'sam'), [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a presenter that opens another thread presents there, and its latest move is where followers go', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const seen = yield* Queue.unbounded<string | null>()
      yield* kernel.stream(presenceWhereabouts, { participant: 'sam' }).pipe(
        Stream.provideService(CurrentInvocation, lee),
        Stream.runForEach(where => Queue.offer(seen, where.thread)),
        Effect.forkScoped,
      )
      assert.strictEqual(yield* Queue.take(seen), null)
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'a', presenting: true }).pipe(withInvocation(sam))
      assert.strictEqual(yield* Queue.take(seen), 't1')
      yield* TestClock.adjust(1_000)
      // The page carries the presentation to the next thread's lease and leaves the first one.
      yield* kernel.invoke(presenceWatch, { thread: 't2', via: 'web', session: 'b', presenting: true }).pipe(withInvocation(sam))
      yield* kernel.invoke(presenceLeave, { thread: 't1', session: 'a' }).pipe(withInvocation(sam))
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't2' }).pipe(withInvocation(lee))).watchers, 'sam'), [true])
      assert.deepStrictEqual(presentingIn((yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(lee))).watchers, 'sam'), [])
      assert.strictEqual(yield* Queue.take(seen), 't2', 'lee, following sam, is taken to the second thread')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('one presenter per thread: a second Present is refused unless it takes over, which ends the first', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const started = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab', presenting: true }).pipe(withInvocation(sam))
      assert.isTrue(started.self.presenting, 'the presenter’s answer says its own tab presents')

      const second = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'lee-tab', presenting: true }).pipe(withInvocation(lee))
      assert.isFalse(second.self.presenting, 'refused: sam presents here')
      assert.deepStrictEqual(presentingIn(second.watchers, 'sam'), [true])
      assert.deepStrictEqual(presentingIn(second.watchers, 'lee'), [false])

      // Another thread is free: one presenter per thread, not per server.
      const elsewhere = yield* kernel.invoke(presenceWatch, { thread: 't2', via: 'web', session: 'lee-2', presenting: true }).pipe(withInvocation(lee))
      assert.isTrue(elsewhere.self.presenting)

      const took = yield* kernel
        .invoke(presenceWatch, { thread: 't1', via: 'web', session: 'lee-tab', presenting: true, takeOver: true })
        .pipe(withInvocation(lee))
      assert.isTrue(took.self.presenting)
      assert.deepStrictEqual(presentingIn(took.watchers, 'sam'), [false], 'the take over ended sam’s presentation')
      // Sam's next heartbeat, still asking to present, is refused and reads that it lost it.
      const lost = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'sam-tab', presenting: true }).pipe(withInvocation(sam))
      assert.isFalse(lost.self.presenting)
      assert.deepStrictEqual(presentingIn(lost.watchers, 'lee'), [true])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a guest follows but never presents', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      const answer = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'g', presenting: true }).pipe(withInvocation(as('guest:ann')))
      assert.isFalse(answer.self.presenting)
      assert.deepStrictEqual(presentingIn(answer.watchers, 'guest:ann'), [false])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('hiding where in one tab ends the other tab’s presentation: its next heartbeat reads that it no longer presents', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const kernel = yield* makeKernelWithBus([makePresencePlugin()])
      yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-a', presenting: true }).pipe(withInvocation(sam))
      yield* kernel.invoke(presenceWatch, { thread: 't2', via: 'web', session: 'tab-b' }).pipe(withInvocation(sam))
      yield* kernel.invoke(presenceSetVisibility, { where: false }).pipe(withInvocation(sam))
      const next = yield* kernel.invoke(presenceWatch, { thread: 't1', via: 'web', session: 'tab-a', presenting: true }).pipe(withInvocation(sam))
      assert.isFalse(next.self.presenting)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
