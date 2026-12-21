import { ServerClientsOptions } from './settings.ts'

/**
 * The `server-clients` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * On by default: setup does no I/O and starts no fiber in a process that serves nothing; a serving process keeps one
 * registry, one row per session and a bounded queue drained by one fiber.
 */
export const serverClientsBuiltin = {
  id: 'server-clients',
  description: 'Who is connected to this installation’s server, what each client is running now and the session history.',
  enabledByDefault: true,
  config: ServerClientsOptions,
  manifest: {
    tags: ['remote', 'observability'] as const,
    area: 'advanced' as const,
    name: 'Server clients',
    capabilities: { operations: ['server.*', 'clients.*'] },
  },
  notificationKinds: async () => (await import('./notification.ts')).serverClientNotificationKinds,
  load: async (config: ServerClientsOptions) => [(await import('./plugin.ts')).makeServerClientsPlugin(config)],
}
