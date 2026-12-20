import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { ensureCodexHookTrust } from '../src/codex-hook-trust.ts'

const gateway = { name: 'notrecode', command: 'notre', args: [], env: {}, shellHook: 'notre agent-runtimes shell-hook' }

const launchWith = (ownsHome: boolean) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* ensureCodexHookTrust({
      spawner,
      binary: 'notrecode-missing-codex-binary',
      extraArgs: [],
      gateway,
      cwd: '.',
      environment: {},
      extendEnv: true,
      ownsHome,
    }).pipe(Effect.result)
  })

describe('codex hook trust', () => {
  it.effect('a launch into a home notrecode did not make starts no Codex and writes no trust', () =>
    Effect.gen(function* () {
      const notOwned = yield* launchWith(false)
      assert.deepStrictEqual(notOwned._tag === 'Success' ? notOwned.success : notOwned.failure, { trusted: 0 })
      const owned = yield* launchWith(true)
      assert.strictEqual(owned._tag, 'Failure')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
