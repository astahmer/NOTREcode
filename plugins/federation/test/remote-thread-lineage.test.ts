import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { type Invocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesSend, threadsCreate, threadsDiff, threadsFork, threadsLink, threadsTree } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { Invitation, capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke } from '../src/contracts.ts'
import { KeyIdentities } from '../src/identity.ts'
import { type Installation, startInstallation } from '../src/node.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { makeRedactor } from '../src/redaction.ts'
import { peersThreadLineageLink, peersThreadLineageRead, remoteThreadLineage } from '../src/remote-thread-lineage.ts'
import { ResourceIds } from '../src/resources.ts'
import { LocalInstallation } from '../src/services.ts'
import { makeFederationStore } from '../src/store.ts'
import { as, overTheWire, text } from './harness.ts'

/**
 * The lineage routing with the services an installation actually has: the real federation store, the real key service
 * and the real peer client. Nothing is stubbed — the host reads the grants it issued and the caller signs its request.
 */
const lineagePlugin = definePlugin({
  id: 'federation-lineage',
  version: '0.0.0',
  operations: [peersThreadLineageRead, peersThreadLineageLink],
  setup: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const identities = yield* KeyIdentities
    const store = makeFederationStore({ sql, identities })
    const local = yield* LocalInstallation
    const client = yield* HttpClient.HttpClient
    const random = yield* SecureRandom.SecureRandom
    const redactor = yield* makeRedactor(undefined)

    return remoteThreadLineage({
      self: local.identity,
      store,
      identities,
      deps: { store, identity: local.identity, client, random, redactor },
    })
  }),
})

const startLineage = (path: Path.Path, directory: string, name: string) =>
  startInstallation({ databasePath: path.join(directory, `${name}.sqlite`), plugins: [lineagePlugin] })

/** Independent installations in one temporary directory, each with the threads, federation and lineage plugins. */
const startGroup = (names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-lineage-' })
    const installations: Array<Installation> = []
    for (const name of names) installations.push(yield* startLineage(path, directory, name))

    return { path, directory, installations }
  })

const at = <A>(values: ReadonlyArray<A>, index: number): A => {
  const value = values[index]
  if (value === undefined) throw new Error(`installation ${index} was not started`)
  return value
}

const first = (installations: ReadonlyArray<Installation>) => at(installations, 0)
const second = (installations: ReadonlyArray<Installation>) => at(installations, 1)
const third = (installations: ReadonlyArray<Installation>) => at(installations, 2)

/** Grants `operations` on `resource` to `grantee` and lets the grantee accept the invitation. */
const share = (options: {
  readonly from: Installation
  readonly as: Invocation['participant']
  readonly to: Installation
  readonly grantee: string
  readonly resource: string
  readonly operations: readonly [string, ...ReadonlyArray<string>]
}) =>
  Effect.gen(function* () {
    const invitation = yield* options.from.kernel
      .invoke(capabilitiesGrant, { resource: options.resource, grantee: options.grantee, operations: [...options.operations], ttlMs: 3_600_000 })
      .pipe(as(options.as))
    yield* options.to.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    return invitation
  })

const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

const threadsOf = (document: { readonly nodes: ReadonlyArray<{ readonly thread: { readonly id: string } }> }) => document.nodes.map(node => node.thread.id)

