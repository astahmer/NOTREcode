// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import { InvalidInput } from '@notrecode/kernel/errors'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { joinTeamCommand, joinTeamPanel } from '../src/ui-metadata.ts'
import { TeamJoin } from '@notrecode/runtime-contracts/team-join'
import { JoinTeam, JoinTeamMessage, joinTeamComponent, joinTeam } from '../src/ui/join-team.ts'

/**
 * "Join with a code" from the palette (multiplayer M39, D105): one form joins a team from any page. On a solo home it
 * turns sharing on and loads the team plugin before it joins; on a home that already has the team plugin it only joins.
 * Nothing is written before Join.
 */

const owner = 'did:key:z6MkOwner'
const invite = `notre://${owner}/team/t1?at=https://owner.example:7777#code=mt_abc123`

/** A kernel that answers by operation id and keeps the order it was called in. */
const recording = (answers: Record<string, Schema.Json | string>) => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const reply = <I>(operation: string, input: I) =>
    Effect.suspend(() => {
      calls.push({ operation, input })
      const answer = answers[operation]
      if (answer === undefined) return Effect.die(`${operation} is not answered here`)
      // A string is the refusal the server would send for that operation, typed as the client types one.
      return typeof answer === 'string' ? Effect.fail(new InvalidInput({ operationId: operation, by: 'server', message: answer })) : Effect.succeed(answer)
    })
  const client = {
    invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I) =>
      reply(operation.id, input).pipe(Effect.flatMap(answer => Effect.orDie(Schema.decodeUnknownEffect(operation.output)(answer)))),
    invokeById: (operation: string, input: Schema.Json) => reply(operation, input),
  }
  return { client, calls }
}

const solo = { on: false, reason: 'solo', summary: 'Solo: only you use this installation', adds: [], mode: 'solo', profile: null, holds: [] }
const shared = { on: true, reason: 'plugin', summary: 'Shared: the Members plugin is on', adds: [], mode: 'shared', profile: null, holds: [] }
const generation = { generation: 2, added: [], removed: [], changed: [] }
const started = { files: [], generation, status: { ...shared, reason: 'setting' } }
const joined = { roster: { team: 'notre://did:key:z6MkOwner/team/t1', name: 'Alpha', version: 2 }, signature: 'sig' }

describe('the invite link a teammate sends', () => {
  it('reads a code into the address and the code, a bare link into the link, and anything else into a hint', () => {
    assert.deepStrictEqual(TeamJoin.targetOf(`  ${invite} `), { url: 'https://owner.example:7777', code: 'mt_abc123' })
    assert.deepStrictEqual(TeamJoin.targetOf(`notre://${owner}/team/t1?at=https://owner.example:7777`), {
      link: `notre://${owner}/team/t1?at=https://owner.example:7777`,
    })
    assert.include(TeamJoin.targetOf('https://example.com'), {
      hint: 'Paste the whole invite link your teammate sent: it starts with `notre://` and names a team.',
    })
    // A bare code names its team only on the owner's installation, and nothing in it says where that is (M55 review).
    assert.include(TeamJoin.targetOf(' mt_abc123 '), {
      hint: 'That is the invite code alone, and it does not say where the team’s owner answers: paste the whole invite link your teammate sent, from `notre://` to `#code=…`.',
    })
    assert.property(TeamJoin.targetOf(`notre://${owner}/team/t1#code=mt_abc123`), 'hint')
  })
})

