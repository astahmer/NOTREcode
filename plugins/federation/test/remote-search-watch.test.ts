import { assert, describe, it } from '@effect/vitest'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { messagesSend, ThreadsStorageFailure, threadsCreate, threadsSearch, threadsWatch, type ThreadsEvent } from '@notrecode/threads/contracts'
import { type Cause, Effect, Exit, FileSystem, Path, Queue, Scope, Stream } from 'effect'
import { Invitation, capabilitiesAccept, capabilitiesGrant } from '../src/contracts.ts'
import { type InstallationOptions } from '../src/node.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { as, type Installation, invocationOf, overTheWire, startInstallation, text } from './harness.ts'

const temporaryDirectory = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix })

    return { directory, path, databasePath: (name: string) => path.join(directory, `${name}.sqlite`) }
  })

/** Two installations: `b` owns and shares, `a` is the peer that holds the capability. */
const startOwnerPeer = (options: { readonly remoteThreads?: { readonly ttlMs?: number | undefined } } = {}) =>
  Effect.gen(function* () {
    const files = yield* temporaryDirectory('notre-remote-search-watch-')
    const b = yield* startInstallation({ databasePath: files.databasePath('b') })
    const databasePath = files.databasePath('a')
    const peer: InstallationOptions =
      options.remoteThreads === undefined ? { databasePath } : { databasePath, federation: { remoteThreads: options.remoteThreads } }
    const a = yield* startInstallation(peer)

    return { a, b }
  })

/** One thread of `b`, shared with the peer participant, plus the owner-keyed id the peer sees it under. */
const shareThread = (options: {
  readonly owner: Installation
  readonly peer: Invocation['participant']
  readonly title: string
  readonly messages?: ReadonlyArray<string>
}) =>
  Effect.gen(function* () {
    const thread = yield* options.owner.kernel.invoke(threadsCreate, { title: options.title })
    for (const body of options.messages ?? []) yield* options.owner.kernel.invoke(messagesSend, { thread: thread.id, parts: [text(body)] })
    const resource = ResourceIds.of({ owner: options.owner.did, thread: thread.id })
    const invitation = yield* options.owner.kernel.invoke(capabilitiesGrant, {
      resource,
      grantee: options.peer.id,
      operations: ['messages.list', 'messages.send', 'messages.watch'],
      ttlMs: 60_000,
    })

    return { thread, resource, invitation }
  })

interface ThreadWatch {
  /** The first event the watch publishes that `predicate` accepts, in publication order. */
  readonly until: (predicate: (event: ThreadsEvent) => boolean) => Effect.Effect<ThreadsEvent, ThreadsStorageFailure | InvokeError | Cause.Done>
}

/**
 * Opens a live `threads.watch` through a participant and returns the events it publishes. The fiber starts now, so a test
 * can change the owner's thread after subscribing; the kernel reads `CurrentInvocation` when the stream starts, hence the
 * service on the whole stream.
 */
const openThreadWatch = (
  installation: Installation,
  invocation: Invocation,
  input: typeof threadsWatch.input.Type = {},
): Effect.Effect<ThreadWatch, never, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<ThreadsEvent, ThreadsStorageFailure | InvokeError | Cause.Done>()
    yield* installation.kernel.stream(threadsWatch, input).pipe(
      Stream.provideService(CurrentInvocation, invocation),
      Stream.runForEach(event => Queue.offer(queue, event)),
      // A stream failure must reach the queue, or a test would hang instead of reporting the error.
      Effect.catch(error => Queue.fail(queue, error)),
      Effect.forkScoped,
    )

    const until = (predicate: (event: ThreadsEvent) => boolean) =>
      Effect.gen(function* () {
        let seen: ThreadsEvent | undefined
        while (seen === undefined || !predicate(seen)) seen = yield* Queue.take(queue)

        return seen
      })
    return { until }
  })

