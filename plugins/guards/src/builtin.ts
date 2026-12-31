import { Schema } from 'effect'

const GuardsConfig = Schema.Struct({})
type GuardsConfig = typeof GuardsConfig.Type

/**
 * The `guards` built-in entry, as data. On by default: it migrates one table and reads nothing until a guard is
 * evaluated, and a goal's `Guard` condition needs it loaded.
 */
export const guardsBuiltin = {
  id: 'guards',
  description: 'Guards: "done when" conditions a program decides with no model, from query reads and clauses (guards.create, guards.eval).',
  enabledByDefault: true,
  config: GuardsConfig,
  manifest: { tags: ['agents'] as const, area: 'general' as const, name: 'Guards', capabilities: { operations: ['guards.*'] } },
  load: async (_config: GuardsConfig) => {
    const [{ guardsPlugin }, { provideSetup }, { FetchHttpClient }] = await Promise.all([
      import('./plugin.ts'),
      import('@notrecode/kernel/plugin'),
      import('effect/http'),
    ])
    return [provideSetup(guardsPlugin(), FetchHttpClient.layer)]
  },
}
