import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { FederatedRequest, peersAsk } from '@notrecode/federation/contracts'
import { type Installation, startInstallation } from '@notrecode/federation/node'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Exit, Fiber, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  teamComment,
  teamComments,
  teamCreate,
  teamFeed,
  teamInvite,
  teamJoin,
  teamPeerFeed,
  teamRecent,
  teamRemove,
  teamVisibility,
} from '../src/contracts.ts'
import { makeMembersPlugin } from '@notrecode/members'
import { teamPlugin } from '../src/plugin.ts'

/** Runs an operation as one participant: the shape `withInvocation` takes, so a Participant is never passed as an Invocation. */
const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: `test-${participant.id.slice(-6)}` })

const text = (value: string) => ({ _tag: 'Text' as const, text: value })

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

/** Three independent installations on loopback, each with its own key and sqlite file, sharing one repository identity. */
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
    const created = yield* a.kernel.invoke(teamCreate, { project, name: 'Acme app' }).pipe(as(owner))
    const invited = yield* a.kernel.invoke(teamInvite, { team: created.roster.team }).pipe(as(owner))
    yield* b.kernel.invoke(teamJoin, { url: a.url, code: invited.code, name: 'bob' }).pipe(as(bob))

    return { a, b, c, project, owner, bob, eve, team: created.roster.team }
  })

/** Comments as `[text, author, installation]`, by text: two comments may share their millisecond. */
const byText = (comments: ReadonlyArray<{ readonly text: string; readonly author: string; readonly installation?: string | null }>) =>
  comments.map(comment => [comment.text, comment.author, comment.installation]).sort((left, right) => String(left[0]).localeCompare(String(right[0])))

/** One private, one `team` and one `steerable` thread in the shared project, all created on `a`. */
const threadsOf = (world: { readonly a: Installation; readonly owner: Participant; readonly project: string; readonly team: string }) =>
  Effect.gen(function* () {
    const create = (title: string) => world.a.kernel.invoke(threadsCreate, { title, project: world.project }).pipe(as(world.owner))
    const hidden = yield* create('Private plan')
    const shared = yield* create('Team plan')
    const steered = yield* create('Steerable plan')
    yield* world.a.kernel.invoke(teamVisibility, { team: world.team, thread: shared.id, level: 'team' }).pipe(as(world.owner))
    yield* world.a.kernel.invoke(teamVisibility, { team: world.team, thread: steered.id, level: 'steerable' }).pipe(as(world.owner))

    const resourceOf = (thread: string) => `notre://${world.a.did.slice('did:key:'.length)}/thread/${thread}`
    return { hidden, shared, steered, resourceOf }
  })

