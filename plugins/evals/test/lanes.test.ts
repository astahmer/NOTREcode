import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { lanesOf, shareJudge } from '../src/lanes.ts'

const request = { prompt: 'p', rubric: 'r', submission: 's' }

/** A judge that spends `price` a call and refuses past `budget`, as the bound judge does. */
const priced = (input: { readonly price: number; readonly budget: number; readonly before?: Effect.Effect<void> }) =>
  Effect.gen(function* () {
    const spent = yield* Ref.make(0)
    const judge = () =>
      Effect.gen(function* () {
        if ((yield* Ref.get(spent)) + input.price > input.budget) return { score: 0, reason: 'budget' }
        yield* input.before ?? Effect.yieldNow
        yield* Ref.update(spent, total => total + input.price)

        return { score: 1, reason: '' }
      })
    return { judge, spent: Ref.get(spent) }
  })

describe('lanesOf', () => {
  const logins = (items: ReadonlyArray<string>) => lanesOf(items, item => (item[0] === '-' ? [] : item.slice(0, -1).split('+')))

  it('gives each login a lane, keeps plan order inside it, and runs without a login share one', () => {
    assert.deepStrictEqual(
      logins(['x1', 'y1', '-1', 'x2', '-2', 'y2']).map(lane => [[...lane.logins], lane.items]),
      [
        [['x'], ['x1', 'x2']],
        [['y'], ['y1', 'y2']],
        [[], ['-1', '-2']],
      ],
    )
  })

  it('joins the lanes of a run that holds several logins, whatever the order', () => {
    assert.deepStrictEqual(
      logins(['x1', 'y1', 'z1', 'x+y1', 'y2']).map(lane => lane.items),
      [['x1', 'y1', 'x+y1', 'y2'], ['z1']],
    )
    assert.deepStrictEqual(logins(['x+y1', 'x1', 'y1']).length, 1)
  })
})

describe('shareJudge', () => {
  it.effect('never spends past the budget from two runs at once, and charges each run its own calls', () =>
    Effect.gen(function* () {
      const shared = yield* shareJudge(yield* priced({ price: 10, budget: 30 }))
      const one = yield* shared.seat(false)
      const two = yield* shared.seat(false)
      const verdicts = yield* Effect.all([one.judge(request), two.judge(request), one.judge(request), two.judge(request)], { concurrency: 'unbounded' })
      assert.strictEqual(verdicts.filter(verdict => verdict.score === 1).length, 3)
      const each = [yield* one.spent, yield* two.spent]
      assert.deepStrictEqual(each.toSorted(), [10, 20])
    }),
  )

  it.effect('keeps the judge off its own login while a run plays on it, and does not count the wait as the run’s time', () =>
    Effect.gen(function* () {
      const shared = yield* shareJudge(yield* priced({ price: 1, budget: 100 }))
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const own = yield* shared.seat(true)
      const other = yield* shared.seat(false)
      const holder = yield* shared
        .holding(
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return yield* own.judge(request)
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const waiting = yield* other.judge(request).pipe(Effect.forkChild)
      yield* TestClock.adjust('3 seconds')
      assert.strictEqual(yield* other.spent, 0, 'the other run’s call waits for the login')
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual((yield* Fiber.join(holder)).score, 1, 'the holder judges without waiting for itself')
      assert.strictEqual((yield* Fiber.join(waiting)).score, 1)
      assert.deepStrictEqual([yield* own.waitedMillis, yield* other.waitedMillis], [0, 3_000])
    }),
  )
})
