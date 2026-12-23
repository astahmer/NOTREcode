import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { type Invocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsArchive, threadsCreate, threadsFork, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { Invitation, capabilitiesAccept, capabilitiesGrant, capabilitiesRevoke } from '../src/contracts.ts'
import { KeyIdentities } from '../src/identity.ts'
import { type Installation, startInstallation } from '../src/node.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { makeRedactor } from '../src/redaction.ts'
import { peersThreadFork, remoteThreadFork } from '../src/remote-thread-fork.ts'
import { ResourceIds } from '../src/resources.ts'
import { sharesList } from '../src/sharing-contracts.ts'
import { LocalInstallation } from '../src/services.ts'
import { makeFederationStore } from '../src/store.ts'
import { as, overTheWire, text } from './harness.ts'

/**
 * Forking a shared thread with the services an installation actually has: the real federation store, the real key
 * service and the real peer client. The host keeps the child; the caller only ever holds the invitation it accepted.
 */
const forkPlugin = definePlugin({
  id: 'federation-fork',
  version: '0.0.0',
  operations: [peersThreadFork],
  setup: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const identities = yield* KeyIdentities
    const store = makeFederationStore({ sql, identities })
    const local = yield* LocalInstallation
    const client = yield* HttpClient.HttpClient
    const random = yield* SecureRandom.SecureRandom
    const redactor = yield* makeRedactor(undefined)

    return remoteThreadFork({
      self: local.identity,
      store,
      identities,
      deps: { store, identity: local.identity, client, random, redactor },
    })
  }),
})

const startFork = (path: Path.Path, directory: string, name: string) =>
  startInstallation({ databasePath: path.join(directory, `${name}.sqlite`), plugins: [forkPlugin] })

/** Independent installations in one temporary directory, each with the threads, federation and fork plugins. */
const startGroup = (names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-fork-' })
    const installations: Array<Installation> = []
    for (const name of names) installations.push(yield* startFork(path, directory, name))

    return { installations }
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
  readonly ttlMs?: number
}) =>
  Effect.gen(function* () {
    const invitation = yield* options.from.kernel
      .invoke(capabilitiesGrant, {
        resource: options.resource,
        grantee: options.grantee,
        operations: [...options.operations],
        ttlMs: options.ttlMs ?? 3_600_000,
      })
      .pipe(as(options.as))
    yield* options.to.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    return invitation
  })

const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

const textsOf = (page: { readonly messages: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }> }) =>
  page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])))

/**
 * The caller's own rows: a shared thread it holds a grant on is listed by its resource id, so a copy of the fork would
 * show up as a bare thread id it created itself.
 */
const localRowIds = (installation: Installation, participant: Invocation['participant']) =>
  Effect.map(installation.kernel.invoke(threadsList, {}).pipe(as(participant)), page =>
    page.threads.map(thread => thread.id).filter(id => ResourceIds.parse(id) === undefined),
  )

