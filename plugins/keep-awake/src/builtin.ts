import { KeepAwakeSettings } from './settings.ts'

/**
 * The `keep-awake` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Keeps a machine awake while notrecode works there: one OS assertion (caffeinate, systemd-inhibit, PowerShell), held
 * while a run, a fleet command or a test run is in flight and released with the last one. On by default: setup does no
 * I/O and starts no child until work begins, and a platform without the tool holds nothing and lets the work carry on,
 * reporting the failure in `keepAwake.status` and `notre doctor` rather than on a one-shot command's stderr.
 */
export const keepAwakeBuiltin = {
  id: 'keep-awake',
  description:
    'Keeps this machine awake while a run, a fleet command or a test run is in progress, and lets it sleep when the last one ends or notrecode stops. Shows what keeps it awake and why.',
  enabledByDefault: true,
  config: KeepAwakeSettings,
  manifest: {
    tags: ['integrations'] as const,
    area: 'general' as const,
    capabilities: { operations: ['keepAwake.status'], permissions: ['process'] as const },
  },
  load: async (config: KeepAwakeSettings) => {
    const { systemKeepAwakePlugin } = await import('./plugin.ts')
    return [
      systemKeepAwakePlugin(
        {
          mode: config.mode ?? 'auto',
          keepDisplayAwake: config.keepDisplayAwake ?? false,
          systemSleepOnAc: config.systemSleepOnAc ?? false,
          watched: config.watched,
          sleepWatch: config.sleepWatch,
        },
        config.commands,
      ),
    ]
  },
}