describe('federation: a shared lineage stays inside the held graph', () => {
  it.live(
    'a shared lineage contains only independently authorized nodes',
    () =>
      Effect.gen(function* () {
        const started = yield* startGroup(['a', 'b'])
        const [a, b] = [first(started.installations), second(started.installations)]
        const alice = yield* a.participant('alice')
        const bob = yield* b.participant('bob')
        const root = yield* a.kernel.invoke(threadsCreate, { title: 'Private root' }).pipe(as(alice))
        const focus = yield* a.kernel.invoke(threadsFork, { threadId: root.id }).pipe(as(alice))
        const child = yield* a.kernel.invoke(threadsFork, { threadId: focus.id }).pipe(as(alice))
        const sibling = yield* a.kernel.invoke(threadsFork, { threadId: root.id }).pipe(as(alice))
        // After the forks: the sentinel sits only in the thread nobody shared.
        yield* a.kernel.invoke(messagesSend, { thread: root.id, parts: [text('sentinel-private')] }).pipe(as(alice))
        const focusResource = ResourceIds.of({ owner: a.did, thread: focus.id })
        const childResource = ResourceIds.of({ owner: a.did, thread: child.id })
        const siblingResource = ResourceIds.of({ owner: a.did, thread: sibling.id })
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: focusResource, operations: ['messages.list'] })
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: childResource, operations: ['messages.list'] })
        const revoked = yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: siblingResource, operations: ['messages.list'] })
        yield* a.kernel.invoke(capabilitiesRevoke, { resource: siblingResource, capabilityId: revoked.capability.capability.id, confirm: true }).pipe(as(alice))

        const tree = yield* b.kernel.invoke(threadsTree, { threadId: focusResource }).pipe(as(bob))
        assert.strictEqual(tree.focusId, focusResource, 'the focus is named by the resource id the caller reads')
        assert.strictEqual(tree.rootId, focusResource, 'a denied parent makes the shared thread the root')
        assert.deepStrictEqual(
          threadsOf(tree),
          [focusResource, childResource],
          'the granted branch is walked, the private root and the revoked sibling are not',
        )
        assert.deepStrictEqual(
          tree.nodes.map(node => node.parent?.threadId ?? null),
          [null, focusResource],
          'the visible edge is projected; the denied one is not invented',
        )
        assert.isFalse(tree.truncated, 'a branch that is denied is not truncation')
        const answer = JSON.stringify(tree)
        for (const hidden of [root.id, sibling.id]) assert.isFalse(answer.includes(hidden), `${hidden} never reaches a scoped tree`)
        assert.notInclude(answer, 'sentinel-private', 'no message of the private root travels')

        const fromChild = yield* b.kernel.invoke(threadsTree, { threadId: childResource }).pipe(as(bob))
        assert.strictEqual(fromChild.rootId, focusResource)
        assert.deepStrictEqual(threadsOf(fromChild), [focusResource, childResource], 'the walk starts at the held root, never above it')

        // Two threads the caller was granted independently still compare, in resource terms.
        const diff = yield* b.kernel.invoke(threadsDiff, { threadId: childResource, otherThreadId: focusResource }).pipe(as(bob))
        assert.strictEqual(diff.relation, 'ancestor')
        assert.deepStrictEqual([diff.left.thread.id, diff.right.thread.id], [childResource, focusResource])
        assert.deepStrictEqual(diff.right.messages, [])

        // An explicit diff of a revoked, unshared or unknown thread reads exactly like a thread that does not exist.
        const revokedSide = yield* Effect.flip(b.kernel.invoke(threadsDiff, { threadId: childResource, otherThreadId: siblingResource }).pipe(as(bob)))
        const localSide = yield* Effect.flip(b.kernel.invoke(threadsDiff, { threadId: childResource, otherThreadId: root.id }).pipe(as(bob)))
        const unknownSide = yield* Effect.flip(b.kernel.invoke(threadsDiff, { threadId: childResource, otherThreadId: 'no-such-thread' }).pipe(as(bob)))
        for (const failure of [revokedSide, localSide, unknownSide]) {
          assert.strictEqual(failure._tag, 'ThreadNotFound', `an inaccessible side answers as a missing one: ${JSON.stringify(failure)}`)
        }
        if (revokedSide._tag !== 'ThreadNotFound' || unknownSide._tag !== 'ThreadNotFound') return yield* Effect.die('expected ThreadNotFound')
        assert.strictEqual(revokedSide.hint, unknownSide.hint, 'a denial and a miss are indistinguishable to the caller')
        assert.notInclude(JSON.stringify(revokedSide), root.id)

        // The implicit parent of the shared focus is denied, so the diff reads like a root: a typed hint, no denied id.
        const implicit = yield* Effect.flip(b.kernel.invoke(threadsDiff, { threadId: focusResource }).pipe(as(bob)))
        assert.strictEqual(implicit._tag, 'ThreadHasNoParent')
        if (implicit._tag === 'ThreadHasNoParent') assert.notInclude(JSON.stringify(implicit), root.id)

        // A bare local id is untouched: this installation answers for its own rows.
        const local = yield* b.kernel.invoke(threadsCreate, { title: 'Local notes' }).pipe(as(bob))
        const own = yield* b.kernel.invoke(threadsTree, { threadId: local.id }).pipe(as(bob))
        assert.strictEqual(own.rootId, local.id)
        assert.deepStrictEqual(threadsOf(own), [local.id])
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, one live peer call per read and two grants.
    30_000,
  )

  it.live(
    'a link needs an independent live grant at both endpoints, and the cycle check still holds',
    () =>
      Effect.gen(function* () {
        const started = yield* startGroup(['a', 'b'])
        const [a, b] = [first(started.installations), second(started.installations)]
        const alice = yield* a.participant('alice')
        const bob = yield* b.participant('bob')
        const focus = yield* a.kernel.invoke(threadsCreate, { title: 'Focus' }).pipe(as(alice))
        const spare = yield* a.kernel.invoke(threadsCreate, { title: 'Spare' }).pipe(as(alice))
        const focusResource = ResourceIds.of({ owner: a.did, thread: focus.id })
        const spareResource = ResourceIds.of({ owner: a.did, thread: spare.id })
        // The caller holds the link grant on the thread it names and only a read grant on the parent it names.
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: focusResource, operations: ['messages.list'] })
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: spareResource, operations: ['messages.list', peersThreadLineageLink.id] })

        // Only one endpoint carries the link grant: the request is refused before anything is written.
        const refused = expectDenied(
          yield* Effect.flip(b.kernel.invoke(threadsLink, { threadId: spareResource, parentId: focusResource, kind: 'delegation' }).pipe(as(bob))),
        )
        assert.include(refused.by, 'federation', 'the host refused the link itself')
        assert.include(refused.reason, 'the parent thread')
        assert.include(refused.reason, peersThreadLineageLink.id)
        const untouched = yield* a.kernel.invoke(threadsTree, { threadId: spare.id }).pipe(as(alice))
        assert.isNull(untouched.nodes[0]?.parent ?? null, 'nothing was linked on the host')

        // The second grant, on the parent: now both endpoints carry their own permission.
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: focusResource, operations: ['messages.list', peersThreadLineageLink.id] })
        const linked = yield* b.kernel.invoke(threadsLink, { threadId: spareResource, parentId: focusResource, kind: 'delegation' }).pipe(as(bob))
        assert.strictEqual(linked.threadId, focusResource, 'the parent comes back as the owner-keyed id the caller named')
        assert.strictEqual(linked.kind, 'delegation')
        assert.isNull(linked.seq)

        // The host records one edge and its own tree draws it, under the shared ids the caller reads.
        const hostTree = yield* a.kernel.invoke(threadsTree, { threadId: spare.id }).pipe(as(alice))
        assert.strictEqual(hostTree.nodes.find(node => node.thread.id === spare.id)?.parent?.threadId, focus.id)
        const readBack = yield* b.kernel.invoke(threadsTree, { threadId: spareResource }).pipe(as(bob))
        assert.deepStrictEqual(threadsOf(readBack), [focusResource, spareResource], 'the linked thread hangs under the shared parent')

        // Both endpoints are granted, so the host's own refusal answers: a thread cannot hang under its descendant.
        const cycle = yield* Effect.flip(b.kernel.invoke(threadsLink, { threadId: focusResource, parentId: spareResource, kind: 'handoff' }).pipe(as(bob)))
        assert.strictEqual(cycle._tag, 'ThreadLinkCycle')
        if (cycle._tag !== 'ThreadLinkCycle') return yield* Effect.die(cycle)
        assert.strictEqual(cycle.thread, focus.id, 'the host answer names its own threads, and the refusal keeps the hint')
        assert.include(cycle.hint, 'cannot hang under itself')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, one refused link and two forwarded writes.
    30_000,
  )

  it.live(
    'a relation across two hosts is refused with a typed hint instead of a partial graph',
    () =>
      Effect.gen(function* () {
        const started = yield* startGroup(['a', 'b', 'c'])
        const [a, b, c] = [first(started.installations), second(started.installations), third(started.installations)]
        const alice = yield* a.participant('alice')
        const carol = yield* c.participant('carol')
        const bob = yield* b.participant('bob')
        const focus = yield* a.kernel.invoke(threadsCreate, { title: 'On A' }).pipe(as(alice))
        const elsewhere = yield* c.kernel.invoke(threadsCreate, { title: 'On C' }).pipe(as(carol))
        const focusResource = ResourceIds.of({ owner: a.did, thread: focus.id })
        const elsewhereResource = ResourceIds.of({ owner: c.did, thread: elsewhere.id })
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: focusResource, operations: ['messages.list'] })
        yield* share({ from: c, as: carol, to: b, grantee: bob.id, resource: elsewhereResource, operations: ['messages.list'] })

        const crossHost = yield* Effect.flip(b.kernel.invoke(threadsDiff, { threadId: focusResource, otherThreadId: elsewhereResource }).pipe(as(bob)))
        assert.strictEqual(crossHost._tag, 'ThreadsStorageFailure')
        if (crossHost._tag !== 'ThreadsStorageFailure') return yield* Effect.die(crossHost)
        assert.include(crossHost.message, 'different installations')
        assert.include(crossHost.hint, 'one installation', 'the hint names the way out instead of a dead end')
        assert.notInclude(JSON.stringify(crossHost), elsewhere.id)

        // A same-host relation still answers, so the refusal is about the two hosts and nothing else.
        const sameHost = yield* b.kernel.invoke(threadsTree, { threadId: focusResource }).pipe(as(bob))
        assert.deepStrictEqual(threadsOf(sameHost), [focusResource])
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Three full installations and two grants.
    30_000,
  )
})
