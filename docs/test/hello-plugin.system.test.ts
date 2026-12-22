import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runConformance } from '@notrecode/conformance'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { packsPreview, pluginsConfigure, pluginsInstall } from '@notrecode/plugin-manager/contracts'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import hello from '../guide/hello-plugin/src/plugin.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A home inside this package, as an installation would be: the installed copy imports `effect` and `@notrecode/*` from
 * the nearest node_modules, which is the docs package's.
 */
const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(import.meta.dirname, '..', '.runtime', WallClock.randomId())
  yield* fs.makeDirectory(root, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
  // The guide's plugin is installed untrusted, with the empty grant its manifest asks for, and this test claims that it
  // still loads and serves: a host that cannot take the network away (the GitHub runner forbids unprivileged user
  // namespaces) would refuse the child instead, so the installation runs such plugins with the network anyway.
  yield* fs.writeFileString(path.join(root, 'config.json'), JSON.stringify({ plugins: { isolationNetwork: { allowUnenforced: true } } }))

  return root
})

// A runtime boot plus an isolated `node --permission` child for the install and another for the new settings: seconds.
const boots = 45_000

describe('the guide’s hello plugin, installed', () => {
  it.live(
    'installs from its directory, runs isolated, takes its configuration and shows up as a tool with its render spec',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const source = path.join(yield* path.fromFileUrl(new URL('../guide/hello-plugin/', import.meta.url)))
        const home = yield* scratchHome
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const installed = yield* kernel.invoke(pluginsInstall, { source })
          assert.strictEqual(installed.lock.version, '1.0.0')
          assert.deepStrictEqual(yield* kernel.invokeEncoded('hello.greet', { name: 'Ada' }), { text: 'Hello Ada' })
          yield* kernel.invoke(pluginsConfigure, { id: 'hello', config: { greeting: 'Hi' } })
          assert.deepStrictEqual(yield* kernel.invokeEncoded('hello.greet', { name: 'Ada' }), { text: 'Hi Ada' })
          const listed = JSON.stringify(yield* kernel.invokeEncoded('tools.list', { operations: ['hello.greet', 'hello.forget'] }))
          assert.include(listed, '"render":{"_tag":"Text","lines":["{text}"]}')
          assert.include(listed, '"destructive":true')
          const preview = yield* kernel.invoke(packsPreview, {
            pack: {
              format: 'notrecode.pack',
              schema: 2,
              name: 'hello-pack',
              description: 'Hello, preconfigured.',
              plugins: [{ id: 'hello', source, config: { greeting: 'Yo' } }],
            },
          })
          assert.include(JSON.stringify(preview), 'hello')
        }).pipe(
          Effect.provide(
            local({ project: null, pluginLoad: 'once', builtins: distribution => [...distribution, pluginManagerBuiltin] }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'passes isolated-grants: an untrusted child with the empty grant its manifest asks for serves every operation',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const directory = yield* path.fromFileUrl(new URL('../guide/hello-plugin/', import.meta.url))
        const report = yield* runConformance(hello, {
          isolation: {
            directory,
            entry: 'src/plugin.ts',
            grant: { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] },
            smoke: [{ operation: 'hello.greet', input: { name: 'Ada' } }],
            // Still an untrusted child with that grant; a host whose network sandbox cannot run keeps the network rather
            // than refusing it, so the check proves the bridge and the grant instead of this machine's sandbox.
            options: { network: { allowUnenforced: true } },
          },
        })
        const isolated = report.checks.find(result => result.check === 'isolated-grants')
        assert.strictEqual(isolated?.status, 'pass', JSON.stringify(isolated?.findings))
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
