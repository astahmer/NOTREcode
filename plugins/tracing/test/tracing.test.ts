import { assert, describe, it } from '@effect/vitest'
import { vi } from 'vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Schema, Stream, Tracer } from 'effect'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { tracingPlugin } from '../src/tracing.ts'
import { jsonByteSize } from '../src/json-size.ts'
import { asBuilder, chatInvoke, chatPlugin, chatStream, recordingTracer } from './fixtures.ts'

const transcriptRead = defineOperation({
  id: 'transcript.read',
  kind: 'query',
  input: Schema.Struct({ count: Schema.Number }),
  output: Schema.Array(Schema.Struct({ seq: Schema.Number, text: Schema.String })),
})

const transcriptPlugin = definePlugin({
  id: 'transcript',
  version: '1.0.0',
  operations: [transcriptRead],
  setup: Effect.succeed([
    contribute(transcriptRead).impl({
      name: 'scripted',
      run: input => Effect.succeed(Array.from({ length: input.count }, (_, seq) => ({ seq, text: `message ${seq}: é "quoted"\n😀` }))),
    }),
  ]),
})

const waitForever = defineOperation({ id: 'wait.forever', kind: 'query', input: Schema.Struct({}), output: Schema.Void })

const waitPlugin = definePlugin({
  id: 'wait',
  version: '1.0.0',
  operations: [waitForever],
  setup: Effect.succeed([contribute(waitForever).impl({ name: 'never', run: () => Effect.never })]),
})

class Paused extends Schema.TaggedError<Paused>()('Paused', {}) {}
class Broken extends Schema.TaggedError<Broken>()('Broken', {}) {}

const pauseOrBreak = defineOperation({
  id: 'pause.or-break',
  kind: 'mutation',
  outcomes: ['Paused'],
  input: Schema.Struct({ pause: Schema.Boolean }),
  output: Schema.Void,
  error: Schema.Union([Paused, Broken]),
})

const pausePlugin = definePlugin({
  id: 'pause',
  version: '1.0.0',
  operations: [pauseOrBreak],
  setup: Effect.succeed([
    contribute(pauseOrBreak).impl({ name: 'scripted', run: input => (input.pause ? Effect.fail(new Paused()) : Effect.fail(new Broken())) }),
  ]),
})

