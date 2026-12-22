import { assert, describe, it } from '@effect/vitest'
import { threadsCreate, threadsList, threadsSearch } from '@notrecode/threads/contracts'
import { threadsCounts, threadsMark } from '@notrecode/threads/facts'
import { Effect, Exit, FileSystem, Path, Scope } from 'effect'
import { Invitation, capabilitiesAccept, capabilitiesGrant, sharesAudit } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { as, overTheWire, startInstallation, startPair } from './harness.ts'

describe.concurrent('federation: remote threads reach threads.list through a federation finalize', () => {
  it.live(
    "B lists A's shared thread beside its own, marked by its notre:// id",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-remote-list-pair-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite') })
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite') })
        const bob = yield* b.participant('bob')
        const first = yield* a.kernel.invoke(threadsCreate, { title: 'shared with B' })
        const resource = ResourceIds.of({ owner: a.did, thread: first.id })
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, {
          resource,
          grantee: bob.id,
          operations: ['messages.list', 'messages.send', 'messages.watch'],
          ttlMs: 60_000,
        })
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        yield* b.kernel.invoke(threadsCreate, { title: 'B local one' }).pipe(as(bob))
        yield* b.kernel.invoke(threadsCreate, { title: 'B local two' }).pipe(as(bob))

        const pageOne = yield* b.kernel.invoke(threadsList, { limit: 2 }).pipe(as(bob))
        assert.strictEqual(pageOne.threads.length, 2)
        assert.isNotNull(pageOne.next, 'two of three threads fit on page one')
        const pageTwo = yield* b.kernel.invoke(threadsList, { limit: 2, cursor: pageOne.next ?? undefined }).pipe(as(bob))
        assert.isNull(pageTwo.next, 'the last page has no next')
        assert.strictEqual(pageTwo.threads.length, 1, 'three threads over two pages of two')
        const seen = [...pageOne.threads, ...pageTwo.threads]
        const remote = seen.find(thread => thread.id === resource)
        assert.isDefined(remote, 'the remote thread is on one of the two pages')
        assert.strictEqual(remote?.project, null, 'a remote thread has no local project')
        assert.isTrue(seen.some(thread => thread.id === first.id) === false, 'the owner id never leaks; the resource id names it')
        assert.strictEqual(seen.filter(thread => thread.id.startsWith('notre://')).length, 1, 'exactly one remote row')
        assert.strictEqual(seen.length, 3, 'two local rows and the remote one')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations, a loopback HTTP call between them
  )

  it.live(
    "startedBy reads a shared row in its owner's frame: the owner's person is the owner's, never this installation's namesake",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startPair
        const bob = yield* b.participant('bob')
        const shared = yield* a.kernel.invoke(threadsCreate, { title: 'started on A' })
        const resource = ResourceIds.of({ owner: a.did, thread: shared.id })
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.list'], ttlMs: 60_000 })
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        // Signed in on B with a token, as the web app does: a local session names no installation, so his rows say `null`.
        const bobOnB = { id: bob.id, kind: bob.kind }
        const own = yield* b.kernel.invoke(threadsCreate, { title: 'started on B' }).pipe(as(bobOnB))
        const ids = (input: typeof threadsList.input.Type) =>
          Effect.map(b.kernel.invoke(threadsList, input).pipe(as(bobOnB)), page => page.threads.map(thread => thread.id).sort())

        assert.deepStrictEqual(yield* ids({}), [own.id, resource].sort())
        assert.deepStrictEqual(yield* ids({ startedBy: [{ id: bob.id }] }), [own.id], "Me keeps bob's own rows, not the shared one")
        assert.deepStrictEqual(
          yield* ids({ startedBy: [{ id: shared.createdBy.id }] }),
          [],
          "A's creator wrote `installation: null` on A: here that names A's person, not a local one of the same id",
        )
        assert.deepStrictEqual(yield* ids({ startedBy: [{ id: shared.createdBy.id, installation: a.did }] }), [resource])

        // Search narrows the same way, the shared hits in their owner's frame too (M77 follow-up).
        const found = (startedBy: typeof threadsSearch.input.Type.startedBy) =>
          Effect.map(b.kernel.invoke(threadsSearch, { query: 'started', ...(startedBy === undefined ? {} : { startedBy }) }).pipe(as(bobOnB)), output =>
            output.hits.map(hit => hit.thread.id).sort(),
          )
        assert.deepStrictEqual(yield* found(undefined), [own.id, resource].sort())
        assert.deepStrictEqual(yield* found([{ id: bob.id }]), [own.id])
        assert.deepStrictEqual(yield* found([{ id: shared.createdBy.id }]), [])
        assert.deepStrictEqual(yield* found([{ id: shared.createdBy.id, installation: a.did }]), [resource])
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations, a loopback HTTP call between them
  )

  it.live(
    "threads.counts counts the shared threads the list lists, with the reader's own marks, and asks no owner",
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startPair
        const bob = yield* b.participant('bob')
        const carol = yield* b.participant('carol')
        const shared = yield* a.kernel.invoke(threadsCreate, { title: 'started on A' })
        const resource = ResourceIds.of({ owner: a.did, thread: shared.id })
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.list'], ttlMs: 60_000 })
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        yield* b.kernel.invoke(threadsCreate, { title: 'started on B' }).pipe(as(bob))
        const counts = (input: typeof threadsCounts.input.Type = {}, reader = bob) => b.kernel.invoke(threadsCounts, input).pipe(as(reader))

        yield* b.kernel.invoke(threadsList, {}).pipe(as(bob))
        const fetches = Effect.map(a.kernel.invoke(sharesAudit, { resource }), trail => trail.length)
        const asked = yield* fetches
        const both = yield* counts()
        assert.strictEqual(both.all, 2, 'the row the list shows is counted')
        assert.strictEqual(both.sections.idle + both.sections.active + both.sections.done, 1, "the shared thread has a section; bob's empty one is a draft")
        assert.strictEqual((yield* counts({ localOnly: true })).all, 1)
        assert.strictEqual((yield* counts({ project: '' })).all, 1)
        assert.strictEqual((yield* counts({ startedBy: [{ id: shared.createdBy.id, installation: a.did }] })).all, 1)
        assert.strictEqual((yield* counts({ startedBy: [{ id: shared.createdBy.id }] })).all, 0, "here that names A's person, not a local one of the same id")
        assert.strictEqual((yield* counts({}, carol)).all, 1, "another participant's counts leave bob's share out")

        yield* b.kernel.invoke(threadsMark, { thread: resource, pinned: true }).pipe(as(bob))
        const pinned = yield* counts()
        assert.deepStrictEqual([pinned.pinned, pinned.sections.pinned], [1, 1])
        assert.strictEqual(yield* fetches, asked, 'a count reads the cached rows only')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations, a loopback HTTP call between them
  )

  it.live(
    'cached: a second list inside the TTL makes no peer call',
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startPair
        const bob = yield* b.participant('bob')
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'cached' })
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.list'], ttlMs: 60_000 })
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        const first = yield* b.kernel.invoke(threadsList, {}).pipe(as(bob))
        const second = yield* b.kernel.invoke(threadsList, {}).pipe(as(bob))
        assert.deepStrictEqual(
          first.threads.map(thread => thread.id),
          [resource],
        )
        assert.deepStrictEqual(
          second.threads.map(thread => thread.id),
          [resource],
        )
        const trail = yield* a.kernel.invoke(sharesAudit, { resource })
        const fetches = trail.filter(entry => entry.operation === 'threads.get')
        assert.strictEqual(fetches.length, 1, 'the second list reuses the cached row (default TTL 30 s)')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations + HTTP, and the audit read on the owner
  )

  it.live(
    'only the grantee sees it',
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* startPair
        const bob = yield* b.participant('bob')
        const carol = yield* b.participant('carol')
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'for bob only' })
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.list'], ttlMs: 60_000 })
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        const forBob = yield* b.kernel.invoke(threadsList, {}).pipe(as(bob))
        assert.deepStrictEqual(
          forBob.threads.map(thread => thread.id),
          [resource],
        )
        const forCarol = yield* b.kernel.invoke(threadsList, {}).pipe(as(carol))
        assert.deepStrictEqual(forCarol.threads, [], 'another participant key on B holds no capability')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations + HTTP
  )

  it.live(
    'an unreachable owner keeps the cached row',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-remote-list-stale-' })
        const aScope = yield* Scope.make()
        // A closes before B's second list: the row must survive the owner going away.
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite') }).pipe(Effect.provideService(Scope.Scope, aScope))
        const b = yield* startInstallation({
          databasePath: path.join(directory, 'b.sqlite'),
          federation: { remoteThreads: { ttlMs: 0 } },
        })
        const bob = yield* b.participant('bob')
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'stale' })
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: ['messages.list'], ttlMs: 60_000 })
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))
        const first = yield* b.kernel.invoke(threadsList, {}).pipe(as(bob))
        assert.deepStrictEqual(
          first.threads.map(thread => thread.id),
          [resource],
        )
        yield* Scope.close(aScope, Exit.void)
        const second = yield* b.kernel.invoke(threadsList, {}).pipe(as(bob))
        assert.deepStrictEqual(
          second.threads.map(thread => thread.id),
          [resource],
          'the cached row is kept when the refresh fails',
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000, // two installations + HTTP, then one shuts down mid-test
  )
})
