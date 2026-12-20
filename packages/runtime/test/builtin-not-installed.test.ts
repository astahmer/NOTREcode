import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Layer, Schema } from 'effect'
import { builtin, local, type ProfileOptions, runtimeInfo } from '../src/index.ts'
import { importIfInstalled } from '@notrecode/runtime-contracts/not-installed'
import { pluginsList } from '../src/plugin-switch-contracts.ts'
import { environment, platform, scratch } from './harness.ts'

const NoConfig = Schema.Struct({})

/** What Node and Bun throw for `import('@notrecode/gone')` when no such package is installed beside the build. */
const notInstalled = (name: string) =>
  Object.assign(new Error(`Cannot find package '${name}' imported from /opt/notre/chunks/x.mjs`), { code: 'ERR_MODULE_NOT_FOUND' })

const fixture = (options: { readonly id: string; readonly requires?: ReadonlyArray<string>; readonly load?: () => Promise<never> }) =>
  builtin({
    id: options.id,
    description: `fixture: ${options.id}`,
    enabledByDefault: true,
    manifest: { requires: { plugins: [...(options.requires ?? [])] } },
    config: NoConfig,
    ...(options.load === undefined ? { plugins: () => [] } : { load: options.load }),
  })

const boot = (options: { readonly home: string; readonly profile: ProfileOptions }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
  }).pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/**
 * Golden rule 1 and plans/work/cli-core-split.md C1: a build that does not ship a plugin package still boots. A built-in
 * whose module is not installed is left out, with every built-in that requires it, instead of a defect that took the whole
 * boot down with "Cannot find package".
 */
describe('a built-in whose package is not installed', () => {
  it.live('is left out with its dependents, and the boot serves the rest', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const builtins = [
        fixture({ id: 'fixture-present' }),
        fixture({ id: 'fixture-gone', load: () => Promise.reject(notInstalled('@notrecode/fixture-gone')) }),
        fixture({ id: 'fixture-dependent', requires: ['fixture-gone'] }),
      ]
      const ids = yield* boot({ home: dirs.home, profile: { project: dirs.project, pluginLoad: 'off', builtins: () => builtins } })
      assert.deepStrictEqual(ids, ['fixture-present'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('plugins.list says it is not installed, not that it holds settings only', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const builtins = [fixture({ id: 'fixture-gone', load: () => Promise.reject(notInstalled('@notrecode/fixture-gone')) })]
      const listed = yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* kernel.invoke(pluginsList, {})
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'off', builtins: () => builtins }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
        ),
      )
      assert.strictEqual(listed.find(plugin => plugin.id === 'fixture-gone')?.status, 'not-installed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('any other load failure still fails the boot', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const builtins = [fixture({ id: 'fixture-broken', load: () => Promise.reject(new Error('fixture-broken threw while loading')) })]
      const exit = yield* Effect.exit(boot({ home: dirs.home, profile: { project: dirs.project, pluginLoad: 'off', builtins: () => builtins } }))
      assert.isTrue(exit._tag === 'Failure')
      assert.include(String(exit), 'fixture-broken threw while loading')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an optional part of an entry is undefined when its package is missing, and rethrows anything else', () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* Effect.promise(() => importIfInstalled(() => Promise.reject(notInstalled('@notrecode/fixture-gone')))))
      assert.strictEqual(yield* Effect.promise(() => importIfInstalled(() => Promise.resolve('loaded'))), 'loaded')
      const thrown = yield* Effect.flip(Effect.tryPromise(() => importIfInstalled(() => Promise.reject(new Error('fixture threw')))))
      assert.include(String(thrown.cause), 'fixture threw')
    }),
  )
})
