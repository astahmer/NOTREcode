import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { Reader, type RowsAnswer } from '../src/board.ts'

/**
 * A `presence.overview` follower remembers its own read rights until a membership or sharing change (PR #82 review,
 * should-fix 3). A right asked while that change lands was decided on what the change took away: the follower re-reads
 * at once, but if that answer were remembered, the next read would trust it for a whole `readerTrustMillis` and keep the
 * unshared thread, with who is on it, on the rows.
 */
describe('presence rows reader: what a membership change makes it forget', () => {
  it.effect('a right asked before a change and answered after it is not remembered', () =>
    Effect.gen(function* () {
      const reader = new Reader<ReadonlyMap<string, string>>()
      const answered = yield* Deferred.make<RowsAnswer>()
      let asks = 0
      const ask = Effect.andThen(
        Effect.sync(() => (asks += 1)),
        Deferred.await(answered),
      )

      const pending = yield* Effect.forkChild(reader.rightOf('t1', 1_000, ask))
      yield* Effect.yieldNow
      // The sharing change reaches the follower while `threads.get` is still on its way with the old answer.
      reader.forget()
      yield* Deferred.succeed(answered, { allowed: true, title: 'Secret' })
      const late = yield* Fiber.join(pending)
      assert.isTrue(late.answer.allowed, 'the read that asked still gets its answer')

      const denied = { allowed: false, title: undefined } satisfies RowsAnswer
      const next = yield* reader.rightOf(
        't1',
        1_001,
        Effect.sync(() => ((asks += 1), denied)),
      )
      assert.deepStrictEqual(next.answer, denied, 'the next read asks again, after the change')
      assert.strictEqual(asks, 2)
    }),
  )

  it.effect('names asked before a change and answered after it are not remembered either', () =>
    Effect.gen(function* () {
      const reader = new Reader<string>()
      const answered = yield* Deferred.make<string>()
      const pending = yield* Effect.forkChild(reader.namedFor('alice', 1_000, Deferred.await(answered)))
      yield* Effect.yieldNow
      reader.forget()
      yield* Deferred.succeed(answered, 'Alice, as her old share named her')
      yield* Fiber.join(pending)

      const named = yield* reader.namedFor('alice', 1_001, Effect.succeed('a neutral name'))
      assert.strictEqual(named.named, 'a neutral name', 'named again after the change')
    }),
  )

  it.effect('an answer with no change in between is remembered', () =>
    Effect.gen(function* () {
      const reader = new Reader<string>()
      let asks = 0
      const ask = Effect.sync(() => ((asks += 1), { allowed: true, title: 'Open' }))
      yield* reader.rightOf('t1', 1_000, ask)
      yield* reader.rightOf('t1', 2_000, ask)
      assert.strictEqual(asks, 1, 'asked once')
    }),
  )
})