describe.concurrent('federation: a shared thread reaches search and watch on the peer', () => {
  it.live(
    'threads.search on the peer finds the shared thread, with a snippet, and never the unshared one',
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startOwnerPeer()
        const alice = yield* a.participant('alice')
        const shared = yield* shareThread({ owner: b, peer: alice, title: 'Schema migration plan', messages: ['the schema review is on Thursday'] })
        yield* a.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, shared.invitation))
        // Shared with nobody: its title and text must never reach the peer's search.
        const unshared = yield* b.kernel.invoke(threadsCreate, { title: 'Schema notes for nobody' })
        yield* b.kernel.invoke(messagesSend, { thread: unshared.id, parts: [text('schema schema schema')] })

        const found = yield* a.kernel.invoke(threadsSearch, { query: 'schema' }).pipe(as(alice))
        assert.deepStrictEqual(
          found.hits.map(hit => hit.thread.id),
          [shared.resource],
          'the shared thread, under its owner-keyed id, and nothing else',
        )
        const hit = found.hits[0]
        assert.strictEqual(hit?.thread.project, null, 'a remote thread carries no local project')
        assert.include(hit?.snippet.toLowerCase() ?? '', 'schema', 'the snippet shows the match')
        assert.isTrue(
          found.hits.every(other => other.thread.id !== unshared.id),
          'a thread nobody shared stays invisible',
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations, a loopback HTTP call between them
  )

  it.live(
    "threads.watch lists the shared thread in its snapshot, then publishes the owner's next message as an upsert",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startOwnerPeer({ remoteThreads: { ttlMs: 0 } })
        const alice = yield* a.participant('alice')
        const shared = yield* shareThread({ owner: b, peer: alice, title: 'Watched from the peer' })
        yield* a.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, shared.invitation))
        const watch = yield* openThreadWatch(a, invocationOf(alice))

        const snapshot = yield* watch.until(event => event._tag === 'Snapshot')
        assert.strictEqual(snapshot._tag, 'Snapshot')
        const listed = snapshot._tag === 'Snapshot' ? snapshot.threads : []
        assert.deepStrictEqual(
          listed.map(thread => thread.id),
          [shared.resource],
          'the watch starts on the shared thread, under its owner-keyed id',
        )
        const first = listed[0]
        assert.strictEqual(first?.project, null)

        // The owner writes; the peer's watch must report it, without opening a second watch on the owner.
        yield* b.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text('the next message')] })
        const upserted = yield* watch.until(event => event._tag === 'Upserted' && event.thread.id === shared.resource)
        assert.strictEqual(upserted._tag, 'Upserted')
        const updated = upserted._tag === 'Upserted' ? upserted.thread : undefined
        assert.isAbove(updated?.updatedAt ?? 0, first?.updatedAt ?? 0, 'the message moved the thread forward')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations, loopback HTTP, and one poll of the owner
  )

  it.live(
    'a reconnect resumes from its cursor while the shared rows are unchanged: the change made while away, no snapshot',
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startOwnerPeer()
        const alice = yield* a.participant('alice')
        const shared = yield* shareThread({ owner: b, peer: alice, title: 'Shared before the reconnect' })
        yield* a.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, shared.invitation))
        const firstScope = yield* Scope.make()
        const first = yield* openThreadWatch(a, invocationOf(alice)).pipe(Effect.provideService(Scope.Scope, firstScope))
        const snapshot = yield* first.until(event => event._tag === 'Snapshot')
        const cursor = threadsWatch.resume?.cursor(snapshot)
        assert.isDefined(cursor)
        yield* Scope.close(firstScope, Exit.void)

        const made = yield* a.kernel.invoke(threadsCreate, { title: 'Made while away' }).pipe(as(alice))
        const resumed = yield* openThreadWatch(a, invocationOf(alice), threadsWatch.resume?.from({}, cursor ?? '') ?? {})
        const next = yield* resumed.until(event => event._tag !== 'Bookmark')
        assert.strictEqual(next._tag, 'Upserted', 'a resumed watch sends the change, not the list again')
        assert.strictEqual(next._tag === 'Upserted' ? next.thread.id : undefined, made.id)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations, a loopback HTTP call between them
  )

  it.live(
    'a reconnect after the owner wrote in a shared thread starts over from a snapshot that carries the write',
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startOwnerPeer({ remoteThreads: { ttlMs: 0 } })
        const alice = yield* a.participant('alice')
        const shared = yield* shareThread({ owner: b, peer: alice, title: 'Written while away' })
        yield* a.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, shared.invitation))
        const firstScope = yield* Scope.make()
        const first = yield* openThreadWatch(a, invocationOf(alice)).pipe(Effect.provideService(Scope.Scope, firstScope))
        const snapshot = yield* first.until(event => event._tag === 'Snapshot')
        const before = snapshot._tag === 'Snapshot' ? snapshot.threads[0]?.updatedAt : undefined
        const cursor = threadsWatch.resume?.cursor(snapshot)
        yield* Scope.close(firstScope, Exit.void)

        yield* b.kernel.invoke(messagesSend, { thread: shared.thread.id, parts: [text('while the peer was away')] })
        const resumed = yield* openThreadWatch(a, invocationOf(alice), threadsWatch.resume?.from({}, cursor ?? '') ?? {})
        const next = yield* resumed.until(event => event._tag !== 'Bookmark')
        assert.strictEqual(next._tag, 'Snapshot', 'no history here holds the owner write')
        const row = next._tag === 'Snapshot' ? next.threads.find(thread => thread.id === shared.resource) : undefined
        assert.isAbove(row?.updatedAt ?? 0, before ?? 0)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000,
  )

  it.live(
    'an owner that goes away keeps local search and the cached watch row instead of failing them',
    () =>
      Effect.gen(function* () {
        const files = yield* temporaryDirectory('notre-remote-search-watch-down-')
        const ownerScope = yield* Scope.make()
        const b = yield* startInstallation({ databasePath: files.databasePath('b') }).pipe(Effect.provideService(Scope.Scope, ownerScope))
        const a = yield* startInstallation({ databasePath: files.databasePath('a'), federation: { remoteThreads: { ttlMs: 0 } } })
        const alice = yield* a.participant('alice')
        const shared = yield* shareThread({ owner: b, peer: alice, title: 'Shared while it lasted' })
        yield* a.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, shared.invitation))
        const local = yield* a.kernel.invoke(threadsCreate, { title: 'Local schema work' }).pipe(as(alice))
        // Read once while the owner is up, so the peer holds a cached row.
        const cached = yield* a.kernel.invoke(threadsSearch, { query: 'shared' }).pipe(as(alice))
        assert.deepStrictEqual(
          cached.hits.map(hit => hit.thread.id),
          [shared.resource],
        )
        yield* Scope.close(ownerScope, Exit.void)

        const found = yield* a.kernel.invoke(threadsSearch, { query: 'schema' }).pipe(as(alice))
        assert.deepStrictEqual(
          found.hits.map(hit => hit.thread.id),
          [local.id],
          'the local hit survives the owner going away, and the search does not fail',
        )
        const watch = yield* openThreadWatch(a, invocationOf(alice))
        const snapshot = yield* watch.until(event => event._tag === 'Snapshot')
        assert.strictEqual(snapshot._tag, 'Snapshot')
        assert.deepStrictEqual(
          (snapshot._tag === 'Snapshot' ? snapshot.threads : []).map(thread => thread.id).filter(id => id.startsWith('notre://')),
          [shared.resource],
          'the cached row is kept when the owner cannot answer',
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations + HTTP, then one shuts down mid-test
  )
})
