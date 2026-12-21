import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { builtin } from '@notrecode/runtime'
import { messagesWatch, presenceGet, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
// The presence plugin, by path: federation routes its operations by id and takes no package dependency on it.
import { type PresenceView, presenceIdOf, presenceLeave, presenceList, presenceWatch } from '../../presence/src/contracts/heartbeat.ts'
import { presenceChanged, presenceOverview, presenceSetStatus, presenceTyping } from '../../presence/src/contracts/views.ts'
import { makePresencePlugin } from '../../presence/src/plugin.ts'
import { Invitation, capabilitiesAccept, capabilitiesGrant } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, overTheWire } from './harness.ts'

/**
 * Multiplayer M75: Invisible holds across installations. Bob co-edits A's thread from B, so his lease lives on A (M49); A
 * never learns B's choices, so B marks each heartbeat it forwards for an Invisible bob as shown to him only, and sends his
 * keystrokes as never started. Alice, Invisible on A, is left out of the view A answers bob with, as for any reader.
 */

const presenceBuiltin = builtin({
  id: 'presence',
  description: 'Presence.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [makePresencePlugin()],
})

const startShared = Effect.gen(function* () {
  const a = yield* startAgentInstallation({ name: 'a', turns: [{ text: ['ready'] }], builtins: [presenceBuiltin] })
  const b = yield* startAgentInstallation({ name: 'b', turns: [{ text: ['ready'] }], builtins: [presenceBuiltin] })
  const alice = yield* a.participant('alice')
  const bob = yield* b.participant('bob')
  const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared composer' }).pipe(as(alice))
  const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
  const invitation = yield* a.kernel
    .invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.list', 'messages.watch', 'messages.send'], ttlMs: 3_600_000 })
    .pipe(as(alice))
  yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

  return { a, b, alice, bob, thread, resource }
})

const watching = (view: PresenceView): ReadonlyArray<string> => [...new Set(view.watchers.map(watcher => watcher.participant))].sort()

