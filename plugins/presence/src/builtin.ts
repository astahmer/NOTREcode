import { PresenceOptions } from './settings.ts'

/**
 * The `presence` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * On by default: setup does no I/O and starts no fiber; the leases table appears with the first heartbeat.
 */
export const presenceBuiltin = {
  id: 'presence',
  description: 'Who is watching a thread: an “N watching” chip in the thread header, with live join and leave.',
  enabledByDefault: true,
  // Who else is here only matters once a thread is shared: off while the installation is solo (M34).
  people: true as const,
  config: PresenceOptions,
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    name: 'Presence',
    // Names and pictures of who is here come from participants (`avatar-pictures.ts`), so it is enabled with presence.
    requires: { plugins: ['participants'] },
    capabilities: {
      operations: [
        'presence.watch',
        'presence.list',
        'presence.leave',
        'presence.changed',
        'presence.visibility',
        'presence.setVisibility',
        'presence.setStatus',
        'presence.whereabouts',
        'presence.overview',
        'presence.here',
      ],
    },
  },
  load: async (config: PresenceOptions) => [(await import('./plugin.ts')).makePresencePlugin(config)],
}
