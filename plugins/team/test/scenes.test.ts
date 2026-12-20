import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { teamComments, teamFeed, teamList, teamPick } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Team panel's scenes (`plugins/team/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Team scenes', () => {
  it('declares the entry states, the comments a row opens and a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/team/ui/scenes.ts', scenes }]), [
      'team-comments',
      'team-empty',
      'team-error',
      'team-loading',
      'team-phone',
      'team-populated',
      'team-several',
      'team-several-phone',
    ])
  })

  it.effect(
    'the populated scene decodes as team.list and team.feed: an owned roster with an admin to demote, shared rows and a teammate that did not answer',
    () =>
      Effect.gen(function* () {
        const kernel = kernelFor('team-populated')
        const [team] = yield* kernel.client.invoke(teamList, {})
        assert.isDefined(team)
        assert.isTrue(team.own)
        assert.deepStrictEqual(
          team.signed.roster.members.map(member => member.role),
          ['admin', 'admin', 'member'],
        )
        const feed = yield* kernel.client.invoke(teamFeed, {})
        assert.deepStrictEqual(
          feed.rows.map(row => row.level),
          ['steerable', 'team', 'team'],
        )
        assert.lengthOf(feed.problems, 1)
        assert.deepStrictEqual(kernel.refusedCalls(), [])
      }),
  )

  it.effect('the comments scene answers team.comments with the notes left on the first shared row', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('team-comments')
      const feed = yield* kernel.client.invoke(teamFeed, {})
      const answer = yield* kernel.client.invoke(teamComments, { thread: feed.rows[0]?.thread ?? '' })
      assert.lengthOf(answer.comments, 2)
      assert.isTrue(answer.comments.every(comment => comment.thread === feed.rows[0]?.thread))
    }),
  )

  it.effect('members and note authors wear their pictures, each read as the panel reads it: its own person, or a peer by installation', () =>
    Effect.gen(function* () {
      const populated = kernelFor('team-populated')
      const owned = yield* ProfilePictures.faces(KernelClient.of(populated.client), [
        { id: 'pat', installation: null },
        { id: 'ada', installation: 'did:key:z6MkAda' },
        { id: 'grace', installation: 'did:key:z6MkGrace' },
      ])
      assert.deepStrictEqual(Object.keys(owned).sort(), ['ada@did:key:z6MkAda', 'grace@did:key:z6MkGrace', 'pat@'])
      assert.isTrue(Object.values(owned).every(url => url.startsWith('data:image/png;base64,')))
      const commented = kernelFor('team-comments')
      const authors = yield* ProfilePictures.faces(KernelClient.of(commented.client), [
        { id: 'grace', installation: null },
        { id: 'pat', installation: 'did:key:z6MkPatKey' },
      ])
      assert.deepStrictEqual(Object.keys(authors).sort(), ['grace@', 'pat@did:key:z6MkPatKey'])
      assert.deepStrictEqual([...populated.refusedCalls(), ...commented.refusedCalls()], [])
    }),
  )

  it.effect('the two-team scene decodes: acme and globex, each an organization, globex picked, and a feed row on each', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('team-several')
      const teams = yield* kernel.client.invoke(teamList, {})
      assert.deepStrictEqual(
        teams.map(team => [team.signed.roster.name, team.org, team.picked === true]),
        [
          ['acme', 'team-acme', false],
          ['globex', 'team-globex', true],
        ],
      )
      const feed = yield* kernel.client.invoke(teamFeed, {})
      assert.sameMembers(
        [...new Set(feed.rows.map(row => row.team))],
        teams.map(team => team.signed.roster.team),
      )
      assert.deepStrictEqual(yield* kernel.client.invoke(teamPick, { team: '2' }), { team: teams[1]?.signed.roster.team ?? '', name: 'globex' })
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
