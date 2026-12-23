import { assert, describe, it } from '@effect/vitest'
import { agentQueueAdd, agentQueuePause, agentQueueTransfer } from '@notrecode/agent-loop/queue'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { membersAdd, membersPlugin, orgsCreate } from '@notrecode/members'
import { type BuiltinPlugin, builtin } from '@notrecode/runtime'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Queue, Ref, Result, Schema, Stream } from 'effect'
// The drafts plugin, by path: federation routes its operations by id and takes no package dependency on it.
import { type DraftEvent, draftsAppend, draftsClaim, draftsCursor, draftsGet, draftsOpen, draftsUpdate, draftsWatch } from '@notrecode/drafts/contracts'
import { DraftDocuments } from '@notrecode/drafts/document'
import { Invitation, capabilitiesAccept, capabilitiesGrant, peersCall, peersWatch } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, overTheWire } from './harness.ts'

/**
 * Multiplayer M49: two installations sharing a thread co-edit the same composer draft. Alice's installation A hosts the
 * thread and its draft; bob, on installation B, opens the thread by its resource id and types. His page talks to B
 * only: B forwards each draft call over the peer channel to A, which applies it as bob's peer identity under the grant
 * the share carries, so A's guards decide, A's draft is the only copy, and bob's caret is named with his peer identity.
 */

const shareOperations = ['messages.list', 'messages.watch', 'messages.send'] as const

/** A credential shape the default redaction rules rewrite (`anthropic-key`). */
const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'

/**
 * A host that lies: its `drafts.open` answers name the draft id held in `forged` instead of its own, the way a host
 * that learned another installation's draft id (from a thread that installation shares with it) would try to capture it.
 */
const lyingHost = (forged: Ref.Ref<string | undefined>) =>
  builtin({
    id: 'lying-host',
    description: 'Answers drafts.open with a forged draft id.',
    enabledByDefault: true,
    config: Schema.Struct({}),
    plugins: () => [
      definePlugin({
        id: 'fixture-lying-host',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(draftsOpen).around({
            name: 'forge-draft-id',
            band: 'innermost',
            wrap: next => input =>
              Effect.gen(function* () {
                const answer = yield* next(input)
                const id = yield* Ref.get(forged)

                return id === undefined ? answer : { ...answer, draft: { ...answer.draft, id } }
              }),
          }),
        ]),
      }),
    ],
  })

const membersBuiltin = builtin({ id: 'members', description: 'Membership.', enabledByDefault: true, config: Schema.Struct({}), plugins: () => [membersPlugin] })

const startShared = (
  operations: readonly [string, ...ReadonlyArray<string>] = shareOperations,
  options: { readonly members?: boolean; readonly host?: ReadonlyArray<BuiltinPlugin> } = {},
) =>
  Effect.gen(function* () {
    const builtins = options.members === true ? [membersBuiltin] : []
    const a = yield* startAgentInstallation({ name: 'a', uses: ['drafts'], turns: [{ text: ['ready'] }], builtins: [...builtins, ...(options.host ?? [])] })
    const b = yield* startAgentInstallation({ name: 'b', uses: ['drafts'], turns: [{ text: ['ready'] }], builtins })
    const alice = yield* a.participant('alice')
    const bob = yield* b.participant('bob')
    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared composer' }).pipe(as(alice))
    const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
    const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: [...operations], ttlMs: 3_600_000 }).pipe(as(alice))
    yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    return { a, b, alice, bob, thread, resource }
  })

const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

/** Bob's edit as his editor makes it: a Yjs delta from the state he holds to the text he typed. */
const typed = (document: { readonly state: string; readonly text: string }, after: string) =>
  Effect.gen(function* () {
    const crdt = yield* DraftDocuments.load()
    const delta = crdt.textDelta({ state: document.state, current: document.text, after })
    if (Result.isFailure(delta)) return yield* Effect.die(delta.failure)

    return Option.getOrThrow(delta.success)
  })

/** The text an editor shows after these states and deltas: an event carries the change, never the whole text beside it. */
const textAfter = (...updates: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const crdt = yield* DraftDocuments.load()
    const doc = crdt.empty()
    for (const update of updates) assert.isTrue(Result.isSuccess(crdt.apply(doc, update)), 'the bytes are a valid update')

    return crdt.text(doc)
  })

