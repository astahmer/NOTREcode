import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * A one-shot `notre threads list --remote` reaches the `notre serve` this home is running, whatever address it bound: a
 * `notre serve --port 0` records the real port in `<home>/servers/served.json`, and the configured `server.host:server.port`
 * is then a guess that reaches whatever else listens there (on a shared fleet host, another installation's server).
 * When nothing answers, the failure says which address it tried and where that address came from, so the reader knows
 * to start a server or to pass the address one printed instead of editing config.
 */

const tokenValue = 'recorded-address-token'
const env = { NOTRECODE_SECRET_ME: tokenValue }

/**
 * One installation's `config.json`: a token to send, and a port nothing listens on. `1` is never a live dev server, so a
 * command that falls back to the configured address fails instead of reaching an unrelated process.
 */
const writeConfig = (dirs: Scratch): Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      `${JSON.stringify(
        {
          server: { port: 1, tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] },
        },
        null,
        2,
      )}\n`,
    )
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 120_000)

describe('a remote read follows the address this home recorded', () => {
  live('a `--remote` call reaches the port-0 server its home recorded, and a stopped one names where the address came from', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* writeConfig(dirs)
      const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
      const address = yield* server.nextLine
      assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/u, `notre serve printed its address: ${address}`)

      // The configured port answers nothing, so this read only succeeds by reaching the recorded address.
      const reached = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--remote', '--json'], env })
      assert.isTrue(reached.success, `${reached.failure?.message ?? ''}\n${reached.failure?.hint ?? ''}\n${reached.output}`)

      yield* server.stop

      const stopped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--remote', '--json'], env })
      assert.isFalse(stopped.success, 'a stopped server cannot answer')
      const message = stopped.failure?.message ?? ''
      const hint = stopped.failure?.hint ?? ''
      assert.include(message, '127.0.0.1:1', 'the failure names the address it tried')
      assert.include(message, 'server.host:server.port', 'and says that address came from config')
      assert.include(hint, '--remote-url <address>', 'the hint names the flag that takes the printed address')
      assert.include(hint, 'notre serve --port 0', 'and the command that prints one')
    }),
  )
})
