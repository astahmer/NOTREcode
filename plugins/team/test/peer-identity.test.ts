import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities, type KeyIdentity } from '@notrecode/federation'
import { type Installation, startInstallation } from '@notrecode/federation/node'
import { WireError } from '@notrecode/kernel/errors'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { nodeFederationLayer } from '@notrecode/federation/platform'
import { type RequestPayload, RequestWire } from '@notrecode/federation/wire'
import { teamCreate, teamFeed, teamInvite, teamJoin, teamList, teamPeerFeed, teamPeerJoin, teamPeerRoster, teamVisibility } from '../src/contracts.ts'
import { teamPlugin } from '../src/plugin.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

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
 * Three independent installations on loopback (own key, own sqlite file, own port) sharing one repository identity: the
 * owner `a`, a joined teammate `b`, and `c` which never joined. `a` owns one team and one thread at team level, so a
 * read that should have been refused would come back with something in it.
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
    const created = yield* a.kernel.invoke(teamCreate, { project, name: 'Acme app' }).pipe(as(owner))
    const invited = yield* a.kernel.invoke(teamInvite, { team: created.roster.team }).pipe(as(owner))
    yield* b.kernel.invoke(teamJoin, { url: a.url, code: invited.code, name: 'bob' }).pipe(as(bob))
    const team = created.roster.team
    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'Owner plan', project }).pipe(as(owner))
    yield* a.kernel.invoke(teamVisibility, { team, thread: thread.id, level: 'team' }).pipe(as(owner))

    return { a, b, c, project, owner, bob, team }
  })

/** The owner's copy of the roster, read locally: what a successful stranger read would hand out, and what a join bumps. */
const rosterOf = (installation: Installation, owner: Participant) =>
  Effect.flatMap(installation.kernel.invoke(teamList, {}).pipe(as(owner)), rows => {
    const roster = rows[0]?.signed.roster
    return roster === undefined ? Effect.die(new Error('the owner lost its own team')) : Effect.succeed(roster)
  })

/**
 * One signed federation request, hand-built as a peer's protocol client would send it: the participant names `strangers`
 * key but claims to act for `installation`. Signing is the only thing the federation server checks; the team plugin has to
 * decide what that claim is worth.
 */
const strangerCall = (options: {
  readonly url: string
  readonly operation: string
  readonly input: Schema.Json
  readonly identity: KeyIdentity
  readonly installation: string
  readonly audience: string
}) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const payload: RequestPayload = {
      operation: options.operation,
      input: options.input,
      participant: { id: options.identity.did, kind: 'human', installation: options.installation },
      audience: options.audience,
      correlationId: `stranger-${WallClock.randomId()}`,
      nonce: WallClock.randomId(),
      issuedAt: yield* Clock.currentTimeMillis,
    }
    const encoded = RequestWire.encode(payload)
    const signature = yield* options.identity.sign(encoded)
    const response = yield* client.execute(
      HttpClientRequest.post(`${options.url}/federation/call`).pipe(HttpClientRequest.bodyJsonUnsafe({ payload: encoded, signature })),
    )

    return { status: response.status, json: yield* response.json }
  })

/**
 * The text of a refusal. A plugin's own failure travels as `OperationFailed` carrying that error, and its status is 422;
 * asserting the status first keeps a silently accepted read from reading as a refusal with the wrong words.
 */
const refusal = (answer: { readonly status: number; readonly json: unknown }): string => {
  assert.strictEqual(answer.status, 422, `the call was answered instead of refused: ${JSON.stringify(answer.json).slice(0, 400)}`)
  const error = Schema.decodeUnknownSync(WireError)(answer.json)
  assert.strictEqual(error._tag, 'OperationFailed', JSON.stringify(answer.json).slice(0, 400))
  return JSON.stringify(error)
}

describe('a team peer call proves the installation it claims', () => {
  // Three installations each bind a loopback port and sign every request with Ed25519 keys: above the 2 s default under load.
  it.live(
    'a key that is not in the roster reads no roster, no feed and joins nobody by naming a member installation',
    () =>
      Effect.gen(function* () {
        const { a, b, c, owner, bob, team } = yield* installations('notrecode-team-peer-identity-')
        const before = yield* rosterOf(a, owner)
        // A key nobody registered anywhere: the federation server verifies it, and it is a valid did:key like any other.
        const stranger = yield* (yield* KeyIdentities).generate

        // The roster names every teammate's key and url: claiming the owner's installation must not hand it out.
        const roster = yield* strangerCall({
          url: a.url,
          operation: teamPeerRoster.id,
          input: { team },
          identity: stranger,
          installation: a.did,
          audience: a.did,
        })
        assert.include(refusal(roster), 'forbidden')
        assert.notInclude(JSON.stringify(roster.json), bob.id.slice(-8), 'the refusal leaked a teammate')

        // The feed names the owner's thread titles and run states: claiming the owner's installation must not list them.
        const feed = yield* strangerCall({
          url: a.url,
          operation: teamPeerFeed.id,
          input: { team },
          identity: stranger,
          installation: a.did,
          audience: a.did,
        })
        assert.include(refusal(feed), 'forbidden')
        assert.notInclude(JSON.stringify(feed.json), 'Owner plan', 'the refusal leaked a thread title')

        // A valid, unused code still cannot add an installation the caller does not hold: not a teammate's, not a stranger's.
        const invited = yield* a.kernel.invoke(teamInvite, { team }).pipe(as(owner))
        for (const claimed of [b.did, c.did]) {
          const joined = yield* strangerCall({
            url: a.url,
            operation: teamPeerJoin.id,
            input: { code: invited.code, url: c.url, participant: c.did, name: 'eve' },
            identity: stranger,
            installation: claimed,
            audience: a.did,
          })
          assert.include(refusal(joined), 'forbidden')
        }
        const after = yield* rosterOf(a, owner)
        assert.strictEqual(after.version, before.version, 'a join this installation never asked for bumped the roster')
        assert.deepStrictEqual(after.members.map(member => member.installation).sort(), before.members.map(member => member.installation).sort())

        // The teammate that really is in the roster keeps reading the team: the refusal above is about the key, not the team.
        const teammate = yield* b.kernel.invoke(teamFeed, { team }).pipe(as(bob))
        assert.deepStrictEqual(
          teammate.rows.map(row => row.title),
          ['Owner plan'],
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    30_000,
  )
})
