import { assert, describe, it } from '@effect/vitest'
import { orgsList, threadsAccess } from '@notrecode/members/contracts'
import { participantsResolve } from '@notrecode/participants/contracts'
import { Effect } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { invitesList, invitesPending } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** Share's scenes (`plugins/invites/ui/scenes.ts`) answer its three reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Share scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/invites/ui/scenes.ts', scenes }]), [
      'invites-empty',
      'invites-error',
      'invites-link-guests',
      'invites-link-guests-phone',
      'invites-loading',
      'invites-phone',
      'invites-populated',
      'invites-team',
      'invites-waiting',
      'invites-waiting-phone',
    ])
  })

  it.effect('the link-guests scene decodes as invites.list: one link for anyone that two browsers joined (D86)', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('invites-link-guests')
      const page = yield* kernel.client.invoke(invitesList, { thread: 't1' })
      assert.deepStrictEqual(
        page.invites.map(invite => [invite.id, invite.target, invite.joined.map(guest => guest.participant)]),
        [['inv_link', 'anyone', ['guest:inv_link:1', 'guest:inv_link:2']]],
      )
    }),
  )

  it.effect('the populated scene decodes as threads.access, invites.list and participants.resolve', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('invites-populated')
      const access = yield* kernel.client.invoke(threadsAccess, { thread: 't1' })
      assert.include(access.rights, 'manage')
      const page = yield* kernel.client.invoke(invitesList, { thread: 't1' })
      assert.deepStrictEqual(
        page.invites.map(invite => [invite.id, invite.status]),
        [
          ['inv_lee', 'joined'],
          ['inv_link', 'pending'],
        ],
      )
      const names = yield* kernel.client.invoke(participantsResolve, { ids: ['local', 'bea'] })
      assert.deepStrictEqual(
        names.profiles.map(profile => profile.name),
        ['Sam', 'Bea'],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the waiting scene decodes as invites.pending and a joined guest with its device', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('invites-waiting')
      const pending = yield* kernel.client.invoke(invitesPending, { thread: 't1' })
      assert.deepStrictEqual(
        pending.pending.map(each => [each.name, each.matchCode]),
        [['Ana', 'amber-otter']],
      )
      const page = yield* kernel.client.invoke(invitesList, { thread: 't1' })
      assert.strictEqual(page.invites[0]?.joined[0]?.device, 'Safari on iPhone')
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the team scene decodes as orgs.list, with each team’s member count', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('invites-team')
      const access = yield* kernel.client.invoke(threadsAccess, { thread: 't1' })
      assert.deepStrictEqual(
        access.grants.map(grant => grant.participant),
        ['org:backend'],
      )
      const teams = yield* kernel.client.invoke(orgsList, {})
      assert.deepStrictEqual(
        teams.orgs.map(org => [org.id, org.members]),
        [
          ['acme', 9],
          ['backend', 4],
        ],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
