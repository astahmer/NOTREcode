import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools, type Exposure } from '@notrecode/runtime-contracts/exposure'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Option } from 'effect'
import { HealthSettings } from './settings.ts'

/**
 * The harness catalog's health rows ride on the plugin setup the entry builds, contributed here rather than from the
 * plugin module: that module loads in every health unit test, and pulling the exposure contract into it would grow its
 * fan-in past its cap (G15). The rows are imported dynamically by `load`, so a boot that keeps health off never
 * evaluates them.
 */
const withCatalogRows = <R>(name: string, rows: ReadonlyArray<Exposure>, plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.map(plugin.setup, contributions => [...contributions, whenLoaded(exposeTools({ name: `${name}-catalog`, defaults: true, entries: rows }))]),
})

/**
 * The `health` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`):
 * background failures that used to be only logged (usage records, inbox observers and deliveries, trace exports) land
 * in `health.list`, and a repeating one notifies the configured participant's inbox once. On by default: it costs
 * nothing until something fails, and its module is imported only when enabled.
 */
export const healthBuiltin = {
  id: 'health',
  description: 'health.list: background failures that would otherwise only be logged, each with a recovery hint; repeated ones notify the inbox.',
  enabledByDefault: true,
  config: HealthSettings,
  manifest: { tags: ['observability'] as const, area: 'advanced' as const, capabilities: { operations: ['health.*'] } },
  notificationKinds: async () => (await import('./notification.ts')).healthNotificationKinds,
  // Imported lazily: a boot never evaluates the health plugin's module.
  load: async (config: HealthSettings) => {
    const [{ healthPlugin }, { entries: healthRows }] = await Promise.all([import('./health-plugin.ts'), import('./health-exposures.ts')])
    const declared = healthPlugin()
    return [
      withCatalogRows(
        'health',
        healthRows,
        definePlugin({
          id: declared.id,
          version: declared.version,
          operations: declared.operations ?? [],
          setup: Effect.gen(function* () {
            const participant = (yield* RuntimeConfig).participant
            // Same process boundary as the plugin manager. A hot reload is not a restart, nor is a local CLI call.
            const control = yield* Effect.serviceOption(PluginControl)
            return yield* healthPlugin({
              participant,
              ...(Option.isSome(control) && control.value.isServer ? { serverStartedAt: Math.floor(globalThis.performance.timeOrigin) } : {}),
              ...(config.notifyAfter === undefined ? {} : { notifyAfter: config.notifyAfter }),
              ...(config.maxEntries === undefined ? {} : { maxEntries: config.maxEntries }),
            }).setup
          }),
        }),
      ),
    ]
  },
}
