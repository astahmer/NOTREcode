import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { accountsAdd, accountsDisable, accountsList, accountsObserveRateLimits, accountsRefresh, accountsStatus } from '../src/contracts.ts'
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

  // Live 2026-12-21: a Copilot profile naming nobody kept its first reading's time, so it stayed due and the status bar
  // asked `accounts.refresh` every minute.
  it.effect('a status read that keeps the recorded reading is not due again until the status TTL ends', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
      yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })
      yield* TestClock.adjust('6 minutes')

      yield* kernel.invoke(accountsRefresh, {})
      const now = yield* Clock.currentTimeMillis
      const due = (yield* kernel.invoke(accountsList, {})).find(view => view.account.id === 'copilot-1')?.readDueAt ?? null
      assert.isAtLeast(due ?? 0, now + 5 * minute, 'the read that just ran counts, whatever reading it kept')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
