import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ParsedCommand } from '@notrecode/host'
import { Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

describe('ParsedCommand', () => {
  it.live('starts a program in one fixed language, over the caller’s own, and keeps the rest of the environment', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const text = yield* spawner.string(
        ParsedCommand.make('sh', ['-c', 'printf "%s|%s|%s" "$LC_ALL" "$ASKED" "${PATH:+path}"'], { env: { LC_ALL: 'fr_FR.UTF-8', ASKED: 'yes' } }),
      )
      assert.strictEqual(text, 'C.UTF-8|yes|path')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('finds a system program when the PATH holds none of the system folders, and searches the caller’s folders first', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const text = yield* spawner.string(ParsedCommand.make('sh', ['-c', 'printf "%s" "$PATH"'], { env: { PATH: '/nowhere:/usr/bin' } }))
      assert.strictEqual(text, '/nowhere:/usr/bin:/bin:/usr/sbin:/sbin')
      const alone = yield* spawner.string(ParsedCommand.make('sh', ['-c', 'printf found'], { env: { PATH: '/nowhere' } }))
      assert.strictEqual(alone, 'found')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
