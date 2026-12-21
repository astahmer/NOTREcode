import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { makeBuiltinProbation } from '../src/builtin-probation.ts'

/**
 * A built-in turned off and on again while its first probation still runs. A TLA+ model of the probation (TLA-ts,
 * 2026-12-20) found that the first switch-on's probe outlived the second one: when its window ended it took the built-in
 * off the watch list the second switch-on had just put it on, so that generation loaded unmetered; and a verdict it
 * reached after the second switch-on was recorded as "turned off again" for a built-in that stayed on.
 *
 * These cases drive `makeBuiltinProbation` directly, in the order `config apply` calls it (`watch`, then `instrument`
 * while the generation builds, then `start` once it serves), against a real kernel whose `threads.list` is the core read
 * the probe checks.
 */
const window = { windowSeconds: 30, maxDefects: 1 }

/** The core read the probe checks: `threads.list`, answered by whatever `serve` holds when it is called. */
const coreRead = defineOperation({
  id: 'threads.list',
  kind: 'query',
  description: 'fixture: the core read probation checks',
  input: Schema.Struct({}),
  output: Schema.Void,
})

const fixture = definePlugin({ id: 'fixture-switched', version: '1.0.0', setup: Effect.succeed([]) })

/** A kernel whose `threads.list` runs `serve`'s current effect; a probe's health check reads it. */
const kernelServing = (serve: Ref.Ref<Effect.Effect<void>>) =>
  makeKernel([
    definePlugin({
      id: 'fixture-core',
      version: '1.0.0',
      operations: [coreRead],
      setup: Effect.succeed([contribute(coreRead).impl({ name: 'core', run: () => Effect.flatten(Ref.get(serve)) })]),
    }),
  ])

describe('a built-in switched off and on again during its probation', () => {
  // 10 s: one in-memory kernel, the probation window driven by TestClock.
  it.effect('the second switch-on is metered even after the first window ends', () =>
    Effect.gen(function* () {
      // A healthy core read never fails; the health budget outlasts the window, so only the window settles a probe.
      const serve = yield* Ref.make<Effect.Effect<void>>(Effect.never)
      const kernel = yield* kernelServing(serve)
      const probation = yield* makeBuiltinProbation({ kernel, probation: window, healthBudget: '1 hour', disable: () => Effect.void })

      yield* probation.watch(['fixture-switched'])
      yield* probation.instrument('fixture-switched', fixture)
      yield* probation.start(['fixture-switched'])
      yield* TestClock.adjust('20 seconds')

      // Turned off, then on again: the apply that turns it on watches it before its generation builds.
      yield* probation.watch(['fixture-switched'])
      // The first switch-on's window ends while the second generation builds.
      yield* TestClock.adjust('15 seconds')
      const loaded = yield* probation.instrument('fixture-switched', fixture)
      assert.notStrictEqual(loaded, fixture, 'the generation of the second switch-on meters the built-in')
    }).pipe(Effect.scoped),
  )

  // 10 s: one in-memory kernel and three signals; nothing waits on the wall clock.
  it.effect('a verdict the first probe reaches after the second switch-on is not reported for a built-in that stays on', () =>
    Effect.gen(function* () {
      const healthStarted = yield* Deferred.make<void>()
      const healthAnswer = yield* Deferred.make<void>()
      const healthAbandoned = yield* Deferred.make<void>()
      const disableCalled = yield* Deferred.make<void>()
      // The first probe's health check waits for the test, then fails: the first switch-on made the core read sick.
      const sickOnce = Deferred.succeed(healthStarted, undefined).pipe(
        Effect.andThen(Deferred.await(healthAnswer)),
        Effect.andThen(Effect.die(new Error('threads.list broke'))),
        Effect.onInterrupt(() => Deferred.succeed(healthAbandoned, undefined)),
      )
      const serve = yield* Ref.make<Effect.Effect<void>>(sickOnce)
      const kernel = yield* kernelServing(serve)
      const probation = yield* makeBuiltinProbation({
        kernel,
        probation: window,
        healthBudget: '1 hour',
        // `plugins.disable` is a config apply: it waits for the apply that is switching the built-in back on.
        disable: () => Deferred.succeed(disableCalled, undefined).pipe(Effect.andThen(Effect.never)),
      })

      yield* probation.watch(['fixture-switched'])
      yield* probation.start(['fixture-switched'])
      yield* Deferred.await(healthStarted)

      // Turned off, then on again, while the first probe's health check is still out.
      yield* Ref.set(serve, Effect.never)
      yield* probation.watch(['fixture-switched'])
      yield* Deferred.succeed(healthAnswer, undefined)
      // Either the first probe reaches its verdict and asks for a disable, or it was stopped and its check abandoned.
      yield* Effect.raceFirst(Deferred.await(disableCalled), Deferred.await(healthAbandoned))
      yield* probation.start(['fixture-switched'])

      assert.notProperty(yield* probation.reverted, 'fixture-switched', 'the built-in is on, so nothing says it was turned off again')
      yield* TestClock.adjust('30 seconds')
      assert.notProperty(yield* probation.reverted, 'fixture-switched', 'and its second probation ends clean')
    }).pipe(Effect.scoped),
  )
})
