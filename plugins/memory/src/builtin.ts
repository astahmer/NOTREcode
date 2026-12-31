import { MemoryConfig, type MemoryOptions } from './settings.ts'

/** The `memory` built-in entry, as data. */
export const memoryBuiltin = {
  id: 'memory',
  description: 'Durable notes, ranked search and prompt-ready digests.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: MemoryConfig,
  manifest: { area: 'data' as const, tags: ['agents', 'storage'] as const },
  notificationKinds: async () => (await import('./notification.ts')).memoryNotificationKinds,
  load: async (config: MemoryOptions) => {
    const { memoryPlugin } = await import('./index.ts')
    return [memoryPlugin(config)]
  },
}
