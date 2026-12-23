import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { platform, runNotre, servedBundle, startServe } from '@notrecode/web-testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

const Registration = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/**
 * Listing processes starts a detached supervisor for the home, and it outlives the server on purpose: a scratch home must
 * stop it when it closes. The supervisor runs the built bundle and the fixture asks from source, so this also covers one
 * another build started.
 */
describe('a served scratch home', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'leaves no supervisor and no home behind when it closes',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* Host
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const left = yield* Effect.scoped(
            Effect.gen(function* () {
              const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-supervisor-' })
              const home = path.join(scratch, 'home')
              const cwd = path.join(scratch, 'outside')
              for (const directory of [home, cwd]) yield* fs.makeDirectory(directory)
              const { url } = yield* startServe({ bundle, home, cwd, env: {} })
              assert.include(url, 'http://')
              const listed = yield* runNotre({ bundle, home, cwd, args: ['processes', 'list', '--json'] })
              assert.strictEqual(listed.code, 0, listed.stderr)
              const { pid } = yield* Schema.decodeUnknownEffect(Registration)(yield* fs.readFileString(path.join(home, 'processes', 'supervisor.json')))
              assert.isTrue(yield* host.isAlive(pid), 'a supervisor runs, or the test proves nothing')

              return { pid, scratch }
            }),
          )
          assert.isFalse(yield* host.isAlive(left.pid), 'the supervisor is gone')
          assert.isFalse(yield* fs.exists(left.scratch), 'the home is gone')
        }),
      // The first served test of a run builds the bundle.
      180_000,
    )
  })
})
