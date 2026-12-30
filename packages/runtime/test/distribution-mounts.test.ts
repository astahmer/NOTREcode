import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { distributionMounts, distributionPeerClient } from '../src/distribution-entries.ts'

/** Every HTTP route the shipped plugins declare. Written out, so a route the index loses on its way to the server is red. */
const routes = [
  'agent-browser /browser-devtools/',
  'agent-runtimes /agent-runtimes/shell-hook',
  'artifacts /artifacts/',
  'chat-bridge /chat-bridge/events/',
  'chat-bridge /chat-bridge/relay',
  'mcp /mcp',
  'share-links /share/',
  'triggers /hooks/',
]

describe('the routes of the shipped plugins', () => {
  // reason: imports the built-in entry of every shipped plugin and the module of every route once
  it.effect(
    'a source run finds each in the plugin index, with a module that serves it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const mounts = yield* distributionMounts({ home: yield* fs.makeTempDirectoryScoped() })
        assert.deepStrictEqual(mounts.map(mount => `${mount.plugin} ${mount.prefix}`).sort(), routes)
        const modules = yield* Effect.forEach(mounts, mount => Effect.promise(mount.load), { concurrency: 'unbounded' })
        assert.deepStrictEqual(
          modules.map(module => typeof module.httpMount),
          routes.map(() => 'function'),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})

describe('the client that reaches peers behind a relay', () => {
  // reason: imports the built-in entry of every shipped plugin once
  it.effect(
    'a source run finds it in the plugin index, also in a home that turned the relay off',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped()
        yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { relay: { enabled: false } } } }))
        const found = Option.getOrThrow(yield* distributionPeerClient({ home }))
        assert.strictEqual(found.plugin, 'relay')
        assert.strictEqual(typeof (yield* Effect.promise(found.load)).peerClient, 'function')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
