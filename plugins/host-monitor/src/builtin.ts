import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const HostMonitorConfig = Schema.Struct({
  intervalMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 250, maximum: 60_000 }))).annotate({
    description: 'Two reads closer than this share one reading of the machine. Default 1000.',
  }),
  statusIntervalMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 300_000 }))).annotate({
    description: 'How often the status bar items sample the machine while a shown page follows them; they redraw only when a value changes. Default 5000.',
  }),
  historySize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 3600 }))).annotate({
    description: 'Readings the charts keep, one per read while somebody watches. Default 120.',
  }),
  diskPath: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The folder whose volume the Disk tile shows. Default the installation home.',
  }),
  statusMeters: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Draw a small meter beside the CPU, RAM and Disk values in the status bar. Default false: the values alone.',
  }),
  processScope: Schema.optionalKey(Schema.Literals(['notrecode', 'all'])).annotate({
    description:
      'Which processes the Machine panel and `notre machine processes` list first: `notrecode` (default) only what notrecode runs, `all` every process.',
  }),
})
type HostMonitorConfig = typeof HostMonitorConfig.Type

/**
 * The `host-monitor` built-in entry, as data (the runtime builds it with its own `builtin()`). On by default: setup
 * starts nothing, and the machine is read only while the Host panel, `notre machine metrics` or an agent asks.
 */
export const hostMonitorBuiltin = {
  id: 'host-monitor',
  description:
    "The Machine panel: this machine's CPU, memory, load, disk and network with their history, what notrecode runs on it (server, supervised processes, agent CLIs, test runs, workers) and ending a process notrecode owns. Also reads a paired installation.",
  enabledByDefault: true,
  config: HostMonitorConfig,
  pageSettings: ['statusMeters'],
  manifest: {
    tags: ['ui', 'integrations'] as const,
    area: 'general' as const,
    name: 'Machine monitor',
    capabilities: {
      operations: [
        'machine.metrics',
        'machine.status',
        'machine.watch',
        'machine.processes',
        'machine.targets',
        'machine.kill',
        'machine.limits',
        'machine.endSurplus',
        'machine.programs',
        'peers.host.*',
        'harness.processes',
      ],
    },
    permissions: ['process'] as const,
  },
  load: async (config: HostMonitorConfig) => {
    const [{ makeHostMonitorPlugin }, exposures] = await Promise.all([import('./plugin.ts'), import('./exposures.ts')])
    const plugin = makeHostMonitorPlugin(config)
    const exposure = whenLoaded(exposeTools({ name: 'host-monitor', entries: exposures.hostMonitorExposureEntries }))
    return [
      definePlugin({
        id: plugin.id,
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.map(plugin.setup, contributions => [...contributions, exposure]),
      }),
    ]
  },
}