describe('federation: Invisible holds on the installation hosting a shared thread (multiplayer M75)', () => {
  it.live(
    'bob, Invisible on B, leaves no trace on A: not in its header, rows or typing line; he still sees alice there',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared
        yield* shared.a.kernel.invoke(presenceWatch, { thread: shared.thread.id, via: 'web', session: 'alice-tab' }).pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(as(shared.bob))

        const beat = yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        assert.deepStrictEqual(watching(beat), [presenceIdOf(shared.alice), presenceIdOf(shared.bob)].sort(), 'bob still sees alice, and himself')
        assert.deepStrictEqual(
          beat.watchers.filter(watcher => watcher.participant === presenceIdOf(shared.bob)).map(watcher => watcher.invisible),
          [true],
          'marked, so his page shows "Invisible" and keeps his composer to himself',
        )
        const typing = yield* shared.b.kernel.invoke(presenceTyping, { thread: shared.resource, typing: true }).pipe(as(shared.bob))
        assert.isFalse(typing.typing, 'his keystrokes never start a typing flag on A')

        const onHost = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(watching(onHost), [presenceIdOf(shared.alice)], "alice's header on A shows nobody else")
        const live = yield* shared.a.kernel
          .stream(presenceChanged, { thread: shared.thread.id })
          .pipe(Stream.provideService(CurrentInvocation, invocationOf(shared.alice)), Stream.runHead, Effect.timeout('5 seconds'))
        assert.deepStrictEqual(Option.map(live, watching), Option.some([presenceIdOf(shared.alice)]))
        const rows = yield* shared.a.kernel
          .stream(presenceOverview, {})
          .pipe(Stream.provideService(CurrentInvocation, invocationOf(shared.alice)), Stream.runHead, Effect.timeout('5 seconds'))
        assert.deepStrictEqual(
          Option.map(rows, overview => overview.threads.flatMap(row => row.watchers.map(watcher => watcher.participant))),
          Option.some([]),
          'no row face, no typing dot',
        )

        // Visible again: his next heartbeat goes unmarked, and alice sees him.
        yield* shared.b.kernel.invoke(presenceSetStatus, { status: 'visible' }).pipe(as(shared.bob))
        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        const back = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(watching(back), [presenceIdOf(shared.alice), presenceIdOf(shared.bob)].sort())
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'bob, Invisible on B, stays hidden on A once his tab hides: his lease is gone, his open thread is not',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared
        yield* shared.a.kernel.invoke(presenceWatch, { thread: shared.thread.id, via: 'web', session: 'alice-tab' }).pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(as(shared.bob))
        // His page: the thread followed live from B (a watch A counts as having it open), and one heartbeat.
        const opened = yield* Queue.unbounded<unknown>()
        yield* shared.b.kernel.stream(messagesWatch, { thread: shared.resource }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.bob)),
          Stream.runForEach(event => Queue.offer(opened, event)),
          Effect.forkScoped,
        )
        yield* Queue.take(opened).pipe(Effect.timeout('5 seconds'))
        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        // He switches to his game: the hidden tab leaves its lease, and the thread stays open behind it.
        yield* shared.b.kernel.invoke(presenceLeave, { thread: shared.resource, session: 'bob-tab' }).pipe(as(shared.bob))

        const onHost = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(watching(onHost), [presenceIdOf(shared.alice)], 'no "watching" face for him on A while his thread is open')
        const live = yield* shared.a.kernel
          .stream(presenceChanged, { thread: shared.thread.id })
          .pipe(Stream.provideService(CurrentInvocation, invocationOf(shared.alice)), Stream.runHead, Effect.timeout('5 seconds'))
        assert.deepStrictEqual(Option.map(live, watching), Option.some([presenceIdOf(shared.alice)]), 'nor in the header alice follows')

        // Visible again: his next heartbeat shows him, and so does his open thread once that tab hides again.
        yield* shared.b.kernel.invoke(presenceSetStatus, { status: 'visible' }).pipe(as(shared.bob))
        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        yield* shared.b.kernel.invoke(presenceLeave, { thread: shared.resource, session: 'bob-tab' }).pipe(as(shared.bob))
        const back = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(watching(back), [presenceIdOf(shared.alice), presenceIdOf(shared.bob)].sort())
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'alice, Invisible on A, is in no view A answers bob with: his heartbeat nor the header he follows from B',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared
        yield* shared.a.kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(presenceWatch, { thread: shared.thread.id, via: 'web', session: 'alice-tab' }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(presenceTyping, { thread: shared.thread.id, typing: true }).pipe(as(shared.alice))

        const beat = yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        assert.deepStrictEqual(watching(beat), [presenceIdOf(shared.bob)], 'a peer installation reads no trace of her')
        const views = yield* Queue.unbounded<PresenceView>()
        yield* shared.b.kernel.stream(presenceChanged, { thread: shared.resource }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.bob)),
          Stream.runForEach(view => Queue.offer(views, view)),
          Effect.forkScoped,
        )
        const first = yield* Queue.take(views).pipe(Effect.timeout('5 seconds'))
        assert.deepStrictEqual(watching(first), [presenceIdOf(shared.bob)], "so bob's composer never binds on her account")

        const own = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(watching(own), [presenceIdOf(shared.alice), presenceIdOf(shared.bob)].sort(), 'she still sees bob')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'alice, Invisible on A with the thread open, is not among the watchers A answers a peer’s presence.get with',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared
        yield* shared.a.kernel.invoke(presenceSetStatus, { status: 'invisible' }).pipe(as(shared.alice))
        // Her page's live view of the thread: a `messages.watch` subscription the threads plugin counts as watching.
        const opened = yield* Queue.unbounded<unknown>()
        yield* shared.a.kernel.stream(messagesWatch, { thread: shared.thread.id }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.alice)),
          Stream.runForEach(event => Queue.offer(opened, event)),
          Effect.forkScoped,
        )
        yield* Queue.take(opened).pipe(Effect.timeout('5 seconds'))

        const raw = yield* shared.b.kernel.invoke(presenceGet, { thread: shared.resource }).pipe(as(shared.bob))
        assert.deepStrictEqual(
          raw.watchers.map(watcher => watcher.id),
          [],
          'the host answers another installation without her',
        )
        assert.strictEqual(raw.state, 'unattended', 'nor does she make it attended')
        const listed = yield* shared.b.kernel.invoke(presenceList, { thread: shared.resource }).pipe(as(shared.bob))
        assert.notInclude(watching(listed), presenceIdOf(shared.alice), "bob's header on B")

        // The host's own in-process readers (the inbox's "is she watching") still count her.
        const own = yield* shared.a.kernel.invoke(presenceGet, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(
          own.watchers.map(watcher => watcher.id),
          [shared.alice.id],
        )

        // Visible again: the peer reads her as before.
        yield* shared.a.kernel.invoke(presenceSetStatus, { status: 'visible' }).pipe(as(shared.alice))
        const back = yield* shared.b.kernel.invoke(presenceGet, { thread: shared.resource }).pipe(as(shared.bob))
        assert.deepStrictEqual(
          back.watchers.map(watcher => watcher.id),
          [shared.alice.id],
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )
})
