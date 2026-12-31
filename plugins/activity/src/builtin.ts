import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

/** The kinds the settings registry shows. */
const Kind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))

/** What `plugins.builtin.activity.config` holds. */
const ActivityConfig = Schema.Struct({
  /** The kinds to fan out over. Default `run`, `decision`, `trace`, `health`, `trigger`, `plugin`, `session`. */
  kinds: Schema.optionalKey(Schema.Array(Kind)).annotate({
    description: 'The kinds to fan out over. Default `run`, `decision`, `trace`, `health`, `trigger`, `plugin`, `session`.',
  }),
  /** Newest n entries `activity.list` returns when the caller names none. Default 100. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
    description: 'Newest n entries `activity.list` returns when the caller names none. Default 100.',
  }),
})
type ActivityConfig = typeof ActivityConfig.Type

/**
 * The `activity` built-in entry, as data: `activity.list` (`notre activity`), one newest-first timeline over the kinds
 * owners contribute to `activity.scan`. On by default: nothing runs until it is called, no persistence of its own, and
 * its module is imported only when enabled. It also contributes the `plugin` kind, which the plugin host has no package
 * to own.
 */
export const activityBuiltin = {
  id: 'activity',
  description:
    'What happened recently in this installation: runs, guard decisions, traces, background failures, trigger runs, plugin generations and server sessions as one newest-first timeline, with the kinds that could not be read and the ones the caller may not read.',
  enabledByDefault: true,
  config: ActivityConfig,
  manifest: {
    tags: ['observability'] as const,
    area: 'data' as const,
    capabilities: { operations: ['activity.list', 'activity.scan'], permissions: ['fs'] as const },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: ActivityConfig) => {
    const [{ activityPlugin }, { activityScan }, { activityExposureEntries }, { pluginHistoryScan }] = await Promise.all([
      import('./plugin.ts'),
      import('./contracts.ts'),
      import('./exposures.ts'),
      import('./plugin-history.ts'),
    ])
    const plugin = activityPlugin(config)
    const extra = [
      contribute(activityScan).impl({ name: 'plugin-host', match: { keys: ['plugin'] }, run: pluginHistoryScan() }),
      whenLoaded(exposeTools({ name: 'activity', entries: activityExposureEntries })),
    ]
    return [
      definePlugin({
        id: plugin.id,
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.map(plugin.setup, contributions => [...contributions, ...extra]),
      }),
    ]
  },
}
