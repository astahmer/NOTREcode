import { EvalsOptions } from './options.ts'

export { EvalsOptions }

/**
 * The `evals` built-in entry, as data (the runtime builds it with its own `builtin()`, `distribution-entries.ts`). Off by
 * default: a real eval spends tokens, money and machine time, so it ships off until someone turns it on (`notre plugins
 * enable evals`). A run on an API model starts notrecode in a scratch home of its own; a run on a subscription account is one
 * `agent.run` turn of this installation in a throwaway folder and thread.
 */
export const evalsBuiltin = {
  id: 'evals',
  description:
    'Evals: run small deterministic tasks under several agent configurations, each run isolated and cost-gated, and compare pass, cost, tokens and time.',
  enabledByDefault: false,
  config: EvalsOptions,
  manifest: {
    tags: ['agents', 'experimental'] as const,
    name: 'Evals',
    area: 'advanced' as const,
    requires: { plugins: ['models'] },
    capabilities: {
      operations: ['evals.*'],
      access: {
        operations: [
          'runtime.info',
          'agents.templates',
          'agentPresets.show',
          'skills.get',
          'models.list',
          'models.invoke',
          'accounts.list',
          // One turn on a listed account, on a thread that is deleted afterwards.
          'threads.createTemporary',
          'threads.archive',
          'threads.delete',
          'agent.run',
          'agent.interrupt',
          'runs.get',
          'messages.list',
          'usage.report',
        ],
      },
    },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async (config: EvalsOptions) => {
    const { evalsPlugin } = await import('./index.ts')
    return [evalsPlugin(config)]
  },
}
