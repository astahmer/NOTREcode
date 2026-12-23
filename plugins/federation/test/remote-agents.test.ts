import { assert, describe, it } from '@effect/vitest'
import { agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { builtin } from '@notrecode/runtime'
import { type MessagesEvent, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { timelineItems } from '@notrecode/threads/timeline'
import { Effect, Option, Queue, Schedule, Schema, Stream } from 'effect'
// The participants and presence plugins, by path: federation routes their operations by id and takes no package dependency on them.
import { participantsResolve, participantsSet } from '@notrecode/participants/contracts'
import { presenceWhereabouts, type Whereabouts } from '@notrecode/presence/contracts/views'
import { makePresencePlugin } from '@notrecode/presence'
import { Invitation, capabilitiesAccept, capabilitiesGrant, identitiesEnsure, peersCall } from '../src/contracts.ts'
import { sharesAudit } from '../src/sharing-contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import type { Json } from '../src/redaction.ts'
import { RemoteRunIds } from '../src/remote-run-ids.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, overTheWire, text } from './harness.ts'

/**
 * Multiplayer M54 (VISION §6 item 33): bob, on installation B, co-edits a thread alice's installation A hosts. His
 * composer's `@` offers A's agents by identity (`<handle>@<A's did>`), their chips read A's name, glyph and tone through
 * `participants.resolve`, a message written to one runs it on A (A's model, A's guards, as bob's peer identity), and
 * following it from B follows its runs on A. A share that only reads lists none and runs none.
 */

const coEditing = ['messages.list', 'messages.watch', 'messages.send'] as const

/** The `id` of each row of a roster answer; a value that is no row reads as no id. */
const decodeRow = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.optionalKey(Schema.Json) }))
const rowIds = (rows: ReadonlyArray<Json>) => rows.map(row => Option.getOrUndefined(decodeRow(row))?.id)
const readOnly = ['messages.list', 'messages.watch'] as const

const presenceBuiltin = builtin({
  id: 'presence',
  description: 'Presence.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [makePresencePlugin()],
})

const scout = { id: 'scout', name: 'Scout', glyph: 'search', tone: 3, description: 'Finds what the thread needs.' }
/** An agent of A that no message of the shared thread names: a share that only reads never learns it exists. */
const keeper = { id: 'keeper', name: 'Keeper', glyph: 'lock', tone: 1, description: "Keeps A's own books." }
/** An agent A turned off: its own `@` menu leaves it out, and a peer may neither see it offered nor run it (D134). */
const retired = { id: 'retired', name: 'Retired', glyph: 'archive', tone: 2, description: 'Turned off on A.', enabled: false }

const startShared = (operations: readonly [string, ...ReadonlyArray<string>]) =>
  Effect.gen(function* () {
    const a = yield* startAgentInstallation({
      name: 'a',
      uses: ['participants'],
      turns: [{ text: ['found it'] }],
      builtins: [presenceBuiltin],
      agents: [scout, keeper, retired],
    })
    const b = yield* startAgentInstallation({ name: 'b', uses: ['participants'], turns: [{ text: ['local'] }], builtins: [presenceBuiltin] })
    const alice = yield* a.participant('alice')
    const bob = yield* b.participant('bob')
    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared agents' }).pipe(as(alice))
    const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
    const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: [...operations], ttlMs: 3_600_000 }).pipe(as(alice))
    yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    return { a, b, alice, bob, thread, resource }
  })

const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

/** Retries `read` until `done` holds, for the few seconds a scripted turn on the host takes. */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(
    Effect.flatMap(value => (done(value) ? Effect.succeed(value) : Effect.fail('not yet' as const))),
    Effect.retry({ schedule: Schedule.spaced('100 millis'), times: 100 }),
  )

