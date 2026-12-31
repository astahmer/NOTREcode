import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools, type Exposure } from '@notrecode/runtime-contracts/exposure'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Redacted } from 'effect'
import { TracingSettings } from './settings.ts'

/**
 * The harness catalog's tracing rows ride on the plugin setup the entry builds, contributed here rather than from the
 * plugin module: that module loads in every tracing unit test, and pulling the exposure contract into it would grow its
 * fan-in past its cap (G15). The rows are imported dynamically by `load`, so a boot that keeps tracing off never
 * evaluates them.
 */
const withCatalogRows = <R>(name: string, rows: ReadonlyArray<Exposure>, plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.map(plugin.setup, contributions => [...contributions, whenLoaded(exposeTools({ name: `${name}-catalog`, defaults: true, entries: rows }))]),
})

/**
 * The `tracing` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`):
 * one span per operation call, kept in the local trace store and optionally exported over OTLP/HTTP. Off by default:
 * a span costs about 5x a direct call (observability bench). OTLP header values are `secret:` references resolved here,
 * server-side, so no credential sits in config.
 */
export const tracingBuiltin = {
  id: 'tracing',
  description:
    'One span per operation call, kept in a local trace store (traces.list, traces.get, traces.stops, runs.inspect) and optionally exported to an OpenTelemetry collector.',
  enabledByDefault: false,
  config: TracingSettings,
  manifest: {
    tags: ['observability'] as const,
    area: 'data' as const,
    capabilities: { operations: ['traces.*', 'analytics.*', 'runs.inspect'], permissions: ['net', 'secrets'] as const },
  },
  // Imported lazily: with tracing off (the default) a boot never evaluates the store, the OTLP encoder or the inspector.
  load: async (config: TracingSettings) => {
    const [{ makeTracingPlugin }, { entries: tracingRows }] = await Promise.all([import('./tracing-plugin.ts'), import('./tracing-exposures.ts')])
    const options = (headers: Readonly<Record<string, string>>, isServer: boolean) => ({
      ...(config.store?.enabled === false
        ? {}
        : {
            store: {
              ...(config.store?.maxSpans === undefined ? {} : { maxSpans: config.store.maxSpans }),
              ...(config.store?.minSpans === undefined ? {} : { minSpans: config.store.minSpans }),
              ...(config.store?.maxAgeHours === undefined ? {} : { maxAgeMillis: config.store.maxAgeHours * 3_600_000 }),
              ...(config.store?.maxQueue === undefined ? {} : { maxQueue: config.store.maxQueue }),
              ...(config.store?.writeIntervalMillis === undefined ? {} : { writeIntervalMillis: config.store.writeIntervalMillis }),
              ...(config.store?.totalsIntervalMillis === undefined ? {} : { totalsIntervalMillis: config.store.totalsIntervalMillis }),
            },
          }),
      ...(config.stops?.enabled === false
        ? {}
        : {
            stops: {
              server: isServer,
              ...(config.stops?.minMillis === undefined ? {} : { minMillis: config.stops.minMillis }),
              ...(config.stops?.maxStops === undefined ? {} : { maxStops: config.stops.maxStops }),
            },
          }),
      ...(config.otlp === undefined
        ? {}
        : {
            otlp: {
              endpoint: config.otlp.endpoint,
              headers,
              ...(config.otlp.serviceName === undefined ? {} : { serviceName: config.otlp.serviceName }),
              ...(config.otlp.exportIntervalMillis === undefined ? {} : { exportIntervalMillis: config.otlp.exportIntervalMillis }),
              ...(config.otlp.maxBatchSize === undefined ? {} : { maxBatchSize: config.otlp.maxBatchSize }),
              ...(config.otlp.maxQueue === undefined ? {} : { maxQueue: config.otlp.maxQueue }),
              ...(config.otlp.retries === undefined ? {} : { retries: config.otlp.retries }),
            },
          }),
      ...(config.includeDatabase === undefined ? {} : { includeDatabase: config.includeDatabase }),
      ...(config.repeats === undefined ? {} : { repeats: config.repeats }),
    })
    const declared = makeTracingPlugin(options({}, false))
    return [
      withCatalogRows(
        'tracing',
        tracingRows,
        definePlugin({
          id: declared.id,
          version: declared.version,
          operations: declared.operations ?? [],
          setup: Effect.gen(function* () {
            const secrets = yield* Secrets
            const headers = yield* Effect.forEach(Object.entries(config.otlp?.headers ?? {}), ([name, ref]) =>
              Effect.map(secrets.resolve(ref), value => [name, Redacted.value(value)] as const),
            )
            return yield* makeTracingPlugin(options(Object.fromEntries(headers), (yield* PluginControl).isServer)).setup
          }),
        }),
      ),
    ]
  },
}
