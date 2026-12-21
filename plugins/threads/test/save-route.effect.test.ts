import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { ThreadRouteSave } from '../src/ui/thread-view-part.ts'

const route = { model: 'claude-code/opus', account: 'second', effort: 'low' } as const

/** A write that never answers and records whether the send cut it (which would cancel it on the server). */
const unanswered = () => {
  const seen = { cut: false }
  return { seen, write: Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (seen.cut = true)))) }
}

interface Setup {
  readonly write?: Effect.Effect<void, unknown>
  readonly read?: Effect.Effect<unknown, unknown>
  readonly connected?: Effect.Effect<void>
  readonly posted?: boolean
}

const save = (setup: Setup) =>
  ThreadRouteSave.beforeSend<never>({ route, write: Effect.void, read: Effect.succeed(route), connected: Effect.void, posted: false, ...setup })

it.effect('continues once when the write landed but its reply never arrived, and leaves the write running', () =>
  Effect.gen(function* () {
    let starts = 0
    const { seen, write } = unanswered()
    const fiber = yield* save({ write }).pipe(
      Effect.tap(() => Effect.sync(() => ++starts)),
      Effect.forkChild,
    )
    yield* TestClock.adjust('5 seconds')
    assert.strictEqual(starts, 1)
    yield* Fiber.join(fiber)
    assert.isFalse(seen.cut)
  }),
)

it.effect('waits for a slow write instead of cancelling it', () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<void>()
    let landed = false
    const write = Deferred.await(answer).pipe(Effect.andThen(Effect.sync(() => (landed = true))), Effect.asVoid)
    const read = Effect.sync(() => (landed ? route : undefined))
    const fiber = yield* save({ write, read }).pipe(Effect.forkChild)
    yield* TestClock.adjust('5 seconds')
    yield* Deferred.succeed(answer, undefined)
    yield* Fiber.join(fiber)
    assert.isTrue(landed)
  }),
)

it.effect('rejects a missing, different or unresponsive route, and cancels the write it gave up on', () =>
  Effect.gen(function* () {
    for (const saved of [undefined, { ...route, account: null }, { ...route, effort: 'high' }, { ...route, model: 'other' }, null]) {
      const read = saved === null ? Effect.never : Effect.succeed(saved)
      const { seen, write } = unanswered()
      const fiber = yield* save({ write, read }).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust('30 seconds')
      assert.deepInclude(yield* Fiber.join(fiber), { _tag: 'ThreadRouteUnconfirmed' })
      assert.isTrue(seen.cut)
    }
  }),
)

it.effect('does not count time spent reconnecting', () =>
  Effect.gen(function* () {
    const online = yield* Deferred.make<void>()
    let done = false
    const { write } = unanswered()
    const fiber = yield* save({ write, read: Effect.succeed(undefined), connected: Deferred.await(online) }).pipe(
      Effect.flip,
      Effect.ensuring(Effect.sync(() => (done = true))),
      Effect.forkChild,
    )
    yield* TestClock.adjust('1 minute')
    assert.isFalse(done)
    yield* Deferred.succeed(online, undefined)
    yield* TestClock.adjust('15 seconds')
    assert.deepInclude(yield* Fiber.join(fiber), { _tag: 'ThreadRouteUnconfirmed' })
  }),
)

it.effect('tells a person whose message already posted how to start the turn', () =>
  Effect.gen(function* () {
    const failure = (posted: boolean) =>
      Effect.gen(function* () {
        const fiber = yield* save({ write: Effect.never, read: Effect.succeed(undefined), posted }).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust('15 seconds')
        const said = yield* Fiber.join(fiber)

        return said instanceof Error && 'hint' in said ? String(said.hint) : ''
      })
    assert.include(yield* failure(true), 'send a follow-up')
    assert.include(yield* failure(false), 'send again')
  }),
)

it.effect('does not read back a successful write or hide a refusal', () =>
  Effect.gen(function* () {
    const read = Effect.die('unexpected read')
    yield* save({ read })
    assert.strictEqual(yield* save({ write: Effect.fail('refused'), read }).pipe(Effect.flip), 'refused')
  }),
)