describe("federation: another installation's agent, written to and followed by its identity (multiplayer M54)", () => {
  it.live(
    "bob's composer in A's shared thread lists A's agents by identity, and their profiles read A's name, glyph and tone",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(coEditing)
        const listed = yield* shared.b.kernel.invoke(agentsList, { thread: shared.resource }).pipe(as(shared.bob))
        const identity = `scout@${shared.a.did}`
        const row = listed.find(agent => agent.id === identity)
        assert.isDefined(row, "A's scout is offered under its identity")
        assert.strictEqual(row?.name, 'Scout')
        assert.strictEqual(row?.glyph, 'search')
        assert.strictEqual(row?.tone, 3)
        assert.strictEqual(row?.description, scout.description)
        assert.strictEqual(row?.systemPrompt, '', "nothing A's agent runs with leaves A")
        assert.isTrue(
          listed.some(agent => agent.id === 'default'),
          "B's own agents stay offered",
        )
        const plain = yield* shared.b.kernel.invoke(agentsList, {}).pipe(as(shared.bob))
        assert.isFalse(
          plain.some(agent => agent.id.includes('@')),
          'a list for no thread is the installation’s own, as before',
        )

        const resolved = yield* shared.b.kernel.invoke(participantsResolve, { ids: [`agent:${identity}`] }).pipe(as(shared.bob))
        const profile = resolved.profiles[0]
        assert.strictEqual(profile?.name, 'Scout', "the chip reads A's name for its agent")
        assert.strictEqual(profile?.agent?.glyph, 'search')
        assert.strictEqual(profile?.agent?.tone, 3)
        assert.strictEqual(profile?.agent?.identity, `agent:${identity}`)
        assert.strictEqual(profile?.installation, shared.a.did)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )

  it.live(
    "a message bob writes to A's agent runs it on A, under the resource's run id, and its answer is A's agent's",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(coEditing)
        const identity = `scout@${shared.a.did}`
        yield* shared.b.kernel.invoke(messagesSend, { thread: shared.resource, parts: [text(`@agent:${identity} find the config`)] }).pipe(as(shared.bob))
        const started = yield* shared.b.kernel.invoke(agentRun, { threadId: shared.resource, agent: identity }).pipe(as(shared.bob))
        const run = RemoteRunIds.parse(started.runId)
        assert.isDefined(run, 'the run id names the shared resource, so B follows it on A')
        assert.strictEqual(run?.resource, shared.resource)

        const onHost = yield* eventually(shared.a.kernel.invoke(messagesList, { thread: shared.thread.id }).pipe(as(shared.alice)), page =>
          page.messages.some(message => message.author.kind === 'agent'),
        )
        const answer = onHost.messages.find(message => message.author.kind === 'agent')
        assert.strictEqual(answer?.author.id, 'agent:scout', "A's scout answered, on A")
        // Bob's message names the scout by its identity: on A, that chip reads A's own scout, not an unknown agent.
        const chip = yield* shared.a.kernel.invoke(agentsList, { agents: [identity] }).pipe(as(shared.alice))
        assert.deepStrictEqual(
          chip.filter(agent => agent.id === identity).map(agent => [agent.name, agent.glyph, agent.tone]),
          [['Scout', 'search', 3]],
        )

        const onPeer = yield* shared.b.kernel.invoke(messagesList, { thread: shared.resource }).pipe(as(shared.bob))
        const seen = onPeer.messages.find(message => message.author.kind === 'agent')
        assert.strictEqual(seen?.author.id, `agent:${identity}`, "B shows the answer as A's agent, never as its own scout or default")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )

  it.live(
    "a share that only reads lists none of A's agents and cannot run them; a thread A does not host runs none of them",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(readOnly)
        const identity = `scout@${shared.a.did}`
        const listed = yield* shared.b.kernel.invoke(agentsList, { thread: shared.resource }).pipe(as(shared.bob))
        assert.isFalse(listed.some(agent => agent.id === identity))

        const refused = yield* shared.b.kernel.invoke(agentRun, { threadId: shared.resource, agent: identity }).pipe(as(shared.bob), Effect.flip)
        assert.match(expectDenied(refused).reason, /share/u)

        const own = yield* shared.b.kernel.invoke(threadsCreate, { title: 'bob alone' }).pipe(as(shared.bob))
        const elsewhere = yield* shared.b.kernel.invoke(agentRun, { threadId: own.id, agent: identity }).pipe(as(shared.bob), Effect.flip)
        assert.match(expectDenied(elsewhere).reason, /does not host this thread/u)

        // Reading who it is rides the read share: a chip in a message still names A's agent, and only the ones asked.
        const named = yield* shared.b.kernel.invoke(agentsList, { agents: [identity, `ghost@${shared.a.did}`, 'default'] }).pipe(as(shared.bob))
        const peers = named.filter(agent => agent.id.includes('@'))
        assert.deepStrictEqual(
          peers.map(agent => [agent.id, agent.name, agent.glyph, agent.description]),
          [[identity, 'Scout', 'search', scout.description]],
          "a chip's read of A's scout answers that row, and an agent A does not have answers none",
        )
        const resolved = yield* shared.b.kernel.invoke(participantsResolve, { ids: [`agent:${identity}`] }).pipe(as(shared.bob))
        assert.strictEqual(resolved.profiles[0]?.name, 'Scout')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )

  it.live(
    "A answers a share that only reads for the agents it names, never with A's whole roster",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(readOnly)
        const directory = (input: { readonly agents?: ReadonlyArray<string> }) =>
          shared.b.kernel
            .invoke(peersCall, {
              resource: shared.resource,
              operation: 'peers.thread.read',
              input: { thread: shared.resource, operation: 'agents.list', input },
            })
            .pipe(as(shared.bob))
        const ids = (json: Json) => (Array.isArray(json) ? rowIds(json) : [json])
        // Asked straight, past B's own composer check: the host decides what a read share learns, not the caller's page.
        assert.deepStrictEqual(ids(yield* directory({})), [], 'no roster for a share that cannot write to the agents')
        assert.deepStrictEqual(ids(yield* directory({ agents: [`scout@${shared.a.did}`, 'ghost'] })), ['scout'], 'only the agents it names')

        const coEditor = yield* startShared(coEditing)
        const listed = yield* coEditor.b.kernel
          .invoke(peersCall, {
            resource: coEditor.resource,
            operation: 'peers.thread.read',
            input: { thread: coEditor.resource, operation: 'agents.list', input: {} },
          })
          .pipe(as(coEditor.bob))
        assert.includeMembers(ids(listed), ['default', 'scout', 'keeper'], 'a co-editor is offered the roster')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )

  it.live(
    "bob's composer asks A for its agents once while he types, not once per key",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(coEditing)
        const reads = Effect.map(shared.a.kernel.invoke(sharesAudit, { resource: shared.resource, limit: 500 }).pipe(as(shared.alice)), entries =>
          entries.filter(entry => entry.operation === 'peers.thread.read' && entry.outcome === 'allowed'),
        )
        const before = (yield* reads).length
        // The `@` list reads `agents.list` again for each key pressed after `@`.
        for (let key = 0; key < 4; key++) {
          const listed = yield* shared.b.kernel.invoke(agentsList, { thread: shared.resource }).pipe(as(shared.bob))
          assert.isTrue(listed.some(agent => agent.id === `scout@${shared.a.did}`))
        }
        assert.strictEqual((yield* reads).length - before, 1, 'one read of A for four keys')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )

  it.live(
    "following A's agent from B, from A's shared thread, follows it on A instead of answering nowhere",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(readOnly)
        const participant = `agent:scout@${shared.a.did}`
        const moves = yield* Queue.unbounded<Whereabouts>()
        yield* shared.b.kernel.stream(presenceWhereabouts, { participant, thread: shared.resource }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.bob)),
          Stream.runForEach(move => Queue.offer(moves, move)),
          Effect.forkScoped,
        )
        const first = yield* Queue.take(moves).pipe(Effect.timeout('10 seconds'))
        assert.strictEqual(first.participant, participant, 'the follow binds to the identity bob asked for')
        assert.strictEqual(first.thread, shared.resource, 'the agent rests in the shared thread, read on A under its resource id')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )

  it.live(
    'A offers a co-editor only its agents that are on, and runs none that is off or that it never offered',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(coEditing)
        const listed = yield* shared.b.kernel.invoke(agentsList, { thread: shared.resource }).pipe(as(shared.bob))
        assert.isFalse(
          listed.some(agent => agent.id === `retired@${shared.a.did}`),
          "B's @ list leaves out the agent A turned off",
        )
        const roster = yield* shared.b.kernel
          .invoke(peersCall, {
            resource: shared.resource,
            operation: 'peers.thread.read',
            input: { thread: shared.resource, operation: 'agents.list', input: {} },
          })
          .pipe(as(shared.bob))
        const ids = Array.isArray(roster) ? rowIds(roster) : []
        assert.includeMembers(ids, ['default', 'scout', 'keeper'])
        assert.notInclude(ids, 'retired', 'the roster A offers a co-editor, asked straight, has no agent that is off')

        // Asked straight over peers.thread.act, past B's composer: the host refuses, and nothing runs on A.
        const act = (agent: string) =>
          shared.b.kernel
            .invoke(peersCall, {
              resource: shared.resource,
              operation: 'peers.thread.act',
              input: { thread: shared.resource, operation: 'agent.run', input: { threadId: shared.resource, agent } },
            })
            .pipe(as(shared.bob), Effect.flip)
        for (const agent of ['retired', `retired@${shared.a.did}`, 'ghost']) {
          const refused = yield* act(agent)
          assert.match(JSON.stringify(refused), /offers/u, `${agent} is refused by the host`)
        }
        const viaComposer = yield* shared.b.kernel
          .invoke(agentRun, { threadId: shared.resource, agent: `retired@${shared.a.did}` })
          .pipe(as(shared.bob), Effect.flip)
        assert.match(JSON.stringify(viaComposer), /offers/u, "B's own agent.run on the identity is refused by A")
        const runs = yield* shared.a.kernel.invoke(messagesList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.isFalse(
          runs.messages.some(message => message.author.kind === 'agent'),
          'no agent ran on A',
        )

        // A chip already in a message still reads the agent's name: who it is is not the right to run it.
        const chip = yield* shared.b.kernel.invoke(agentsList, { agents: [`retired@${shared.a.did}`] }).pipe(as(shared.bob))
        assert.deepStrictEqual(
          chip.filter(agent => agent.id.includes('@')).map(agent => agent.name),
          ['Retired'],
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )
})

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
        const b = yield* startAgentInstallation({ name: 'b', uses: ['participants'], turns: [] })
        const a = yield* startAgentInstallation({ name: 'a', uses: ['participants'], turns: [] })
        const bob = { id: 'bob', kind: 'human' } as const
        const carol = { id: 'carol', kind: 'human' } as const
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

