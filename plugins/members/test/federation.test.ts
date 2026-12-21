import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities } from '@notrecode/federation'
import { capabilitiesAccept, capabilitiesGrant, Invitation, peersDiscover, sharesList } from '@notrecode/federation/contracts'
import { startInstallation } from '@notrecode/federation/node'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList, messagesSend, threadsCreate, threadsGet, threadsRename } from '@notrecode/threads/contracts'
import { Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, bob, root, text } from './harness.ts'

const platform = Layer.mergeAll(KeyIdentities.layer.pipe(Layer.provideMerge(NodeCrypto.layer)), FetchHttpClient.layer, NodeServices.layer)

const operations = ['messages.send', 'messages.list', 'messages.watch'] as const
const overTheWire = <A, I>(schema: Schema.Codec<A, I>, value: A): A => Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value))

describe('members on federation', () => {
  // Two installations each bind a loopback port and sign requests with Ed25519 keys: above the 2 s default under load.
  it.live(
    'a peer that is a viewer reads a thread shared with it but cannot queue; a viewer cannot hand out capabilities',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-members-federation-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeMembersPlugin({ owners: ['root'] })] })
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite') })
        const peer = yield* b.participant('peer')
        const asPeer = withInvocation({ participant: peer, scope: {}, correlationId: 'peer' })

        yield* a.kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
        yield* a.kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
        yield* a.kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
        yield* a.kernel.invoke(membersAdd, { org: 'acme', participant: peer.id, role: 'viewer', source: 'peer' }).pipe(withInvocation(root))
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'Release' }).pipe(withInvocation(alice))
        const resource = `notre://${a.did.slice('did:key:'.length)}/thread/${thread.id}`
        yield* a.kernel.invoke(messagesSend, { thread: thread.id, parts: [text('plan')] }).pipe(withInvocation(alice))

        const byViewer = yield* Effect.exit(
          a.kernel.invoke(capabilitiesGrant, { resource, grantee: peer.id, operations: [...operations], ttlMs: 60_000 }).pipe(withInvocation(bob)),
        )
        assert.isTrue(Exit.isFailure(byViewer))
        assert.include(JSON.stringify(byViewer), 'role viewer in acme does not allow capabilities.grant')

        const invitation = yield* a.kernel
          .invoke(capabilitiesGrant, { resource, grantee: peer.id, operations: [...operations], ttlMs: 60_000 })
          .pipe(withInvocation(alice))
        yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

        const read = yield* b.kernel.invoke(messagesList, { thread: resource }).pipe(asPeer)
        assert.deepStrictEqual(
          read.messages.map(message => message.parts),
          [[text('plan')]],
          'the capability and the viewer role both allow reading',
        )
        const queued = yield* Effect.exit(b.kernel.invoke(messagesSend, { thread: resource, parts: [text('ship it')] }).pipe(asPeer))
        assert.isTrue(Exit.isFailure(queued), 'the capability allows messages.send, the viewer role on the host does not')
        assert.include(JSON.stringify(queued), 'does not allow messages.send')
        assert.lengthOf((yield* a.kernel.invoke(messagesList, { thread: thread.id }).pipe(withInvocation(alice))).messages, 1, 'nothing was written')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    30_000,
  )

  it.live(
    'a share with a peer participant signs the capability it accepts, and unsharing revokes it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-members-share-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeMembersPlugin()] })
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite') })
        const peer = yield* b.participant('peer')
        const asPeer = withInvocation({ participant: peer, scope: {}, correlationId: 'peer' })

        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'Release' }).pipe(withInvocation(alice))
        const resource = `notre://${a.did.slice('did:key:'.length)}/thread/${thread.id}`
        yield* a.kernel.invoke(messagesSend, { thread: thread.id, parts: [text('plan')] }).pipe(withInvocation(alice))

        const shared = yield* a.kernel.invoke(threadsShare, { thread: resource, with: peer.id, rights: ['read'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          shared.grants.map(grant => [grant.participant, grant.rights]),
          [[peer.id, ['read']]],
          'sharing with a peer answers the grant it stored',
        )
        const issued = yield* a.kernel.invoke(sharesList, {}).pipe(withInvocation(alice))
        const live = issued.filter(share => share.resource === resource && !share.revoked)
        assert.lengthOf(live, 1, 'sharing a thread with a participant of another installation signs the capability it carries')
        assert.strictEqual(live[0]?.grantee, peer.id)
        assert.isTrue(live[0]?.operations.includes('messages.list'), 'the read right is the peer operations a reader needs')

        const offered = yield* b.kernel.invoke(peersDiscover, { url: a.url, kind: 'thread', accept: true }).pipe(asPeer)
        assert.strictEqual(offered.accepted, 1, 'the peer finds and accepts the invitation the share signed')
        const read = yield* b.kernel.invoke(messagesList, { thread: resource }).pipe(asPeer)
        assert.deepStrictEqual(
          read.messages.map(message => message.parts),
          [[text('plan')]],
          'the accepted capability reads the thread',
        )

        yield* a.kernel.invoke(threadsUnshare, { thread: resource, with: peer.id }).pipe(withInvocation(alice))
        const after = yield* Effect.exit(b.kernel.invoke(messagesList, { thread: resource }).pipe(asPeer))
        assert.isTrue(Exit.isFailure(after), 'unsharing revokes the capability the share signed')
        assert.include(JSON.stringify(after), 'revoked')

        const revoked = yield* a.kernel.invoke(sharesList, {}).pipe(withInvocation(alice))
        assert.isTrue(
          revoked.filter(share => share.resource === resource).every(share => share.revoked),
          'the share reads back as revoked',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    30_000,
  )
  it.live(
    'the manage right travels with a share to another installation, so its peer may rename the thread at the host (M74)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-members-manage-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeMembersPlugin()] })
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite') })
        const peer = yield* b.participant('peer')
        const asPeer = withInvocation({ participant: peer, scope: {}, correlationId: 'peer' })

        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'Release' }).pipe(withInvocation(alice))
        const resource = `notre://${a.did.slice('did:key:'.length)}/thread/${thread.id}`
        yield* a.kernel.invoke(messagesSend, { thread: thread.id, parts: [text('plan')] }).pipe(withInvocation(alice))

        // A read share signs no managing: the host refuses the rename and names the right.
        yield* a.kernel.invoke(threadsShare, { thread: resource, with: peer.id, rights: ['read'] }).pipe(withInvocation(alice))
        yield* b.kernel.invoke(peersDiscover, { url: a.url, kind: 'thread', accept: true }).pipe(asPeer)
        const refused = yield* Effect.exit(b.kernel.invoke(threadsRename, { thread: resource, title: 'Renamed by peer' }).pipe(asPeer))
        assert.isTrue(Exit.isFailure(refused), 'a read share renames nothing')
        assert.include(JSON.stringify(refused), 'peers.thread.manage')
        assert.strictEqual((yield* a.kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(alice))).title, 'Release')

        // Sharing with manage signs the managing operation over the wire, next to the read the share already carried.
        yield* a.kernel.invoke(threadsShare, { thread: resource, with: peer.id, rights: ['read', 'manage'] }).pipe(withInvocation(alice))
        const live = (yield* a.kernel.invoke(sharesList, {}).pipe(withInvocation(alice))).filter(share => share.resource === resource && !share.revoked)
        assert.lengthOf(live, 1, 'the wider share replaced the narrower one')
        assert.isTrue(live[0]?.operations.includes('peers.thread.manage'), 'the manage right is the managing peer operation')
        assert.isTrue(live[0]?.operations.includes('messages.list'), 'and the read it came with')
        // The wider share is the host's until the peer accepts it: a retry before that still signs the read one, so the
        // refusal's hint says to accept the new share first, not merely to retry.
        const stale = yield* Effect.flip(b.kernel.invoke(threadsRename, { thread: resource, title: 'Renamed by peer' }).pipe(asPeer))
        assert.strictEqual(stale._tag, 'OperationDenied', JSON.stringify(stale))
        assert.include(stale._tag === 'OperationDenied' ? (stale.hint ?? '') : '', 'notre peers discover', 'the hint names how to take the new share')
        yield* b.kernel.invoke(peersDiscover, { url: a.url, kind: 'thread', accept: true }).pipe(asPeer)

        const renamed = yield* b.kernel.invoke(threadsRename, { thread: resource, title: 'Renamed by peer' }).pipe(asPeer)
        assert.strictEqual(renamed.id, resource, 'the peer reads the resource id it lists')
        assert.strictEqual((yield* a.kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(alice))).title, 'Renamed by peer')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    30_000,
  )
})
