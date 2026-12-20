import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { accountsAdd, accountsObserveRateLimits, accountsQuotaHistory } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

/**
 * Owner, 2026-12-19: "how do i know/see how an account got its tokens drained recently & on what?". Only the last
 * quota reading was kept, so a drain left nothing to look back at. Every reading is now kept: a run of equal readings is
 * one span, and each change starts a new one.
 */

const window = (usedPercent: number) => ({ id: 'five_hour', usedPercent, resetsAt: 1_900_000_000_000, status: 'allowed' as const })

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
})
