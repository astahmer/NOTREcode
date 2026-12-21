import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { type Invocation } from '@notrecode/kernel/invocation'
import { messagesList, messagesSend, threadsCreate, threadsFork, threadsGet, threadsList, threadsRename } from '@notrecode/threads/contracts'
import { threadsFacts, threadsMark } from '@notrecode/threads/facts'
import { threadsSee, threadsSeen } from '@notrecode/threads/seen'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { Invitation, capabilitiesAccept, capabilitiesGrant } from '../src/contracts.ts'
import { type Installation, startInstallation } from '../src/node.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { as, overTheWire, text } from './harness.ts'

/**
 * The thread operations a guest runs on a thread another installation shares with it (M74): a fork lands here as the
 * guest's own copy, a person's own marks stay here, and the host refuses what the share does not carry, naming it.
 */
const startTwo = Effect.gen(function* () {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-remote-ops-' })
  const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite') })
  const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite') })
  const alice = yield* a.participant('alice')
  const bob = yield* b.participant('bob')
  const source = yield* a.kernel.invoke(threadsCreate, { title: 'Shared plan' }).pipe(as(alice))
  yield* Effect.forEach(['one', 'two', 'three'], value => a.kernel.invoke(messagesSend, { thread: source.id, parts: [text(value)] }).pipe(as(alice)))

  return { a, b, alice, bob, source, resource: ResourceIds.of({ owner: a.did, thread: source.id }) }
})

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
  })

const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

const textsOf = (page: { readonly messages: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }> }) =>
  page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])))

/** The rows an installation holds itself: a shared thread is listed by its resource id, a local copy by a bare id. */
const localRowIds = (installation: Installation, participant: Invocation['participant']) =>
  Effect.map(installation.kernel.invoke(threadsList, {}).pipe(as(participant)), page =>
    page.threads.map(thread => thread.id).filter(id => ResourceIds.parse(id) === undefined),
  )

