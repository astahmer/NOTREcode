import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type ModelPart, type ModelRequest, modelsInvoke, ModelOneAttempt, ModelRouteAudit, RouteAttempt, routeAttemptSink } from '../src/contracts.ts'
import { type ModelsSettings, type ScriptedStep } from '../src/settings.ts'
import { scriptedModels } from '../src/scripted.ts'
import { ask, collect, modelsKernelWith, textOf } from './harness.ts'

/** One retry per rung: two calls, and the first of them schedules a `1000` ms wait the test advances by hand. */
const retrying: NonNullable<ModelsSettings['retry']> = { retries: 1, baseDelayMillis: 1_000, maxDelayMillis: 30_000 }

/** What each model of the chain replays. A model with no turns answers nothing, so reaching it fails the call. */
interface Turns {
  readonly a: ReadonlyArray<ScriptedStep>
  readonly b?: ReadonlyArray<ScriptedStep>
  readonly c?: ReadonlyArray<ScriptedStep>
}

/** Three providers (`a/m`, `b/m`, `c/m`), chained a → b → c unless the settings replace the chain. */
const chained = (turns: Turns, settings: ModelsSettings = { fallbacks: [['a/m', 'b/m', 'c/m']], retry: retrying }) =>
  modelsKernelWith(
    Object.entries({ a: turns.a, b: turns.b ?? [], c: turns.c ?? [] }).map(([provider, script]) => scriptedModels({ provider, models: ['m'], turns: script })),
    settings,
  )

/** One call, reported into a sink the test reads back. */
const observed = (kernel: KernelShape, request: ModelRequest) =>
  Effect.gen(function* () {
    const audit = routeAttemptSink()
    const parts = yield* collect(kernel, request).pipe(Effect.provideService(ModelRouteAudit, audit.sink))

    return { parts, attempts: audit.attempts() }
  })

/** The same, run on the test clock with every scheduled wait advanced past. */
const driven = (kernel: KernelShape, request: ModelRequest) =>
  Effect.gen(function* () {
    const audit = routeAttemptSink()
    const call = yield* Effect.forkChild(collect(kernel, request).pipe(Effect.provideService(ModelRouteAudit, audit.sink)))
    yield* TestClock.adjust('10 seconds')

    return { parts: yield* Fiber.join(call), attempts: audit.attempts() }
  })

