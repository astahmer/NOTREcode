import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { Schema } from 'effect'

const Millis = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))

/** What `plugins.builtin.tracing.config` holds: the trace store and the OTLP export. */
export const TracingSettings = Schema.Struct({
  /** The local SQLite trace store behind `traces.list`, `traces.get` and `runs.inspect`. On whenever tracing is. */
  store: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      /** Spans kept at most, newest first. Default 100000. */
      maxSpans: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 10_000_000 }))).annotate({
        description:
          'Spans kept at most, newest first. A trace search reads them all, so more makes it slower. A busy server reaches this before `maxAgeHours`. Default 100000.',
      }),
      /** The newest spans, kept whatever their age. Default 5000. */
      minSpans: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000_000 }))).annotate({
        description: 'The newest spans, kept whatever their age, so a quiet server still shows its last day. Default 5000.',
      }),
      /** Spans older than this are deleted, but for the newest `minSpans`. Default 1. */
      maxAgeHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 365 }))).annotate({
        description: 'Hours a span is kept; older ones are deleted, but for the newest `minSpans`. A busy server keeps less: `maxSpans` cuts first. Default 1.',
      }),
      /** Spans waiting for their write before new ones are dropped (and reported in health.list). Default 4096. */
      maxQueue: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 1_000_000 }))).annotate({
        description: 'Spans waiting for their write before new ones are dropped (and reported in health.list). Default 4096.',
      }),
      /** How long ended spans wait for a fuller batch before they are written. Default 1000. */
      writeIntervalMillis: Schema.optionalKey(Millis(60_000)).annotate({
        description: 'How long ended spans wait for a fuller batch before they are written; a read writes them first. Default 1000.',
      }),
      /** How long the hourly totals of written spans wait in memory before they are saved. Default 60000. */
      totalsIntervalMillis: Schema.optionalKey(Millis(3_600_000)).annotate({
        description:
          'How long the hourly call totals wait in memory before they are saved; a usage read saves them first, a killed server loses at most this wait of them. Default 60000.',
      }),
    }),
  ).annotate({ description: 'The local SQLite trace store behind `traces.list`, `traces.get` and `runs.inspect`. On whenever tracing is.' }),
  /** When the server's one thread was held, and by what, behind `traces.stops`. On whenever the store is. */
  stops: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Record each time the server answered nobody, with what it was running. Default true.',
      }),
      /** Shorter stops are not kept. Default 250. */
      minMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 60_000 }))).annotate({
        description: 'Shorter stops are not kept. Default 250.',
      }),
      /** Stops kept at most, newest first. Default 20000. */
      maxStops: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 1_000_000 }))).annotate({
        description: 'Stops kept at most, newest first. Default 20000.',
      }),
    }),
  ).annotate({ description: 'When the server answered nobody, and what it was running then (`notre traces stops`). On whenever the store is.' }),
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
  /** Count reads made again with the same input and answer, for `analytics.repeats`. Default false. */
  repeats: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Count reads made again with the same input and the same answer, for `analytics.repeats`. Each answer is written to JSON once more to compare it, so turn it on while you look for repeated work. Default false.',
  }),
})
export type TracingSettings = typeof TracingSettings.Type