describe('team space over federation', () => {
  // Three installations each bind a loopback port and sign every request with Ed25519 keys: above the 2 s default under load.
  it.live(
    'a private thread stays hidden, a team thread is read-only and a steerable one takes a send',
    () =>
      Effect.gen(function* () {
        const world = yield* installations('notrecode-team-feed-')
        const { hidden, shared, steered, resourceOf } = yield* threadsOf(world)

        const feed = yield* world.b.kernel.invoke(teamFeed, {}).pipe(as(world.bob))
        assert.deepStrictEqual(feed.rows.map(row => row.title).sort(), ['Steerable plan', 'Team plan'], 'the private thread never appears')
        assert.notInclude(
          feed.rows.map(row => row.thread),
          resourceOf(hidden.id),
        )
        assert.isTrue(feed.rows.every(row => row.thread === resourceOf(shared.id) || row.thread === resourceOf(steered.id)))
        assert.isTrue(feed.rows.every(row => row.project === 'github.com/acme/app'))
        assert.isTrue(feed.rows.every(row => row.owner === world.owner.id))
        assert.isTrue(
          feed.rows.every(row => row.run === null),
          'no runs plugin here, so no run is reported',
        )
        assert.deepStrictEqual(feed.problems, [])
        assert.strictEqual(feed.accepted, 2, 'one signed invitation per visible thread')

        const read = yield* world.b.kernel.invoke(messagesList, { thread: resourceOf(shared.id) }).pipe(as(world.bob))
        assert.lengthOf(read.messages, 0, 'the grant for a team thread lets a teammate read it')
        const refused = yield* Effect.exit(world.b.kernel.invoke(messagesSend, { thread: resourceOf(shared.id), parts: [text('ship it')] }).pipe(as(world.bob)))
        assert.isTrue(Exit.isFailure(refused), 'reading a team thread never lets a teammate prompt in it')
        assert.include(JSON.stringify(refused), 'messages.send')

        const sent = yield* world.b.kernel.invoke(messagesSend, { thread: resourceOf(steered.id), parts: [text('go ahead')] }).pipe(as(world.bob))
        assert.strictEqual(sent.thread, resourceOf(steered.id))
        const landed = yield* world.a.kernel.invoke(messagesList, { thread: steered.id }).pipe(as(world.owner))
        assert.deepStrictEqual(
          landed.messages.map(message => [message.author.id, message.parts]),
          [[world.bob.id, [text('go ahead')]]],
          'a steerable thread accepts the teammate’s send on the owner',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a comment is stored with the owner and never becomes a message the agent reads',
    () =>
      Effect.gen(function* () {
        const world = yield* installations('notrecode-team-comments-')
        const { shared, resourceOf } = yield* threadsOf(world)
        yield* world.b.kernel.invoke(teamFeed, {}).pipe(as(world.bob))

        const written = yield* world.b.kernel.invoke(teamComment, { thread: resourceOf(shared.id), text: 'Looks good to me' }).pipe(as(world.bob))
        assert.strictEqual(written.thread, resourceOf(shared.id))
        assert.strictEqual(written.author, world.bob.id)

        const theirs = yield* world.b.kernel.invoke(teamComments, { thread: resourceOf(shared.id) }).pipe(as(world.bob))
        assert.deepStrictEqual(
          theirs.comments.map(comment => [comment.text, comment.author]),
          [['Looks good to me', world.bob.id]],
          'the teammate reads the owner’s table through its grant',
        )
        const owners = yield* world.a.kernel.invoke(teamComments, { thread: shared.id }).pipe(as(world.owner))
        assert.deepStrictEqual(
          owners.comments.map(comment => [comment.text, comment.author]),
          [['Looks good to me', world.bob.id]],
          'the comment is stored on the owner, keyed by the same resource id',
        )
        const agentView = yield* world.a.kernel.invoke(messagesList, { thread: shared.id }).pipe(as(world.owner))
        assert.notInclude(JSON.stringify(agentView), 'Looks good to me', 'a comment never becomes a thread message')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  // M37: a comment's face is read by its author's id and installation, so each side answers where the author came from.
  it.live(
    'a comment names the installation its author came from, as each reader sees it',
    () =>
      Effect.gen(function* () {
        const world = yield* installations('notrecode-team-comment-faces-')
        const { shared, resourceOf } = yield* threadsOf(world)
        yield* world.b.kernel.invoke(teamFeed, {}).pipe(as(world.bob))

        const written = yield* world.b.kernel.invoke(teamComment, { thread: resourceOf(shared.id), text: 'From bob' }).pipe(as(world.bob))
        assert.strictEqual(written.installation, null, 'the teammate’s own comment is one of this installation, on its side')
        yield* world.a.kernel.invoke(teamComment, { thread: shared.id, text: 'From the owner' }).pipe(as(world.owner))

        const owners = yield* world.a.kernel.invoke(teamComments, { thread: shared.id }).pipe(as(world.owner))
        assert.deepStrictEqual(
          byText(owners.comments),
          [
            ['From bob', world.bob.id, world.b.did],
            ['From the owner', world.owner.id, null],
          ],
          'on the owner, the teammate came from their installation and the owner’s own comment from this one',
        )
        const theirs = yield* world.b.kernel.invoke(teamComments, { thread: resourceOf(shared.id) }).pipe(as(world.bob))
        assert.deepStrictEqual(
          byText(theirs.comments),
          [
            ['From bob', world.bob.id, null],
            ['From the owner', world.owner.id, world.a.did],
          ],
          'on the teammate, the same comments read from where it sits',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a downgrade, a hiding and a removal each refuse the next call at once',
    () =>
      Effect.gen(function* () {
        const world = yield* installations('notrecode-team-revoke-')
        const { shared, steered, resourceOf } = yield* threadsOf(world)
        yield* world.b.kernel.invoke(teamFeed, {}).pipe(as(world.bob))
        yield* world.b.kernel.invoke(messagesSend, { thread: resourceOf(steered.id), parts: [text('first')] }).pipe(as(world.bob))

        // steerable → team: the capability carrying messages.send is revoked, and the narrower one is handed over next feed.
        yield* world.a.kernel.invoke(teamVisibility, { team: world.team, thread: steered.id, level: 'team' }).pipe(as(world.owner))
        const downgraded = yield* Effect.exit(
          world.b.kernel.invoke(messagesSend, { thread: resourceOf(steered.id), parts: [text('second')] }).pipe(as(world.bob)),
        )
        assert.isTrue(Exit.isFailure(downgraded), 'a downgrade refuses the next send')
        const refreshed = yield* world.b.kernel.invoke(teamFeed, { team: world.team }).pipe(as(world.bob))
        assert.isAtLeast(refreshed.accepted, 1, 'the next feed accepts the narrower invitation')
        const stillReadable = yield* world.b.kernel.invoke(messagesList, { thread: resourceOf(steered.id) }).pipe(as(world.bob))
        assert.lengthOf(stillReadable.messages, 1, 'reading stays allowed at the lower level')
        const stillRefused = yield* Effect.exit(
          world.b.kernel.invoke(messagesSend, { thread: resourceOf(steered.id), parts: [text('third')] }).pipe(as(world.bob)),
        )
        assert.isTrue(Exit.isFailure(stillRefused))

        // team → private: the grant is revoked and the thread leaves the feed.
        yield* world.a.kernel.invoke(teamVisibility, { team: world.team, thread: shared.id, level: 'private' }).pipe(as(world.owner))
        const hiddenAgain = yield* Effect.exit(world.b.kernel.invoke(messagesList, { thread: resourceOf(shared.id) }).pipe(as(world.bob)))
        assert.isTrue(Exit.isFailure(hiddenAgain), 'a private thread is refused at once')
        const afterHiding = yield* world.b.kernel.invoke(teamFeed, { team: world.team }).pipe(as(world.bob))
        assert.notInclude(
          afterHiding.rows.map(row => row.thread),
          resourceOf(shared.id),
        )

        // Removal: every grant of the removed member is revoked, and the feed says the owner no longer lists it.
        yield* world.a.kernel.invoke(teamRemove, { team: world.team, member: world.b.did, confirm: true }).pipe(as(world.owner))
        const removed = yield* Effect.exit(world.b.kernel.invoke(messagesSend, { thread: resourceOf(steered.id), parts: [text('gone')] }).pipe(as(world.bob)))
        assert.isTrue(Exit.isFailure(removed), 'a removed member loses the steerable thread too')
        const commenting = yield* Effect.exit(world.b.kernel.invoke(teamComment, { thread: resourceOf(steered.id), text: 'still here?' }).pipe(as(world.bob)))
        assert.isTrue(Exit.isFailure(commenting), 'and it cannot comment either')
        const afterRemoval = yield* world.b.kernel.invoke(teamFeed, { team: world.team }).pipe(as(world.bob))
        assert.isAtLeast(afterRemoval.problems.length, 1, 'the feed reports the removal instead of answering short')
        assert.include(JSON.stringify(afterRemoval.problems), 'not a member')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'every team-space operation refuses a caller that is not allowed to make it',
    () =>
      Effect.gen(function* () {
        const world = yield* installations('notrecode-team-denied-')
        const { shared, resourceOf } = yield* threadsOf(world)

        // Visibility and the feed change and reveal this installation's own threads: a peer request cannot reach them.
        const peerVisibility = yield* Effect.exit(
          world.a.kernel
            .invoke(teamVisibility, { team: world.team, thread: shared.id, level: 'steerable' })
            .pipe(as(world.eve), Effect.provideService(FederatedRequest, { capability: undefined, installation: world.c.did })),
        )
        assert.isTrue(Exit.isFailure(peerVisibility))
        assert.include(JSON.stringify(peerVisibility), 'forbidden')
        const peerFeed = yield* Effect.exit(
          world.a.kernel
            .invoke(teamFeed, {})
            .pipe(as(world.eve), Effect.provideService(FederatedRequest, { capability: undefined, installation: world.c.did })),
        )
        assert.isTrue(Exit.isFailure(peerFeed), 'the feed is a local read: a peer call cannot list this installation’s feed')
        assert.include(JSON.stringify(peerFeed), 'forbidden')

        // Neither is on the peer allowlist: only the peer operations are.
        for (const operation of ['team.feed', 'team.visibility', 'team.create']) {
          const refused = yield* Effect.exit(world.b.kernel.invoke(peersAsk, { url: world.a.url, operation, input: { team: world.team } }))
          assert.isTrue(Exit.isFailure(refused), `${operation} is not reachable over federation`)
          assert.include(JSON.stringify(refused), 'not federated')
        }

        // A non-member installation gets no peer feed, and cannot comment on a thread it holds no grant for.
        const outsider = yield* Effect.exit(world.c.kernel.invoke(peersAsk, { url: world.a.url, operation: teamPeerFeed.id, input: { team: world.team } }))
        assert.isTrue(Exit.isFailure(outsider))
        assert.include(JSON.stringify(outsider), 'forbidden')
        const sneaky = yield* Effect.exit(world.c.kernel.invoke(teamComment, { thread: resourceOf(shared.id), text: 'sneaky' }).pipe(as(world.eve)))
        assert.isTrue(Exit.isFailure(sneaky), 'team.comment needs the grant a team level issues')
        const snooping = yield* Effect.exit(world.c.kernel.invoke(teamComments, { thread: resourceOf(shared.id) }).pipe(as(world.eve)))
        assert.isTrue(Exit.isFailure(snooping), 'team.comments needs the grant a team level issues')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a stopped teammate is an entry with its reason, never a silently short feed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-team-stopped-' })
        const ready = yield* Deferred.make<Installation>()
        // `a` lives in its own fiber so the test can stop it: interrupting the fiber closes its server and its database.
        const owner = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const started = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
              yield* Deferred.succeed(ready, started)
              return yield* Effect.never
            }),
          ),
        )
        const a = yield* Deferred.await(ready)
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite'), plugins: [makeMembersPlugin(), teamPlugin] })
        const project = path.join(directory, 'app')
        yield* fs.makeDirectory(project, { recursive: true })
        yield* run(project, 'git', ['init'])
        yield* run(project, 'git', ['remote', 'add', 'origin', 'git@github.com:acme/app.git'])
        const root = yield* a.participant('root')
        const bob = yield* b.participant('bob')
        const created = yield* a.kernel.invoke(teamCreate, { project }).pipe(as(root))
        const invited = yield* a.kernel.invoke(teamInvite, { team: created.roster.team }).pipe(as(root))
        yield* b.kernel.invoke(teamJoin, { url: a.url, code: invited.code }).pipe(as(bob))
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'Team plan', project }).pipe(as(root))
        yield* a.kernel.invoke(teamVisibility, { team: created.roster.team, thread: thread.id, level: 'team' }).pipe(as(root))
        const whileUp = yield* b.kernel.invoke(teamFeed, {}).pipe(as(bob))
        assert.lengthOf(whileUp.rows, 1)
        assert.deepStrictEqual(whileUp.problems, [])

        yield* Fiber.interrupt(owner)
        const stopped = yield* b.kernel.invoke(teamFeed, {}).pipe(as(bob))
        assert.lengthOf(stopped.rows, 0)
        assert.isAtLeast(stopped.problems.length, 1, 'the stopped owner is reported, not skipped')
        assert.deepStrictEqual(
          stopped.problems.map(problem => problem.member),
          [a.did],
        )
        assert.isString(stopped.problems[0]?.hint)
        assert.isAtLeast((stopped.problems[0]?.hint ?? '').length, 1)

        // What the last teammate that answered said is still readable with nobody left to ask: no network, no error.
        const recent = yield* b.kernel.invoke(teamRecent, {}).pipe(as(bob))
        assert.deepStrictEqual(
          recent.rows.map(row => row.title),
          ['Team plan'],
          'team.recent answers the rows the last feed recorded, not an empty list',
        )
        assert.isNotNull(recent.fetchedAt)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
