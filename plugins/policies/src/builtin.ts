import { PoliciesOptions } from './contracts.ts'

/**
 * The `policies` built-in entry, as data: deny rules a call matching one is refused by, whatever the approval mode. Off
 * until enabled. It migrates its own SQLite table and adds tools to every agent.
 */
export const policiesBuiltin = {
  id: 'policies',
  description: 'Deny policies: a call matching a deny policy is refused whatever the approval mode (policies.list, check, save, remove).',
  enabledByDefault: false,
  config: PoliciesOptions,
  // Its rules refuse calls whatever the mode.
  personSettings: ['enabled', 'rules', 'exempt'],
  manifest: { tags: ['security'] as const, area: 'advanced' as const, name: 'Policies', capabilities: { operations: ['policies.*'] } },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: PoliciesOptions) => {
    const { policiesPlugin } = await import('./plugin.ts')
    return [policiesPlugin(config)]
  },
}
