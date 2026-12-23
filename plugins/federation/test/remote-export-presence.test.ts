import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { builtin } from '@notrecode/runtime'
import {
  type MessagesEvent,
  ThreadExport,
  messagesSend,
  messagesWatch,
  presenceGet,
  threadsArchiveHolds,
  threadsCreate,
  threadsExport,
  threadsFork,
  threadsList,
} from '@notrecode/threads/contracts'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Invitation, capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke, peersCall } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { type AgentInstallationOptions, startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, messageCounts, overTheWire, text } from './harness.ts'

/** A credential shape the default rules know: it must never leave A as typed. */
const secret = 'sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2'
const redacted = '[redacted:anthropic-key]'

const NoConfig = Schema.Struct({})

/** What a share carries unless a test narrows it: the read grant, which the extra reads of a thread ride on. */
const defaultOperations = ['messages.list'] as const

const holdReason = `the archive waits on a key ${secret} only this installation knows`

/**
 * A plugin holding unfinished work on a thread, as the goals and agent-loop plugins do through the same seam: only A
 * loads it, so B has no hold of its own to answer with.
 */
const holdingBuiltin = builtin({
  id: 'test-holds',
  description: 'A hold on every thread, to prove whose holds a peer reads.',
  enabledByDefault: true,
  config: NoConfig,
  plugins: () => [
    definePlugin({
      id: 'test-holds',
      version: '0.0.0',
      operations: [],
      setup: Effect.succeed([
        whenLoaded(
          contribute(threadsArchiveHolds).finalize({
            name: 'hold',
            map: output => Effect.succeed({ holds: [...output.holds, { by: 'test-holds', reason: holdReason, hint: 'release it here, then archive' }] }),
          }),
        ),
      ]),
    }),
  ],
})

/**
 * A on its own runtime and B on its own runtime, both with the native threads plugin, and one thread of A shared with B's
 * bob under `operations` (by default only the read grant). `fork` makes the shared thread a fork of another thread of A,
 * so the export has a lineage pointer to a thread nobody shared.
 */
const startShared = (options: { readonly operations?: readonly [string, ...ReadonlyArray<string>]; readonly holds?: boolean; readonly fork?: boolean } = {}) =>
  Effect.gen(function* () {
    const host: AgentInstallationOptions = { name: 'a', turns: [{ text: ['ready'] }] }
    // Only the host loads the holding plugin: the peer has no hold of its own to answer with.
    const a = yield* startAgentInstallation(options.holds === true ? { ...host, builtins: [holdingBuiltin] } : host)
    const b = yield* startAgentInstallation({ name: 'b', turns: [{ text: ['ready'] }] })
    const alice = yield* a.participant('alice')
    const bob = yield* b.participant('bob')
    const source = yield* a.kernel.invoke(threadsCreate, { title: 'shared export' }).pipe(as(alice))
    const thread = options.fork === true ? yield* a.kernel.invoke(threadsFork, { threadId: source.id }).pipe(as(alice)) : source
    const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
    const invitation = yield* a.kernel
      .invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: [...(options.operations ?? defaultOperations)], ttlMs: 3_600_000 })
      .pipe(as(alice))
    yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    return { a, b, alice, bob, source, thread, resource, invitation }
  })

/** The refusal a call failed with; a test that expected a denial reads its reason and author. */
const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

const bodiesOf = (document: ThreadExport): ReadonlyArray<string> =>
  document.messages.map(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(''))

