import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Effect } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import type { Quota } from '../src/contracts.ts'
import {
  accountsAdd,
  accountsDisable,
  accountsList,
  accountsMarkRefused,
  accountsObserveRateLimits,
  accountsQuota,
  accountsRefresh,
  accountsStatus,
} from '../src/contracts.ts'
import { accountsKernel, sentinel, withEnv, withStore } from './harness.ts'

/**
 * `readDueAt` lets the status bar skip `accounts.refresh` until a reading is due: an account never read is due now, a
 * fresh reading is due when its TTL ends (5 minutes by default), and an account turned off is never read.
 */

const minute = 60_000
const day = 24 * 60 * minute
const withKey = withEnv({ HOME: '/nonexistent', MISTRAL_KEY: sentinel })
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

  // Owner 2026-12-22: a spent account was never read again before its reset, so a wrong verdict (an API credit that
  // read as the whole account) kept itself alive for the nine days left on it.
  it.effect('a spent account is read again on the slow interval, not left until its reset', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'claude-a', kind: 'claude' })
      const dueOf = Effect.map(kernel.invoke(accountsList, {}), views => views.find(view => view.account.id === 'claude-a')?.readDueAt ?? null)

      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'claude-a',
        windows: [{ id: 'seven_day', usedPercent: 100, resetsAt: (yield* Clock.currentTimeMillis) + 9 * day, status: 'rejected' }],
      })
      const view = (yield* kernel.invoke(accountsList, {})).find(each => each.account.id === 'claude-a')
      assert.isTrue(view?.quota?.exhausted, 'the reading spends the plan window')
      const now = yield* Clock.currentTimeMillis
      const due = (yield* dueOf) ?? 0
      assert.isAtLeast(due, now + 30 * minute, 'a spent account is not read as often as a healthy one')
      assert.isAtMost(due, now + 2 * 60 * minute, 'but it is read again long before its nine-day reset')

      yield* TestClock.adjust('3 hours')
      const later = (yield* dueOf) ?? Number.POSITIVE_INFINITY
      assert.isAtMost(later, yield* Clock.currentTimeMillis, 'the slow interval ends, so the reading is due again')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // A hold a provider refused is not a quota reading's: no reading can say it ended, so it keeps waiting for its own
  // end, exactly as before (owner, 2026-12-22: "a hold that came from a provider's refusal ... keep today's behaviour").
  it.effect("a runtime refusal's hold keeps waiting for its end, and a reading that says nothing does not lift it", () =>
    Effect.gen(function* () {
      // The billing read answers no bucket at all: a reading that says nothing about what was refused.
      const { kernel } = yield* accountsKernel({
        httpClient: HttpClient.make(request => Effect.sync(() => HttpClientResponse.fromWeb(request, new Response('{}', { status: 200 })))),
        accounts: { probeOnSelect: false },
      })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'mistral-1', refusal: 'quota', message: 'the runtime refused this account' })
      const dueOf = Effect.map(kernel.invoke(accountsList, {}), views => views.find(view => view.account.id === 'mistral-1')?.readDueAt ?? 0)

      const now = yield* Clock.currentTimeMillis
      assert.isAtLeast(yield* dueOf, now + 14 * minute, "a refusal's hold is not read on the slow interval")

      const read = yield* kernel.invoke(accountsQuota, { account: 'mistral-1' })
      assert.isTrue(read.exhausted, 'a reading that says nothing about the refusal keeps the hold')
      assert.match(read.reason ?? '', /the runtime refused this account/u)
      assert.isAtLeast(yield* dueOf, now + 14 * minute, 'and its end does not move: the reading is not what holds it')
    }).pipe(withKey, Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-22: an existing home held a Mistral reading from before its buckets named lanes, and that reading
  // held the whole account (API credit spent = account spent) for the nine days left on it.
  it.effect('a reading stored before its provider declared lanes is due at once', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })
      const now = yield* Clock.currentTimeMillis
      const resetsAt = now + 9 * day
      const beforeLanes: Quota = {
        account: 'mistral-1',
        state: 'known',
        windows: [
          { id: 'api-credit', label: 'API credit', kind: 'monthly', usedPercent: 100, resetsAt, windowMinutes: null },
          { id: 'vibe-studio', label: 'Vibe & Studio allowance', kind: 'other', usedPercent: 29.6, resetsAt, windowMinutes: null },
        ],
        extraUsage: null,
        exhausted: true,
        exhaustedUntil: resetsAt,
        remainingPercent: 0,
        reason: 'plan spent: API credit',
        checkedAt: now,
      }
      yield* withStore(database, store => Effect.all([store.saveQuota(beforeLanes), store.markExhausted('mistral-1', resetsAt, 'plan spent: API credit')]))

      const due = (yield* kernel.invoke(accountsList, {})).find(view => view.account.id === 'mistral-1')?.readDueAt ?? null
      assert.isNotNull(due)
      assert.isAtMost(due ?? Number.POSITIVE_INFINITY, now, 'a reading its provider has outgrown is due at once, not in nine days')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
