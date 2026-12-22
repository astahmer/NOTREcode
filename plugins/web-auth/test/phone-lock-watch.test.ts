import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, Fiber, Queue } from 'effect'
import { TestClock } from 'effect/testing'
import type { PhonePinStatus } from '../src/contracts.ts'
import { PhoneLockFailed, type PhoneLockPage, watchPhoneLock } from '../src/web/phone-lock.ts'

const minute = 60_000

/**
 * A server that holds one lock and a page that keeps what the watch did to it, both on the test clock: the same rule as
 * the real server (locked once the delay passed since the last reported use), with the network to cut.
 */
const phone = Effect.gen(function* () {
  const clock = yield* Clock.Clock
  const now = () => clock.currentTimeMillisUnsafe()
  const woken = yield* Queue.sliding<void>(1)
  const at = { active: now(), use: now(), configured: true, afterMinutes: 5, reachable: true, changed: false }
  const reports: Array<number> = []
  const seen = { covered: false, locked: false, asked: 0, reports }
  const status = (): PhonePinStatus => {
    const end = at.active + at.afterMinutes * minute
    return {
      offered: true,
      phone: true,
      configured: at.configured,
      locked: at.configured && now() >= end,
      afterMinutes: at.afterMinutes,
      locksInMillis: at.configured ? Math.max(0, end - now()) : null,
      retryInMillis: 0,
    }
  }
  const answer = (change: () => void) =>
    Effect.suspend(() => {
      if (!at.reachable) return Effect.fail(new PhoneLockFailed({ message: 'could not reach this server', hint: 'Check the connection.', status: 0 }))
      change()
      return Effect.succeed(status())
    })
  const page: PhoneLockPage = {
    now,
    lastUse: () => at.use,
    woken: Queue.take(woken),
    takeChanged: () => {
      const was = at.changed
      at.changed = false
      return was
    },
    cover: covered => void (seen.covered = covered),
    locked: () => void (seen.locked = true),
  }
  const fiber = yield* watchPhoneLock({
    page,
    status: answer(() => void (seen.asked += 1)),
    report: idleMillis =>
      answer(() => {
        seen.reports.push(idleMillis)
        if (!status().locked) at.active = Math.max(at.active, now() - idleMillis)
      }),
  }).pipe(Effect.forkChild)
  const wake = Effect.sync(() => void Queue.offerUnsafe(woken, undefined))

  return { at, seen, now, wake, fiber }
})

describe('the phone lock watch', () => {
  it.effect('an unused phone is covered and handed to the PIN screen when the delay runs out, not before', () =>
    Effect.gen(function* () {
      const { seen, fiber } = yield* phone
      yield* TestClock.adjust('299 seconds')
      assert.deepStrictEqual([seen.covered, seen.locked], [false, false])
      yield* TestClock.adjust('1 second')
      assert.deepStrictEqual([seen.covered, seen.locked], [true, true])
      yield* Fiber.join(fiber)
    }),
  )

  it.effect('use moves the lock back, is reported with its age, and an idle page reports nothing', () =>
    Effect.gen(function* () {
      const { at, seen, now, fiber } = yield* phone
      yield* TestClock.adjust('100 seconds')
      assert.deepStrictEqual(seen.reports, [], 'no use, no report')
      at.use = now()
      yield* TestClock.adjust('200 seconds')
      assert.deepStrictEqual(seen.reports, [5_000], 'one report, five seconds after the touch')
      assert.isFalse(seen.locked, 'the delay runs from the touch')
      yield* TestClock.adjust('100 seconds')
      assert.isTrue(seen.locked)
      yield* Fiber.join(fiber)
    }),
  )

  it.effect('another tab used meanwhile keeps this one open: it is uncovered once the server says so', () =>
    Effect.gen(function* () {
      const { at, seen, now, fiber } = yield* phone
      yield* TestClock.adjust('200 seconds')
      at.active = now()
      yield* TestClock.adjust('100 seconds')
      assert.deepStrictEqual([seen.covered, seen.locked], [false, false])
      yield* TestClock.adjust('200 seconds')
      assert.isTrue(seen.locked)
      yield* Fiber.join(fiber)
    }),
  )

  it.effect('with no network the page stays covered past the delay, and locks once the server answers', () =>
    Effect.gen(function* () {
      const { at, seen, fiber } = yield* phone
      yield* TestClock.adjust('10 seconds')
      at.reachable = false
      yield* TestClock.adjust('10 minutes')
      assert.deepStrictEqual([seen.covered, seen.locked], [true, false])
      at.reachable = true
      yield* TestClock.adjust('5 seconds')
      assert.isTrue(seen.locked)
      yield* Fiber.join(fiber)
    }),
  )

  it.effect('without a PIN nothing is polled; a PIN set on this page starts the watch, a shorter delay applies at once', () =>
    Effect.gen(function* () {
      const { at, seen, now, wake, fiber } = yield* phone
      at.configured = false
      at.changed = true
      yield* wake
      yield* TestClock.adjust('1 hour')
      const asked = seen.asked
      assert.isFalse(seen.covered)
      yield* TestClock.adjust('1 hour')
      assert.strictEqual(seen.asked, asked, 'a phone without a PIN waits for the settings')
      at.configured = true
      at.active = now()
      at.changed = true
      yield* wake
      yield* TestClock.adjust('30 seconds')
      at.afterMinutes = 1
      at.changed = true
      yield* wake
      yield* TestClock.adjust('30 seconds')
      assert.isTrue(seen.locked)
      yield* Fiber.join(fiber)
    }),
  )
})
