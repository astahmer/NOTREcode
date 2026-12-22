import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { RunScope, runKind } from '../src/authoring.ts'
import { runsGet, runsStart } from '../src/index.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'

/**
 * The hung-call watchdog, on by default: a run whose tool call got no result while nothing else moved for 30 min is
 * failed with a reason naming the call, which wakes its coordinator (2026-12-19: a Bash call hung for 24h).
 */

const hungKind = 'fixture.hung-call'
const answeredKind = 'fixture.answered-call'
const boundKind = 'fixture.bound-call'
const Bound = Schema.Struct({ background: Schema.optionalKey(Schema.Boolean), timeoutMillis: Schema.optionalKey(Schema.Number) })

const kinds = (reached: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-hung-call-watchdog',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: hungKind,
        description: 'Starts a Bash call that never answers.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: null,
        run: () =>
          Effect.gen(function* () {
            const scope = yield* RunScope
            yield* scope.progress({ key: 'toolu-early', label: 'Read', phase: 'started' })
            yield* scope.progress({ key: 'toolu-early', label: 'Read', phase: 'succeeded' })
            yield* scope.progress({ key: 'toolu-hung', label: 'Bash', phase: 'started' })
            yield* Deferred.succeed(reached, undefined)

            return yield* Effect.never
          }),
      }),
      ...runKind({
        kind: answeredKind,
        description: 'Every call it started answered; then it thinks for a long time.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: null,
        run: () =>
          Effect.gen(function* () {
            const scope = yield* RunScope
            yield* scope.progress({ key: 'toolu-1', label: 'Bash', phase: 'started' })
            yield* scope.progress({ key: 'toolu-1', label: 'Bash', phase: 'succeeded' })
            yield* Deferred.succeed(reached, undefined)

            return yield* Effect.never
          }),
      }),
      ...runKind({
        kind: boundKind,
        description: 'Starts a call that says how long it may take, then never answers.',
        input: Bound,
        output: Schema.Struct({}),
        startOperation: null,
        run: input =>
          Effect.gen(function* () {
            const scope = yield* RunScope
            yield* scope.progress({ key: 'toolu-wait', label: 'Bash', phase: 'started', ...input })
            yield* Deferred.succeed(reached, undefined)

            return yield* Effect.never
          }),
      }),
    ]),
  })

/** Starts a bound call and answers its run's state after each clock step. */
const statesAfter = (input: { readonly bound: typeof Bound.Type; readonly steps: ReadonlyArray<'31 minutes' | '30 minutes' | '2 hours'> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dirs = yield* scratch
      const reached = yield* Deferred.make<void>()
      const kernel = yield* bootKernel({ db: dirs.db, runs: { timerPollInterval: '1 minute' }, plugins: [kinds(reached)] })
      const turn = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: boundKind, input: input.bound, runId: 'turn-1' }))
      yield* Deferred.await(reached)
      const states = yield* Effect.forEach(input.steps, step =>
        Effect.andThen(
          TestClock.adjust(step),
          Effect.map(kernel.invoke(runsGet, { runId: 'turn-1' }), run => run.state),
        ),
      )
      yield* Fiber.interrupt(turn)

      return states
    }),
  )

describe('runs hung-call watchdog', () => {
  it.effect('a call with no result for 30 min fails its run with a reason naming the call', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const kernel = yield* bootKernel({ db: dirs.db, runs: { timerPollInterval: '1 minute' }, plugins: [kinds(reached)] })
        const turn = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: hungKind, input: {}, runId: 'turn-1' }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust('29 minutes')
        const before = yield* kernel.invoke(runsGet, { runId: 'turn-1' })
        assert.strictEqual(before.state, 'running', 'a call under 30 min is left alone')
        yield* TestClock.adjust('2 minutes')
        const hung = yield* kernel.invoke(runsGet, { runId: 'turn-1' })
        assert.strictEqual(hung.state, 'failed')
        assert.match(hung.reason ?? '', /^stalled: its Bash call toolu-hung got no result for 30 min/)
        yield* Fiber.interrupt(turn)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('a run whose calls all answered is not a hung call', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const kernel = yield* bootKernel({ db: dirs.db, runs: { timerPollInterval: '1 minute' }, plugins: [kinds(reached)] })
        const turn = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: answeredKind, input: {}, runId: 'turn-1' }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust('2 hours')
        const still = yield* kernel.invoke(runsGet, { runId: 'turn-1' })
        assert.strictEqual(still.state, 'running')
        yield* Fiber.interrupt(turn)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('a call started in the background is never a hung call: its CLI answers it, not the call', () =>
    Effect.gen(function* () {
      const states = yield* statesAfter({ bound: { background: true }, steps: ['2 hours'] })
      assert.deepStrictEqual(states, ['running'])
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a call whose own timeout is past 30 min is hung only once that timeout passed', () =>
    Effect.gen(function* () {
      // `timeout 3500 landq.sh wait 2469`: a 58 min wait a child runs in the foreground.
      const states = yield* statesAfter({ bound: { timeoutMillis: 3_500_000 }, steps: ['31 minutes', '30 minutes'] })
      assert.deepStrictEqual(states, ['running', 'failed'])
    }).pipe(Effect.provide(platform)),
  )

  it.effect('hungCallAfterMillis 0 turns the watchdog off', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const kernel = yield* bootKernel({ db: dirs.db, runs: { timerPollInterval: '1 minute', hungCallAfterMillis: 0 }, plugins: [kinds(reached)] })
        const turn = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: hungKind, input: {}, runId: 'turn-1' }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust('2 hours')
        const still = yield* kernel.invoke(runsGet, { runId: 'turn-1' })
        assert.strictEqual(still.state, 'running')
        yield* Fiber.interrupt(turn)
      }),
    ).pipe(Effect.provide(platform)),
  )
})