describe('federation: a remote fork stays at the owner', () => {
  it.live(
    'a shared thread is forked by its host under its own narrower child grant',
    () =>
      Effect.gen(function* () {
        const started = yield* startGroup(['a', 'b', 'c'])
        const [a, b, c] = [first(started.installations), second(started.installations), third(started.installations)]
        const alice = yield* a.participant('alice')
        const bob = yield* b.participant('bob')
        const carol = yield* c.participant('carol')
        const source = yield* a.kernel.invoke(threadsCreate, { title: 'Shared plan' }).pipe(as(alice))
        yield* Effect.forEach(['one', 'two', 'three'], value => a.kernel.invoke(messagesSend, { thread: source.id, parts: [text(value)] }).pipe(as(alice)))
        const sourceResource = ResourceIds.of({ owner: a.did, thread: source.id })

        // Holding the read grant is not holding the fork verb: B cannot copy a thread it may read.
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: sourceResource, operations: ['messages.list'] })
        const readOnly = expectDenied(yield* Effect.flip(b.kernel.invoke(threadsFork, { threadId: sourceResource, atSeq: 2 }).pipe(as(bob))))
        assert.include(readOnly.reason, 'peers.thread.fork', 'the refusal names the verb the owner has to grant')
        assert.deepStrictEqual(yield* localRowIds(b, bob), [], 'nothing was copied into the caller')
        assert.deepStrictEqual(
          (yield* a.kernel.invoke(threadsList, {})).threads.map(thread => thread.id),
          [source.id],
          'the host made no child for a request it refused',
        )

        // The fork verb, on the exact source, next to the read grant the caller needs to reach it at all.
        const forkGrant = yield* share({
          from: a,
          as: alice,
          to: b,
          grantee: bob.id,
          resource: sourceResource,
          operations: ['messages.list', peersThreadFork.id],
        })
        const sibling = yield* a.kernel.invoke(threadsCreate, { title: 'Private sibling' }).pipe(as(alice))
        const siblingResource = ResourceIds.of({ owner: a.did, thread: sibling.id })
        // A grant on one thread is not a grant on its sibling: the verb names exactly one source.
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: siblingResource, operations: ['messages.list'] })
        const before = (yield* a.kernel.invoke(sharesList, {})).length
        const fork = yield* b.kernel.invoke(threadsFork, { threadId: sourceResource, atSeq: 2 }).pipe(as(bob))
        assert.notStrictEqual(fork.id, sourceResource, 'the child is a new resource, not the source')
        assert.notInclude(fork.id, source.id, 'the child is named by its owner-keyed id, never by a host-local id')
        assert.deepStrictEqual(fork.forkedFrom, { threadId: sourceResource, seq: 2 }, 'the child records the cut it copied')
        const childLocal = ResourceIds.parse(fork.id)?.thread
        assert.isDefined(childLocal)
        if (childLocal === undefined) return yield* Effect.die('the child id is not owner-keyed')

        // The host holds the row: the requested prefix and nothing after it, and the source is untouched.
        const hostChild = yield* a.kernel.invoke(messagesList, { thread: childLocal }).pipe(as(alice))
        assert.deepStrictEqual(textsOf(hostChild), ['one', 'two'], 'only the requested prefix crossed into the child')
        assert.deepStrictEqual(
          (yield* a.kernel.invoke(messagesList, { thread: source.id })).messages.map(message => message.seq),
          [1, 2, 3],
          'the source keeps every message',
        )
        assert.deepStrictEqual(yield* localRowIds(b, bob), [], 'no copy of the child landed at the caller')
        const noLocalChild = yield* Effect.flip(b.kernel.invoke(threadsGet, { thread: childLocal }).pipe(as(bob)))
        assert.strictEqual(noLocalChild._tag, 'ThreadNotFound', 'the child row exists only at its host')

        // The caller reads the child it was handed, through the grant the host issued to it and nothing wider.
        const read = yield* b.kernel.invoke(threadsGet, { thread: fork.id }).pipe(as(bob))
        assert.strictEqual(read.id, fork.id, 'the child reads back under the id the fork returned')
        assert.deepStrictEqual(textsOf(yield* b.kernel.invoke(messagesList, { thread: fork.id }).pipe(as(bob))), ['one', 'two'])
        const grants = yield* a.kernel.invoke(sharesList, {})
        assert.strictEqual(grants.length, before + 1, 'one child grant was issued')
        const childGrant = grants.find(grant => grant.resource === fork.id)
        assert.isDefined(childGrant, 'the grant names the child resource')
        if (childGrant === undefined) return yield* Effect.die('no child grant')
        assert.deepStrictEqual([...childGrant.operations].sort(), ['messages.list', 'messages.watch'], 'the child is read-only to its caller')
        assert.strictEqual(childGrant.grantee, bob.id, 'the grant names the exact requester')
        const parentGrant = grants.find(grant => grant.resource === sourceResource && grant.operations.includes(peersThreadFork.id))
        assert.isDefined(parentGrant)
        if (parentGrant === undefined) return yield* Effect.die('no fork grant')
        assert.isAtMost(childGrant.expiresAt, parentGrant.expiresAt, 'the child never outlives the right that produced it')

        // The child is the caller's to read, not to rename or delete: manage is its own verb, granted nowhere.
        const manage = yield* Effect.flip(b.kernel.invoke(threadsArchive, { thread: fork.id }).pipe(as(bob)))
        assert.include(JSON.stringify(manage), 'peers.thread.manage', 'renaming or archiving the fork needs its own grant')
        assert.isNull((yield* a.kernel.invoke(threadsGet, { thread: childLocal })).archivedAt, 'the child was not archived')

        // Neither a different grantee nor a different resource inherits the verb: carol reads the same thread, and
        // still cannot copy it.
        yield* share({ from: a, as: alice, to: c, grantee: carol.id, resource: sourceResource, operations: ['messages.list'] })
        const carolOnSource = expectDenied(yield* Effect.flip(c.kernel.invoke(threadsFork, { threadId: sourceResource }).pipe(as(carol))))
        assert.include(carolOnSource.reason, 'peers.thread.fork', 'another grantee holds no fork verb here')
        assert.deepStrictEqual(
          textsOf(yield* c.kernel.invoke(messagesList, { thread: sourceResource }).pipe(as(carol))),
          ['one', 'two', 'three'],
          'carol may read what she may not fork',
        )
        const siblingFork = expectDenied(yield* Effect.flip(b.kernel.invoke(threadsFork, { threadId: siblingResource }).pipe(as(bob))))
        assert.include(siblingFork.reason, peersThreadFork.id, 'the sibling carries no fork grant')

        // Revoking the fork verb stops the next request; the child that already landed stays readable.
        yield* a.kernel
          .invoke(capabilitiesRevoke, { resource: sourceResource, capabilityId: forkGrant.capability.capability.id, confirm: true })
          .pipe(as(alice))
        const revoked = expectDenied(yield* Effect.flip(b.kernel.invoke(threadsFork, { threadId: sourceResource }).pipe(as(bob))))
        assert.include(revoked.reason, 'revoked')
        assert.deepStrictEqual(textsOf(yield* b.kernel.invoke(messagesList, { thread: fork.id }).pipe(as(bob))), ['one', 'two'])

        // An untouched local fork still works: routing only ever looks at qualified ids.
        const own = yield* b.kernel.invoke(threadsCreate, { title: 'Local notes' }).pipe(as(bob))
        yield* b.kernel.invoke(messagesSend, { thread: own.id, parts: [text('mine')] }).pipe(as(bob))
        const localFork = yield* b.kernel.invoke(threadsFork, { threadId: own.id }).pipe(as(bob))
        assert.deepStrictEqual(localFork.forkedFrom, { threadId: own.id, seq: 1 })
        assert.deepStrictEqual(textsOf(yield* b.kernel.invoke(messagesList, { thread: localFork.id })), ['mine'])
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Three full installations, one refused and several forwarded forks, each over a live peer call.
    60_000,
  )

  it.live(
    'the same requestId twice, or two concurrent deliveries, give one child and one grant',
    () =>
      Effect.gen(function* () {
        const started = yield* startGroup(['a', 'b'])
        const [a, b] = [first(started.installations), second(started.installations)]
        const alice = yield* a.participant('alice')
        const bob = yield* b.participant('bob')
        const source = yield* a.kernel.invoke(threadsCreate, { title: 'One child' }).pipe(as(alice))
        yield* a.kernel.invoke(messagesSend, { thread: source.id, parts: [text('kept')] }).pipe(as(alice))
        const sourceResource = ResourceIds.of({ owner: a.did, thread: source.id })
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource: sourceResource, operations: ['messages.list', peersThreadFork.id] })

        const requestId = '2f4a1c66-6d8b-4b0e-9f2a-0f0a1b2c3d4e'
        const request = { threadId: sourceResource, atSeq: 1, requestId }
        const once = yield* b.kernel.invoke(threadsFork, request).pipe(as(bob))
        const twice = yield* b.kernel.invoke(threadsFork, request).pipe(as(bob))
        assert.strictEqual(twice.id, once.id, 'the same request lands on the same child')
        assert.strictEqual((yield* a.kernel.invoke(threadsList, {})).threads.length, 2, 'one source and one child')

        // Two deliveries of one request in flight at once still make a single child and a single grant.
        const requests = ['3a4b1c66-6d8b-4b0e-9f2a-0f0a1b2c3d4e', '4b4c1c66-6d8b-4b0e-9f2a-0f0a1b2c3d4e']
        const childOf = (id: string) =>
          Effect.map(
            Effect.forEach([0, 1], () => b.kernel.invoke(threadsFork, { ...request, requestId: id }).pipe(as(bob)), { concurrency: 'unbounded' }),
            forked => forked.map(thread => thread.id),
          )
        for (const id of requests) {
          const ids = yield* childOf(id)
          assert.strictEqual(new Set(ids).size, 1, 'two concurrent deliveries of one request answer one child')
        }
        const grants = yield* a.kernel.invoke(sharesList, {})
        const children = grants.filter(grant => grant.resource !== sourceResource)
        assert.strictEqual(children.length, 3, 'one grant per child, never two for one request')
        assert.strictEqual((yield* a.kernel.invoke(threadsList, {})).threads.length, 4, 'one source and three children')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, two concurrent peer calls and four forks.
    60_000,
  )
})
