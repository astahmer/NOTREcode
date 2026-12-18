import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { accountsAdd, accountsList, accountsMarkRefused, accountsObserveRateLimits, accountsSelect } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

const minute = 60_000

describe('recorded quota windows at selection time', () => {
  it.effect('a refusal shorter than a spent window keeps the account blocked until that window resets', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      yield* kernel.invoke(accountsAdd, { id: 'weekly-spent', kind: 'claude', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'spare', kind: 'claude', priority: 1 })
      const weeklyResets = 60 * minute
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'weekly-spent',
        windows: [{ id: 'seven_day', usedPercent: 100, resetsAt: weeklyResets, status: 'rejected' }],
      })
      // The provider refuses again through the runtime, naming a reset that comes before the window's own reset.
      const refused = yield* kernel.invoke(accountsMarkRefused, {
        account: 'weekly-spent',
        refusal: 'quota',
        message: 'usage limit reached',
        until: 10 * minute,
      })
      assert.strictEqual(refused.quota?.exhaustedUntil, weeklyResets, 'a shorter refusal never shortens a known reset')

      // Both blockers are active: the later one is the one that holds.
      const views = yield* kernel.invoke(accountsList, {})
      assert.deepInclude(views.find(entry => entry.account.id === 'weekly-spent')?.quota ?? {}, {
        exhausted: true,
        exhaustedUntil: weeklyResets,
      })

      // Just past the refusal, the spent window still holds the account out of routing.
      yield* TestClock.adjust(11 * minute)
      const afterRefusal = yield* kernel.invoke(accountsSelect, { kind: 'claude' })
      assert.strictEqual(afterRefusal.account.id, 'spare')
      assert.match(afterRefusal.skipped.find(entry => entry.account === 'weekly-spent')?.reason ?? '', /quota exhausted until 1970-01-01T01:00:00/)

      // Past the window's own reset it carries no usage any more: the account routes again.
      yield* TestClock.adjust(50 * minute)
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'weekly-spent')
    }),
  )

  it.effect('an expired window leaves the headroom to the windows still running', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false, strategy: 'most-remaining' } })
      yield* kernel.invoke(accountsAdd, { id: 'weekly-reset', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'half', kind: 'claude' })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'weekly-reset',
        windows: [
          { id: 'seven_day', usedPercent: 100, resetsAt: 20 * minute, status: 'rejected' },
          { id: 'five_hour', usedPercent: 30, resetsAt: 300 * minute, status: 'warning' },
        ],
      })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'half',
        windows: [{ id: 'five_hour', usedPercent: 50, resetsAt: 300 * minute, status: 'warning' }],
      })

      // The weekly window reset while the reading stood: its 100% describes a period that is over.
      yield* TestClock.adjust(25 * minute)
      const views = yield* kernel.invoke(accountsList, {})
      assert.deepInclude(views.find(entry => entry.account.id === 'weekly-reset')?.quota ?? {}, {
        exhausted: false,
        exhaustedUntil: null,
        remainingPercent: 70,
      })
      assert.deepInclude(views.find(entry => entry.account.id === 'half')?.quota ?? {}, { remainingPercent: 50 })

      // Selection reads the same headroom the read output shows, so the wider account wins.
      const picked = yield* kernel.invoke(accountsSelect, { kind: 'claude' })
      assert.strictEqual(picked.account.id, 'weekly-reset')
    }),
  )

  // Owner 2026-12-18: a session window read after the weekly ones (its last reset dropped it) was drawn under them.
  it.effect('lists the shortest window first, whatever order the provider named them in', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      yield* kernel.invoke(accountsAdd, { id: 'late-session', kind: 'claude' })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'late-session',
        windows: [{ id: 'seven_day', usedPercent: 20, resetsAt: 600 * minute, status: 'allowed' }],
      })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'late-session',
        windows: [{ id: 'five_hour', usedPercent: 40, resetsAt: 120 * minute, status: 'allowed' }],
      })
      const views = yield* kernel.invoke(accountsList, {})
      const windows = views.find(entry => entry.account.id === 'late-session')?.quota?.windows ?? []
      assert.deepStrictEqual(
        windows.map(window => window.id),
        ['five_hour', 'seven_day'],
      )
    }),
  )
})