describe('federation: thread operations on a shared thread (M74)', () => {
  it.live(
    "forking a shared thread copies the host's messages up to the cut into a local thread that keeps its lineage",
    () =>
      Effect.gen(function* () {
        const { a, b, alice, bob, source, resource } = yield* startTwo
        // A share that cannot read the thread: the host refuses the read the copy needs, and nothing lands here.
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource, operations: ['peers.thread.manage'] })
        const unreadable = expectDenied(yield* Effect.flip(b.kernel.invoke(threadsFork, { threadId: resource, atSeq: 2 }).pipe(as(bob))))
        assert.include(unreadable.reason, 'messages.list', 'the refusal names what the share is missing')
        assert.include(unreadable.hint ?? '', 'read right', 'the hint names the share right to ask for')
        assert.deepStrictEqual(yield* localRowIds(b, bob), [], 'a refused fork copies nothing')

        // A read share is enough: forking is reading the thread into a copy of one's own (members: `threads.fork` is `read`).
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource, operations: ['messages.list', 'messages.watch'] })
        const fork = yield* b.kernel.invoke(threadsFork, { threadId: resource, atSeq: 2 }).pipe(as(bob))
        assert.isUndefined(ResourceIds.parse(fork.id), 'the copy is a thread of this installation, not a resource of the host')
        assert.deepStrictEqual(fork.forkedFrom, { threadId: resource, seq: 2 }, 'the copy points at the shared thread it came from')
        assert.strictEqual(fork.title, 'Shared plan (fork)')
        assert.strictEqual(fork.createdBy.id, bob.id, 'the person who forked owns the copy')
        assert.isNull(fork.archivedAt)
        assert.deepStrictEqual(textsOf(yield* b.kernel.invoke(messagesList, { thread: fork.id }).pipe(as(bob))), ['one', 'two'], 'only the prefix was copied')
        assert.deepStrictEqual(yield* localRowIds(b, bob), [fork.id], 'the copy is listed here')

        // The host is untouched: no child, and the source keeps every message.
        assert.deepStrictEqual(
          (yield* a.kernel.invoke(threadsList, {})).threads.map(thread => thread.id),
          [source.id],
        )
        assert.deepStrictEqual(textsOf(yield* a.kernel.invoke(messagesList, { thread: source.id }).pipe(as(alice))), ['one', 'two', 'three'])

        // Without a cut, the whole thread as the host had it.
        const whole = yield* b.kernel.invoke(threadsFork, { threadId: resource }).pipe(as(bob))
        assert.deepStrictEqual(whole.forkedFrom, { threadId: resource, seq: 3 })
        assert.deepStrictEqual(textsOf(yield* b.kernel.invoke(messagesList, { thread: whole.id }).pipe(as(bob))), ['one', 'two', 'three'])
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "a fork names who wrote each message as the shared thread reads here: the host's agent is not this installation's own",
    () =>
      Effect.gen(function* () {
        const { a, b, alice, bob, source, resource } = yield* startTwo
        // The host's agent answers under its bare handle there; here that handle is this installation's own agent.
        const hostAgent = { id: 'agent:default', kind: 'agent' as const }
        yield* a.kernel.invoke(messagesSend, { thread: source.id, parts: [text('from the host agent')] }).pipe(as(hostAgent))
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource, operations: ['messages.list', 'messages.watch'] })

        const authorsOf = (page: { readonly messages: ReadonlyArray<{ readonly author: { readonly id: string } }> }) =>
          page.messages.map(message => message.author.id)
        const shared = authorsOf(yield* b.kernel.invoke(messagesList, { thread: resource }).pipe(as(bob)))
        assert.strictEqual(shared.at(-1), `agent:default@${a.did}`, "the shared thread reads the host's agent by its identity")

        const fork = yield* b.kernel.invoke(threadsFork, { threadId: resource }).pipe(as(bob))
        const copied = authorsOf(yield* b.kernel.invoke(messagesList, { thread: fork.id }).pipe(as(bob)))
        assert.deepStrictEqual(copied, shared, 'the copy keeps the authors the shared thread showed, never a local agent in their place')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    "a person's own marks on a shared thread (pin, done, read place) stay on their installation and never reach the host",
    () =>
      Effect.gen(function* () {
        const { a, b, alice, bob, source, resource } = yield* startTwo
        // Without a share, the thread is not there for this person: their own marks cannot name it either.
        const unknown = yield* Effect.flip(b.kernel.invoke(threadsMark, { thread: resource, pinned: true }).pipe(as(bob)))
        assert.strictEqual(unknown._tag, 'ThreadNotFound', 'no grant, no thread to mark')

        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource, operations: ['messages.list', 'messages.watch'] })
        const pinned = yield* b.kernel.invoke(threadsMark, { thread: resource, pinned: true }).pipe(as(bob))
        assert.deepStrictEqual({ thread: pinned.thread, pinned: pinned.pinned }, { thread: resource, pinned: true })
        const [facts] = (yield* b.kernel.invoke(threadsFacts, { threads: [resource] }).pipe(as(bob))).facts
        assert.strictEqual(facts?.pinned, true, "the guest's list shows the pin")

        const seen = yield* b.kernel.invoke(threadsSee, { thread: resource, seq: 2 }).pipe(as(bob))
        assert.strictEqual(seen.seq, 2)
        assert.strictEqual((yield* b.kernel.invoke(threadsSeen, { thread: resource }).pipe(as(bob))).seq, 2, 'the read place reads back here')

        // The host holds none of it: alice's own marks are hers, and bob's never travelled.
        const [hostFacts] = (yield* a.kernel.invoke(threadsFacts, { threads: [source.id] }).pipe(as(alice))).facts
        assert.strictEqual(hostFacts?.pinned, false, "the guest's pin is not the host's")
        assert.strictEqual((yield* a.kernel.invoke(threadsSeen, { thread: source.id }).pipe(as(alice))).seq, 0)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'a read-only share is refused a rename by the host, with a reason and a hint that name the managing right',
    () =>
      Effect.gen(function* () {
        const { a, b, alice, bob, source, resource } = yield* startTwo
        yield* share({ from: a, as: alice, to: b, grantee: bob.id, resource, operations: ['messages.list', 'messages.watch'] })
        const refused = expectDenied(yield* Effect.flip(b.kernel.invoke(threadsRename, { thread: resource, title: 'Renamed' }).pipe(as(bob))))
        assert.include(refused.reason, 'peers.thread.manage')
        assert.include(refused.hint ?? '', 'manage', 'the hint says which share right to ask the owner for')
        assert.strictEqual((yield* a.kernel.invoke(threadsGet, { thread: source.id })).title, 'Shared plan', 'the host kept its title')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )
})