describe('Join on a solo home and on a shared one', () => {
  // M61 (D148): one `sharing.start` with `join` turns on sharing, federation and the team plugin, recorded as the join's,
  // so back to solo turns them off again; an older server that does not know `join` gets the switches one by one.
  it.effect('a solo home shares for the join in one call, which turns on federation and the team plugin, then joins and shows the team', () =>
    Effect.gen(function* () {
      const { client, calls } = recording({
        'sharing.status': solo,
        'sharing.start': { ...started, joined: ['federation', 'team'] },
        'team.join': joined,
        'team.pick': {},
      })
      const result = yield* joinTeam(client, { url: 'https://owner.example:7777', code: 'mt_abc123' }, false)
      assert.deepStrictEqual(result, { team: joined.roster.team, name: 'Alpha', started: true, enabled: true })
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['sharing.status', 'sharing.start', 'team.join', 'team.pick'],
      )
      assert.deepStrictEqual(calls[1]?.input, { join: true })
      assert.deepStrictEqual(calls[2]?.input, { url: 'https://owner.example:7777', code: 'mt_abc123' })
      assert.deepStrictEqual(calls[3]?.input, { team: joined.roster.team })
    }),
  )

  it.effect('against a server older than M61, the join still turns federation and then the team plugin on one by one', () =>
    Effect.gen(function* () {
      const { client, calls } = recording({
        'sharing.status': solo,
        'sharing.start': started,
        'plugins.enable': { id: 'team', files: [], generation },
        'team.join': joined,
        'team.pick': {},
      })
      yield* joinTeam(client, { url: 'https://owner.example:7777', code: 'mt_abc123' }, false)
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['sharing.status', 'sharing.start', 'plugins.enable', 'plugins.enable', 'team.join', 'team.pick'],
      )
      // The team plugin requires federation, and plugins.enable refuses it while federation is off.
      assert.deepStrictEqual(calls[2]?.input, { id: 'federation' })
      assert.deepStrictEqual(calls[3]?.input, { id: 'team' })
    }),
  )

  it.effect('a home that shares without the team plugin shares for the join too, so its switches are recorded as the join’s', () =>
    Effect.gen(function* () {
      const { client, calls } = recording({
        'sharing.status': shared,
        'sharing.start': { ...started, joined: ['federation', 'team'] },
        'team.join': joined,
        'team.pick': {},
      })
      const result = yield* joinTeam(client, { url: 'https://owner.example:7777', code: 'mt_abc123' }, false)
      assert.deepStrictEqual(result, { team: joined.roster.team, name: 'Alpha', started: false, enabled: true })
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['sharing.status', 'sharing.start', 'team.join', 'team.pick'],
      )
      assert.deepStrictEqual(calls[1]?.input, { join: true })
    }),
  )

  it.effect('a home that already shares and has the team plugin only joins: no config is written', () =>
    Effect.gen(function* () {
      const { client, calls } = recording({ 'sharing.status': shared, 'team.join': joined, 'team.pick': {} })
      const result = yield* joinTeam(client, { link: `notre://${owner}/team/t1?at=https://owner.example:7777` }, true)
      assert.deepStrictEqual(result, { team: joined.roster.team, name: 'Alpha', started: false, enabled: false })
      assert.deepStrictEqual(
        calls.map(call => call.operation),
        ['sharing.status', 'team.join', 'team.pick'],
      )
    }),
  )

  it.effect('a refused join stops there, and a refused pick still counts as joined', () =>
    Effect.gen(function* () {
      const refused = recording({ 'sharing.status': shared, 'team.join': 'the code was already used' })
      const exit = yield* Effect.exit(joinTeam(refused.client, { url: 'https://owner.example:7777', code: 'mt_abc123' }, true))
      assert.isTrue(exit._tag === 'Failure')
      assert.deepStrictEqual(
        refused.calls.map(call => call.operation),
        ['sharing.status', 'team.join'],
      )

      const unpicked = recording({ 'sharing.status': shared, 'team.join': joined, 'team.pick': 'no such team' })
      assert.strictEqual((yield* joinTeam(unpicked.client, { url: 'https://owner.example:7777', code: 'mt_abc123' }, true)).name, 'Alpha')
    }),
  )
})

describe('the Join a team form', () => {
  it('is a panel the palette opens as "Join with a code"', () => {
    assert.deepStrictEqual(joinTeamCommand.run, { _tag: 'OpenPanel', kind: joinTeamPanel.id })
    assert.strictEqual(joinTeamCommand.palette[0]?.label, 'Join with a code')
    assert.strictEqual(joinTeamCommand.authority, 'human')
  })

  it.effect('Join runs one command with what the link carries, then offers the Team panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(joinTeamComponent, {})
      s.type(HtmlLocator.label('Invite link'), invite)
        .click(Locator.attr('data-join-team', 'join'))
        .expectExact(JoinTeam.make({ url: 'https://owner.example:7777', code: 'mt_abc123', link: '' }))
        .expect(Locator.attr('data-join-team', 'join'))
        .toHaveText('Joining…')
        .resolve(JoinTeam, JoinTeamMessage.Joined({ team: joined.roster.team, name: 'Alpha', started: true, enabled: true }))
        .expect(Locator.attr('role', 'status'))
        .toHaveText('Joined Alpha. Sharing is on. Federation and the Team plugin are on.')
        .click(Locator.attr('data-join-team', 'open'))
        .emitted(IslandEvents.OpenPanel({ kind: 'team', params: {} }))
    }),
  )

  it.effect('a line that is not an invite link says what to paste and calls nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(joinTeamComponent, {})
      s.type(HtmlLocator.label('Invite link'), 'https://owner.example:7777')
        .click(Locator.attr('data-join-team', 'join'))
        .expectExact()
        .expect(Locator.attr('role', 'alert'))
        .toHaveText(/starts with/)
    }),
  )

  it.effect('a bare invite code says to paste the whole link, since it does not say where the owner answers, and calls nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(joinTeamComponent, {})
      s.type(HtmlLocator.label('Invite link'), 'mt_abc123')
        .click(Locator.attr('data-join-team', 'join'))
        .expectExact()
        .expect(Locator.attr('role', 'alert'))
        .toHaveText(/invite code alone.*paste the whole invite link/)
    }),
  )

  it.effect('a refused join keeps the link and says why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(joinTeamComponent, {})
      s.type(HtmlLocator.label('Invite link'), invite)
        .click(Locator.attr('data-join-team', 'join'))
        .resolve(JoinTeam, JoinTeamMessage.Failed({ message: 'the code was already used' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('the code was already used')
        .expect(Locator.attr('data-join-team', 'join'))
        .toHaveText('Join')
    }),
  )
})
