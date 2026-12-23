import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * In-process CLI runs on the real Node platform. Each one boots the core profile of a contributed command (no model
 * provider, no agent loop), measured at 0.4 s on 2026-12-01 at load 20, so 20 s covers one boot under full-suite load
 * and a command that stopped failing early instead of timing out.
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * A home whose configuration holds one `server.tokens` entry, so target resolution succeeds and the failure a command
 * reports is the one the address it was given raises, never "this installation has no server token".
 */
const withServerToken = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.writeFileString(
    path.join(dirs.home, 'config.json'),
    JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
  )

  return dirs
})

/** Nothing listens on port 1 of loopback: the address resolves, the call cannot be delivered. */
const unreachable = 'http://127.0.0.1:1'

describe('server-bound contributed commands take the CLI’s server flags', () => {
  live(
    'compute providers, fleet workers, fleet enroll and tests run fail on an unreachable --remote-url, naming it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* withServerToken
        const commands: ReadonlyArray<ReadonlyArray<string>> = [
          ['compute', 'providers'],
          ['fleet', 'workers'],
          ['fleet', 'enroll'],
          ['tests', 'run', 'a.test.mjs'],
        ]
        for (const command of commands) {
          const result = yield* runCliIn({
            home: dirs.home,
            project: dirs.project,
            args: [...command, '--remote-url', unreachable],
            env: { NOTRECODE_SECRET_ME: 'me-token' },
          })
          assert.isFalse(result.success, `notre ${command.join(' ')} --remote-url: ${result.output}`)
          assert.strictEqual(result.failure?.code, 'server_unreachable', `notre ${command.join(' ')} --remote-url: ${result.output}`)
          assert.include(result.failure?.message ?? '', '127.0.0.1:1', 'the failure names the address it could not reach')
        }
      }),
    20_000,
  )

  live(
    'fleet workers --server names the pairing it could not find, and --url is not a flag any more',
    () =>
      Effect.gen(function* () {
        const dirs = yield* withServerToken
        for (const command of [
          ['fleet', 'workers'],
          ['compute', 'providers'],
        ]) {
          const named = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...command, '--server', 'nope'] })
          assert.isFalse(named.success, named.output)
          assert.include(named.failure?.message ?? '', 'no server is named nope', 'an unknown pairing names the name it looked for, not the plugin switch')
          assert.include(named.failure?.hint ?? '', 'notre servers add', 'and names the command that pairs one')
        }

        // Every fleet command that takes a server target dropped its own `--url` for the generated `--remote-url`, so a
        // person who still types it is refused the way any unknown flag is, and pointed at the help that shows the rest.
        const commands: ReadonlyArray<ReadonlyArray<string>> = [
          ['fleet', 'workers'],
          ['fleet', 'drain', 'wsl-box', '--confirm'],
        ]
        for (const command of commands) {
          const own = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [...command, '--url', unreachable] })
          assert.isFalse(own.success, own.output)
          assert.strictEqual(own.failure?.code, 'unknown_option', `notre ${command.join(' ')} --url refuses it as any unknown flag`)
          assert.include(own.failure?.message ?? '', '--url', 'the refusal names the flag it does not take')
          assert.include(own.failure?.hint ?? '', `${command.slice(0, 2).join(' ')} --help`, 'and points at the help that lists the flags it does take')
        }
      }),
    20_000,
  )
})
