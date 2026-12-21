import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { startInstallation } from '@notrecode/federation/node'
import { contribute } from '@notrecode/kernel/contribution'
import type { Participant } from '@notrecode/kernel/invocation'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, operations as membersOperations, orgsCreate, orgsGet, orgsList } from '@notrecode/members/contracts'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Effect, Exit, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { operations as teamOperations, teamCreate, teamInvite, teamJoin, teamLeave, teamLink, teamList, teamPick } from '../src/contracts.ts'
import { orgIdOf, teamPlugin } from '../src/plugin.ts'

/**
 * M39: one person on several teams. `team.pick` remembers, per person, the team the Team panel and `/team` open on, and
 * every team this installation created or joined is also an organization (D104), so Settings › Members and `notre orgs`
 * list the same teams; a team's own link and codes still join it.
 */

const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: `test-${participant.id.slice(-6)}` })

const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: 'ignore' }))
        yield* Stream.runDrain(handle.stdout)

        return Number(yield* handle.exitCode)
      }),
    )
    assert.strictEqual(exitCode, 0, `${command} ${args.join(' ')}`)
  })

const repo = (directory: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const project = path.join(directory, name)
    yield* fs.makeDirectory(project, { recursive: true })
    yield* run(project, 'git', ['init'])
    yield* run(project, 'git', ['remote', 'add', 'origin', `git@github.com:acme/${name}.git`])

    return project
  })

/** Two installations with membership loaded; the first owns two teams, one per repository. */
const twoTeams = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix })
    const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
    const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
    const owner = yield* a.participant('root')
    const carol = yield* a.participant('carol')
    const bob = yield* b.participant('bob')
    const alpha = yield* a.kernel.invoke(teamCreate, { project: yield* repo(directory, 'alpha'), name: 'Alpha', joinPolicy: 'open' }).pipe(as(owner))
    const beta = yield* a.kernel.invoke(teamCreate, { project: yield* repo(directory, 'beta'), name: 'Beta', joinPolicy: 'invite' }).pipe(as(owner))

    return { a, b, owner, carol, bob, alpha: alpha.roster.team, beta: beta.roster.team }
  })

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal') : JSON.stringify(exit.cause))

