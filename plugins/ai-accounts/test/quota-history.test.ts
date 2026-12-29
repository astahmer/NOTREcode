import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type Quota, accountsAdd, accountsObserveRateLimits, accountsQuotaHistory } from '../src/contracts.ts'
import { accountsKernel, withStore } from './harness.ts'

/**
 * Owner, 2026-12-19: "how do i know/see how an account got its tokens drained recently & on what?". Only the last
 * quota reading was kept, so a drain left nothing to look back at. Every reading is now kept: a run of equal readings is
 * one span, and each change starts a new one.
 */

const window = (usedPercent: number) => ({ id: 'five_hour', usedPercent, resetsAt: 1_900_000_000_000, status: 'allowed' as const })
const minute = 60_000
const base = Date.UTC(2026, 0, 1)
const quotaAt = (account: string, checkedAt: number, usedPercent: number): Quota => ({
  account,
  state: 'known',
  windows: [{ id: 'five_hour', label: 'Five hour', kind: 'session', usedPercent, resetsAt: 1_900_000_000_000, windowMinutes: 300 }],
  extraUsage: null,
  exhausted: false,
  exhaustedUntil: null,
  remainingPercent: 100 - usedPercent,
  reason: null,
  checkedAt,
})
const seed = (database: string, entries: ReadonlyArray<{ readonly at: number; readonly used: number }>) =>
  withStore(database, store => Effect.forEach(entries, entry => store.saveQuota(quotaAt('claude-a', entry.at, entry.used)), { concurrency: 1 }))
const seededTimes = Array.from({ length: 25 }, (_, index) => base + index * 5 * minute)

describe('accounts.quotaHistory', () => {
  it.live('keeps each distinct reading as a span, a repeated one only stretching it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude', displayName: 'Claude A' })
      yield* kernel.invoke(accountsAdd, { id: 'claude-b', kind: 'claude', displayName: 'Claude B' })
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-a', windows: [window(10)] })
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-a', windows: [window(10)] })
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-a', windows: [window(40)] })
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-b', windows: [window(90)] })

      const history = yield* kernel.invoke(accountsQuotaHistory, { account: 'claude-a', from: 0, to: Number.MAX_SAFE_INTEGER })
      assert.deepStrictEqual(
        history.readings.map(reading => reading.windows.map(read => [read.id, read.usedPercent])),
        [[['five_hour', 10]], [['five_hour', 40]]],
      )
      const [first, second] = history.readings
      assert.isTrue(first !== undefined && second !== undefined && first.firstAt <= first.lastAt && first.lastAt <= second.firstAt)

      // A window starting after the last change still opens on the reading in force at its start.
      const later = yield* kernel.invoke(accountsQuotaHistory, { account: 'claude-a', from: (second?.lastAt ?? 0) + 1, to: Number.MAX_SAFE_INTEGER })
      assert.deepStrictEqual(
        later.readings.map(reading => reading.windows[0]?.usedPercent),
        [40],
      )
    }),
  )

  it.live('thins readings before before to the last one in each step, and leaves later ones alone', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude', displayName: 'Claude A' })
      yield* seed(
        database,
        seededTimes.map((at, index) => ({ at, used: 10 + index })),
      )
      const all = yield* kernel.invoke(accountsQuotaHistory, { account: 'claude-a', from: base, to: Number.MAX_SAFE_INTEGER })
      assert.deepStrictEqual(
        all.readings.map(reading => (reading.firstAt - base) / minute),
        seededTimes.map(at => (at - base) / minute),
      )
      const thinned = yield* kernel.invoke(accountsQuotaHistory, {
        account: 'claude-a',
        from: base,
        to: Number.MAX_SAFE_INTEGER,
        thin: { every: 10 * minute, before: base + 60 * minute },
      })
      assert.deepStrictEqual(
        thinned.readings.map(reading => (reading.firstAt - base) / minute),
        [5, 15, 25, 35, 45, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100, 105, 110, 115, 120],
      )
      assert.deepStrictEqual(
        thinned.readings.map(reading => reading.windows[0]?.usedPercent),
        [11, 13, 15, 17, 19, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34],
      )
    }),
  )

  it.live('keeps the reading in force when the window opens when no later reading falls in its step', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude', displayName: 'Claude A' })
      yield* seed(
        database,
        seededTimes.map((at, index) => ({ at, used: 10 + index })),
      )
      const history = yield* kernel.invoke(accountsQuotaHistory, {
        account: 'claude-a',
        from: base + 39 * minute,
        to: Number.MAX_SAFE_INTEGER,
        thin: { every: 10 * minute, before: base + 60 * minute },
      })
      assert.deepStrictEqual(
        history.readings.slice(0, 3).map(reading => [(reading.firstAt - base) / minute, reading.windows[0]?.usedPercent]),
        [
          [35, 17],
          [45, 19],
          [55, 21],
        ],
      )
    }),
  )
})
