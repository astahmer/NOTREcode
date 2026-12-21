import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { ThreadRouteSave } from '../src/ui/thread-view-part.ts'

const route = { model: 'claude-code/opus', account: 'second', effort: 'low' } as const

it.effect('continues once when the write landed but its reply never arrived', () =>
  Effect.gen(function* () {
    let starts = 0
    const fiber = yield* ThreadRouteSave.beforeSend(route, Effect.never, Effect.succeed(route)).pipe(
      Effect.tap(() => Effect.sync(() => ++starts)),
      Effect.forkChild,
    )
    yield* TestClock.adjust('5 seconds')
    assert.strictEqual(starts, 1)
    yield* Fiber.join(fiber)
  }),
)

it.effect('rejects a missing, different or unresponsive route after a lost reply', () =>
  Effect.gen(function* () {
    for (const saved of [undefined, { ...route, account: null }, { ...route, effort: 'high' }, { ...route, model: 'other' }, null]) {
      const read = saved === null ? Effect.never : Effect.succeed(saved)
      const fiber = yield* ThreadRouteSave.beforeSend(route, Effect.never, read).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust('10 seconds')
      assert.deepInclude(yield* Fiber.join(fiber), { _tag: 'ThreadRouteUnconfirmed' })
    }
  }),
)

it.effect('does not read back a successful write or hide a refusal', () =>
  Effect.gen(function* () {
    const read = Effect.die('unexpected read')
    yield* ThreadRouteSave.beforeSend(route, Effect.void, read)
    assert.strictEqual(yield* ThreadRouteSave.beforeSend(route, Effect.fail('refused'), read).pipe(Effect.flip), 'refused')
  }),
)
