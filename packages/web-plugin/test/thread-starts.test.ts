import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { threadStarts } from '../src/thread-starts.ts'

const live = { follow: { late: true } }

describe('where a new thread begins', () => {
  it.effect('a reader of any other thread reads from now on, joining the request in flight', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* threadStarts.reading('known'), live)
    }),
  )

  it.effect('readers that mount before the turn has its offset wait for it, and begin where the page does', () =>
    Effect.gen(function* () {
      threadStarts.begin('new')
      const chip = yield* Effect.forkChild(threadStarts.reading('new'), { startImmediately: true })
      assert.isFalse(yield* threadStarts.opened('new'))
      assert.isUndefined(chip.pollUnsafe(), 'no offset yet: the chip waits, whatever the page shows')
      yield* threadStarts.settle('new', 41)
      assert.deepStrictEqual(yield* Fiber.join(chip), { follow: { late: false, after: '41' } })
      assert.deepStrictEqual(yield* threadStarts.reading('new'), { follow: { late: true, after: '41' } }, 'the page has not opened its read yet')
      assert.isTrue(yield* threadStarts.opened('new'), 'the thread’s first read')
      assert.isFalse(yield* threadStarts.opened('new'), 'a page back on the thread reads on from what it drew')
      assert.deepStrictEqual(yield* threadStarts.reading('new'), live, 'a later reader joins the page’s read')
    }),
  )

  it.effect('a send that started no turn lets its readers go', () =>
    Effect.gen(function* () {
      threadStarts.begin('failed')
      const chip = yield* Effect.forkChild(threadStarts.reading('failed'), { startImmediately: true })
      yield* threadStarts.settle('failed', undefined)
      assert.deepStrictEqual(yield* Fiber.join(chip), live)
      assert.deepStrictEqual(yield* threadStarts.reading('failed'), live)
    }),
  )
})
