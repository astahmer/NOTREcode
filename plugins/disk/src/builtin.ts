import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const DiskConfig = Schema.Struct({
  compileCacheBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Byte budget for inactive build caches after the Leftovers grace period.',
  }),
  commandCacheBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Byte budget for cached CLI commands. Only vanished projects qualify.',
  }),
  cacheDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Expire eligible caches after this many days, subject to the Leftovers grace period.',
  }),
  roots: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.NonEmptyString.annotate({ description: 'Absolute path of the folder to measure.' }),
        label: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'What to call it; the folder name by default.' }),
        kind: Schema.optionalKey(Schema.Literals(['thread', 'store', 'artifacts', 'other'])),
      }),
    ),
  ).annotate({ description: 'Extra folders to measure, beside each thread’s workspace and the caches notrecode knows.' }),
  floorBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Free space below which the warning is raised. Default 15 GiB.',
  }),
  percentFloor: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
    description: 'Free-space percentage below which the warning is raised. Default 5.',
  }),
  warn: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Publish a notification when free space crosses the floor. Default on.' }),
  scan: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Walk the roots in the background while somebody reads. Default on.' }),
  staleAfterMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Show the snapshot as out of date after this long. Default 10 minutes.',
  }),
  liveWriteMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'A workspace written this recently counts as in use. Default 10 minutes.',
  }),
  maxFiles: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'Stop measuring one root after this many files and mark that root incomplete; every other root keeps its own budget. Default 2 000 000.',
  }),
  includeCaches: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Measure the shared caches notrecode knows (the pnpm store, the compile cache). Default on.',
  }),
})
type DiskConfig = typeof DiskConfig.Type

/**
 * The `disk` built-in entry, as data. On by default: setup starts nothing, and the first walk starts the first time a
 * person opens Storage, `notre disk` or an agent asks `disk.usage`.
 */
export const diskBuiltin = {
  id: 'disk',
  description:
    'What the disk holds for this installation: each thread’s workspace and what reclaiming it would really free (hard links and clones counted once), the shared caches, the volume’s free space, a warning before it runs out, and reclaim actions that preview first and never touch a workspace a live session is using.',
  enabledByDefault: true,
  config: DiskConfig,
  manifest: {
    tags: ['ui', 'integrations'] as const,
    area: 'general' as const,
    name: 'Disk',
    capabilities: {
      operations: ['disk.usage', 'disk.scan', 'disk.preview', 'disk.reclaim', 'disk.headroom', 'disk.rootAssign', 'disk.roots'],
    },
    permissions: ['fs'] as const,
  },
  notificationKinds: async () => (await import('./notification.ts')).diskNotificationKinds,
  load: async (config: DiskConfig) => {
    const [{ makeDiskPlugin }, exposures] = await Promise.all([import('./plugin.ts'), import('./exposures.ts')])
    const plugin = makeDiskPlugin(config)
    const exposure = whenLoaded(exposeTools({ name: 'disk', entries: exposures.diskExposureEntries }))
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
