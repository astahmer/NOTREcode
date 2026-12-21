// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Fiber, Schema, Stream } from 'effect'
import { BudgetStatus } from '../src/contracts.ts'
import { BudgetChipNoDeps, ChipMessage, LoadChip } from '../src/ui/chip.ts'
import { SpendChanges } from '../src/ui/spend-changes.ts'

/**
 * Audit row 6: the thread header's budget chip is the budgets plugin's island, not the shell's. It draws the fullest
 * budget `budgets.status { thread }` answers, nothing when none covers the thread, and a press opens the Budgets panel.
 */

const now = 1_766_000_000_000
const day = 86_400_000

const status = Schema.decodeUnknownSync(BudgetStatus)({
  id: 'monthly-spend',
  scope: 'installation',
  subject: null,
  metric: 'costMicros',
  window: 'month',
  spent: 4_100_000,
  limit: 5_000_000,
  remaining: 900_000,
  percent: 82,
  state: 'alert',
  windowStart: now - day,
  windowEnd: now + day,
  forecast: null,
  until: null,
  windows: null,
  overrides: 0,
  held: [],
})

const chip = Locator.attr('data-budget-indicator')

describe('the budgets plugin’s header chip', () => {
  it.effect('draws nothing until a budget covers the thread, then its percent and state; a press opens the Budgets panel', () =>
    Effect.gen(function* () {
      const none = yield* HtmlScene.make(BudgetChipNoDeps, {})
      none
        .resolve(LoadChip, ChipMessage.Loaded({ fullest: null }))
        .expect(chip)
        .toHaveAttribute('hidden', '')
      const s = yield* HtmlScene.make(BudgetChipNoDeps, {})
      s.resolve(LoadChip, ChipMessage.Loaded({ fullest: status }))
        .expect(Locator.attr('data-budget-indicator', 'monthly-spend'))
        .toHaveText('82%')
        .expect(chip)
        .toHaveAttribute('data-state', 'alert')
        .click(chip)
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } }))
    }),
  )

  it.effect('a write in Settings › Budgets is a pulse every chip on the page hears', () =>
    Effect.gen(function* () {
      const heard = yield* SpendChanges.changes.pipe(Stream.take(2), Stream.runCount, Effect.forkChild)
      yield* Effect.yieldNow
      yield* SpendChanges.announce
      yield* SpendChanges.announce
      assert.strictEqual(yield* Fiber.join(heard), 2)
    }),
  )
})
