import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { ensureCodexHookTrust } from '../src/codex-hook-trust.ts'

const gateway = { name: 'notrecode', command: 'notre', args: [], env: {}, shellHook: 'notre agent-runtimes shell-hook' }

const launchWith = (ownsHome: boolean, trust?: 'allHomes' | 'notrecodeHomes') =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* ensureCodexHookTrust({
      spawner,
      binary: 'notrecode-missing-codex-binary',
      extraArgs: [],
      gateway: trust === undefined ? gateway : { ...gateway, shellHookTrust: trust },
      cwd: '.',
      environment: {},
      extendEnv: true,
      ownsHome,
    }).pipe(Effect.result)
  })

// A launch that would write trust starts Codex, which this missing binary refuses: Failure means it tried.
describe('codex hook trust', () => {
  it.effect('by default a launch trusts the hook in every Codex home, an adopted one included', () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* launchWith(false))._tag, 'Failure')
      assert.strictEqual((yield* launchWith(true))._tag, 'Failure')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('set to notrecode homes, a launch into a home notrecode did not make starts no Codex and writes no trust', () =>
    Effect.gen(function* () {
      const notOwned = yield* launchWith(false, 'notrecodeHomes')
      assert.deepStrictEqual(notOwned._tag === 'Success' ? notOwned.success : notOwned.failure, { trusted: 0 })
      assert.strictEqual((yield* launchWith(true, 'notrecodeHomes'))._tag, 'Failure')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
