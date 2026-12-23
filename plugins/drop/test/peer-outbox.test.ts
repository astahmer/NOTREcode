import type { EventBus } from '@notrecode/events-bus'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { artifactsPlugin } from '@notrecode/artifacts'
import { type DropPluginOptions, makeDropPlugin } from '@notrecode/drop'
import { dropAudit, dropList, dropOpen, dropSend } from '@notrecode/drop/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { Clock, ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import { Invitation, capabilitiesAccept, capabilitiesGrant } from '@notrecode/federation/contracts'
import { type Installation, startInstallation } from '@notrecode/federation/node'
import { dropPeerDeliver, type PeerDrop } from '../src/outbox.ts'

/**
 * Peer delivery between two real installations: A queues a drop addressed to B's did, the outbox resolves B's address
 * from the capability A holds and delivers it over the signed federation channel, and B stores it as `delivered`.
 * Nothing is mocked: two kernels, two sqlite files, two loopback ports, one signed peer call.
 */

/** The runtime's own `Secrets`, closed here: an installation started without a runtime supplies no secret store. */
const secretsLayer = layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))))

/**
 * The drop plugin as an installation extra: its setup resolves `Secrets` once and captures it, so providing the layer
 * there leaves the operations needing nothing. The test boots real installations instead of a bare kernel because the
 * federation seam is a signed HTTP call, which only a served installation answers.
 */
const dropWithSecrets = (options: DropPluginOptions = {}): Plugin<SqlClient.SqlClient | EventBus> => {
  const plugin = makeDropPlugin(options)
  return definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: plugin.setup.pipe(Effect.provide(secretsLayer)),
  })
}

/** Every test runs on the node platform: an installation binds a real loopback port and writes a real sqlite file. */
const onNode = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, NodeServices.layer)

const start = (options: { readonly name: string; readonly drop?: DropPluginOptions }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: `notre-drop-peer-${options.name}-` })
    return yield* startInstallation({
      databasePath: path.join(directory, `${options.name}.sqlite`),
      plugins: [artifactsPlugin({ expose: false }), dropWithSecrets(options.drop)],
    })
  })

const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({
  participant: { id, kind },
  scope: {},
  correlationId: `corr-${id}`,
})

const root = as('root')
/** The installation itself as a participant: what a peer drop names when it addresses no person there. */
const installationOf = (installation: Installation) => as(installation.did)

/** One owner-keyed resource of an installation, the thing a capability is granted over. */
const resourceOf = (installation: Installation, agent: string) => `notre://${installation.did.slice('did:key:'.length)}/agent/${agent}`

/**
 * B grants A a capability over a resource B owns, and A accepts it: A then holds B's published address
 * (`capabilities.list` names the host of that resource) and B lists A as a peer it already works with (`shares.list`).
 */
const pair = (options: { readonly a: Installation; readonly b: Installation }) =>
  Effect.gen(function* () {
    const invitation = yield* options.b.kernel.invoke(capabilitiesGrant, {
      resource: resourceOf(options.b, 'drop-peer'),
      grantee: options.a.did,
      operations: ['federation.agents.remote.describe'],
      ttlMs: 3_600_000,
    })
    const wire = Schema.decodeUnknownSync(Invitation)(Schema.encodeSync(Invitation)(invitation))
    yield* options.a.kernel.invoke(capabilitiesAccept, wire)
  })

const outboxOf = (installation: Installation, who: Invocation) => installation.kernel.invoke(dropList, { box: 'outbox' }).pipe(withInvocation(who))

const inboxOf = (installation: Installation, who: Invocation) => installation.kernel.invoke(dropList, { box: 'inbox' }).pipe(withInvocation(who))

const peerDrop = (options: { readonly id: string; readonly to: string; readonly text: string }): PeerDrop => ({
  id: options.id,
  to: options.to,
  kind: 'text',
  name: null,
  size: options.text.length,
  risky: false,
  mediaType: null,
  note: null,
  thread: null,
  viewOnce: false,
  createdAt: 1_000,
  expiresAt: 9_999_999_999_999,
  payload: { kind: 'text', text: options.text },
})