/**
 * Multiplayer M54: with three installations, bob on B and carol on C both co-edit a thread A hosts. Each writes under
 * the peer key their own installation keeps for them, a did, so B's page could not tell carol's message from its own
 * copy and its "Sending…" bubble settled on her words. The send's correlation id is the page's own: it rides the
 * forwarded `messages.send` to A, A stamps it on its copy, and B reads it back, so the bubble settles on bob's copy only.
 */

describe("federation: a page's send in a thread a third installation hosts settles on its own copy (multiplayer M54)", () => {
  it.live(
    "carol's message on C does not settle bob's bubble on B; bob's copy, carrying his send's correlation id, does",
    () =>
      Effect.gen(function* () {
        const a = yield* startAgentInstallation({ name: 'a', uses: ['participants'], turns: [] })
        const b = yield* startAgentInstallation({ name: 'b', uses: ['participants'], turns: [] })
        const c = yield* startAgentInstallation({ name: 'c', uses: ['participants'], turns: [] })
        const alice = yield* a.participant('alice')
        const bob = yield* b.participant('bob')
        const carol = yield* c.participant('carol')
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'three installations' }).pipe(as(alice))
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        for (const [installation, grantee] of [
          [b, bob],
          [c, carol],
        ] as const) {
          const invitation = yield* a.kernel
            .invoke(capabilitiesGrant, { resource, grantee: grantee.id, operations: [...coEditing], ttlMs: 3_600_000 })
            .pipe(as(alice))
          yield* installation.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        }
        yield* a.kernel.invoke(messagesSend, { thread: thread.id, parts: [text('Retries?')] }).pipe(as(alice))
        const seen = (page: { readonly participant: typeof bob; readonly installation: typeof b }) =>
          page.installation.kernel.invoke(messagesList, { thread: resource }).pipe(as(page.participant))
        const before = yield* seen({ participant: bob, installation: b })
        const after = before.messages.at(-1)?.seq ?? 0
        // B's page follows the thread live: what it draws arrives through this watch, not only a read.
        const live = yield* Queue.unbounded<MessagesEvent>()
        yield* b.kernel.stream(messagesWatch, { thread: resource, cursor: after }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(bob, 'watch')),
          Stream.runForEach(event => Queue.offer(live, event)),
          Effect.forkScoped,
        )

        // Each page names its send as the composer does: the web client's own id, carried as the invocation's.
        const bobsSend = 'send:bob-tab:1'
        const sending = { after, text: 'Ask the scout', files: [], underPeerKey: true, key: bobsSend }
        const pendingOf = (messages: typeof before.messages) =>
          timelineItems({
            messages,
            live: { runId: '', step: 0, text: '', calls: [] },
            toolStatus: {},
            me: 'bob',
            defaultAuthor: 'agent:default',
            busy: true,
            sending,
          }).flatMap(item => (item._tag === 'User' ? [`${item.text}:${item.pending === true}`] : []))

        yield* c.kernel
          .invoke(messagesSend, { thread: resource, parts: [text('Mine first')] })
          .pipe(withInvocation({ participant: carol, scope: {}, correlationId: 'send:carol-tab:1' }))
        const withCarols = yield* seen({ participant: bob, installation: b })
        const carols = withCarols.messages.at(-1)
        assert.strictEqual(carols?.author.kind, 'human')
        assert.isTrue(carols?.author.id.startsWith('did:'), "on B, carol's message reads under a did, as bob's own will")
        assert.strictEqual(carols?.correlationId, 'send:carol-tab:1', "A keeps the correlation id of carol's send")
        assert.deepStrictEqual(
          pendingOf(withCarols.messages),
          ['Retries?:false', 'Mine first:false', 'Ask the scout:true'],
          "carol's words do not settle bob's bubble",
        )

        yield* b.kernel
          .invoke(messagesSend, { thread: resource, parts: [text('Ask the scout')] })
          .pipe(withInvocation({ participant: bob, scope: {}, correlationId: bobsSend }))
        const withBobs = yield* seen({ participant: bob, installation: b })
        const bobs = withBobs.messages.at(-1)
        assert.isTrue(bobs?.author.id.startsWith('did:'))
        assert.notStrictEqual(bobs?.author.id, carols?.author.id)
        assert.strictEqual(bobs?.correlationId, bobsSend, "bob's copy comes back to B with his send's correlation id")
        assert.deepStrictEqual(pendingOf(withBobs.messages), ['Retries?:false', 'Mine first:false', 'Ask the scout:false'])

        const followed: Array<string> = []
        while (followed.length < 2) {
          const event = yield* Queue.take(live)
          for (const message of event._tag === 'Snapshot' ? event.messages : [event.message]) followed.push(message.correlationId)
        }
        assert.deepStrictEqual(followed, ['send:carol-tab:1', bobsSend], "the live copies carry each send's correlation id too")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    60_000,
  )
})
