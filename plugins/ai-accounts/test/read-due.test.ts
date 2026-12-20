import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect } from 'effect'
import { accountsAdd, accountsDisable, accountsList, accountsObserveRateLimits } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

/**
 * `readDueAt` lets the status bar skip `accounts.refresh` until a reading is due: an account never read is due now, a
 * fresh reading is due when its TTL ends (5 minutes by default), and an account turned off is never read.
 */

const minute = 60_000
const window = { id: 'five_hour', usedPercent: 40, resetsAt: 1_900_000_000_000, status: 'allowed' as const }

describe('accounts.list says when each account is next read', () => {
  it.live('due now before any reading, at the TTL after one, never once off', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      const dueOf = Effect.map(kernel.invoke(accountsList, {}), views => views.find(view => view.account.id === 'claude-a')?.readDueAt ?? null)

      const unread = yield* dueOf
      assert.isNotNull(unread)
      assert.isAtMost(unread ?? Number.POSITIVE_INFINITY, yield* Clock.currentTimeMillis, 'an account never read is due now')

      const before = yield* Clock.currentTimeMillis
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'claude-a', windows: [window] })
      const after = yield* Clock.currentTimeMillis
      const read = (yield* dueOf) ?? 0
      assert.isAtLeast(read, before + 5 * minute)
      assert.isAtMost(read, after + 5 * minute)

      yield* kernel.invoke(accountsDisable, { account: 'claude-a' })
      assert.isNull(yield* dueOf)
    }),
  )
})
