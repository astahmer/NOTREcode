import { definePlugin } from '@notrecode/kernel/plugin'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'
import { BudgetsConfig } from './settings.ts'

const hasBudgets = Schema.is(Schema.Struct({ budgets: Schema.NonEmptyArray(Schema.Json) }))

/** The `budgets` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). */
export const budgetsBuiltin = {
  id: 'budgets',
  description:
    'Budgets: refuse calls before they overspend, send a notification at 80 %, pause runs at 100 % (cost, tokens, calls, wall time, subscription quota).',
  enabledByDefault: false,
  // Defining a budget is the opt-in: no separate `plugins enable budgets` step.
  enabledWhen: (config: Schema.Json) => hasBudgets(config),
  config: BudgetsConfig,
  personSettings: ['enabled', 'budgets', 'operations', 'askUpTo'],
  manifest: { tags: ['agents', 'observability'] as const, area: 'advanced' as const, requires: { plugins: ['usage'] } },
  // Imported lazily: a boot with budgets off never evaluates the plugin.
  notificationKinds: async () => (await import('./notification.ts')).budgetsNotificationKinds,
  load: async (config: BudgetsConfig) => {
    const { budgetsPlugin } = await import('./plugin.ts')
    // The owner is the runtime's participant, known only at setup: keep the plugin's own identity and defer its setup.
    const plugin = budgetsPlugin(config)
    return [
      definePlugin({
        id: plugin.id,
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.gen(function* () {
          const owner = (yield* RuntimeConfig).participant.id
          return yield* budgetsPlugin({ ...config, owner }).setup
        }),
      }),
    ]
  },
}
