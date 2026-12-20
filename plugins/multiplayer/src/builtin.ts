import { Schema } from 'effect'

/**
 * The `multiplayer` built-in entry, as data (the runtime builds it with its own `builtin()`). Off by default: a team turns
 * it on when it shares. It owns no option and stores nothing; the options it shows are the owning plugins' own
 * (share-links, invites, members), written through `config.set`. Nothing runs at setup: no timer, no fiber, no read.
 */
export const multiplayerBuiltin = {
  id: 'multiplayer',
  description:
    'Settings › Multiplayer: the sharing options of share-links, invites and members in one place, everything shared right now with a Revoke each and a Revoke all, and the thread header chip saying who can reach a thread.',
  enabledByDefault: false,
  // A switch turned on here means the installation shares (M34).
  people: true as const,
  config: Schema.Struct({}),
  manifest: {
    tags: ['collaboration', 'security'] as const,
    area: 'general' as const,
    name: 'Multiplayer',
    capabilities: { operations: ['multiplayer.*'] },
  },
  // Imported only when the entry is enabled, so a boot that leaves it off never evaluates the plugin.
  load: async () => {
    const { makeMultiplayerPlugin } = await import('./plugin.ts')
    return [makeMultiplayerPlugin()]
  },
}