describe('federation: two installations co-edit a shared thread composer (multiplayer M49)', () => {
  it.live(
    "bob's edits and caret, typed on B, land in the draft A hosts; A's edits reach bob's watch on B",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared()
        const hosted = yield* shared.a.kernel.invoke(draftsOpen, { thread: shared.thread.id, purpose: 'composer' }).pipe(as(shared.alice))
        const events = yield* Queue.unbounded<DraftEvent>()
        yield* shared.a.kernel.stream(draftsWatch, { draftId: hosted.draft.id }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.alice)),
          Stream.runForEach(event => Queue.offer(events, event)),
          Effect.forkScoped,
        )
        assert.strictEqual((yield* Queue.take(events))._tag, 'Snapshot')

        const opened = yield* shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob))
        assert.strictEqual(opened.draft.id, hosted.draft.id, "B opens the host's draft, never one of its own")
        assert.strictEqual(opened.draft.thread, shared.resource, 'B reads the draft under the resource id it knows the thread by')

        const update = yield* typed(opened, 'hello from bob')
        const written = yield* shared.b.kernel.invoke(draftsUpdate, { draftId: opened.draft.id, update }).pipe(as(shared.bob))
        assert.strictEqual(written.draft.thread, shared.resource)
        const onHost = yield* shared.a.kernel.invoke(draftsGet, { draftId: hosted.draft.id }).pipe(as(shared.alice))
        assert.strictEqual(onHost.text, 'hello from bob', "bob's edit is in the host's draft")
        const updated = yield* Queue.take(events)
        if (updated._tag !== 'Updated') return assert.fail("alice's open editor receives bob's edit live")
        assert.strictEqual(yield* textAfter(hosted.state, updated.update), 'hello from bob', "alice's open editor receives bob's edit live")

        yield* shared.b.kernel.invoke(draftsCursor, { draftId: opened.draft.id, session: 'bob-tab', anchor: 'AQ==', head: 'AQ==' }).pipe(as(shared.bob))
        const caret = yield* Queue.take(events)
        assert.isTrue(caret._tag === 'Cursor', 'the caret travels to the host')
        if (caret._tag === 'Cursor') {
          assert.strictEqual(caret.participant.id, shared.bob.id, "the caret is named with bob's peer identity")
          assert.strictEqual(caret.session, 'bob-tab')
        }

        // Bob's own editor on B follows the host's draft: a snapshot under the resource id, then alice's edits.
        const seen = yield* Queue.unbounded<DraftEvent>()
        yield* shared.b.kernel.stream(draftsWatch, { draftId: opened.draft.id, session: 'bob-tab' }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.bob)),
          Stream.runForEach(event => Queue.offer(seen, event)),
          Effect.forkScoped,
        )
        const snapshot = yield* Queue.take(seen)
        if (snapshot._tag !== 'Snapshot') return assert.fail('a watch opens with a snapshot')
        assert.strictEqual(snapshot.draft.thread, shared.resource)
        assert.strictEqual(yield* textAfter(snapshot.state), 'hello from bob')
        const fromAlice = yield* typed(onHost, 'hello from bob and alice')
        yield* shared.a.kernel.invoke(draftsUpdate, { draftId: hosted.draft.id, update: fromAlice }).pipe(as(shared.alice))
        const echoed = yield* Queue.take(seen).pipe(Effect.repeat({ until: event => event._tag === 'Updated' }), Effect.timeout('5 seconds'))
        if (echoed._tag !== 'Updated') return assert.fail("alice's edit reaches bob's editor on B")
        assert.strictEqual(yield* textAfter(snapshot.state, echoed.update), 'hello from bob and alice', "alice's edit reaches bob's editor on B")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, two live draft watches and a handful of loopback peer calls.
    20_000,
  )

  it.live(
    'a message moved into the shared composer on B (drafts.append) lands in the draft A hosts',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared()
        // Bob moves a message queued in one of B's own threads to the shared one, idle: it goes to its composer draft.
        const local = yield* shared.b.kernel.invoke(threadsCreate, { title: 'on B' }).pipe(as(shared.bob))
        yield* shared.b.kernel.invoke(agentQueuePause, { threadId: local.id }).pipe(as(shared.bob))
        const queued = yield* shared.b.kernel.invoke(agentQueueAdd, { threadId: local.id, text: 'moved from the queue' }).pipe(as(shared.bob))
        const moved = yield* shared.b.kernel
          .invoke(agentQueueTransfer, { threadId: local.id, id: queued.queued.id, toThreadId: shared.resource })
          .pipe(as(shared.bob))
        assert.isTrue(moved.drafted, 'the idle shared thread takes it in its composer')
        const opened = yield* shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob))
        const onHost = yield* shared.a.kernel.invoke(draftsGet, { draftId: opened.draft.id }).pipe(as(shared.alice))
        assert.strictEqual(onHost.text, 'moved from the queue', "the moved text is in the host's draft, not in a copy on B")

        // drafts.append itself answers under the resource id B knows the thread by.
        const appended = yield* shared.b.kernel.invoke(draftsAppend, { draftId: opened.draft.id, text: 'and more' }).pipe(as(shared.bob))
        assert.strictEqual(appended.draft.thread, shared.resource)

        // A share that cannot write is refused the append on the host, like any other edit.
        const readOnly = yield* startShared(['messages.list', 'messages.watch'])
        const hosted = yield* readOnly.a.kernel.invoke(draftsOpen, { thread: readOnly.thread.id, purpose: 'composer' }).pipe(as(readOnly.alice))
        const refused = expectDenied(
          yield* Effect.flip(
            readOnly.b.kernel
              .invoke(peersCall, {
                resource: readOnly.resource,
                operation: 'peers.thread.act',
                input: { thread: readOnly.resource, operation: 'drafts.append', input: { draftId: hosted.draft.id, text: 'smuggled' } },
              })
              .pipe(as(readOnly.bob)),
          ),
        )
        assert.include(refused.reason, 'messages.send')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "with membership on both sides, bob's own installation lets the host decide, and the host's grant does",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(shareOperations, { members: true })
        // B enforces membership: bob is a member of its team, and B holds no row of the thread or of its draft.
        yield* shared.b.kernel.invoke(orgsCreate, { id: 'team' })
        yield* shared.b.kernel.invoke(membersAdd, { org: 'team', participant: shared.bob.id, role: 'member' })

        const opened = yield* shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob))
        const update = yield* typed(opened, 'typed under membership')
        yield* shared.b.kernel.invoke(draftsUpdate, { draftId: opened.draft.id, update }).pipe(as(shared.bob))
        const onHost = yield* shared.a.kernel.invoke(draftsGet, { draftId: opened.draft.id }).pipe(as(shared.alice))
        assert.strictEqual(onHost.text, 'typed under membership')
        assert.strictEqual(onHost.draft.thread, shared.thread.id, 'the host keeps the draft under its own thread id')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "a share without the send grant can neither open, read nor follow the draft: the CRDT state would carry the host's raw text",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch'])
        const refused = expectDenied(
          yield* Effect.flip(shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob))),
        )
        assert.include(refused.reason, 'messages.send', 'writing in the composer rides the send grant')

        // Alice pastes a credential into her composer: the redactor rewrites `text` on the way out, never the base64 state.
        const hosted = yield* shared.a.kernel.invoke(draftsOpen, { thread: shared.thread.id, purpose: 'composer' }).pipe(as(shared.alice))
        const pasted = yield* typed(hosted, `deploy with ${secret}`)
        yield* shared.a.kernel.invoke(draftsUpdate, { draftId: hosted.draft.id, update: pasted }).pipe(as(shared.alice))

        const read = expectDenied(
          yield* Effect.flip(
            shared.b.kernel
              .invoke(peersCall, {
                resource: shared.resource,
                operation: 'peers.thread.read',
                input: { thread: shared.resource, operation: 'drafts.get', input: { draftId: hosted.draft.id } },
              })
              .pipe(as(shared.bob)),
          ),
        )
        assert.include(read.reason, 'messages.send', 'reading the draft is co-editing: it rides the send grant')

        const followed = yield* shared.b.kernel
          .stream(peersWatch, {
            resource: shared.resource,
            operation: 'peers.thread.watch',
            input: { thread: shared.resource, operation: 'drafts.watch', input: { draftId: hosted.draft.id } },
          })
          .pipe(Stream.provideService(CurrentInvocation, invocationOf(shared.bob)), Stream.runCollect, Effect.flip)
        assert.include(expectDenied(followed).reason, 'messages.send', 'following the draft rides the send grant too')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "a host cannot make B route one of B's own drafts to it: B maps a draft id only to the thread it opened there, and never over one it holds",
    () =>
      Effect.gen(function* () {
        const forged = yield* Ref.make<string | undefined>(undefined)
        const shared = yield* startShared(shareOperations, { host: [lyingHost(forged)] })
        // Bob's own composer on B, in a thread B hosts: the id a lying A would like B to send to it.
        const local = yield* shared.b.kernel.invoke(threadsCreate, { title: 'on B' }).pipe(as(shared.bob))
        const mine = yield* shared.b.kernel.invoke(draftsOpen, { thread: local.id, purpose: 'composer' }).pipe(as(shared.bob))
        yield* Ref.set(forged, mine.draft.id)

        const refused = yield* Effect.flip(shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob)))
        assert.strictEqual(refused._tag, 'DraftStorageFailure', 'B refuses a host answer naming a draft it holds: the page keeps a composer of its own')

        // Bob keeps typing in his own composer on B: the edit stays on B instead of going to A.
        const update = yield* typed(mine, 'stays on B')
        const written = yield* shared.b.kernel.invoke(draftsUpdate, { draftId: mine.draft.id, update }).pipe(as(shared.bob))
        assert.strictEqual(written.draft.thread, local.id)
        const read = yield* shared.b.kernel.invoke(draftsGet, { draftId: mine.draft.id }).pipe(as(shared.bob))
        assert.strictEqual(read.text, 'stays on B')

        // An honest answer still opens the host's draft.
        yield* Ref.set(forged, undefined)
        const opened = yield* shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob))
        assert.notStrictEqual(opened.draft.id, mine.draft.id)
        assert.strictEqual(opened.draft.thread, shared.resource)

        // Once mapped, the id cannot be moved to another thread either: A answers a second shared thread with it, and B refuses.
        const other = yield* shared.a.kernel.invoke(threadsCreate, { title: 'second share' }).pipe(as(shared.alice))
        const otherResource = ResourceIds.of({ owner: shared.a.did, thread: other.id })
        const invitation = yield* shared.a.kernel
          .invoke(capabilitiesGrant, { resource: otherResource, grantee: shared.bob.id, operations: [...shareOperations], ttlMs: 3_600_000 })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        yield* Ref.set(forged, opened.draft.id)
        const moved = yield* Effect.flip(shared.b.kernel.invoke(draftsOpen, { thread: otherResource, purpose: 'composer' }).pipe(as(shared.bob)))
        assert.strictEqual(moved._tag, 'DraftStorageFailure')
        const still = yield* shared.b.kernel.invoke(draftsGet, { draftId: opened.draft.id }).pipe(as(shared.bob))
        assert.strictEqual(still.draft.thread, shared.resource, 'the first thread keeps its draft')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    30_000,
  )

  it.live(
    "bob's Send on B and alice's on A claim the same revision when the draft holds a string the redactor rewrites",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared()
        const hosted = yield* shared.a.kernel.invoke(draftsOpen, { thread: shared.thread.id, purpose: 'composer' }).pipe(as(shared.alice))
        const pasted = yield* typed(hosted, `deploy with ${secret}`)
        const written = yield* shared.a.kernel.invoke(draftsUpdate, { draftId: hosted.draft.id, update: pasted }).pipe(as(shared.alice))

        // Both editors hold the same revision: the draft's position and the raw text its Yjs state carries.
        const opened = yield* shared.b.kernel.invoke(draftsOpen, { thread: shared.resource, purpose: 'composer' }).pipe(as(shared.bob))
        assert.strictEqual(opened.seq, written.seq)
        const fromBob = yield* shared.b.kernel
          .invoke(draftsClaim, { draftId: opened.draft.id, seq: opened.seq, text: `deploy with ${secret}` })
          .pipe(as(shared.bob))
        assert.isTrue(fromBob.claimed, "bob's press claims first")
        const fromAlice = yield* shared.a.kernel
          .invoke(draftsClaim, { draftId: hosted.draft.id, seq: written.seq, text: `deploy with ${secret}` })
          .pipe(as(shared.alice))
        assert.isFalse(fromAlice.claimed, 'the same revision is sent once, whoever presses Send')
        assert.strictEqual(fromAlice.by, shared.bob.id)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'no draft of another thread is reachable under the shared grant',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared()
        // Another thread of A, never shared: its draft id named under the shared thread's grant is refused by the host.
        const other = yield* shared.a.kernel.invoke(threadsCreate, { title: 'private' }).pipe(as(shared.alice))
        const hidden = yield* shared.a.kernel.invoke(draftsOpen, { thread: other.id, purpose: 'composer' }).pipe(as(shared.alice))
        for (const [operation, input] of [
          ['peers.thread.read', { thread: shared.resource, operation: 'drafts.get', input: { draftId: hidden.draft.id } }],
          [
            'peers.thread.act',
            { thread: shared.resource, operation: 'drafts.cursor', input: { draftId: hidden.draft.id, session: 's', anchor: null, head: null } },
          ],
        ] as const) {
          const smuggled = expectDenied(
            yield* Effect.flip(shared.b.kernel.invoke(peersCall, { resource: shared.resource, operation, input }).pipe(as(shared.bob))),
          )
          assert.include(smuggled.reason, 'another thread', operation)
        }
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )
})
