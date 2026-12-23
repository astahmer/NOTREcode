import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { builtin } from '@notrecode/runtime'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
// The presence plugin, by path: federation routes its operations by id and takes no package dependency on it.
import { type PresenceView, presenceIdOf, presenceLeave, presenceList, presenceWatch } from '@notrecode/presence/contracts'
import { presenceChanged, presenceOverview, presenceTyping } from '@notrecode/presence/contracts/views'
import { makePresencePlugin } from '@notrecode/presence'
import { Invitation, capabilitiesAccept, capabilitiesGrant, identitiesEnsure } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, overTheWire } from './harness.ts'

/**
 * Multiplayer M49: the shared composer binds once two people watch the thread, so two installations co-editing a draft
 * must see each other there. Bob, on B, holds a share that lets him write in A's thread: his tab's lease goes to A, which
 * hosts the thread, and he follows A's view of who is there. A share that only reads keeps bob's lease on B, as before.
 */

const presenceBuiltin = builtin({
  id: 'presence',
  description: 'Presence.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [makePresencePlugin()],
})

const startShared = (operations: readonly [string, ...ReadonlyArray<string>]) =>
  Effect.gen(function* () {
    const a = yield* startAgentInstallation({ name: 'a', turns: [{ text: ['ready'] }], builtins: [presenceBuiltin] })
    const b = yield* startAgentInstallation({ name: 'b', turns: [{ text: ['ready'] }], builtins: [presenceBuiltin] })
    const alice = yield* a.participant('alice')
    const bob = yield* b.participant('bob')
    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared composer' }).pipe(as(alice))
    const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
    const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: [...operations], ttlMs: 3_600_000 }).pipe(as(alice))
    yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    return { a, b, alice, bob, thread, resource }
  })

const watching = (view: PresenceView): ReadonlyArray<string> => [...new Set(view.watchers.map(watcher => watcher.participant))].sort()