describe('peer drops and the outbox', () => {
  it.live('delivers a queued peer drop and stores it on the recipient installation', () =>
    onNode(
      Effect.scoped(
        Effect.gen(function* () {
          const a = yield* start({ name: 'a' })
          const b = yield* start({ name: 'b' })
          yield* pair({ a, b })

          const sent = yield* a.kernel
            .invoke(dropSend, { target: { kind: 'peer', installation: b.did }, payload: { kind: 'text', text: 'a peer hello' } })
            .pipe(withInvocation(root))

          // The sender's own row moved: a peer drop is no longer left `queued` forever.
          assert.strictEqual(sent.drop.status, 'delivered')
          const outbox = yield* outboxOf(a, root)
          assert.deepStrictEqual(
            outbox.drops.map(drop => [drop.id, drop.status, drop.to]),
            [[sent.drop.id, 'delivered', b.did]],
          )

          // The recipient installation holds it as an arrival it can open, addressed to the installation itself.
          const inbox = yield* inboxOf(b, installationOf(b))
          assert.deepStrictEqual(
            inbox.drops.map(drop => [drop.id, drop.status, drop.kind, drop.from]),
            [[sent.drop.id, 'delivered', 'text', a.did]],
          )
          const opened = yield* b.kernel.invoke(dropOpen, { id: sent.drop.id }).pipe(withInvocation(installationOf(b)))
          assert.deepStrictEqual(opened.payload, { kind: 'text', text: 'a peer hello' })

          // The sender audited the delivery under its own owner, next to the send itself.
          const audit = yield* a.kernel.invoke(dropAudit, { drop: sent.drop.id }).pipe(withInvocation(as('local')))
          const relayed: Invocation = { ...as('local'), participant: { ...as('local').participant, onBehalfOf: root.participant } }
          const refused = yield* Effect.flip(a.kernel.invoke(dropAudit, { drop: sent.drop.id }).pipe(withInvocation(relayed)))
          assert.deepInclude(refused, { reason: 'forbidden' }, 'someone acting for the owner is not the owner')
          assert.deepStrictEqual(
            audit.events.map(event => event.event),
            ['delivered', 'sent'],
          )
        }),
      ),
    ),
  )

  it.live('keeps a peer drop queued until an address is known, then drains it', () =>
    onNode(
      Effect.scoped(
        Effect.gen(function* () {
          const a = yield* start({ name: 'a' })
          const b = yield* start({ name: 'b' })

          // No capability, no address: the send reports the row as still queued instead of pretending it went.
          const queued = yield* a.kernel
            .invoke(dropSend, { target: { kind: 'peer', installation: b.did }, payload: { kind: 'text', text: 'wait for me' } })
            .pipe(withInvocation(root))
          assert.strictEqual(queued.drop.status, 'queued')
          assert.deepStrictEqual((yield* inboxOf(b, installationOf(b))).drops, [])

          yield* pair({ a, b })

          // The explicit drain is the retry: the same row goes, and the report says so.
          const report = yield* a.kernel.invokeEncoded('drop.outbox.drain', {}).pipe(withInvocation(root))
          assert.deepStrictEqual(report, { delivered: [queued.drop.id], expired: [], failed: [] })
          assert.deepStrictEqual(
            (yield* inboxOf(b, installationOf(b))).drops.map(drop => [drop.id, drop.status]),
            [[queued.drop.id, 'delivered']],
          )
        }),
      ),
    ),
  )

  it.live('refuses an inbound peer drop from an unknown installation, and every one under receiveFrom off', () =>
    onNode(
      Effect.scoped(
        Effect.gen(function* () {
          const a = yield* start({ name: 'a' })
          const b = yield* start({ name: 'b' })
          const closed = yield* start({ name: 'closed', drop: { receiveFrom: 'off' } })

          // B works with nobody yet: an installation it never granted anything is not allowed to put a drop here.
          const unknown = yield* Effect.result(
            b.kernel.invoke(dropPeerDeliver, peerDrop({ id: 'drp_00000000000000aa', to: b.did, text: 'uninvited' })).pipe(withInvocation(installationOf(a))),
          )
          assert.strictEqual(unknown._tag, 'Failure')
          assert.include(JSON.stringify(unknown), 'is not an installation this one works with')
          assert.include(JSON.stringify(unknown), 'drop.receiveFrom')
          assert.deepStrictEqual((yield* inboxOf(b, installationOf(b))).drops, [], 'a refused drop is never stored')

          // `off` refuses even a peer this installation already works with, before anything is stored.
          yield* pair({ a, b: closed })
          const off = yield* Effect.result(
            closed.kernel
              .invoke(dropPeerDeliver, peerDrop({ id: 'drp_00000000000000bb', to: closed.did, text: 'not now' }))
              .pipe(withInvocation(installationOf(a))),
          )
          assert.strictEqual(off._tag, 'Failure')
          assert.include(JSON.stringify(off), 'drop.receiveFrom is off')
          assert.deepStrictEqual((yield* inboxOf(closed, installationOf(closed))).drops, [])
        }),
      ),
    ),
  )

  it.live('refuses a peer file whose bytes do not hash to the id the sender named', () =>
    onNode(
      Effect.scoped(
        Effect.gen(function* () {
          const a = yield* start({ name: 'a' })
          const b = yield* start({ name: 'b' })
          yield* pair({ a, b })
          const bytes = Base64.encode(new TextEncoder().encode('the file the sender stored'))
          const now = yield* Clock.currentTimeMillis
          const forged: PeerDrop = {
            id: 'drp_00000000000000cc',
            to: b.did,
            kind: 'file',
            name: 'report.txt',
            size: 27,
            risky: false,
            mediaType: 'text/plain',
            note: null,
            thread: null,
            viewOnce: false,
            createdAt: 1_000,
            expiresAt: now + 3_600_000,
            payload: { kind: 'file', artifactId: `sha256:${'0'.repeat(64)}`, base64: bytes, mediaType: 'text/plain' },
          }
          const refused = yield* Effect.result(b.kernel.invoke(dropPeerDeliver, forged).pipe(withInvocation(installationOf(a))))
          assert.strictEqual(refused._tag, 'Failure')
          assert.include(JSON.stringify(refused), 'arrived with different bytes than the sender stored')
          assert.deepStrictEqual((yield* inboxOf(b, installationOf(b))).drops, [], 'a drop whose bytes do not match is never stored')
        }),
      ),
    ),
  )
})
