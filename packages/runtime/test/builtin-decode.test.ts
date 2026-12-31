import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Layer, Schema } from 'effect'
import { builtin, InvalidConfig, local, type ProfileOptions } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * A built-in whose config Schema records every decode of it. The count is what tells a boot that decodes only the entries
 * it loads apart from one that decodes the whole catalog, without timing anything.
 */
const counted = <A extends object>(options: {
  readonly id: string
  readonly config: Schema.Codec<A, unknown>
  readonly decodes: Array<string>
  readonly requires?: ReadonlyArray<string>
  readonly enabledByDefault?: boolean
}) =>
  builtin({
    id: options.id,
    description: `fixture: ${options.id}`,
    enabledByDefault: options.enabledByDefault ?? false,
    manifest: { requires: { plugins: [...(options.requires ?? [])] } },
    config: options.config.pipe(
      Schema.check(
        Schema.makeFilter(() => {
          options.decodes.push(options.id)
        }),
      ),
    ),
    plugins: () => [],
  })

const NoConfig = Schema.Struct({})
const Label = Schema.Struct({ label: Schema.String })

const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/**
 * A built-in's config is decoded by its own `resolve`, which `resolveBuiltins` calls for the entries it keeps: an entry
 * the profile or its own switch leaves off costs no decode. The switch is checked before the Schema, so a home that turns
 * most of the catalog off pays for what it loads.
 */
describe('built-in config decode', () => {
  it.live('a profile that disables 40 built-ins decodes only the one it enables', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const decodes: Array<string> = []
      const off = Array.from({ length: 40 }, (_, index) => `fixture-off-${index}`)
      const entries = [...off.map(id => counted({ id, config: NoConfig, decodes })), counted({ id: 'fixture-on', config: NoConfig, decodes })]
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: Object.fromEntries([...off.map(id => [id, { enabled: false }]), ['fixture-on', { enabled: true }]]) },
      })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', builtins: () => entries },
        use: Effect.map(Kernel, () => undefined),
      })
      assert.deepStrictEqual(decodes, ['fixture-on'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an invalid config fails the boot only while its entry is enabled', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const decodes: Array<string> = []
      const entry = counted({ id: 'fixture-label', config: Label, decodes })
      const profile = { project: dirs.project, pluginLoad: 'off', builtins: () => [entry] } as const
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-label': { enabled: false, config: { label: 42 } } } } })
      yield* session({ home: dirs.home, profile, use: Effect.map(Kernel, () => undefined) })
      assert.deepStrictEqual(decodes, [], 'a disabled entry decodes nothing')
      // On, the same value is decoded at boot and reported with the key to fix.
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-label': { enabled: true, config: { label: 42 } } } } })
      const failure = yield* Effect.flip(session({ home: dirs.home, profile, use: Effect.map(Kernel, () => undefined) }))
      assert.include(String(failure), 'plugins.builtin.fixture-label.config is invalid')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an unknown nested setting names the plugin, the full key path and a command to fix it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // Reproduce a file written by a newer build without depending on which keys a real provider accepts today.
      const entry = counted({
        id: 'fixture-cli',
        config: Schema.Struct({ cli: Schema.Struct({ claude: Schema.Struct({ binary: Schema.String }) }) }),
        decodes: [],
        enabledByDefault: true,
      })
      const profile = { project: dirs.project, pluginLoad: 'off', builtins: () => [entry] } as const
      const config = { cli: { claude: { binary: 'claude', only: true } } }
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-cli': { config } } } })

      const failure = yield* Effect.flip(session({ home: dirs.home, profile, use: Effect.void }))
      assert.instanceOf(failure, InvalidConfig)
      assert.include(failure.message, 'plugins.builtin.fixture-cli.config')
      assert.include(failure.message, '["cli"]["claude"]["only"]')
      assert.include(failure.hint, 'notre plugins configure fixture-cli')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // Golden rule 1: a `config.json` that turns off a built-in others require (by hand, or `notre config import`) leaves the
  // dependents unloaded, transitively, instead of loading them against operations nobody serves, which rejected the whole
  // generation and with it every surface, `notre plugins enable` included (plans/work/any-plugin-off.md, S2).
  it.live('an entry turned off leaves what requires it unloaded instead of rejecting the boot', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const decodes: Array<string> = []
      const entries = [
        counted({ id: 'fixture-base', config: NoConfig, decodes, enabledByDefault: true }),
        counted({ id: 'fixture-mid', config: NoConfig, decodes, enabledByDefault: true, requires: ['fixture-base'] }),
        counted({ id: 'fixture-top', config: NoConfig, decodes, enabledByDefault: true, requires: ['fixture-mid'] }),
        counted({ id: 'fixture-leaf', config: NoConfig, decodes, enabledByDefault: true }),
      ]
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-base': { enabled: false } } } })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', builtins: () => entries },
        use: Effect.map(Kernel, () => undefined),
      })
      assert.deepStrictEqual(decodes, ['fixture-leaf'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
