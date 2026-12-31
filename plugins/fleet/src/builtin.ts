import { FleetSettings } from './settings.ts'

/**
 * The `fleet` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). Off by
 * default and hosted by the server profile only: its coordinator binds a port workers dial, which a one-shot command
 * must not. `compute` and its adapters require it.
 */
export const fleetBuiltin = {
  id: 'fleet',
  description: 'Remote work: workers enroll with the server, receive workspace snapshots and run test files or commands under a lease.',
  enabledByDefault: false,
  profiles: ['server'] as const,
  exposes: [
    'fleet.enroll',
    'fleet.workers',
    'fleet.machines',
    'fleet.hostSet',
    'fleet.hostForget',
    'fleet.hostTools',
    'fleet.toolsUpdate',
    'fleet.toolsUpdateAll',
    'fleet.toolsUpdateStop',
    'fleet.candidates',
    'tests.plan',
    'tests.run',
    'fleet.run',
    'fleet.drain',
  ],
  config: FleetSettings,
  // The coordinator's address and limits describe this machine, not the person: a write that names no scope keeps them
  // in the installation.
  machineSettings: [
    'listen',
    'leaseTtlMs',
    'heartbeatMs',
    'commandTimeoutMs',
    'testCommand',
    'minFreeDiskMb',
    'awayNoticeMs',
    'toolCheckMinutes',
    'keepFolders',
    'processListWaitMs',
  ],
  manifest: {
    tags: ['remote'] as const,
    area: 'advanced' as const,
    name: 'Fleet',
    capabilities: { operations: ['fleet.*', 'tests.*'], permissions: ['net', 'process'] as const },
  },
  notificationKinds: async () => (await import('./notification.ts')).fleetNotificationKinds,
  // Imported lazily: a boot never evaluates the coordinator until the entry is enabled.
  load: async (config: FleetSettings) => {
    const { fleetBuiltinPlugin } = await import('@notrecode/fleet/builtin-plugin')
    return [fleetBuiltinPlugin(config)]
  },
}
