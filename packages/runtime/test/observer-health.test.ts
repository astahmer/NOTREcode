import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { healthList, healthReport } from '@notrecode/runtime-contracts/health'
import { Deferred, Effect, Layer } from 'effect'
import { local, runtimeInfo } from '../src/index.ts'
import { environment, scratch } from './harness.ts'

describe('observer failures', () => {
  it.live(
    'a detached observer that dies shows in health.list with a recovery hint',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reported = yield* Deferred.make<void>()
        const broken = definePlugin({
          id: 'broken-observer',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runtimeInfo).observe({ name: 'die', tap: event => (event._tag === 'Succeeded' ? Effect.die(new Error('observer bug')) : Effect.void) }),
            // A signal, not a sleep: the report is detached too.
            contribute(healthReport).observe({
              name: 'seen',
              tap: event => (event._tag === 'Succeeded' ? Deferred.succeed(reported, undefined) : Effect.void),
            }),
          ]),
        })
        const entries = yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(runtimeInfo, {})
          yield* Deferred.await(reported)

          return (yield* kernel.invoke(healthList, {})).entries
        }).pipe(Effect.provide(local({ project: null, pluginLoad: 'off', plugins: [broken] }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
        const entry = entries.find(each => each.source === 'observer:broken-observer/die')
        assert.isDefined(entry)
        assert.include(entry?.problem ?? '', 'runtime.info')
        assert.include(entry?.hint ?? '', 'notre plugins disable broken-observer')
      }).pipe(Effect.scoped, Effect.provide(environment({}))),
    // Boots the local runtime profile with every built-in on a temp home (SQLite files): about 1 s on a loaded laptop.
    10_000,
  )
})
