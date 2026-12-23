import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { LastQueryRoute, lastQueryRouteFile } from '@notrecode/runtime-contracts/cli-settings'
import { ConfigProvider, Effect, FileSystem, Path, Schema } from 'effect'
import { buildKey } from '../src/shared-server/build-id.ts'
import { envKey } from '../src/shared-server/environment.ts'
import { queryRoute, recordQueryRoute } from '../src/shared-server/query-target.ts'
import { slotPaths } from '../src/shared-server/slot.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/** The variables `queryRoute` reads, for one scratch home: the home itself and the project the query names. */
const environment = (options: { readonly home: string; readonly project: string }) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.project } }))

/** A daemon of this build, home and secret set that published its slot, as `notre server start` leaves it: no process behind it. */
const publishSlot = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const key = new Uint8Array(32).fill(3)
    yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true })
    yield* fs.writeFile(path.join(home, 'servers', 'key'), key)
    const env = { ...(yield* host.env), NOTRECODE_HOME: home, HOME: home }
    const paths = yield* slotPaths({ home, build: yield* buildKey, envKey: yield* envKey({ key, env }) })
    yield* fs.makeDirectory(paths.directory, { recursive: true })
    yield* fs.writeFileString(paths.token, 'scratch-token\n')
    yield* fs.writeFileString(
      paths.serverFile,
      JSON.stringify({ schema: 2, pid: 1, url: 'http://127.0.0.1:1/', build: 'b', builtAt: null, envKey: 'e', startedAt: 0 }),
    )
  })

describe('where a one-shot query runs', () => {
  it.effect('with nothing configured, a query reads through the daemon this build, home and secret set published', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* publishSlot(dirs.home)
      const route = yield* queryRoute.pipe(Effect.provide(environment(dirs)))
      assert.strictEqual(route._tag, 'Daemon', 'cli.queriesViaDaemon is on by default (owner, 2026-12-06)')
      if (route._tag === 'Daemon') assert.strictEqual(route.token, 'scratch-token')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('says why it runs in-process: the setting turned off, or no daemon running', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      assert.deepStrictEqual(yield* queryRoute.pipe(Effect.provide(environment(dirs))), { _tag: 'InProcess', reason: 'no-daemon' })
      yield* publishSlot(dirs.home)
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ cli: { queriesViaDaemon: false } }))
      assert.deepStrictEqual(yield* queryRoute.pipe(Effect.provide(environment(dirs))), { _tag: 'InProcess', reason: 'setting-off' })
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ cli: { sharedServer: 'off' } }))
      assert.deepStrictEqual(yield* queryRoute.pipe(Effect.provide(environment(dirs))), { _tag: 'InProcess', reason: 'shared-server-off' })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('records the last route under the home, where `notre doctor` reads it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* recordQueryRoute({ operation: 'threads.list', route: 'fallback', at: 1_000 }).pipe(Effect.provide(environment(dirs)))
      const recorded = Schema.decodeUnknownSync(Schema.fromJsonString(LastQueryRoute))(yield* fs.readFileString(path.join(dirs.home, ...lastQueryRouteFile)))
      assert.deepStrictEqual(recorded, { operation: 'threads.list', route: 'fallback', at: 1_000 })
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
