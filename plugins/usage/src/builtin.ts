import type { Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools, type Exposure } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { UsageSettings } from './settings.ts'

/**
 * The harness catalog's usage rows ride on the plugin setup the entry builds, contributed here rather than from the
 * plugin module: that module loads in every usage unit test, and pulling the exposure contract into it would grow its
 * fan-in past its cap (G15). The rows are imported dynamically by `load`, so a boot that keeps usage off never
 * evaluates them.
 */
const withCatalogRows = <R>(name: string, rows: ReadonlyArray<Exposure>, plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.map(plugin.setup, contributions => [...contributions, whenLoaded(exposeTools({ name: `${name}-catalog`, defaults: true, entries: rows }))]),
})

/**
 * The `usage` built-in entry, as data: `usage.record`, `usage.report` and the thread meter over SQLite. On by default:
 * the SQL store is provided as the entry's root service layer through this package, so the runtime names no usage code.
 */
export const usageBuiltin = {
  id: 'usage',
  description: 'usage.record and usage.report over SQLite.',
  enabledByDefault: true,
  manifest: { tags: ['observability'] as const, area: 'data' as const },
  config: UsageSettings,
  // Root services the entry provides: the SQL store every usage.record and usage.report call reads and writes.
  provides: async () => (await import('./usage-store-sql.ts')).sqlUsageStore,
  load: async (config: UsageSettings) => {
    const [{ makeUsagePlugin }, { entries }] = await Promise.all([import('./usage-plugin.ts'), import('./usage-exposures.ts')])
    return [
      withCatalogRows(
        'usage',
        entries,
        makeUsagePlugin({
          subscriptions: config.subscriptions,
          archiveOlderThanDays: config.archive?.olderThanDays,
          archiveDaily: config.archive?.daily,
          archiveRefill: config.archive?.refill,
          requireBackup: true,
        }),
      ),
    ]
  },
}
