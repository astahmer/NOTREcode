import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { definePlugin } from '@notrecode/kernel/plugin'
import { HealthSettings, TracingSettings } from '@notrecode/observability/settings'
import { Effect, Redacted } from 'effect'
import { importIfInstalled } from '@notrecode/runtime-contracts/not-installed'
import { builtin, type BuiltinPlugin } from './builtins.ts'
import { ObservabilityCatalog } from './observability-catalog.ts'
import { Secrets } from './secrets.ts'
import { loadPlugin } from './plugin-loader.ts'

/**
 * One span per operation call, kept in the local trace store and optionally exported over OTLP/HTTP. Off by default:
 * a span costs about 5x a direct call (observability bench). OTLP header values are `secret:` references resolved here,
 * server-side, so no credential sits in config.
 */
export const tracingBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'tracing',
    description:
      'One span per operation call, kept in a local trace store (traces.list, traces.get, runs.inspect) and optionally exported to an OpenTelemetry collector.',
    enabledByDefault: false,
    config: TracingSettings,
    manifest: {
      tags: ['observability'],
      area: 'data',
      capabilities: { operations: ['traces.*', 'analytics.*', 'runs.inspect'], permissions: ['net', 'secrets'] },
    },
    // Imported lazily: with tracing off (the default) a boot never evaluates the store, the OTLP encoder or the inspector.
    load: async config => {
      const { makeTracingPlugin } = await import('@notrecode/observability/tracing')
      const options = (headers: Readonly<Record<string, string>>) => ({
        ...(config.store?.enabled === false
          ? {}
          : {
              store: {
                ...(config.store?.maxSpans === undefined ? {} : { maxSpans: config.store.maxSpans }),
                ...(config.store?.maxAgeHours === undefined ? {} : { maxAgeMillis: config.store.maxAgeHours * 3_600_000 }),
                ...(config.store?.maxQueue === undefined ? {} : { maxQueue: config.store.maxQueue }),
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
      })
      const declared = makeTracingPlugin(options({}))
      const { entries: tracingRows } = await import('@notrecode/observability/tracing-exposures')
      return [
        ObservabilityCatalog.withRows(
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
              return yield* makeTracingPlugin(options(Object.fromEntries(headers))).setup
            }),
          }),
        ),
      ]
    },
  })

/**
 * Health (gap P-3): background failures that used to be only logged (usage records, inbox observers and deliveries,
 * trace exports) land in `health.list`, and a repeating one notifies the configured participant's inbox once. On by
 * default: it costs nothing until something fails.
 */
export const healthBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'health',
    description: 'health.list: background failures that would otherwise only be logged, each with a recovery hint; repeated ones notify the inbox.',
    enabledByDefault: true,
    config: HealthSettings,
    manifest: { tags: ['observability'], area: 'advanced', capabilities: { operations: ['health.*'] } },
    // Imported lazily: a boot never evaluates the health plugin's module.
    notificationKinds: async () => (await importIfInstalled(() => import('@notrecode/observability/notification')))?.healthNotificationKinds ?? [],
    load: async config => {
      const { healthPlugin } = await loadPlugin('@notrecode/observability')
      const { entries: healthRows } = await import('@notrecode/observability/health-exposures')
      const declared = healthPlugin()
      return [
        ObservabilityCatalog.withRows(
          'health',
          healthRows,
          definePlugin({
            id: declared.id,
            version: declared.version,
            operations: declared.operations ?? [],
            setup: Effect.gen(function* () {
              const participant = (yield* RuntimeConfig).participant
              return yield* healthPlugin({
                participant,
                ...(config.notifyAfter === undefined ? {} : { notifyAfter: config.notifyAfter }),
                ...(config.maxEntries === undefined ? {} : { maxEntries: config.maxEntries }),
              }).setup
            }),
          }),
        ),
      ]
    },
  })
