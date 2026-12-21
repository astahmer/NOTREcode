import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { backupOperations } from '@notrecode/backup/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local, type ProfileOptions, runtimeInfo, type Runtime, distributionBuiltins } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** A fresh installation home. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-backup-' })

  return { home: path.join(root, 'home') }
})

/** One process lifetime on `home`, with the built-in set the release boots. */
const session = <A, E>(options: {
  readonly home: string
  readonly builtins?: ReadonlyArray<(typeof builtinPlugins)[number]>
  readonly onlyBuiltins?: ReadonlyArray<string>
  readonly use: Effect.Effect<A, E, Kernel | Runtime>
}) => {
  const base: ProfileOptions = { project: null, pluginLoad: 'off' }
  const listed = options.builtins
  const withBuiltins = listed === undefined ? base : { ...base, builtins: () => listed }
  const profile = options.onlyBuiltins === undefined ? withBuiltins : { ...withBuiltins, onlyBuiltins: options.onlyBuiltins }
  return options.use.pipe(
    Effect.provide(
      local(profile).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))),
      ),
    ),
  )
}

const backupIds = backupOperations.map(operation => operation.id)

const served = (id: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return Option.isSome(yield* Effect.option(kernel.operation(id)))
  })

describe('the backup plugin owns installation backup', () => {
  it.live('the package defines the four installation backup operations, and a boot serves them from it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      assert.deepStrictEqual(backupIds, ['installation.backup', 'installation.restorePreview', 'installation.restore', 'installation.recentBackup'])
      yield* session({
        home: dirs.home,
        onlyBuiltins: ['backup'],
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepStrictEqual((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, ['backup'])
          for (const id of backupIds) assert.isTrue(yield* served(id), `${id} is served`)
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('with the backup plugin off the installation still boots and serves no backup operation', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const withoutBackup = builtinPlugins.filter(entry => entry.id !== 'backup')
      yield* session({
        home: dirs.home,
        builtins: withoutBackup,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.notInclude(info.plugins.builtin, 'backup')
          assert.isTrue(yield* served('threads.list'), 'the rest of the installation boots')
          for (const id of backupIds) assert.isFalse(yield* served(id), `${id} is not served with the plugin off`)
        }),
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
