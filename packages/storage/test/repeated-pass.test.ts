import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { repeatPass } from '@notrecode/storage/repeated-pass'
import { Deferred, Effect, Fiber, Queue, Ref } from 'effect'
import { TestClock } from 'effect/testing'

const database = SqlitePlatform.node({ filename: ':memory:' })

/** One life of a plugin: starts the loop, lets `minutes` pass, and stops it the way a settings change does. */
const life = <A, E, R>(options: { readonly pass: Effect.Effect<A, E, R>; readonly minutes: number; readonly settings?: string }) =>
  Effect.gen(function* () {
    const loop = yield* Effect.forkChild(
      repeatPass(
        {
          name: 'test:pass',
          handle: { retired: Effect.never },
          every: '1 hour',
          startAfter: '1 minute',
          ...(options.settings === undefined ? {} : { settings: options.settings }),
        },
        options.pass,
      ),
    )
    for (let minute = 0; minute < options.minutes; minute++) yield* TestClock.adjust('1 minute')
    yield* Fiber.interrupt(loop)
  })

const counted = Effect.map(Ref.make(0), runs => ({ runs: Ref.get(runs), pass: Ref.update(runs, count => count + 1) }))

describe('repeatPass', () => {
  it.effect('runs once an hour although settings change every ten minutes', () =>
    Effect.gen(function* () {
      const { runs, pass } = yield* counted
      for (let change = 0; change < 6; change++) yield* life({ pass, minutes: 10 })
      assert.strictEqual(yield* runs, 1)
      for (let change = 0; change < 12; change++) yield* life({ pass, minutes: 10 })
      assert.strictEqual(yield* runs, 3)
    }).pipe(Effect.provide(database)),
  )

  it.effect('repeats on its own while nothing restarts it', () =>
    Effect.gen(function* () {
      const { runs, pass } = yield* counted
      yield* life({ pass, minutes: 180 })
      assert.strictEqual(yield* runs, 3)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a pass whose own settings changed is due at once', () =>
    Effect.gen(function* () {
      const { runs, pass } = yield* counted
      yield* life({ pass, minutes: 5, settings: '30 days' })
      yield* life({ pass, minutes: 5, settings: '30 days' })
      assert.strictEqual(yield* runs, 1)
      yield* life({ pass, minutes: 5, settings: '7 days' })
      assert.strictEqual(yield* runs, 2)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a pass that failed or was cut is due after the next start, and a failed one waits its hour in the same life', () =>
    Effect.gen(function* () {
      const tries = yield* Queue.unbounded<string>()
      const failing = Effect.andThen(Queue.offer(tries, 'failed'), Effect.fail('no'))
      yield* life({ pass: failing, minutes: 30 })
      assert.deepStrictEqual(yield* Queue.takeAll(tries), ['failed'])
      yield* life({ pass: Effect.andThen(Queue.offer(tries, 'cut'), Effect.never), minutes: 5 })
      yield* life({ pass: Queue.offer(tries, 'whole'), minutes: 5 })
      yield* life({ pass: Queue.offer(tries, 'too early'), minutes: 5 })
      assert.deepStrictEqual(yield* Queue.takeAll(tries), ['cut', 'whole'])
    }).pipe(Effect.provide(database)),
  )

  it.effect('ends once its plugin was replaced: a wait is cut short, a pass under way finishes and counts for the next life', () =>
    Effect.gen(function* () {
      const { runs, pass } = yield* counted
      const started = yield* Queue.unbounded<void>()
      const finish = yield* Deferred.make<void>()
      const replaced = yield* Deferred.make<void>()
      const slow = Queue.offer(started, undefined).pipe(Effect.andThen(Deferred.await(finish)), Effect.andThen(pass))
      const options = { name: 'test:pass', handle: { retired: Deferred.await(replaced) }, every: '1 hour', startAfter: '1 minute' } as const
      const running = yield* Effect.forkChild(repeatPass(options, slow))
      yield* TestClock.adjust('1 minute')
      yield* Queue.take(started)
      const waiting = yield* Effect.forkChild(repeatPass({ ...options, name: 'test:waiting', startAfter: '1 day' }, pass))
      yield* Deferred.succeed(replaced, undefined)
      yield* Fiber.join(waiting)
      assert.strictEqual(yield* runs, 0)
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(running)
      assert.strictEqual(yield* runs, 1)
      yield* life({ pass, minutes: 30 })
      assert.strictEqual(yield* runs, 1)
    }).pipe(Effect.provide(database)),
  )
})