describe('federation: a shared thread exports and reads presence on its host', () => {
  it.live(
    'threads.export and presence.get answer from the host that holds the thread, named by its resource id',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({ fork: true })
        yield* shared.a.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text('first message')] }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text(`the config holds ${secret} today`)] }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text('third message')] }).pipe(as(shared.alice))
        // A thread nobody shared, and a row of B's own: neither may reach the answer, and the bare ids must stay local.
        const unshared = yield* shared.a.kernel.invoke(threadsCreate, { title: 'private notes' }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(messagesSend, { thread: unshared.id, parts: [text('private only')] }).pipe(as(shared.alice))
        const local = yield* shared.b.kernel.invoke(threadsCreate, { title: 'local notes' }).pipe(as(shared.bob))
        yield* shared.b.kernel.invoke(messagesSend, { thread: local.id, parts: [text('local only')] }).pipe(as(shared.bob))
        // Alice watches on the host: presence must answer the host's own attendees, not the reader's.
        const events = yield* Queue.unbounded<MessagesEvent>()
        yield* shared.a.kernel.stream(messagesWatch, { thread: shared.thread.id }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.alice)),
          Stream.runForEach(event => Queue.offer(events, event)),
          Effect.forkScoped,
        )
        // The snapshot: the subscription is registered, so presence on the host reports her.
        yield* Queue.take(events)

        const exported = yield* shared.b.kernel.invoke(threadsExport, { threadId: shared.resource }).pipe(as(shared.bob))
        assert.strictEqual(exported.format, 'notrecode.threads.export')
        assert.strictEqual(exported.version, 1, "the host's export version")
        assert.strictEqual(exported.thread.id, shared.resource, 'the thread is named by the shared resource id')
        assert.deepStrictEqual(
          exported.messages.map(message => message.seq),
          [1, 2, 3],
          "the host's message order",
        )
        assert.isTrue(
          exported.messages.every(message => message.thread === shared.resource),
          'every message names the shared resource id',
        )
        assert.deepStrictEqual(bodiesOf(exported), ['first message', `the config holds ${redacted} today`, 'third message'])
        assert.notInclude(JSON.stringify(exported), secret, 'the credential never leaves the host')
        assert.isNull(exported.thread.forkedFrom, 'a pointer to a thread nobody shared is left out')
        const answer = JSON.stringify(exported)
        assert.notInclude(answer, shared.source.id, "the host's own thread id is not a rewrite target and not carried")
        assert.notInclude(answer, unshared.id, 'a thread nobody shared is not named either')

        const presence = yield* shared.b.kernel.invoke(presenceGet, { thread: shared.resource }).pipe(as(shared.bob))
        assert.strictEqual(presence.thread, shared.resource, 'presence names the shared resource')
        assert.strictEqual(presence.state, 'attended', "the host's own watcher makes it attended")
        assert.deepStrictEqual(
          presence.watchers.map(watcher => watcher.id),
          [shared.alice.id],
          'the host answers who watches there',
        )
        assert.strictEqual(presence.watchers[0]?.installation, shared.a.did)

        // B keeps no copy: the shared thread is listed from its host, and B stores neither a thread nor a message row.
        const listed = yield* shared.b.kernel.invoke(threadsList, {}).pipe(as(shared.bob))
        assert.deepStrictEqual(
          listed.threads.filter(thread => !thread.id.startsWith('notre://')).map(thread => thread.id),
          [local.id],
          'the read left no local shadow of the shared thread',
        )
        assert.deepStrictEqual(
          listed.threads.filter(thread => thread.id.startsWith('notre://')).map(thread => thread.id),
          [shared.resource],
          'the shared thread is listed under its resource id, from its host',
        )
        assert.strictEqual(yield* messageCounts(shared.b.databasePath), 1, 'the read stored no message of its own')
        const ownExport = yield* shared.b.kernel.invoke(threadsExport, { threadId: local.id }).pipe(as(shared.bob))
        assert.strictEqual(ownExport.thread.id, local.id, 'a bare id answers this installation own row')
        assert.deepStrictEqual(bodiesOf(ownExport), ['local only'])
        const missing = yield* Effect.flip(shared.b.kernel.invoke(threadsExport, { threadId: shared.thread.id }).pipe(as(shared.bob)))
        assert.strictEqual(missing._tag, 'ThreadNotFound', 'the host bare id names nothing here, so nothing routes by it')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, one live watch on the host and a loopback peer call.
    15_000,
  )

  it.live(
    'a signed peers.thread.read answers for the shared resource even when its inner input names another thread',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const privatePlan = yield* shared.a.kernel.invoke(threadsCreate, { title: 'private plan' }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(messagesSend, { thread: privatePlan.id, parts: [text('the private plan')] }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text('the shared plan')] }).pipe(as(shared.alice))

        const answer = yield* shared.b.kernel
          .invoke(peersCall, {
            resource: shared.resource,
            operation: 'peers.thread.read',
            input: { thread: shared.resource, operation: 'threads.export', input: { threadId: privatePlan.id } },
          })
          .pipe(as(shared.bob))
        const document = Schema.decodeUnknownSync(ThreadExport)(answer)
        assert.strictEqual(document.thread.id, shared.thread.id, 'the signed resource decides the thread, not the inner input')
        assert.deepStrictEqual(bodiesOf(document), ['the shared plan'])
        assert.notInclude(JSON.stringify(document), 'the private plan')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations and one hand-crafted peer call.
    15_000,
  )

  it.live(
    'a read without the grant is refused, and so is a read whose grant was revoked',
    () =>
      Effect.gen(function* () {
        // A share without `messages.list`: the read grant is what the extra reads ride on, and sharing never includes it.
        const shared = yield* startShared({ operations: ['messages.watch'] })
        yield* shared.a.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text('not for you')] }).pipe(as(shared.alice))
        const refused = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(threadsExport, { threadId: shared.resource }).pipe(as(shared.bob))))
        assert.include(refused.by, 'federation/capability', 'the host refused before it exported anything')
        assert.include(refused.reason, 'messages.list')
        const refusedPresence = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(presenceGet, { thread: shared.resource }).pipe(as(shared.bob))))
        assert.include(refusedPresence.reason, 'messages.list', 'presence rides the same read grant')
        const carol = yield* shared.b.participant('carol')
        const noGrant = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(threadsExport, { threadId: shared.resource }).pipe(as(carol))))
        assert.include(noGrant.by, 'federation')
        assert.include(noGrant.reason, 'no capability for')

        // The owner grants reading on its own, then revokes it: the route follows the grant, not a stored copy.
        const generous = yield* shared.a.kernel
          .invoke(capabilitiesGrant, { resource: shared.resource, grantee: shared.bob.id, operations: ['messages.list'], ttlMs: 3_600_000 })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, generous))
        const exported = yield* shared.b.kernel.invoke(threadsExport, { threadId: shared.resource }).pipe(as(shared.bob))
        assert.deepStrictEqual(bodiesOf(exported), ['not for you'])

        yield* shared.a.kernel.invoke(capabilitiesRevoke, { resource: shared.resource, capabilityId: generous.capability.capability.id, confirm: true })
        const revoked = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(threadsExport, { threadId: shared.resource }).pipe(as(shared.bob))))
        assert.include(revoked.reason, 'revoked')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, two refused peer calls and one export before and after a revocation.
    15_000,
  )

  it.live(
    "threads.archiveHolds answers the host's holds only under the manage grant, with the reasons redacted",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({ holds: true })
        const refused = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(threadsArchiveHolds, { thread: shared.resource }).pipe(as(shared.bob))))
        assert.include(refused.by, 'federation/capability', 'a read share never carries the manage grant')
        assert.include(refused.reason, 'peers.thread.manage')

        // The owner grants managing on its own: sharing a thread never includes it.
        const managing = yield* shared.a.kernel
          .invoke(capabilitiesGrant, {
            resource: shared.resource,
            grantee: shared.bob.id,
            operations: ['messages.list', 'peers.thread.manage'],
            ttlMs: 3_600_000,
          })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, managing))

        const answer = yield* shared.b.kernel.invoke(threadsArchiveHolds, { thread: shared.resource }).pipe(as(shared.bob))
        assert.lengthOf(answer.holds, 1, "the host's hold, and none of the reader's")
        const hold = answer.holds[0]
        assert.strictEqual(hold?.by, 'test-holds')
        assert.include(hold?.reason ?? '', redacted, 'a hold reason is an operational detail: it leaves through the redaction rules')
        assert.notInclude(JSON.stringify(answer), secret)
        assert.include(hold?.hint ?? '', 'release it here', 'the way to release the hold travels with it')

        // A hold lives with the installation that owns the unfinished work: B answers none for its own threads.
        const local = yield* shared.b.kernel.invoke(threadsCreate, { title: 'local holds' }).pipe(as(shared.bob))
        assert.deepStrictEqual((yield* shared.b.kernel.invoke(threadsArchiveHolds, { thread: local.id }).pipe(as(shared.bob))).holds, [])
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, one refused peer call and one forwarded holds read.
    15_000,
  )
})