describe('several teams for one person (M39)', () => {
  it.live(
    'team.pick remembers the team per person, by id, name or number, and team.list marks it',
    () =>
      Effect.gen(function* () {
        const { a, owner, carol, alpha, beta } = yield* twoTeams('notrecode-team-pick-')
        const pickedOf = (who: Participant) =>
          Effect.map(a.kernel.invoke(teamList, {}).pipe(as(who)), views => views.filter(view => view.picked === true).map(view => view.signed.roster.name))

        // Nobody picked yet: no team is marked, so a surface opens on the first.
        assert.deepStrictEqual(yield* pickedOf(owner), [])
        assert.deepStrictEqual(yield* a.kernel.invoke(teamPick, { team: '2' }).pipe(as(owner)), { team: beta, name: 'Beta' })
        assert.deepStrictEqual(yield* pickedOf(owner), ['Beta'])
        assert.deepStrictEqual(yield* a.kernel.invoke(teamPick, { team: 'alpha' }).pipe(as(owner)), { team: alpha, name: 'Alpha' })
        assert.deepStrictEqual(yield* pickedOf(owner), ['Alpha'])
        yield* a.kernel.invoke(teamPick, { team: beta }).pipe(as(owner))
        assert.deepStrictEqual(yield* pickedOf(owner), ['Beta'])
        // A pick is one person's: another person on the same installation still opens on the first.
        assert.deepStrictEqual(yield* pickedOf(carol), [])

        const refused = failureOf(yield* a.kernel.invoke(teamPick, { team: '3' }).pipe(as(owner), Effect.exit))
        assert.include(refused, 'no team 3')
        assert.include(refused, '1 Alpha, 2 Beta')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'every team is an organization too: listed in orgs.list, never turning membership on, and gone when left',
    () =>
      Effect.gen(function* () {
        const { a, b, owner, bob, alpha, beta } = yield* twoTeams('notrecode-team-orgs-')

        const alphaOrg = yield* orgIdOf(alpha)
        const betaOrg = yield* orgIdOf(beta)
        const listed = yield* a.kernel.invoke(orgsList, {}).pipe(as(owner))
        assert.isFalse(listed.enforced, 'a team never turns membership on')
        assert.deepStrictEqual(
          listed.orgs.map(org => [org.id, org.name, org.team]),
          [
            [alphaOrg, 'Alpha', alpha],
            [betaOrg, 'Beta', beta],
          ],
        )
        const views = yield* a.kernel.invoke(teamList, {}).pipe(as(owner))
        assert.deepStrictEqual(
          views.map(view => view.org),
          [alphaOrg, betaOrg],
        )

        // Joining by the team's own link records it on the joiner as well, with the roster's people.
        const link = yield* a.kernel.invoke(teamLink, { team: alpha }).pipe(as(owner))
        yield* b.kernel.invoke(teamJoin, { link: link.link, name: 'bob' }).pipe(as(bob))
        const joined = yield* b.kernel.invoke(orgsGet, { org: alphaOrg }).pipe(as(bob))
        assert.strictEqual(joined.org.team, alpha)
        assert.deepStrictEqual(
          joined.members.map(row => [row.participant, row.role, row.source]).sort(),
          [
            [a.did, 'owner', 'peer'],
            [bob.id, 'member', 'local'],
          ].sort(),
        )
        // Its members follow the roster: an edit here is refused with the team command that makes it.
        const edit = failureOf(yield* b.kernel.invoke(membersAdd, { org: alphaOrg, participant: 'mallory', role: 'admin' }).pipe(as(bob), Effect.exit))
        assert.include(edit, 'is a team')

        // The owner's next read picks up the joiner from the new roster version.
        yield* a.kernel.invoke(teamList, {}).pipe(as(owner))
        const owned = yield* a.kernel.invoke(orgsGet, { org: alphaOrg }).pipe(as(owner))
        assert.sameMembers(
          owned.members.map(row => row.participant),
          [owner.id, b.did],
        )

        yield* b.kernel.invoke(teamLeave, { team: alpha }).pipe(as(bob))
        assert.deepStrictEqual((yield* b.kernel.invoke(orgsList, {}).pipe(as(bob))).orgs, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a team whose organization id is already taken names no organization, and leaving it removes nothing',
    () =>
      Effect.gen(function* () {
        const { a, b, owner, alpha } = yield* twoTeams('notrecode-team-taken-')
        const alphaOrg = yield* orgIdOf(alpha)
        // Here people made an organization under the very id the team proposes first.
        const root = yield* b.participant('root')
        yield* b.kernel.invoke(orgsCreate, { id: alphaOrg, name: 'Ours' }).pipe(as({ id: 'local', kind: 'human' }))
        yield* b.kernel.invoke(membersAdd, { org: alphaOrg, participant: root.id, role: 'owner' }).pipe(as({ id: 'local', kind: 'human' }))
        const link = yield* a.kernel.invoke(teamLink, { team: alpha }).pipe(as(owner))
        yield* b.kernel.invoke(teamJoin, { link: link.link, name: 'root' }).pipe(as(root))
        const views = yield* b.kernel.invoke(teamList, {}).pipe(as(root))
        assert.deepStrictEqual(
          views.map(view => [view.signed.roster.team, view.org]),
          [[alpha, undefined]],
        )
        yield* b.kernel.invoke(teamLeave, { team: alpha }).pipe(as(root))
        const kept = yield* b.kernel.invoke(orgsGet, { org: alphaOrg }).pipe(as(root))
        assert.strictEqual(kept.org.name, 'Ours')
        assert.isUndefined(kept.org.team)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    "a team's own invite code still joins it, and records the organization the same way",
    () =>
      Effect.gen(function* () {
        const { a, b, owner, bob, beta } = yield* twoTeams('notrecode-team-code-')
        const betaOrg = yield* orgIdOf(beta)
        const invite = yield* a.kernel.invoke(teamInvite, { team: beta }).pipe(as(owner))
        yield* b.kernel.invoke(teamJoin, { url: a.url, code: invite.code, name: 'bob' }).pipe(as(bob))
        const listed = yield* b.kernel.invoke(orgsList, {}).pipe(as(bob))
        assert.deepStrictEqual(
          listed.orgs.map(org => [org.id, org.team]),
          [[betaOrg, beta]],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})

/**
 * Every operation the people plugins contribute (members, which serves `orgs.*` too, and team) is classified: offered
 * as a tool, or marked `Internal` or `View` with the reason it stays off every channel. The organization mirror's
 * `orgs.teams.record` and `orgs.teams.forget`, and `threads.managers`, landed with no entry at all (PR #82 review,
 * must-fix 4), and nothing that runs on every change caught it: the built-in conformance suite checks it in a system
 * test, `pnpm run audit` reports it as info, and `team-exposure.test.ts` pins the team family's groups only. This reads
 * the classification the plugins really contribute on a booted installation, so an operation added later fails here.
 * It lives beside the organization mirror's tests so it adds no unit file to the suite.
 */
describe('people plugin operations are classified', () => {
  /** A base for `tools.exposed`, so the plugins' own marks load and read without the MCP plugin. */
  const exposureBase = definePlugin({
    id: 'exposure-base',
    version: '0.0.0',
    operations: [toolsExposed],
    setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
  })

  it.live(
    'members, orgs and team: every operation has a Tool, View or Internal exposure entry',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-team-classified-' })
        const members = makeMembersPlugin()
        const installation = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [members, teamPlugin, exposureBase] })
        const classified = new Set(
          (yield* installation.kernel.invoke(toolsExposed, {})).flatMap(entry =>
            entry._tag === 'Resource' ? [entry.read, ...(entry.watch === undefined ? [] : [entry.watch])] : [entry.operation],
          ),
        )
        const contributed = [...(members.operations ?? []), ...membersOperations, ...(teamPlugin.operations ?? []), ...teamOperations]
        assert.isAbove(contributed.length, 60, 'the families are read from the plugins, not an empty list')
        const unclassified = [...new Set(contributed.map(operation => operation.id))].filter(id => !classified.has(id))
        assert.deepStrictEqual(unclassified, [], `unclassified: ${unclassified.join(', ')}`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