describe('tracingPlugin', () => {
  it.effect('wraps every operation, including nested ones, in a span with participant, scope and correlation', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, usagePlugin, chatPlugin])
      yield* kernel.invoke(chatInvoke, { prompt: 'hi', costMicros: 5 }).pipe(asBuilder, Effect.provideService(Tracer.Tracer, tracer))

      const chat = spans.find(span => span.name === 'op chat.invoke')
      const record = spans.find(span => span.name === 'op usage.record')
      assert.deepStrictEqual(Object.fromEntries(chat?.attributes ?? []), {
        'operation.id': 'chat.invoke',
        'participant.id': 'agent:builder',
        'participant.kind': 'agent',
        channel: 'background',
        'correlation.id': 'turn-42',
        'scope.thread': 'th-1',
        'scope.project': 'notrecode',
        'output.bytes': 15,
      })
      assert.strictEqual(chat?.status, 'ok')
      assert.strictEqual(record?.parentSpanId, chat?.spanId)
      assert.strictEqual(record?.traceId, chat?.traceId)
    }).pipe(Effect.provide(memoryUsageStore)),
  )

  it.effect('records the principal a delegated participant acts for, and leaves it out when it acts for nobody', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, usagePlugin, chatPlugin])
      const delegated = withInvocation({
        participant: { id: 'agent:builder', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
        scope: { thread: 'th-1' },
        correlationId: 'turn-42',
      })
      yield* kernel.invoke(chatInvoke, { prompt: 'hi', costMicros: 5 }).pipe(delegated, Effect.provideService(Tracer.Tracer, tracer))
      yield* kernel.invoke(chatInvoke, { prompt: 'hi', costMicros: 5 }).pipe(asBuilder, Effect.provideService(Tracer.Tracer, tracer))

      assert.deepStrictEqual(
        spans.filter(span => span.name === 'op chat.invoke').map(span => span.attributes.get('principal.id')),
        ['alice', undefined],
      )
    }).pipe(Effect.provide(memoryUsageStore)),
  )

  it.effect('a failed operation ends its span with an error status', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, usagePlugin, chatPlugin])
      const error = yield* Effect.flip(kernel.invoke(chatInvoke, { prompt: 'fail', costMicros: 0 }).pipe(Effect.provideService(Tracer.Tracer, tracer)))
      assert.strictEqual(error._tag, 'ChatFailed')
      assert.deepStrictEqual(
        spans.map(span => [span.name, span.status]),
        [['op chat.invoke', 'error']],
      )
    }).pipe(Effect.provide(memoryUsageStore)),
  )

  it.effect('an interrupted operation keeps an ok status and says it was cut short', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, waitPlugin])
      const call = yield* Effect.forkChild(kernel.invoke(waitForever, {}).pipe(Effect.provideService(Tracer.Tracer, tracer)))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(call)
      assert.deepStrictEqual(
        spans.map(span => [span.name, span.status, span.attributes.get('exit.interrupted')]),
        [['op wait.forever', 'ok', true]],
      )
    }),
  )

  it.effect('an error the operation names as an outcome keeps an ok status; any other fails', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, pausePlugin])
      for (const pause of [true, false]) yield* Effect.exit(kernel.invoke(pauseOrBreak, { pause }).pipe(Effect.provideService(Tracer.Tracer, tracer)))
      assert.deepStrictEqual(
        spans.map(span => [span.status, span.attributes.get('exit.outcome')]),
        [
          ['ok', 'Paused'],
          ['error', undefined],
        ],
      )
    }),
  )

  it.effect('a stream operation gets one span covering the whole stream', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, chatPlugin])
      const words = yield* Stream.runCollect(kernel.stream(chatStream, { words: 3 })).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.strictEqual(words.length, 3)
      assert.deepStrictEqual(
        spans.map(span => span.name),
        ['op chat.stream'],
      )
    }).pipe(Effect.provide(memoryUsageStore)),
  )

  it.effect('a pinned call is traced with the plan identity that served it', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, usagePlugin])
      const pin = yield* kernel.pin
      yield* kernel.invoke(usageReport, { groupBy: 'model' }, { pin }).pipe(Effect.provideService(Tracer.Tracer, tracer))
      yield* kernel.invoke(usageReport, { groupBy: 'model' }).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(
        spans.map(span => span.attributes.get('plan.identity')),
        [pin.identity, undefined],
      )
      yield* pin.release
    }).pipe(Effect.provide(memoryUsageStore)),
  )

  it.effect('measures an answer as JSON bytes without writing it out as JSON text', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const kernel = yield* makeKernel([tracingPlugin, transcriptPlugin])
      const stringify = vi.spyOn(JSON, 'stringify')
      let written = 0
      const answer = yield* kernel.invoke(transcriptRead, { count: 200 }).pipe(
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.ensuring(
          Effect.sync(() => {
            written = stringify.mock.calls.length
            stringify.mockRestore()
          }),
        ),
      )
      assert.strictEqual(written, 0)
      assert.strictEqual(spans[0]?.attributes.get('output.bytes'), new TextEncoder().encode(JSON.stringify(answer)).length)
    }),
  )

  it('sizes values exactly as JSON.stringify writes them', () => {
    const date = new Date(0)
    const cases: ReadonlyArray<unknown> = [
      null,
      true,
      false,
      0,
      -0,
      1.5e-7,
      [7, -7, 10, 99, 100, -1000, 1734567890123, 1e20, -1e20, 1e21, -1e21, 0.1, -2.5, 2 ** 53 + 2],
      Object.assign(Object.create({ inherited: 'skipped' }), { own: 1 }),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      'plain',
      'é"\\\n\t\u0001😀',
      '\ud800 lone',
      [undefined, () => 0, Symbol('s'), 1],
      { a: undefined, b: () => 0, c: 'kept', 'ké"y': [date, { toJSON: () => ({ nested: true }) }] },
      [new Number(3), new String('boxed'), new Boolean(false)],
      new Map([['a', 1]]),
      { deep: { deeper: [[], {}, [{}]] } },
      Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)),
    ]
    for (const value of cases) assert.strictEqual(jsonByteSize(value), new TextEncoder().encode(JSON.stringify(value)).length, JSON.stringify(value))
    assert.strictEqual(jsonByteSize(undefined), 0)
    assert.throws(() => jsonByteSize({ big: 1n }))
    const cyclic: Array<object> = []
    cyclic.push({ self: cyclic })
    assert.throws(() => jsonByteSize(cyclic))
    const shared = { seen: true }
    assert.strictEqual(jsonByteSize([shared, shared]), new TextEncoder().encode(JSON.stringify([shared, shared])).length)
  })

  it.effect('is opt-in: without the plugin the operation compiles to its implementation', () =>
    Effect.gen(function* () {
      const plain = yield* makeKernel([usagePlugin])
      const plainPlan = yield* plain.explain(usageReport)
      assert.isTrue(plainPlan.direct)
      assert.deepStrictEqual(
        plainPlan.steps.map(step => step.contribution),
        ['usage/store'],
      )

      const traced = yield* makeKernel([tracingPlugin, usagePlugin])
      const tracedPlan = yield* traced.explain(usageReport)
      assert.isFalse(tracedPlan.direct)
      assert.deepStrictEqual(
        tracedPlan.steps.map(step => `${step.phase}:${step.contribution}`),
        ['around:tracing/span', 'impl:usage/store'],
      )
    }).pipe(Effect.provide(memoryUsageStore)),
  )
})
