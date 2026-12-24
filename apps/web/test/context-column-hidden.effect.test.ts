// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { agentEvents } from '@notrecode/agent-loop/contracts'
import { uiContextCardsChanges } from '@notrecode/runtime-contracts/context-cards'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Fiber, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { changes, every30s, unreadRetry, watched } from '../src/web/views/context-column-component.ts'

/**
 * Reading a thread's side cards starts work on the server (the Branch map's counts run `jj log`), so a hidden tab asks for
 * none of them, whatever happens in the thread, and asks once when the person is back.
 */

/** A server on which a tool call ends and a watched card changes every 5 s. */
const busyClient = KernelClient.of({
  participant: { id: 'alice', kind: 'human' },
  invoke: operation => Effect.die(`these streams only follow, they asked ${operation.id}`),
  invokeById: () => Effect.die('the column reads by contract'),
  stream: operation => {
    const sent: Schema.Json =
      operation.id === agentEvents.id
        ? { _tag: 'Delivery', cursor: 1, event: { _tag: 'ToolFinished', runId: 'r1', threadId: 't1', step: 1, callId: 'c1', isError: false } }
        : { card: 'workspace.changes' }
    assert.include([agentEvents.id, uiContextCardsChanges.id], operation.id)

    return Stream.tick('5 seconds').pipe(
      Stream.drop(1),
      Stream.mapEffect(() => Schema.decodeUnknownEffect(operation.output)(sent).pipe(Effect.orDie)),
    )
  },
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

/** Follows the four sources, each counted on its own, in a tab the test hides and shows. */
const followed = Effect.gen(function* () {
  const asked = { changes: 0, watched: 0, unread: 0, every: 0 }
  const count = (source: keyof typeof asked) => () =>
    Effect.sync(() => {
      asked[source] += 1
    })
  const running = yield* Effect.all(
    [
      Stream.runForEach(changes('t1'), count('changes')),
      Stream.runForEach(watched('t1'), count('watched')),
      Stream.runForEach(unreadRetry, count('unread')),
      Stream.runForEach(every30s, count('every')),
    ],
    { concurrency: 'unbounded', discard: true },
  ).pipe(Effect.provideService(KernelClient, busyClient), Effect.forkChild)
  const settled = Effect.repeat(Effect.yieldNow, { times: 20 })
  yield* settled

  return {
    running,
    /** What each source asked for while `seconds` passed. */
    during: (seconds: number) =>
      Effect.gen(function* () {
        const before = { ...asked }
        yield* Effect.forEach(Array.from({ length: seconds * 2 }), () => TestClock.adjust('500 millis').pipe(Effect.andThen(settled)), { discard: true })

        return {
          changes: asked.changes - before.changes,
          watched: asked.watched - before.watched,
          unread: asked.unread - before.unread,
          every: asked.every - before.every,
        }
      }),
    /** What each source asked for at the moment the tab changed, before any time passed. */
    turn: (state: 'hidden' | 'visible') =>
      Effect.gen(function* () {
        const before = { ...asked }
        yield* setVisibility(state)
        yield* settled

        return {
          changes: asked.changes - before.changes,
          watched: asked.watched - before.watched,
          unread: asked.unread - before.unread,
          every: asked.every - before.every,
        }
      }),
  }
})

const setVisibility = (state: 'hidden' | 'visible') =>
  Effect.sync(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  })

const nothing = { changes: 0, watched: 0, unread: 0, every: 0 }

describe('the side cards of a hidden tab', () => {
  // Planted faults: any one source without its visibility gate reads in the hidden minute, and `every30s` without its
  // fresh start on return leaves the cards up to 30 s old in front of someone who is back.
  it.effect('no source asks for the cards while the tab is hidden, and one asks once when it is shown again', () =>
    Effect.gen(function* () {
      const cards = yield* followed
      const shown = yield* cards.during(60)
      assert.strictEqual(shown.every, 2, 'a shown tab reads every 30 s, and not at opening: its first read did')
      assert.isAbove(Math.min(shown.changes, shown.watched, shown.unread), 0, 'and each other source asks too')
      assert.deepStrictEqual(yield* cards.turn('hidden'), nothing)
      assert.deepStrictEqual(yield* cards.during(60), nothing, 'a hidden tab reads nothing')
      assert.deepStrictEqual(yield* cards.turn('visible'), { ...nothing, every: 1 }, 'shown again, it reads once at once')
      const back = yield* cards.during(60)
      assert.strictEqual(back.every, 2, 'and every 30 s from there')
      assert.isAbove(Math.min(back.changes, back.watched, back.unread), 0)
      yield* Fiber.interrupt(cards.running)
    }).pipe(Effect.ensuring(setVisibility('visible'))),
  )

  it.effect('a tab opened hidden reads the cards again as soon as it is shown', () =>
    Effect.gen(function* () {
      yield* setVisibility('hidden')
      const cards = yield* followed
      assert.deepStrictEqual(yield* cards.during(60), nothing)
      assert.deepStrictEqual(yield* cards.turn('visible'), { ...nothing, every: 1 })
      yield* Fiber.interrupt(cards.running)
    }).pipe(Effect.ensuring(setVisibility('visible'))),
  )
})
