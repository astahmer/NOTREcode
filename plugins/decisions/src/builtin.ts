import type { Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools, type Exposure } from '@notrecode/runtime-contracts/exposure'
import { settingUnitKey } from '@notrecode/runtime-contracts/settings'
import { Effect, Schema } from 'effect'

/** What `plugins.builtin.decisions.config` holds. */
const DecisionsConfig = Schema.Struct({
  /** Also record `Allow` verdicts next to denials. Off by default: every guarded call would write a row. */
  allowed: Schema.optionalKey(
    Schema.Struct({
      /** Percent of calls whose admissions are kept, decided per call. Default 100. */
      samplePercent: Schema.optionalKey(
        Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })).annotate({
          description: 'Percent of guarded calls whose admissions are kept, decided per call.',
          default: 100,
          [settingUnitKey]: '%',
        }),
      ),
    }),
  ).annotate({ description: 'Also record `Allow` verdicts next to denials. Off by default: every guarded call would write a row.' }),
})
type DecisionsConfig = typeof DecisionsConfig.Type

/**
 * The harness catalog's decisions rows ride on the plugin setup the entry builds, contributed here rather than from the
 * plugin module: that module loads in every decisions unit test, and pulling the exposure contract into it would grow its
 * fan-in past its cap (G15). The rows are imported dynamically by `load`, so a boot that keeps decisions off never
 * evaluates them.
 */
const withCatalogRows = <R>(name: string, rows: ReadonlyArray<Exposure>, plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.map(plugin.setup, contributions => [...contributions, whenLoaded(exposeTools({ name: `${name}-catalog`, defaults: true, entries: rows }))]),
})

/**
 * The `decisions` built-in entry, as data: `decisions.recent` lists the guard verdicts the kernel recorded (`DecisionLog`),
 * persisted across processes through SQLite while the entry is installed. On by default: nothing is read until called.
 */
export const decisionsBuiltin = {
  id: 'decisions',
  description: 'decisions.recent: the last guard refusals, and sampled admissions when `allowed` is set.',
  enabledByDefault: true,
  // Settings names it apart from the judge's section (Decisions, the decide plugin): this one is the guard log.
  manifest: { tags: ['observability', 'security'] as const, name: 'Decision log', area: 'data' as const, capabilities: { operations: ['decisions.recent'] } },
  config: DecisionsConfig,
  // Root services the entry provides: the SQL-backed ring, also the kernel's DecisionLog, so `decisions.recent` sees verdicts.
  provides: async () => (await import('./decisions-sql.ts')).sqlDecisionRing(),
  load: async (config: DecisionsConfig) => {
    const [{ makeDecisionsPlugin }, { entries }] = await Promise.all([import('./decisions-plugin.ts'), import('./decisions-exposures.ts')])
    const plugin = makeDecisionsPlugin(config.allowed === undefined ? {} : { allowed: { sampleRate: (config.allowed.samplePercent ?? 100) / 100 } })

    return [withCatalogRows('decisions', entries, plugin)]
  },
}
