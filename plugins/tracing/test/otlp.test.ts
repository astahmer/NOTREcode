import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Deferred, Effect, Layer, Queue, Schema } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import type { FinishedSpan } from '../src/tracer-exporter.ts'
import type { OtlpOutcome } from '../src/otlp.ts'
import { makeOtlpExporter } from '../src/otlp.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { asBuilder, chatInvoke, chatPlugin } from './fixtures.ts'

const OtlpBody = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      resource: Schema.Struct({ attributes: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) }),
      scopeSpans: Schema.Array(
        Schema.Struct({
          spans: Schema.Array(
            Schema.Struct({
              traceId: Schema.String,
              spanId: Schema.String,
              parentSpanId: Schema.optionalKey(Schema.String),
              name: Schema.String,
              status: Schema.Struct({ code: Schema.Number }),
              attributes: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) }) })),
            }),
          ),
        }),
      ),
    }),
  ),
})
type OtlpBody = typeof OtlpBody.Type

const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(OtlpBody))

/**
 * A local OTLP/HTTP collector: records every `/v1/traces` body and header set, answers `status`, and completes
 * `received` once `expect` requests arrived, so a test waits on a signal instead of a sleep.
 */
const collector = (options: { readonly status: number; readonly expect: number }) =>
  Effect.gen(function* () {
    const bodies: Array<OtlpBody> = []
    const headers: Array<Readonly<Record<string, string>>> = []
    const received = yield* Deferred.make<void>()
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (new URL(request.url, 'http://collector').pathname !== '/v1/traces') return HttpServerResponse.text('not found', { status: 404 })
          bodies.push(yield* Effect.flatMap(request.text, decodeBody))
          headers.push(request.headers)
          if (headers.length >= options.expect) yield* Deferred.succeed(received, undefined)

          return HttpServerResponse.text('{}', { status: options.status, contentType: 'application/json' })
        }).pipe(Effect.orDie),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))

    return { baseUrl, bodies, headers, received: Deferred.await(received) }
  })

const span = (index: number): FinishedSpan => ({
  name: `unit ${index}`,
  traceId: 'a'.repeat(32),
  spanId: index.toString(16).padStart(16, '0'),
  parentSpanId: undefined,
  startTimeNanos: 1_000_000n * BigInt(index),
  endTimeNanos: 1_000_000n * BigInt(index + 1),
  attributes: new Map([['operation.id', `unit.${index}`]]),
  status: index % 2 === 0 ? 'ok' : 'error',
})

describe('makeOtlpExporter', () => {
  it.effect('posts OTLP/HTTP JSON with the configured headers, then flushes what is queued when its scope closes', () =>
    Effect.gen(function* () {
      const stub = yield* collector({ status: 200, expect: 1 })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const exporter = yield* makeOtlpExporter({ endpoint: stub.baseUrl, headers: { authorization: 'Bearer test-token' }, exportIntervalMillis: 60_000 })
          exporter.export(span(0))
          exporter.export(span(1))
        }),
      )
      yield* stub.received
      const spans = stub.bodies.flatMap(body => body.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)))
      assert.deepStrictEqual(
        spans.map(each => [each.name, each.status.code, each.attributes.find(attribute => attribute.key === 'operation.id')?.value.stringValue]),
        [
          ['unit 0', 1, 'unit.0'],
          ['unit 1', 2, 'unit.1'],
        ],
      )
      assert.strictEqual(stub.headers[0]?.['authorization'], 'Bearer test-token')
      assert.strictEqual(stub.headers[0]?.['content-type'], 'application/json')
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )

  it.effect('a full batch is posted at once and spans beyond the queue bound are dropped and reported', () =>
    Effect.gen(function* () {
      const stub = yield* collector({ status: 200, expect: 2 })
      const outcomes = yield* Queue.unbounded<OtlpOutcome>()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const exporter = yield* makeOtlpExporter({
            endpoint: `${stub.baseUrl}/v1/traces`,
            exportIntervalMillis: 0,
            maxBatchSize: 2,
            maxQueue: 3,
            onOutcome: outcome => Queue.offer(outcomes, outcome),
          })
          // Synchronous: the export loop cannot run between these, so 3 fit the queue and 2 are dropped.
          for (let index = 0; index < 5; index++) exporter.export(span(index))
          yield* stub.received
        }),
      )
      const seen = yield* Queue.takeAll(outcomes)
      assert.deepStrictEqual(
        seen.filter(outcome => outcome._tag === 'Dropped'),
        [{ _tag: 'Dropped', spans: 2 }],
      )
      assert.deepStrictEqual(
        stub.bodies.map(body => body.resourceSpans[0]?.scopeSpans[0]?.spans.length),
        [2, 1],
      )
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )

  it.effect('a collector error is reported as a failed batch instead of only logged', () =>
    Effect.gen(function* () {
      const failing = yield* collector({ status: 500, expect: 1 })
      const outcomes = yield* Queue.unbounded<OtlpOutcome>()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const exporter = yield* makeOtlpExporter({
            endpoint: failing.baseUrl,
            exportIntervalMillis: 0,
            retries: 0,
            onOutcome: outcome => Queue.offer(outcomes, outcome),
          })
          exporter.export(span(0))
          const outcome = yield* Queue.take(outcomes)
          assert.strictEqual(outcome._tag, 'Failed')
          assert.strictEqual(outcome._tag === 'Failed' ? outcome.spans : 0, 1)
        }),
      )
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})

describe('makeOtlpExporter shutdown', () => {
  it.effect('flushes the span the export loop holds while waiting its interval', () =>
    Effect.gen(function* () {
      const stub = yield* collector({ status: 200, expect: 1 })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const exporter = yield* makeOtlpExporter({ endpoint: stub.baseUrl, exportIntervalMillis: 60_000 })
          exporter.export(span(0))
          // Let the export loop take the span and wait its (long) interval: a shutdown that only drains the queue
          // leaves this span behind.
          yield* TestClock.adjust('25 millis')
        }),
      ).pipe(Effect.provide(FetchHttpClient.layer))
      yield* stub.received
      const spans = stub.bodies.flatMap(body => body.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)))
      assert.deepStrictEqual(
        spans.map(each => each.name),
        ['unit 0'],
      )
    }),
  )
})

describe('makeTracingPlugin with otlp', () => {
  it.effect('exports every operation span of a call, nested ones included, without entry-point tracer wiring', () =>
    Effect.gen(function* () {
      const stub = yield* collector({ status: 200, expect: 1 })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([makeTracingPlugin({ otlp: { endpoint: stub.baseUrl, exportIntervalMillis: 60_000 } }), usagePlugin, chatPlugin])
          yield* kernel.invoke(chatInvoke, { prompt: 'hi', costMicros: 5 }).pipe(asBuilder)
        }),
      )
      yield* stub.received
      const spans = stub.bodies.flatMap(body => body.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)))
      const chat = spans.find(each => each.name === 'op chat.invoke')
      const record = spans.find(each => each.name === 'op usage.record')
      assert.strictEqual(record?.parentSpanId, chat?.spanId)
      assert.strictEqual(record?.traceId, chat?.traceId)
      assert.strictEqual(chat?.attributes.find(attribute => attribute.key === 'correlation.id')?.value.stringValue, 'turn-42')
    }).pipe(Effect.provide(Layer.mergeAll(memoryUsageStore, SqliteClient.layer({ filename: ':memory:' })))),
  )
})