describe('federation: people co-editing a shared thread see each other on its host (multiplayer M49)', () => {
  it.live(
    "bob's lease, sent to B, lands on A; his view of the thread is A's, under the resource id; leaving clears it there",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch', 'messages.send'])
        yield* shared.a.kernel.invoke(presenceWatch, { thread: shared.thread.id, via: 'web', session: 'alice-tab' }).pipe(as(shared.alice))

        const beat = yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        assert.strictEqual(beat.thread, shared.resource, 'B reads the answer under the resource id it knows the thread by')
        assert.strictEqual(beat.self.participant, presenceIdOf(shared.bob), "the host names the lease with bob's peer identity")
        assert.deepStrictEqual(watching(beat), [presenceIdOf(shared.alice), presenceIdOf(shared.bob)].sort(), 'bob sees alice, who watches on A')

        const onHost = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.include(watching(onHost), presenceIdOf(shared.bob), "alice's page on A sees bob, so her composer binds")

        const views = yield* Queue.unbounded<PresenceView>()
        yield* shared.b.kernel.stream(presenceChanged, { thread: shared.resource }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.bob)),
          Stream.runForEach(view => Queue.offer(views, view)),
          Effect.forkScoped,
        )
        const first = yield* Queue.take(views).pipe(Effect.timeout('5 seconds'))
        assert.strictEqual(first.thread, shared.resource)
        assert.deepStrictEqual(watching(first), [presenceIdOf(shared.alice), presenceIdOf(shared.bob)].sort(), "bob's composer sees two people, so it binds")

        const left = yield* shared.b.kernel.invoke(presenceLeave, { thread: shared.resource, session: 'bob-tab' }).pipe(as(shared.bob))
        assert.isTrue(left.left)
        assert.strictEqual(left.thread, shared.resource)
        const after = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.notInclude(watching(after), presenceIdOf(shared.bob), 'leaving on B ends the lease on A')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "a page a program drives on B under bob's sign-in never shows bob on A; his own page still does, with both open",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch', 'messages.send'])
        const driven = withInvocation({ ...invocationOf(shared.bob), channel: 'automation' })
        const onHost = shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice), Effect.map(watching))
        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'driven-tab' }).pipe(driven)
        assert.deepStrictEqual(yield* onHost, [], 'the driven page keeps no lease on A')

        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'driven-tab' }).pipe(driven)
        yield* shared.b.kernel.invoke(presenceLeave, { thread: shared.resource, session: 'bob-tab' }).pipe(driven)
        assert.deepStrictEqual(yield* onHost, [presenceIdOf(shared.bob)], "bob's own page is still there")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "bob typing on B reads as typing on A, where alice's page draws the typing line",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch', 'messages.send'])
        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        const typing = yield* shared.b.kernel.invoke(presenceTyping, { thread: shared.resource, typing: true }).pipe(as(shared.bob))
        assert.strictEqual(typing.thread, shared.resource, 'B reads the answer under the resource id')
        assert.isTrue(typing.typing)

        // Alice's typing line reads her page's overview on A: bob's row there is marked typing.
        const typists = (overview: typeof presenceOverview.output.Type) =>
          (overview.threads.find(row => row.thread === shared.thread.id)?.watchers ?? [])
            .filter(watcher => watcher.typing === true)
            .map(watcher => watcher.participant)
        const seen = yield* shared.a.kernel.stream(presenceOverview, {}).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.alice)),
          Stream.filter(overview => typists(overview).length > 0),
          Stream.runHead,
          Effect.timeout('5 seconds'),
        )
        assert.deepStrictEqual(
          seen.pipe(
            Option.map(typists),
            Option.getOrElse(() => []),
          ),
          [presenceIdOf(shared.bob)],
          'bob types in the composer alice sees',
        )

        yield* shared.b.kernel.invoke(presenceTyping, { thread: shared.resource, typing: false }).pipe(as(shared.bob))
        const stopped = yield* shared.a.kernel
          .stream(presenceOverview, {})
          .pipe(Stream.provideService(CurrentInvocation, invocationOf(shared.alice)), Stream.runHead, Effect.timeout('5 seconds'))
        assert.deepStrictEqual(
          stopped.pipe(
            Option.map(typists),
            Option.getOrElse(() => []),
          ),
          [],
          'his send stops it there',
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'a person B knows by its own id (a web sign-in), signing with the key B keeps for them, co-edits on A as well',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch', 'messages.send'])
        // Sam signs in to B's web page as `sam`, not as a did: B signs his peer calls with the key it keeps under that name.
        const key = yield* shared.b.kernel.invoke(identitiesEnsure, { name: 'sam' })
        const sam = { id: 'sam', kind: 'human' as const }
        const invitation = yield* shared.a.kernel
          .invoke(capabilitiesGrant, {
            resource: shared.resource,
            grantee: key.did,
            operations: ['messages.list', 'messages.watch', 'messages.send'],
            ttlMs: 3_600_000,
          })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

        yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'sam-tab' }).pipe(as(sam))
        yield* shared.b.kernel.invoke(presenceTyping, { thread: shared.resource, typing: true }).pipe(as(sam))
        const onHost = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(
          watching(onHost),
          [presenceIdOf({ id: key.did, installation: shared.b.did })],
          "sam's lease is on A, under the key B signs his calls with, as B's (PR #82 review 2, point 3)",
        )
        const typing = yield* shared.b.kernel.invoke(presenceTyping, { thread: shared.resource, typing: false }).pipe(as(sam))
        assert.strictEqual(typing.thread, shared.resource, 'his typing went to A too, answered under the resource id')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'a co-editor from another installation only edits on the host: his Present and Take over are refused',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch', 'messages.send'])
        const alone = yield* shared.b.kernel
          .invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab', presenting: true })
          .pipe(as(shared.bob))
        assert.isFalse(alone.self.presenting, 'nobody presents, yet bob cannot start presenting on the host')

        const presenting = yield* shared.a.kernel
          .invoke(presenceWatch, { thread: shared.thread.id, via: 'web', session: 'alice-tab', presenting: true })
          .pipe(as(shared.alice))
        assert.isTrue(presenting.self.presenting, 'alice, on her own installation, presents')
        const takeOver = yield* shared.b.kernel
          .invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab', presenting: true, takeOver: true })
          .pipe(as(shared.bob))
        assert.isFalse(takeOver.self.presenting, 'bob cannot take over')
        const onHost = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.deepStrictEqual(
          onHost.watchers.filter(watcher => watcher.presenting).map(watcher => watcher.participant),
          [presenceIdOf(shared.alice)],
          "alice's presentation goes on",
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "a share that cannot write keeps bob's lease on B, as before: the host never hears of it",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared(['messages.list', 'messages.watch'])
        const beat = yield* shared.b.kernel.invoke(presenceWatch, { thread: shared.resource, via: 'web', session: 'bob-tab' }).pipe(as(shared.bob))
        assert.deepStrictEqual(watching(beat), [presenceIdOf(shared.bob)], "B's own lease, alone")
        const onHost = yield* shared.a.kernel.invoke(presenceList, { thread: shared.thread.id }).pipe(as(shared.alice))
        assert.notInclude(watching(onHost), presenceIdOf(shared.bob))
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )
})
