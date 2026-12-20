import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { FederatedRequest, peersAsk } from '@notrecode/federation/contracts'
import { startInstallation } from '@notrecode/federation/node'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Duration, Effect, Exit, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { teamCreate, teamDemote, teamInvite, teamJoin, teamList, teamPeerRoster, teamPromote, teamRemove } from '../src/contracts.ts'
import { makeMembersPlugin } from '@notrecode/members'
import { teamPlugin } from '../src/plugin.ts'
import { memberPerson } from '../src/ui/team.ts'

/** Runs an operation as one participant: the shape `withInvocation` takes, so a Participant is never passed as an Invocation. */
const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: `test-${participant.id.slice(-6)}` })

/** Runs one process and fails the test when it exits non-zero, so setup failures name the command. */
const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: 'ignore' }))
        // Drain stdout before waiting on the exit code: a full pipe would block the child.
        const stdout = yield* Stream.decodeText(handle.stdout).pipe(Stream.mkString)
        const exitCode = yield* handle.exitCode

        return { stdout, exitCode: Number(exitCode) }
      }),
    )
    assert.strictEqual(result.exitCode, 0, `${command} ${args.join(' ')}: ${result.stdout}`)
  })

/**
 * Three independent installations (own sqlite file, own Ed25519 key, own loopback port) and one git repository whose
 * `origin` remote is the shared repo identity. Every roster call in these tests is a real signed federation call.
 */
const installations = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix })
    const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
    const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
    const c = yield* startInstallation({ databasePath: path.join(directory, 'c.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
    const project = path.join(directory, 'app')
    yield* fs.makeDirectory(project, { recursive: true })
    yield* run(project, 'git', ['init'])
    yield* run(project, 'git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'])
    const owner = yield* a.participant('root')
    const bob = yield* b.participant('bob')
    const eve = yield* c.participant('eve')

    return { a, b, c, project, owner, bob, eve }
  })

