import { assert, describe, it } from '@effect/vitest'
import { WireError } from '@notrecode/kernel/errors'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { messagesList, messagesSend, messagesWatch, threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { threadsArchiveMessages } from '@notrecode/threads/contracts/message-archive'
import {
  Invitation,
  ResourceId,
  capabilitiesAccept,
  capabilitiesGrant,
  capabilitiesList,
  capabilitiesRevoke,
  hostingExport,
  installationInfo,
  resourcesAnnounce,
  resourcesResolve,
} from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { encodeSignedBundle } from '../src/wire.ts'
import { ResourceIds } from '../src/resources.ts'
import {
  as,
  backdateArchive,
  invocationOf,
  messageCounts,
  overTheWire,
  postEnvelope,
  postSigned,
  requestPayload,
  startPair,
  startTrio,
  text,
  watchMessages,
} from './harness.ts'

const allOperations = ['messages.send', 'messages.list', 'messages.watch'] as const

describe.concurrent('federation: independent installations share one thread through owner-keyed ids', () => {
  it.live("B's participant posts to A's thread; both see it; A is the only writer; the databases never merge", () =>
    Effect.gen(function* () {
      const { a, b, pathOf } = yield* startPair
      assert.notStrictEqual(a.did, b.did)
      assert.notStrictEqual(a.url, b.url)
      const alice = yield* a.participant('alice')
      const bob = yield* b.participant('bob')

      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      assert.isTrue(Schema.is(ResourceId)(resource))
      assert.strictEqual(ResourceIds.ownerOf(resource), a.did)

      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

      const watch = yield* watchMessages(b, resource, invocationOf(bob))
      const first = yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('hi from A')] }).pipe(as(alice))
      const second = yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('hello from B')] }).pipe(as(bob))
      assert.deepStrictEqual([first.seq, second.seq], [1, 2])
      assert.deepStrictEqual([second.author.id, second.author.installation], [bob.id, b.did])
      assert.strictEqual(second.correlationId, `corr-${bob.id.slice(-6)}`)

      const seenByA = yield* a.kernel.invoke(messagesList, { thread: resource }).pipe(as(alice))
      const seenByB = yield* b.kernel.invoke(messagesList, { thread: resource }).pipe(as(bob))
      assert.deepStrictEqual(
        seenByA.messages.map(message => [message.seq, message.parts]),
        [
          [1, [text('hi from A')]],
          [2, [text('hello from B')]],
        ],
      )
      assert.deepStrictEqual(seenByB, seenByA)
      assert.deepStrictEqual(yield* watch.seqsUntil(2), [1, 2])

      const location = yield* b.kernel.invoke(resourcesResolve, { resource })
      assert.strictEqual(location._tag, 'Remote')
      assert.strictEqual(yield* messageCounts(pathOf('a')), 2)
      assert.strictEqual(yield* messageCounts(pathOf('b')), 0)

      // A local thread id keeps working for local callers: location transparency is additive.
      assert.deepStrictEqual((yield* a.kernel.invoke(messagesList, { thread: thread.id }).pipe(as(alice))).messages.length, 2)
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('federation.installation.info names this installation; capabilities.list shows exactly what another one shared', () =>
    Effect.gen(function* () {
      const { a, b } = yield* startPair
      const bob = yield* b.participant('bob')
      assert.deepStrictEqual(yield* a.kernel.invoke(installationInfo, {}), { did: a.did, url: a.url })
      assert.deepStrictEqual(yield* b.kernel.invoke(capabilitiesList, {}), [], 'nothing shared yet')

      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'listed' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)
      assert.deepStrictEqual(yield* b.kernel.invoke(capabilitiesList, {}), [
        { resource, operations: [...allOperations], expiresAt: invitation.capability.capability.expiresAt, host: a.url },
      ])
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live("revoking the capability makes B's next call fail with a denial; nothing is written", () =>
    Effect.gen(function* () {
      const { a, b, pathOf } = yield* startPair
      const bob = yield* b.participant('bob')
      const mallory = yield* b.participant('mallory')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, {
        resource,
        grantee: bob.id,
        operations: ['messages.send'],
        ttlMs: 60_000,
      })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)

      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('allowed')] }).pipe(as(bob))
      const notGranted = yield* Effect.flip(b.kernel.invoke(messagesList, { thread: resource }).pipe(as(bob)))
      assert.strictEqual(notGranted._tag, 'OperationDenied')
      assert.include(notGranted._tag === 'OperationDenied' ? notGranted.reason : '', 'does not include messages.list')

      const otherParticipant = yield* Effect.flip(b.kernel.invoke(messagesSend, { thread: resource, parts: [text('x')] }).pipe(as(mallory)))
      assert.strictEqual(otherParticipant._tag, 'OperationDenied')
      assert.include(otherParticipant._tag === 'OperationDenied' ? otherParticipant.reason : '', 'no capability')

      yield* a.kernel.invoke(capabilitiesRevoke, { resource, capabilityId: invitation.capability.capability.id, confirm: true })
      const denied = yield* Effect.flip(b.kernel.invoke(messagesSend, { thread: resource, parts: [text('after revoke')] }).pipe(as(bob)))
      assert.strictEqual(denied._tag, 'OperationDenied')
      if (denied._tag !== 'OperationDenied') return
      assert.include(denied.reason, 'revoked')
      assert.strictEqual(denied.by, `${a.did}:federation/capability`)
      assert.strictEqual(yield* messageCounts(pathOf('a')), 1)
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('moving the thread from A to C keeps the resource id valid for B, live watch included', () =>
    Effect.gen(function* () {
      const { a, b, c, pathOf } = yield* startTrio
      const alice = yield* a.participant('alice')
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'portable' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const forBob = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, forBob)

      const watch = yield* watchMessages(b, resource, invocationOf(bob))
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('before move')] }).pipe(as(bob))
      yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })

      const afterMove = yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('after move')] }).pipe(as(bob))
      assert.deepStrictEqual([afterMove.thread, afterMove.seq], [resource, 2])
      const location = yield* b.kernel.invoke(resourcesResolve, { resource })
      assert.strictEqual(location._tag === 'Remote' ? location.host.record.installation : 'local', c.did)
      assert.strictEqual(location._tag === 'Remote' ? location.host.record.version : 0, 2)

      // The owner keeps its key but is no longer the writer: it needs a capability and goes through C like anyone else.
      const forAlice = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: alice.id, operations: allOperations, ttlMs: 60_000 })
      yield* a.kernel.invoke(capabilitiesAccept, forAlice)
      const ownerMessage = yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('owner via C')] }).pipe(as(alice))
      assert.strictEqual(ownerMessage.seq, 3)

      const onC = yield* c.kernel.invoke(messagesList, { thread: resource })
      assert.deepStrictEqual(
        onC.messages.map(message => [message.seq, message.parts]),
        [
          [1, [text('before move')]],
          [2, [text('after move')]],
          [3, [text('owner via C')]],
        ],
      )
      const watched = yield* watch.messagesUntil(3)
      assert.deepStrictEqual(watched, [
        { seq: 1, text: 'before move' },
        { seq: 2, text: 'after move' },
        { seq: 3, text: 'owner via C' },
      ])

      assert.strictEqual(yield* messageCounts(pathOf('a')), 1)
      assert.strictEqual(yield* messageCounts(pathOf('b')), 0)
      assert.strictEqual(yield* messageCounts(pathOf('c')), 3)

      // A host record not signed by the owner key cannot hijack the resource.
      const forged = {
        record: { resource, installation: b.did, url: b.url, version: 99, issuedAt: yield* Clock.currentTimeMillis },
        signature: forBob.capability.signature,
      }
      const rejected = yield* Effect.flip(b.kernel.invoke(resourcesAnnounce, forged))
      assert.strictEqual(rejected._tag, 'InvalidRecord')
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('a revocation issued on the owner after a move reaches the new host', () =>
    Effect.gen(function* () {
      const { a, b, c, pathOf } = yield* startTrio
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'revoked after move' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('before move')] }).pipe(as(bob))
      yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })

      yield* a.kernel.invoke(capabilitiesRevoke, { resource, capabilityId: invitation.capability.capability.id, confirm: true })
      const denied = yield* Effect.flip(b.kernel.invoke(messagesSend, { thread: resource, parts: [text('after revoke')] }).pipe(as(bob)))
      assert.strictEqual(denied._tag, 'OperationDenied')
      if (denied._tag !== 'OperationDenied') return
      assert.include(denied.reason, 'revoked')
      assert.strictEqual(denied.by, `${c.did}:federation/capability`)
      assert.strictEqual(yield* messageCounts(pathOf('c')), 1)
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('without confirm, hosting.export previews what leaves and moves nothing', () =>
    Effect.gen(function* () {
      const { a, c, pathOf } = yield* startTrio
      const alice = yield* a.participant('alice')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'preview' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('one')] }).pipe(as(alice))
      yield* a.kernel
        .invoke(messagesSend, {
          thread: resource,
          parts: [text('two'), { _tag: 'AttachmentRef', uri: 'https://example.com/notes.txt', mediaType: 'text/plain' }],
        })
        .pipe(as(alice))
      const to = { installation: c.did, url: c.url }

      const preview = yield* a.kernel.invoke(hostingExport, { resource, to })
      // A link that is not a stored artifact has no contents to carry; artifacts and settings are in carry.test.ts.
      assert.deepInclude(preview, { _tag: 'Preview', messages: 2, attachments: 0, attachmentBytes: 0, settings: 0, revokedCapabilities: 0 })
      assert.include(preview._tag === 'Preview' ? preview.hint : '', 'confirm: true')
      assert.strictEqual((yield* a.kernel.invoke(resourcesResolve, { resource }))._tag, 'Local', 'the preview fences nothing')
      assert.strictEqual(yield* messageCounts(pathOf('c')), 0, 'the preview pushes nothing')

      const moved = yield* a.kernel.invoke(hostingExport, { resource, to, confirm: true })
      assert.strictEqual(moved._tag, 'Exported')
      assert.strictEqual(yield* messageCounts(pathOf('c')), 2)
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live("hosting.export carries an archived thread's messages moved to a cold segment, not only its newest", () =>
    Effect.gen(function* () {
      const { a, c, pathOf } = yield* startTrio
      const alice = yield* a.participant('alice')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'cold' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      for (const word of ['one', 'two', 'three']) yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text(word)] }).pipe(as(alice))
      yield* a.kernel.invoke(threadsArchive, { thread: thread.id })
      yield* backdateArchive({ filename: pathOf('a'), thread: thread.id, days: 31 })
      const moved = yield* a.kernel.invoke(threadsArchiveMessages, { apply: true })
      assert.strictEqual(moved.messages, 2, 'the older two leave the database')

      const exported = yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })
      assert.strictEqual(exported._tag, 'Exported')
      const onC = yield* c.kernel.invoke(messagesList, { thread: resource })
      assert.deepStrictEqual(
        onC.messages.map(message => message.parts),
        [[text('one')], [text('two')], [text('three')]],
      )
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('replaying the exported bundle on the new host does not roll the thread back', () =>
    Effect.gen(function* () {
      const { a, b, c, pathOf } = yield* startTrio
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'replay' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('before move')] }).pipe(as(bob))
      const exported = yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('after move')] }).pipe(as(bob))

      // The old snapshot is owner-signed, but it is already applied: importing it again must not delete newer messages.
      assert.strictEqual(exported._tag, 'Exported')
      if (exported._tag !== 'Exported') return
      const replay = yield* postEnvelope({ url: c.url, path: '/federation/import', body: encodeSignedBundle(exported) })
      assert.strictEqual(replay.status, 204)
      assert.strictEqual(yield* messageCounts(pathOf('c')), 2)
      const onC = yield* c.kernel.invoke(messagesList, { thread: resource })
      assert.deepStrictEqual(
        onC.messages.map(message => message.seq),
        [1, 2],
      )
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('a validly signed peer request for a non-federated operation is denied before it reaches the kernel', () =>
    Effect.gen(function* () {
      const { a, b } = yield* startPair
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      const signer = yield* b.signer('bob')
      const response = yield* postSigned({
        url: a.url,
        path: '/federation/call',
        payload: requestPayload({
          operation: hostingExport.id,
          input: { resource, to: { installation: b.did, url: b.url }, confirm: true },
          participant: bob,
          capability: invitation.capability,
          audience: a.did,
        }),
        signer,
      })
      assert.strictEqual(response.status, 403)
      const error = Schema.decodeUnknownSync(WireError)(response.json)
      assert.strictEqual(error._tag, 'OperationDenied')
      assert.include(error._tag === 'OperationDenied' ? error.reason : '', 'not federated')
      assert.strictEqual((yield* a.kernel.invoke(resourcesResolve, { resource }))._tag, 'Local')
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('a remote watch opens on the tail the caller asked for', () =>
    Effect.gen(function* () {
      const { a, b } = yield* startTrio
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'watch tail' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      yield* b.kernel.invoke(
        capabilitiesAccept,
        yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 }),
      )
      yield* Effect.forEach(['one', 'two', 'three'], said => a.kernel.invoke(messagesSend, { thread: resource, parts: [text(said)] }), { discard: true })
      const first = yield* b.kernel.stream(messagesWatch, { thread: resource, tail: 1 }).pipe(Stream.runHead, as(bob))
      assert.deepStrictEqual(
        Option.map(first, event => (event._tag === 'Snapshot' ? event.messages.map(message => message.seq) : [])),
        Option.some([3]),
      )
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('movement changes the messages.watch target: B keeps receiving deltas from the new host', () =>
    Effect.gen(function* () {
      const { a, b, c } = yield* startTrio
      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'watch move' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)
      const watch = yield* watchMessages(b, resource, invocationOf(bob))
      yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('only from C')] }).pipe(as(bob))
      assert.deepStrictEqual(yield* watch.messagesUntil(1), [{ seq: 1, text: 'only from C' }])
      // A watch that starts after the move resolves C directly.
      const late = yield* watchMessages(b, resource, invocationOf(bob))
      assert.deepStrictEqual(yield* late.seqsUntil(1), [1])
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )
})
