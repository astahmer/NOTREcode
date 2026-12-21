import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, type Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { webAccessRequests, webApproveAccess, webDenyAccess, webRequestAccess, webRequestStatus, webSessions } from '../../web-auth/src/contracts.ts'
import { webAuthPlugin } from '../../web-auth/src/plugin.ts'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesPair, devicesSelf, relayServe } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/**
 * The vulnerability under test, end to end: `web.approveAccess` signs a waiting browser in with a session that acts as
 * the approver, and anyone on the network can create the request (`web.requestAccess` is pre-auth). A device paired
 * `@admin` without `--approve` could therefore admit any browser, and that browser was then served the installation's
 * exposure — wider than the device's own pairing. The fix declares the approval family (`approval: true`), which is what
 * the relay guard reads; a rejection grants nothing, so `web.denyAccess` stays unflagged.
 */

/** `@default` is the real client set the runtime expands; `@admin` may pair and list devices. */
const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry =>
    entry === '@default'
      ? ['runs.start', 'runs.approve', 'runs.reject', 'runs.get', 'reviews.accept', 'devices.self']
      : entry === '@admin'
        ? ['devices.pair', 'devices.list', 'devices.revoke']
        : [entry],
  )

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, NodeServices.layer, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

/** A relaying installation whose kernel serves the web UI's sign-in operations next to the relay. */
const installation = Effect.gen(function* () {
  const relay = yield* serveRelay()
  const kernel = yield* makeKernel([
    webAuthPlugin(),
    relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure, revocationCheckSeconds: 1 }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)

  /** A pairing link granting `grants` to the device; `approve` is the owner-granted approval capability. */
  const pair = (grants: ReadonlyArray<string>, approve: boolean) =>
    Effect.gen(function* () {
      const pairing = yield* kernel.invoke(devicesPair, { expose: grants, approve })

      const link = PairingLinks.parse(pairing.link)
      if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
      return link.value
    })
  return { kernel, pair }
})

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

const owner = human('owner')

/**
 * A browser nobody vouched for asks to sign in, and the owner reads the id the decision takes: the request id the
 * waiting page holds never leaves that browser, so the owner only ever sees this one.
 */
const waitingBrowser = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const created = yield* kernel.invoke(webRequestAccess, { name: 'Laptop', address: '203.0.113.9', host: '127.0.0.1:3000' })
    const listed = yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))
    const pending = listed.requests[0]
    if (pending === undefined) return yield* Effect.die('no pending sign-in request')

    return { created, pending }
  })

/** The sessions this installation minted, as the owner lists them; a session is what a browser signs in with. */
const sessions = (kernel: KernelShape) => Effect.map(kernel.invoke(webSessions, {}).pipe(withInvocation(owner)), listed => listed.sessions)

/** The guard a device's calls meet: its row is re-read, and an approval needs the owner's grant. */
const pairedDeviceGuard = 'paired-device'

/**
 * A refusal that does not come from the paired-device guard: the operation is device-reachable, so the guard is on it,
 * but a caller that is not a paired device is never denied by it.
 */
const gated = (explanation: { readonly steps: ReadonlyArray<{ readonly contribution: string }> }) =>
  explanation.steps.some(step => step.contribution.endsWith(pairedDeviceGuard))

const deviceCaller = human('did:key:z6MkwebApproveScopeTest', { correlationId: 'web-approve-scope' })

describe('the approval family `web.approveAccess` belongs to', () => {
  it.live(
    'is guarded for every caller, while a rejection grants nothing and stays outside it',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          assert.isTrue(gated(yield* kernel.explain(webApproveAccess, deviceCaller)), 'approving a sign-in decides who a browser becomes')
          assert.isFalse(gated(yield* kernel.explain(webDenyAccess, deviceCaller)), 'refusing a sign-in grants nothing')
        }),
      ),
    10_000,
  )
})

describe('a paired device deciding a browser sign-in', () => {
  it.live(
    'a device paired without the approval capability cannot sign a browser in',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          // Both decisions are granted, so only the approval capability separates them: refusing stays available.
          const credentials = yield* pairDevice({
            link: yield* pair(['@default', 'web.approveAccess', 'web.denyAccess'], false),
            name: 'phone',
          })
          const client: TransportClient = yield* clientOf(credentials)
          // The device row shows the missing capability: it has no approval grant.
          assert.isFalse((yield* client.invoke(devicesSelf, {})).approve)
          const { created, pending } = yield* waitingBrowser(kernel)
          const outcome = yield* Effect.result(client.invoke(webApproveAccess, { id: pending.id }))
          // The refusal names the recovery path: the owner pairs the device with `notre pair --approve`, or decides here.
          assert.strictEqual(outcome._tag, 'Failure', 'a browser sign-in is an approval a device without --approve cannot make')
          assert.include(JSON.stringify(outcome), 'notre pair --approve')
          // The browser still waits for a person, and no session exists for anyone.
          assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Pending')
          assert.deepStrictEqual(yield* sessions(kernel), [])
          // Refusing a call grants nothing, so the device that reached the request may still say no to it.
          const denied = yield* client.invoke(webDenyAccess, { id: pending.id })
          assert.strictEqual(denied.request.id, pending.id)
          assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Denied')
        }),
      ),
    10_000,
  )

  it.live(
    'a device the owner paired with `approve: true` signs the browser in as itself',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pair } = yield* installation
          const credentials = yield* pairDevice({ link: yield* pair(['@default', 'web.approveAccess'], true), name: 'trusted phone' })
          const client: TransportClient = yield* clientOf(credentials)
          assert.isTrue((yield* client.invoke(devicesSelf, {})).approve)
          const { created } = yield* waitingBrowser(kernel)
          const approved = yield* client.invoke(webApproveAccess, { id: created.matchCode })
          // The session speaks for the device that decided, never for the installation's owner.
          assert.strictEqual(approved.participant.id, client.participant.id)
          const status = yield* kernel.invoke(webRequestStatus, { requestId: created.requestId })
          assert.strictEqual(status._tag, 'Approved')
          assert.include(JSON.stringify(status), client.participant.id, 'the browser signs in as the approver on its next poll')
          assert.deepStrictEqual(
            (yield* sessions(kernel)).map(session => session.participant.id),
            [client.participant.id],
          )
        }),
      ),
    10_000,
  )

  it.live(
    'the owner on the installation still approves a request in one step',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const { created, pending } = yield* waitingBrowser(kernel)
          const approved = yield* kernel.invoke(webApproveAccess, { id: pending.id }).pipe(withInvocation(owner))
          assert.strictEqual(approved.participant.id, owner.participant.id, 'the owner’s own approval needs no pairing')
          assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Approved')
        }),
      ),
    10_000,
  )
})