describe('route attempts', () => {
  it.effect('records every call of a chain in order: its ordinal, its rung, and the wait before the next retry', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({
        a: [{ fail: 'server' }, { fail: 'server' }],
        b: [{ fail: 'overloaded' }, { fail: 'overloaded' }],
        c: [{ text: ['third route'] }],
      })
      const { parts, attempts } = yield* driven(kernel, ask('a/m', 'hi'))
      assert.strictEqual(textOf(parts), 'third route')
      assert.isTrue(attempts.every(attempt => Schema.is(RouteAttempt)(attempt)))
      assert.deepStrictEqual(attempts, [
        { attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', reason: 'server', status: 500, nextDelayMillis: 1_000 },
        { attempt: 1, rung: 0, model: 'a/m', outcome: 'failed', reason: 'server', status: 500, nextDelayMillis: null },
        { attempt: 0, rung: 1, model: 'b/m', outcome: 'failed', reason: 'overloaded', status: 529, nextDelayMillis: 1_000 },
        { attempt: 1, rung: 1, model: 'b/m', outcome: 'failed', reason: 'overloaded', status: 529, nextDelayMillis: null },
        { attempt: 0, rung: 2, model: 'c/m', outcome: 'finished', reason: null, status: null, nextDelayMillis: null },
      ])
    }),
  )

  it.effect('an all-failed route ends on the attempt that surfaced the error', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({
        a: [{ fail: 'rate-limited' }, { fail: 'rate-limited' }],
        b: [{ fail: 'rate-limited' }, { fail: 'rate-limited' }],
        c: [{ fail: 'rate-limited' }, { fail: 'rate-limited' }],
      })
      const audit = routeAttemptSink()
      const call = yield* Effect.forkChild(Effect.flip(collect(kernel, ask('a/m', 'hi')).pipe(Effect.provideService(ModelRouteAudit, audit.sink))))
      yield* TestClock.adjust('10 seconds')
      const error = yield* Fiber.join(call)
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.provider, 'c')
      const attempts = audit.attempts()
      assert.strictEqual(attempts.length, 6)
      assert.deepInclude(attempts[0], { attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', nextDelayMillis: 1_000 })
      assert.deepInclude(attempts.at(-1), { attempt: 1, rung: 2, model: 'c/m', outcome: 'failed', nextDelayMillis: null })
    }),
  )

  it.effect('a 401 records one failed attempt and enters no next route', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({ a: [{ fail: 'auth' }] })
      const audit = routeAttemptSink()
      const error = yield* Effect.flip(collect(kernel, ask('a/m', 'hi')).pipe(Effect.provideService(ModelRouteAudit, audit.sink)))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'auth')
      assert.deepStrictEqual(audit.attempts(), [{ attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', reason: 'auth', status: null, nextDelayMillis: null }])
    }),
  )

  it.effect('an explicitly pinned account retries its own route and never crosses to another model', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({ a: [{ fail: 'rate-limited' }, { text: ['same route'] }] })
      const audit = routeAttemptSink()
      const call = yield* Effect.forkChild(collect(kernel, { ...ask('a/m', 'hi'), account: 'pinned' }).pipe(Effect.provideService(ModelRouteAudit, audit.sink)))
      yield* TestClock.adjust('10 seconds')
      assert.strictEqual(textOf(yield* Fiber.join(call)), 'same route')
      assert.deepStrictEqual(audit.attempts(), [
        { attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', reason: 'rate-limited', status: null, nextDelayMillis: 1_000 },
        { attempt: 1, rung: 0, model: 'a/m', outcome: 'finished', reason: null, status: null, nextDelayMillis: null },
      ])
    }),
  )

  it.effect('text already emitted then an error records a failure with no wait and no next route', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({ a: [{ text: ['half'], failAfterParts: 'rate-limited' }] })
      const audit = routeAttemptSink()
      const error = yield* Effect.flip(collect(kernel, ask('a/m', 'hi')).pipe(Effect.provideService(ModelRouteAudit, audit.sink)))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'rate-limited')
      assert.deepStrictEqual(audit.attempts(), [
        { attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', reason: 'rate-limited', status: null, nextDelayMillis: null },
      ])
    }),
  )

  it.effect('a cancelled call records an interrupted attempt and enters no next route', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({ a: [{ text: ['one', 'two'] }] })
      const audit = routeAttemptSink()
      const first = yield* Deferred.make<void>()
      const call = yield* Effect.forkChild(
        Stream.runForEach(kernel.stream(modelsInvoke, ask('a/m', 'hi')), (part: ModelPart) => {
          if (part._tag !== 'TextDelta') return Effect.void
          return Deferred.succeed(first, undefined).pipe(Effect.andThen(Effect.never))
        }).pipe(Effect.provideService(ModelRouteAudit, audit.sink)),
      )
      yield* Deferred.await(first)
      yield* Fiber.interrupt(call)
      assert.deepStrictEqual(audit.attempts(), [
        { attempt: 0, rung: 0, model: 'a/m', outcome: 'interrupted', reason: null, status: null, nextDelayMillis: null },
      ])
    }),
  )

  it.effect('a wait past maxDelayMillis is not scheduled, so only a configured chain advances the route', () =>
    Effect.gen(function* () {
      const overCap = { retries: 2, baseDelayMillis: 1_000, maxDelayMillis: 30_000 }
      const kernel = yield* chained(
        { a: [{ fail: 'rate-limited', retryAfterSeconds: 120 }], b: [{ text: ['from b'] }] },
        { fallbacks: [['a/m', 'b/m', 'c/m']], retry: overCap },
      )
      const { parts, attempts } = yield* observed(kernel, ask('a/m', 'hi'))
      assert.strictEqual(textOf(parts), 'from b')
      assert.deepStrictEqual(attempts, [
        { attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', reason: 'rate-limited', status: null, nextDelayMillis: null },
        { attempt: 0, rung: 1, model: 'b/m', outcome: 'finished', reason: null, status: null, nextDelayMillis: null },
      ])

      // The same provider with no chain: nothing follows the refused wait.
      const alone = yield* modelsKernelWith([scriptedModels({ provider: 'a', models: ['m'], turns: [{ fail: 'rate-limited', retryAfterSeconds: 120 }] })], {
        retry: overCap,
      })
      const audit = routeAttemptSink()
      yield* Effect.flip(collect(alone, ask('a/m', 'hi')).pipe(Effect.provideService(ModelRouteAudit, audit.sink)))
      assert.deepStrictEqual(audit.attempts(), [
        { attempt: 0, rung: 0, model: 'a/m', outcome: 'failed', reason: 'rate-limited', status: null, nextDelayMillis: null },
      ])
    }),
  )

  it.effect('ModelOneAttempt calls once: no retry wait and no configured fallback chain', () =>
    Effect.gen(function* () {
      let calls = 0
      const kernel = yield* modelsKernelWith(
        [
          scriptedModels({ provider: 'a', models: ['m'], turns: [{ fail: 'rate-limited' }, { text: ['retried'] }], onPrompt: () => void (calls += 1) }),
          scriptedModels({ provider: 'b', models: ['m'], turns: [{ text: ['fallback'] }], onPrompt: () => void (calls += 1) }),
        ],
        { fallbacks: [['a/m', 'b/m']], retry: retrying },
      )
      const error = yield* Effect.flip(Stream.runCollect(kernel.stream(modelsInvoke, ask('a/m', 'hi')).pipe(Stream.provideService(ModelOneAttempt, true))))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'rate-limited')
      assert.strictEqual(calls, 1)
    }),
  )

  it.effect('without a sink the wrappers stream exactly as before', () =>
    Effect.gen(function* () {
      const kernel = yield* chained({ a: [{ fail: 'server' }, { fail: 'server' }], b: [{ text: ['unobserved'] }] })
      const call = yield* Effect.forkChild(collect(kernel, ask('a/m', 'hi')))
      yield* TestClock.adjust('10 seconds')
      assert.strictEqual(textOf(yield* Fiber.join(call)), 'unobserved')
    }),
  )

  it.effect('a readback sink keeps 32 attempts and counts the rest as dropped', () =>
    Effect.gen(function* () {
      const audit = routeAttemptSink()
      const attempt = (attempt: number): RouteAttempt => ({
        attempt,
        rung: 0,
        model: 'a/m',
        outcome: 'failed',
        reason: 'rate-limited',
        status: null,
        nextDelayMillis: 1_000,
      })
      yield* Effect.forEach(
        Array.from({ length: 40 }, (_, index) => index),
        index => audit.sink.record(attempt(index)),
      )
      assert.strictEqual(audit.attempts().length, 32)
      assert.strictEqual(audit.attempts().at(-1)?.attempt, 31)
      assert.strictEqual(audit.dropped(), 8)
    }),
  )

  it.effect('retries: 0 compiles to the provider with no resilience wrapper, so no attempt is reported', () =>
    Effect.gen(function* () {
      // Golden rule 7: a wrapper that would only pass through is not registered, so an installation that turned retry
      // off pays nothing per call and has no attempt to report.
      const kernel = yield* modelsKernelWith([scriptedModels({ turns: [{ text: ['ok'] }] })], { retry: { retries: 0 } })
      const audit = routeAttemptSink()
      const parts = yield* collect(kernel, ask('scripted/default', 'hi')).pipe(Effect.provideService(ModelRouteAudit, audit.sink))
      assert.strictEqual(textOf(parts), 'ok')
      assert.deepStrictEqual(audit.attempts(), [])
      const plan = yield* kernel.explain(modelsInvoke, undefined, ask('scripted/default', 'x'))
      assert.notInclude(
        plan.steps.map(step => step.contribution),
        'models/retry',
      )
    }),
  )
})
