import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * What a `--remote-url` read costs before it reaches the server (TRACKER S4): the address and the token are the only
 * local facts a thin client needs, so it must not boot this installation's runtime to find them. `verification/bench/tti/README.md`
 * measures what that boot costs (a remote `threads list` resolved and set up every core built-in — `plugin resolution`
 * 82 ms against a narrowed read's 19 ms, 48 plugins against 5 — and then sent one `POST /invoke/threads.list`).
 *
 * The assertion is the one `boot-trace.system.test.ts` uses for `--help`: the opt-in phase table names no plugin, so no
 * generation was built. It reads the table in this process, where the boot it measures happens, so the test costs one
 * serve and two reads instead of two more processes.
 */

const tokenVariable = 'NOTRECODE_SECRET_BOOT'
const tokenAlias = 'BOOT'
const env = { [tokenVariable]: 'boot-token' }

/** One installation's `config.json`: the token to send, and what its server exposes. */
const writeConfig = (dirs: Scratch): Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      `${JSON.stringify({ server: { tokens: [{ token: `secret:${tokenAlias}`, participant: { id: 'client', kind: 'human' } }], expose: ['@default'] } }, null, 2)}\n`,
    )
  })

/** The phase table's rows as they stand now: each boot appends its own, and a remote read must append none of these. */
const rows = (): ReadonlyArray<string> => BootTrace.report().split('\n').slice(1)

/** The phases only a generated-and-set-up runtime records, one row per plugin it built. */
const bootPhases = ['plugin resolution', 'plugin setup', 'DB open/migrate', 'registry build']

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 120_000)

describe('a --remote-url read boots no local runtime', () => {
  live('its boot table names no plugin and opens no database', () =>
    Effect.gen(function* () {
      BootTrace.enable()
      const served = yield* scratch
      yield* writeConfig(served)
      const server = yield* startCli({ home: served.home, project: served.project, args: ['serve', '--port', '0'], env })
      const url = yield* server.nextLine

      // This installation, warm as a person's is: one local read has written its command manifest, so the remote read
      // below takes its flags from the cache instead of booting to build one.
      const client = yield* scratch
      yield* writeConfig(client)
      const control = rows()
      const warm = yield* runCliIn({ home: client.home, project: client.project, args: ['threads', 'list'] })
      assert.isTrue(warm.success, warm.output)
      assert.isTrue(
        rows()
          .slice(control.length)
          .some(row => bootPhases.some(phase => row.includes(phase))),
        'a local read boots plugins and opens the database, so the table measures what this test claims',
      )

      const before = rows()
      const remote = yield* runCliIn({ home: client.home, project: client.project, args: ['threads', 'list', '--remote-url', url], env })
      assert.isTrue(remote.success, remote.output)
      assert.deepStrictEqual(
        rows()
          .slice(before.length)
          .filter(row => bootPhases.some(phase => row.includes(phase))),
        [],
        'a remote read boots no plugin and opens no database: its address and token come from config.json and the secret store',
      )
      yield* server.stop
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )

  live('a token kept in <home>/secrets is read the same way, still booting nothing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      BootTrace.enable()
      const served = yield* scratch
      yield* writeConfig(served)
      const server = yield* startCli({ home: served.home, project: served.project, args: ['serve', '--port', '0'], env })
      const url = yield* server.nextLine

      const client = yield* scratch
      yield* writeConfig(client)
      yield* fs.makeDirectory(path.join(client.home, 'secrets'), { recursive: true })
      yield* fs.writeFileString(path.join(client.home, 'secrets', tokenAlias), 'boot-token\n')
      const warm = yield* runCliIn({ home: client.home, project: client.project, args: ['threads', 'list'] })
      assert.isTrue(warm.success, warm.output)

      const before = rows()
      const remote = yield* runCliIn({ home: client.home, project: client.project, args: ['threads', 'list', '--remote-url', url] })
      assert.isTrue(remote.success, remote.output)
      assert.deepStrictEqual(
        rows()
          .slice(before.length)
          .filter(row => bootPhases.some(phase => row.includes(phase))),
        [],
        'the token came from <home>/secrets/BOOT, not from a booted secret store',
      )
      yield* server.stop
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})
