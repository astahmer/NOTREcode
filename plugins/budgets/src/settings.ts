import { settingSourceKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { AlertRecipients, Budget } from './contracts.ts'

/** `plugins.builtin.budgets.config`. Defining a budget here is also what turns the plugin on. */
export const BudgetsConfig = Schema.Struct({
  budgets: Schema.optionalKey(Schema.Array(Budget)).annotate({
    description: 'Budgets as config; `notre budgets set` stores more, and a stored budget shadows a config one with the same id.',
  }),
  operations: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'Operations the guard checks before they run. Default: models.invoke, agent.run, codemode.run, triggers.admit.',
    [settingSourceKey]: { operation: 'operations.list', path: 'operations', id: 'id' },
  }),
  maxOutputTokens: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }))).annotate({
    description: 'Output tokens a model call is estimated at when its request sets none. Default 4096.',
  }),
  cacheMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600_000 }))).annotate({
    description: 'How long cached spend totals, definitions and prices are trusted before they are read again. Default 5000.',
  }),
  alertRecipients: Schema.optionalKey(AlertRecipients).annotate({
    description:
      'Who gets the notification of an installation- or project-scoped budget: caller, owner or both. A scoped budget always notifies its own person only.',
    default: 'both',
  }),
})
export type BudgetsConfig = typeof BudgetsConfig.Type
