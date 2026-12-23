import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { freshDatabase, type FreshDatabaseRequest } from '@notrecode/storage/fresh-database'
import { Array, ConfigProvider, Effect, Exit, FileSystem, Layer, Option } from 'effect'
import { local } from '../src/index.ts'

/** What a boot asks for when it reaches its database. The boot stops there: only the plugin set is wanted. */
const requestOf = Effect.fn('request of')(function* (options: Parameters<typeof local>[0]) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-database-copies-' })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  const asked: globalThis.Array<FreshDatabaseRequest> = []
  const { open } = freshDatabase
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      freshDatabase.open = request => {
        asked.push(request)

        return Layer.unwrap(Effect.die(new Error('the plugin set is known')))
      }
    }),
    () => Effect.sync(() => (freshDatabase.open = open)),
  )
  const boot = yield* Effect.exit(Layer.build(local({ project: null, pluginLoad: 'off', ...options }).pipe(Layer.provide(environment))))
  assert.isTrue(Exit.isFailure(boot))
  assert.lengthOf(asked, 1)

  return Option.getOrThrow(Array.head(asked))
}, Effect.scoped)

/** The plugins of a set the runtime does not name as its own. */
const undistributed = ({ plugins, distributed }: FreshDatabaseRequest) => plugins.filter(id => distributed?.includes(id) !== true).toSorted()

/**
 * The test setup shares a migrated copy that holds the migrations of the plugins it knows (`testPlugins`,
 * `tooling/composition/test/database-copy-plugins.test.ts`): those named here, and those of a `plugins/<id>` folder.
 */
describe('the plugin set a boot opens its database with', () => {
  it.live('names every plugin the runtime brought, and leaves out a plugin of the test', () =>
    Effect.gen(function* () {
      const ours = yield* requestOf({})
      assert.isAbove(ours.plugins.length, 50, 'the default set')
      assert.deepStrictEqual(undistributed(ours), [])
      const probed = yield* requestOf({ plugins: [definePlugin({ id: 'probe', version: '1.0.0', setup: Effect.succeed([]) })] })
      assert.deepStrictEqual(undistributed(probed), ['probe'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