describe('team roster over federation', () => {
  // Two installations bind loopback ports and sign every request with Ed25519 keys: above the 2 s default under load.
  it.live(
    'a teammate joins with an invite code, both copies verify, and a non-member is refused',
    () =>
      Effect.gen(function* () {
        const { a, b, c, project, owner, bob, eve } = yield* installations('notrecode-team-join-')

        const created = yield* a.kernel.invoke(teamCreate, { project, name: 'Acme app' }).pipe(as(owner))
        assert.strictEqual(created.roster.repoKey, 'github.com/acme/app')
        assert.strictEqual(created.roster.version, 1)
        assert.isTrue(created.roster.team.startsWith(`notre://${a.did.slice('did:key:'.length)}/team/`), created.roster.team)
        assert.deepStrictEqual(
          created.roster.members.map(member => [member.installation, member.role]),
          [[a.did, 'admin']],
        )

        const invite = yield* a.kernel.invoke(teamInvite, { team: created.roster.team }).pipe(as(owner))
        const joined = yield* b.kernel.invoke(teamJoin, { url: a.url, code: invite.code, name: 'bob' }).pipe(as(bob))
        assert.strictEqual(joined.roster.version, 2)
        assert.deepStrictEqual(joined.roster.members.map(member => member.installation).sort(), [a.did, b.did].sort())
        // The owner's member name defaults to the participant it called as; the joiner names itself on the way in.
        assert.deepStrictEqual(joined.roster.members.map(member => member.name).sort(), [owner.id, 'bob'].sort())

        const mine = yield* a.kernel.invoke(teamList, {}).pipe(as(owner))
        const theirs = yield* b.kernel.invoke(teamList, {}).pipe(as(bob))
        assert.lengthOf(mine, 1)
        assert.isTrue(mine[0]?.verified)
        assert.isTrue(mine[0]?.own)
        assert.lengthOf(mine[0]?.signed.roster.members ?? [], 2)
        assert.isTrue(theirs[0]?.verified, 'the member verifies the owner signature itself')
        assert.isFalse(theirs[0]?.own)

        // Single use: the same code joins nothing a second time.
        const reused = yield* Effect.exit(b.kernel.invoke(teamJoin, { url: a.url, code: invite.code }).pipe(as(bob)))
        assert.isTrue(Exit.isFailure(reused))
        assert.include(JSON.stringify(reused), 'forbidden')

        // A third installation is not in the roster, so the roster is not for it.
        const outsider = yield* Effect.exit(c.kernel.invoke(peersAsk, { url: a.url, operation: teamPeerRoster.id, input: { team: created.roster.team } }))
        assert.isTrue(Exit.isFailure(outsider))
        assert.include(JSON.stringify(outsider), 'forbidden')

        // A peer cannot edit the roster: team.invite is not on the peer allowlist, and the impl refuses a federated call anyway.
        const notAllowlisted = yield* Effect.exit(b.kernel.invoke(peersAsk, { url: a.url, operation: teamInvite.id, input: { team: created.roster.team } }))
        assert.isTrue(Exit.isFailure(notAllowlisted))
        const guarded = yield* Effect.exit(
          a.kernel
            .invoke(teamInvite, { team: created.roster.team })
            .pipe(as(eve), Effect.provideService(FederatedRequest, { capability: undefined, installation: c.did })),
        )
        assert.isTrue(Exit.isFailure(guarded))
        assert.include(JSON.stringify(guarded), 'forbidden')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // M37 (D101): the Team panel shows this installation's own roster row as a person of this installation, which a joined
  // team's roster alone cannot tell. `team.list` names the installation it answers from, and that is the joiner's row.
  it.live(
    'team.list names the installation it answers from, so a joined team tells which roster row is its own',
    () =>
      Effect.gen(function* () {
        const { a, b, project, owner, bob } = yield* installations('notrecode-team-self-')
        const created = yield* a.kernel.invoke(teamCreate, { project, name: 'Acme app' }).pipe(as(owner))
        const invite = yield* a.kernel.invoke(teamInvite, { team: created.roster.team }).pipe(as(owner))
        yield* b.kernel.invoke(teamJoin, { url: a.url, code: invite.code, name: 'bob' }).pipe(as(bob))

        const [mine] = yield* a.kernel.invoke(teamList, {}).pipe(as(owner))
        const [theirs] = yield* b.kernel.invoke(teamList, {}).pipe(as(bob))
        assert.strictEqual(mine?.self, a.did)
        if (theirs === undefined) return assert.fail('the joiner lists the team it joined')
        assert.strictEqual(theirs.self, b.did)
        assert.isFalse(theirs.own)
        const members = theirs.signed.roster.members
        assert.deepStrictEqual(
          members.filter(member => member.installation === theirs.self).map(member => member.participant),
          [bob.id],
          'the joiner’s own row is the one `self` names',
        )
        const byId = (x: { readonly id: string }, y: { readonly id: string }) => x.id.localeCompare(y.id)
        assert.deepStrictEqual(
          members.map(member => memberPerson(theirs, member)).sort(byId),
          [
            { id: owner.id, installation: a.did },
            { id: bob.id, installation: null },
          ].sort(byId),
          'on the joiner, its own row is a local person and the owner a peer',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'the creator promotes and demotes admins, the last admin stays, and removal bumps the version',
    () =>
      Effect.gen(function* () {
        const { a, b, c, project, owner, bob, eve } = yield* installations('notrecode-team-roles-')
        const created = yield* a.kernel.invoke(teamCreate, { project }).pipe(as(owner))
        const team = created.roster.team
        const invited = yield* a.kernel.invoke(teamInvite, { team }).pipe(as(owner))
        yield* b.kernel.invoke(teamJoin, { url: a.url, code: invited.code, name: 'bob' }).pipe(as(bob))

        // The only admin cannot be demoted: a roster with no admin is refused.
        const lastAdmin = yield* Effect.exit(a.kernel.invoke(teamDemote, { team, member: a.did }).pipe(as(owner)))
        assert.isTrue(Exit.isFailure(lastAdmin))
        assert.include(JSON.stringify(lastAdmin), 'invalid')

        const promoted = yield* a.kernel.invoke(teamPromote, { team, member: b.did }).pipe(as(owner))
        assert.strictEqual(promoted.roster.version, 3)
        assert.deepStrictEqual(
          promoted.roster.members.map(member => [member.installation, member.role]).sort(),
          [
            [a.did, 'admin'],
            [b.did, 'admin'],
          ].sort(),
        )

        const demotedSelf = yield* a.kernel.invoke(teamDemote, { team, member: a.did }).pipe(as(owner))
        assert.strictEqual(demotedSelf.roster.version, 4)
        assert.deepStrictEqual(
          demotedSelf.roster.members.map(member => [member.installation, member.role]).sort(),
          [
            [a.did, 'member'],
            [b.did, 'admin'],
          ].sort(),
        )
        const lastAgain = yield* Effect.exit(a.kernel.invoke(teamDemote, { team, member: b.did }).pipe(as(owner)))
        assert.isTrue(Exit.isFailure(lastAgain))
        assert.include(JSON.stringify(lastAgain), 'invalid')

        // An expired code joins nothing, and the joiner sees the owner's own reason across the wire.
        const short = yield* a.kernel.invoke(teamInvite, { team, ttlMs: 1 }).pipe(as(owner))
        // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the owner's kernel judges the 1 ms expiry on its live clock, and a join attempt before it would succeed
        yield* Effect.sleep(Duration.millis(5))
        const expired = yield* Effect.exit(c.kernel.invoke(teamJoin, { url: a.url, code: short.code }).pipe(as(eve)))
        assert.isTrue(Exit.isFailure(expired))
        assert.include(JSON.stringify(expired), 'expired')

        const promotedBack = yield* a.kernel.invoke(teamPromote, { team, member: a.did }).pipe(as(owner))
        assert.strictEqual(promotedBack.roster.version, 5)
        const removed = yield* a.kernel.invoke(teamRemove, { team, member: b.did, confirm: true }).pipe(as(owner))
        assert.strictEqual(removed.roster.version, 6)
        assert.deepStrictEqual(
          removed.roster.members.map(member => member.installation),
          [a.did],
        )
        assert.lengthOf(yield* a.kernel.invoke(teamList, {}).pipe(as(owner)), 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
