import { DrivingSettings, LiveConfig } from '@notrecode/runtime-contracts/services'
import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, type FileSystem, Layer, Option, type Path, type Schema } from 'effect'
import { local } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/** Hands out the `DrivingSettings` a plugin of this runtime reads. */
const drivingOf = (found: Deferred.Deferred<typeof DrivingSettings.Service>) =>
  definePlugin({
    id: 'fixture-driving',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      yield* Deferred.succeed(found, Option.getOrThrow(yield* Effect.serviceOption(DrivingSettings)))

      return []
    }),
  })

/** `delegation.maxChildren` is a live setting: a change of it alone builds no generation. */
const maxChildren = (count: number) => ({ builtin: { delegation: { config: { maxChildren: count } } } })

/** A runtime whose project uses the profile `mine`, while the installation's default is `house`. */
const withHouseProfile = <A, E>(
  use: (session: {
    readonly house: (config: Schema.JsonObject) => Effect.Effect<void>
    /** Writes the installation's own document with this `delegation.maxChildren`. */
    readonly installation: (count: number) => Effect.Effect<void>
    readonly driving: typeof DrivingSettings.Service
  }) => Effect.Effect<A, E, LiveConfig>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const found = yield* Deferred.make<typeof DrivingSettings.Service>()
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const profile = (name: string, config: Schema.JsonObject) =>
      dirs
        .writeJson(`${dirs.home}/profiles/${name}.json`, { format: 'notrecode.profile', version: 1, name, config })
        .pipe(Effect.orDie, Effect.provideContext(context))
    yield* profile('mine', { approvals: { mode: 'full-access' } })
    yield* profile('house', { approvals: { mode: 'full-access' }, plugins: maxChildren(3) })
    const installation = (count: number) =>
      dirs
        .writeJson(dirs.installationFile, { profile: { default: 'house', projects: { [dirs.project]: 'mine' } }, plugins: maxChildren(count) })
        .pipe(Effect.orDie, Effect.provideContext(context))
    yield* installation(3)

    return yield* Effect.gen(function* () {
      return yield* use({ house: config => profile('house', config), installation, driving: yield* Deferred.await(found) })
    }).pipe(
      Effect.provide(
        local({
          project: dirs.project,
          pluginLoad: 'off',
          plugins: [drivingOf(found)],
        }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(platform))

describe("an edit of the installation's default profile while this project uses another", () => {
  // Live clock: a whole local runtime boots.
  it.live('counts at the next apply, and an apply with no edit builds nothing', () =>
    withHouseProfile(({ house, driving }) =>
      Effect.gen(function* () {
        const live = yield* LiveConfig
        assert.isNull((yield* live.apply()).generation, 'nothing was edited since the boot')
        assert.notInclude(yield* driving.applied, 'approvals.mode')

        yield* house({ approvals: { mode: 'ask' }, plugins: maxChildren(3) })
        assert.isNotNull((yield* live.apply()).generation)
        // The installation asks more now, so this project's looser mode is its own.
        assert.include(yield* driving.applied, 'approvals.mode')
        assert.isNull((yield* live.apply()).generation, 'the edit is applied once')
      }),
    ),
  )

  it.live('is not hidden by a live setting changed with it', () =>
    withHouseProfile(({ house, installation }) =>
      Effect.gen(function* () {
        const live = yield* LiveConfig
        yield* installation(4)
        assert.isNull((yield* live.apply()).generation, 'the control: the live setting alone')

        yield* house({ approvals: { mode: 'full-access' }, plugins: { ...maxChildren(3), directories: ['/fixture/plugins'] } })
        yield* installation(2)
        assert.isNotNull((yield* live.apply()).generation, 'plugin sources are read again only with a new generation')
      }),
    ),
  )

  it.live('builds no generation when it changes a live setting alone', () =>
    withHouseProfile(({ house }) =>
      Effect.gen(function* () {
        const live = yield* LiveConfig
        yield* house({ approvals: { mode: 'full-access' }, plugins: maxChildren(2) })
        assert.isNull((yield* live.apply()).generation)
      }),
    ),
  )
})
