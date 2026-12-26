import { Schema } from 'effect'

/**
 * The `assist` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). On by
 * default: it adds one read and costs nothing until asked. `notre assist` and `notre get-help` work with it off.
 */
export const assistBuiltin = {
  id: 'assist',
  description: 'Lets an agent see the open help sessions, in which this installation helps another machine (assist.list).',
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: { tags: ['collaboration'] as const, area: 'general' as const, name: 'Help sessions', capabilities: { operations: ['assist.list'] } },
  load: async () => {
    const { assistListPlugin } = await import('./list-plugin.ts')
    return [assistListPlugin()]
  },
}
