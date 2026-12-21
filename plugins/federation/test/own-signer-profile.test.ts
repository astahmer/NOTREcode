import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
// The participants plugin, by path: federation reads its operations by id and takes no package dependency on it.
import { participantsResolve, participantsSet } from '../../participants/src/contracts.ts'
import { identitiesEnsure } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as } from './harness.ts'

/**
 * Multiplayer M54 (VISION §6 item 21, since M49): a person writing in a thread another installation hosts acts there as
 * the key this installation keeps for them (`participant:<id>`), so the host's copy of their message, their caret and
 * their typing come back under that key's did. Read on their own installation, that did is the person themselves, and
 * reads as their profile, not as an unknown device (`device ·<tail>`).
 */
describe("federation: a person's own peer key reads as that person on their installation (multiplayer M54)", () => {
  it.live(
    "bob's signing did reads as Bob on B, while a did B does not keep for a person stays as it was",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({ name: 'b', turns: [] })
        const a = yield* startAgentInstallation({ name: 'a', turns: [] })
        const bob = { id: 'bob', kind: 'human' as const, installation: null }
        const carol = { id: 'carol', kind: 'human' as const, installation: null }
        yield* b.kernel.invoke(participantsSet, { name: 'Bob Martin', color: 'green' }).pipe(as(bob))
        const signer = yield* b.kernel.invoke(identitiesEnsure, { name: 'bob' })
        const stranger = yield* a.participant('alice')

        const resolved = yield* b.kernel.invoke(participantsResolve, { ids: [signer.did, stranger.id, 'bob'] }).pipe(as(carol))
        const [mine, theirs, plain] = resolved.profiles
        assert.strictEqual(mine?.participant, signer.did, 'answered under the id asked for, in order')
        assert.strictEqual(mine?.name, 'Bob Martin', "bob's own key reads as his name, for anyone on B")
        assert.strictEqual(mine?.kind, 'human')
        assert.strictEqual(mine?.color, 'green')
        assert.strictEqual(plain?.name, 'Bob Martin')
        assert.strictEqual(theirs?.participant, stranger.id)
        assert.notStrictEqual(theirs?.name, 'Bob Martin', 'a did of another installation is not a person here')
        assert.strictEqual(theirs?.kind, 'device', 'it reads as before')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )
})
