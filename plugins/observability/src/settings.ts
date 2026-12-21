import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { Schema } from 'effect'

const Millis = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))

/** What `plugins.builtin.tracing.config` holds: the trace store and the OTLP export. */
export const TracingSettings = Schema.Struct({
  /** The local SQLite trace store behind `traces.list`, `traces.get` and `runs.inspect`. On whenever tracing is. */
  store: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      /** Spans kept, newest first. Default 5000. */
      maxSpans: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000_000 }))).annotate({
        description: 'Spans kept, newest first. Default 5000.',
      }),
      /** Spans older than this are deleted. Default 168 (7 days). */
      maxAgeHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 365 }))).annotate({
        description: 'Spans older than this are deleted. Default 168 (7 days).',
      }),
      /** Spans waiting for their write before new ones are dropped (and reported in health.list). Default 4096. */
      maxQueue: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 1_000_000 }))).annotate({
        description: 'Spans waiting for their write before new ones are dropped (and reported in health.list). Default 4096.',
      }),
    }),
  ).annotate({ description: 'The local SQLite trace store behind `traces.list`, `traces.get` and `runs.inspect`. On whenever tracing is.' }),
  /** Export spans to an OpenTelemetry collector over OTLP/HTTP (JSON). Off unless an endpoint is set. */
  otlp: Schema.optionalKey(
    Schema.Struct({
      /** Collector base URL, e.g. `http://localhost:4318`; spans go to `<endpoint>/v1/traces`. */
      endpoint: Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/, { message: 'expected an http(s) URL such as "http://localhost:4318"' })).annotate({
        description: 'Collector base URL, e.g. `http://localhost:4318`; spans go to `<endpoint>/v1/traces`.',
      }),
      /** Header name → `secret:ALIAS`, resolved server-side when the plugin loads (`authorization`, `x-honeycomb-team`, …). */
      headers: Schema.optionalKey(Schema.Record(Schema.String, SecretReference)).annotate({
        description: 'Header name → `secret:ALIAS`, resolved server-side when the plugin loads (`authorization`, `x-honeycomb-team`, …).',
      }),
      serviceName: Schema.optionalKey(Schema.NonEmptyString),
      /** How long spans wait for a fuller batch. Default 5000. */
      exportIntervalMillis: Schema.optionalKey(Millis(600_000)).annotate({ description: 'How long spans wait for a fuller batch. Default 5000.' }),
      /** Spans per request. Default 512. */
      maxBatchSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
        description: 'Spans per request. Default 512.',
      }),
      /** Spans waiting to be posted before new ones are dropped (and reported in health.list). Default 4096. */
      maxQueue: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 1_000_000 }))).annotate({
        description: 'Spans waiting to be posted before new ones are dropped (and reported in health.list). Default 4096.',
      }),
      /** Retries of a failed request. Default 3. */
      retries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 }))).annotate({
        description: 'Retries of a failed request. Default 3.',
      }),
    }),
  ).annotate({ description: 'Export spans to an OpenTelemetry collector over OTLP/HTTP (JSON). Off unless an endpoint is set.' }),
  /** Also keep `effect/sql` query spans (dozens per run). Default false. */
  includeDatabase: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Also keep `effect/sql` query spans (dozens per run). Default false.' }),
})
export type TracingSettings = typeof TracingSettings.Type

/** What `plugins.builtin.health.config` holds. */
export const HealthSettings = Schema.Struct({
  /** Failures in one streak before the inbox gets one notification. Default 3; 0 never notifies. */
  notifyAfter: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))).annotate({
    description: 'Failures in one streak before the inbox gets one notification. Default 3; 0 never notifies.',
  }),
  /** Entries kept. Default 500. */
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 100_000 }))).annotate({ description: 'Entries kept. Default 500.' }),
})
export type HealthSettings = typeof HealthSettings.Type

/** What `plugins.builtin.usage.config` holds. */
export const UsageSettings = Schema.Struct({
  /** Growth control: old calls rolled up and copied to zstd segments by `usage.archive`. */
  archive: Schema.optionalKey(
    Schema.Struct({
      /** Calls from UTC days older than this are archived. Default 30. */
      olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))).annotate({
        description: 'Calls from UTC days older than this are archived. Default 30.',
      }),
      daily: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Archive old calls and delete them from the hot table once a day, a minute after boot. Default true.',
      }),
    }),
  ).annotate({ description: 'Growth control: old calls rolled up and copied to zstd segments by `usage.archive`.' }),
})
export type UsageSettings = typeof UsageSettings.Type
