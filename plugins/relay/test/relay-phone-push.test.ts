import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeInboxPlugin, notificationsSend, pushList, pushPublicKey, pushSubscribe, webPushPlugin } from '@notrecode/inbox'
import { inboxAct, inboxList } from '@notrecode/inbox/contracts'
import { invitesCreate, invitesList, invitesPending, invitesPhoneLink, makeInvitesPlugin } from '@notrecode/invites'
import { invitesNotificationKinds } from '@notrecode/invites/notification'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { AnyOperation, Audience } from '@notrecode/kernel/operation'
import { makeMembersPlugin } from '@notrecode/members'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webAuthPlugin } from '@notrecode/web-auth'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Scope, Stream } from 'effect'
import { KeyAgreement, KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { WebPush, webPushCryptoLayer } from '../../inbox/src/web-push/crypto.ts'
import { makePushStub, subscriptionInput } from '../../inbox/test/push-stub.ts'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesConfirm, devicesList, devicesPair, devicesRevoke, devicesTrust, relayServe, relayStatus } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/**
 * M53 (VISION §6 items 5 and 20): a phone paired through the relay is reached the way a served browser is. It subscribes
 * to Web Push itself over the relay channel, under the participant it calls as (D132), so the installation pushes it the
 * same title and label, outbound, through the in-process push service the M46 tests use; and a phone waiting on an
 * invitation raises one Needs action row for the person who may let it in, with Approve and Deny, not only a row in
 * Share. The plugins are the real ones an installation composes, with the inbox and web-push beside them.
 */

const root: Invocation = { participant: { id: 'root', kind: 'human' }, scope: {}, correlationId: 'relay-phone-push' }
const asRoot = withInvocation(root)

/** The runtime's expansion: each group stands for the loaded operations declaring that audience. */
const audiences = new Map<string, Audience>([
  ['@default', 'default'],
  ['@admin', 'admin'],
  ['@ui', 'ui'],
  ['@guest', 'guest'],
])
const expandExposure = (options: { readonly expose: ReadonlyArray<string>; readonly operations: ReadonlyArray<AnyOperation> }) => [
  ...new Set(
    options.expose.flatMap(entry => {
      const audience = audiences.get(entry)
      if (audience === undefined) return [entry]
      return options.operations.filter(operation => operation.exposure?.includes(audience) === true).map(operation => operation.id)
    }),
  ),
]

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay-phone-push.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer, webPushCryptoLayer, NodeServices.layer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

/**
 * A loopback relay and push service, an installation behind the relay with the inbox and web-push, and a shared thread.
 * `appUrl` is the relay app page a pairing link opens; `null` leaves it unset, as an installation that set only relay.url.
 */
const installationWith = (relayApp: { readonly appUrl: string | null }) =>
  Effect.gen(function* () {
    const signatures = yield* Signature.Signature
    const agreement = yield* KeyAgreement.KeyAgreement
    const random = yield* SecureRandom.SecureRandom
    const vapidPair = yield* signatures.generateKeyPair(Signature.ecdsaP256)
    const vapidJwk = yield* KeyFormat.encode(KeyFormat.jwk, vapidPair.privateKey)
    const stub = yield* makePushStub({ vapidPublicKey: yield* WebPush.vapidPublicKey(vapidJwk) })

    const relay = yield* serveRelay({})
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      runsPlugin(),
      makeParticipantsPlugin(),
      makeMembersPlugin({ owners: ['root'] }),
      webAuthPlugin(),
      makeInvitesPlugin({ ttlSeconds: 3_600, auditEvents: 50 }),
      makeInboxPlugin({ notificationKinds: invitesNotificationKinds }),
      webPushPlugin({
        owner: 'root',
        vapidKey: 'secret:VAPID',
        subject: 'mailto:notifications@notrecode.test',
        allowedEndpoints: [stub.origin],
        resolveSecret: () => Effect.succeed(JSON.stringify(vapidJwk)),
      }),
      relayPlugin({
        url: relay.wsUrl,
        ...(relayApp.appUrl === null ? {} : { appUrl: relayApp.appUrl }),
        expandExposure,
        revocationCheckSeconds: 1,
        guestPushSweep: '100 millis',
      }),
    ])
    const connected = yield* Deferred.make<void>()
    yield* kernel.stream(relayServe, {}).pipe(
      Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
      asRoot,
      Effect.forkScoped,
    )
    yield* Deferred.await(connected)
    const invited = yield* kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(asRoot)
    const { invite } = yield* kernel
      .invoke(invitesCreate, { thread: invited.id, role: 'member', target: 'person', name: 'Bea', origin: 'https://mates.tail1234.ts.net:7340' })
      .pipe(asRoot)

    /** Pairs a phone from a link `devices.pair` printed, with what the caller asked of the pairing. */
    const pairPhone = (input: typeof devicesPair.input.Type, name: string) =>
      Effect.gen(function* () {
        const pairing = yield* kernel.invoke(devicesPair, input).pipe(asRoot)
        const link = PairingLinks.parse(pairing.link)
        if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
        return yield* pairDevice({ link: link.value, name })
      })

    /** The browser's half of a subscription: its own P-256 key and auth secret, trusted by the stub at `path`. */
    const browserKeys = (path: string, label: string) =>
      Effect.gen(function* () {
        const device = yield* agreement.generateKeyPair(KeyAgreement.ecdhP256)
        const uaPublic = yield* KeyAgreement.toBytes(device.publicKey)
        const auth = yield* random.randomBytes(16)
        stub.trust({ path, privateKey: device.privateKey, uaPublic, auth })
        return { ...subscriptionInput({ stubOrigin: stub.origin, path, uaPublic, auth }), label }
      })

    return { kernel, stub, invited, invite, pairPhone, browserKeys }
  })

const installation = installationWith({ appUrl: 'https://app.notrecode.test/' })

/** The sharer's Needs action rows for one waiting phone, by the device id its notification names. */
const needsAction = (kernel: Effect.Success<typeof installation>['kernel'], device: string) =>
  kernel.invoke(inboxList, { view: 'needs-action' }).pipe(
    asRoot,
    Effect.map(listed => listed.items.filter(item => item.notification?.subject.id === device && item.resolvedAt === null)),
  )

/**
 * The row once it is there: the host answers the phone before it tells the installation the phone waits, so the row may
 * land a moment after `pairDevice` returns. Polled briefly, never slept on blindly.
 */
const raised = (kernel: Effect.Success<typeof installation>['kernel'], device: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 300; attempt++) {
      const rows = yield* needsAction(kernel, device)
      if (rows.length > 0) return rows
      yield* Effect.sleep('10 millis')
    }
    return []
  })

describe('push to a phone paired through the relay (D123, D132)', () => {
  it.live(
    'an invitation guest phone subscribes over the relay within its @guest ceiling, lists its own row, and is pushed the title and label only',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, stub, invited, invite, pairPhone, browserKeys } = yield* installation
          const credentials = yield* pairPhone({ invite: invite.id, confirm: true }, 'Bea phone')
          const waiting = (yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending
          yield* kernel.invokeEncoded('invites.approve', { code: waiting[0]?.id ?? '' }).pipe(asRoot)

          const phone = yield* clientOf(credentials)
          const guest = `guest:${invite.id}:1`
          assert.strictEqual(phone.participant.id, guest)
          assert.isString((yield* phone.invoke(pushPublicKey, {})).publicKey, 'the page reads the application server key over the relay')
          const keys = yield* browserKeys('/push/bea-phone', 'iPhone · Safari')
          const subscribed = yield* phone.invoke(pushSubscribe, keys)
          const listed = yield* phone.invoke(pushList, { endpoint: keys.endpoint })
          assert.deepStrictEqual(
            listed.subscriptions.map(row => [row.id, row.thisDevice ?? false]),
            [[subscribed.id, true]],
            'the phone sees its own device row, marked as this device',
          )
          assert.lengthOf((yield* kernel.invoke(pushList, {}).pipe(asRoot)).subscriptions, 0, 'the row is the guest’s, not the owner’s')

          // A row addressed to the guest (a reply to a run it started, say) is pushed to the phone: title, never body.
          yield* kernel
            .invoke(notificationsSend, { participant: { id: guest, kind: 'human', installation: null }, title: 'Reply in Fix login', body: 'secret plan' })
            .pipe(asRoot)
          const received = yield* stub.next
          assert.strictEqual(received.status, 201, received.problem)
          assert.strictEqual(received.path, '/push/bea-phone')
          assert.strictEqual(received.payload?.title, 'Reply in Fix login')
          assert.notInclude(received.raw ?? '', 'secret plan', 'the body never travels through the push service')
        }),
      ),
    30_000,
  )

  it.live(
    'a guest whose invitation was revoked is pushed nothing more of the thread it may no longer read',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, stub, invited, invite, pairPhone, browserKeys } = yield* installation
          const credentials = yield* pairPhone({ invite: invite.id, confirm: true }, 'Bea phone')
          const waiting = (yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending
          yield* kernel.invokeEncoded('invites.approve', { code: waiting[0]?.id ?? '' }).pipe(asRoot)
          const phone = yield* clientOf(credentials)
          yield* phone.invoke(pushSubscribe, yield* browserKeys('/push/bea-phone', 'iPhone · Safari'))
          const guest = { id: `guest:${invite.id}:1`, kind: 'human' as const, installation: null }

          // While Bea may read the thread, a row of it reaches her phone.
          yield* kernel
            .invoke(notificationsSend, { participant: guest, title: 'Agent asks in Fix login', body: 'which branch?', thread: invited.id })
            .pipe(asRoot)
          assert.strictEqual((yield* stub.next).payload?.title, 'Agent asks in Fix login')

          // Revoked: the thread's rows stop at the server, and the phone's subscription row is gone with it (D132).
          yield* kernel.invokeEncoded('invites.revoke', { id: invite.id, confirm: true }).pipe(asRoot)
          yield* kernel
            .invoke(notificationsSend, { participant: guest, title: 'Agent asks again in Fix login', body: 'hello?', thread: invited.id })
            .pipe(asRoot)
          yield* kernel.invoke(notificationsSend, { participant: guest, title: 'Sent by the owner', body: 'direct' }).pipe(asRoot)
          const late = yield* stub.next.pipe(Effect.timeoutOption('1 second'))
          assert.isTrue(Option.isNone(late), `nothing of the thread reaches a revoked guest, got ${Option.getOrUndefined(late)?.payload?.title ?? ''}`)
        }),
      ),
    30_000,
  )

  it.live(
    'the owner’s own phone paired with the ui scope subscribes as itself and is pushed; a phone paired with @default alone is refused',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, stub, pairPhone, browserKeys } = yield* installation
          const credentials = yield* pairPhone({ expose: ['@default', '@ui'] }, 'My phone')
          const phone = yield* clientOf(credentials)
          const keys = yield* browserKeys('/push/my-phone', 'Android · Chrome')
          const subscribed = yield* phone.invoke(pushSubscribe, keys)
          assert.deepStrictEqual(
            (yield* phone.invoke(pushList, {})).subscriptions.map(row => row.id),
            [subscribed.id],
          )

          const did = (yield* kernel.invoke(devicesList, {}).pipe(asRoot)).devices.find(each => each.id === credentials.deviceId)?.did ?? ''
          assert.strictEqual(phone.participant.id, did, 'an owner-side device calls as its own key')
          yield* kernel
            .invoke(notificationsSend, { participant: { id: did, kind: 'human', installation: null }, title: 'Build done', body: 'All green' })
            .pipe(asRoot)
          const received = yield* stub.next
          assert.strictEqual(received.status, 201, received.problem)
          assert.strictEqual(received.path, '/push/my-phone')
          assert.strictEqual(received.payload?.title, 'Build done')

          // The ceiling holds: a phone paired with the default scope has no push of its own to subscribe to.
          const narrow = yield* clientOf(yield* pairPhone({ expose: ['@default'] }, 'Old phone'))
          const refused = yield* Effect.flip(narrow.invoke(pushSubscribe, yield* browserKeys('/push/old-phone', 'Old phone')))
          assert.include(JSON.stringify(refused), 'not exposed')
        }),
      ),
    30_000,
  )

  it.live(
    'a phone named the owner’s own is pushed what is addressed to the owner, until that standing is withdrawn or it is revoked',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, stub, pairPhone, browserKeys } = yield* installation
          const credentials = yield* pairPhone({ expose: ['@default', '@ui'] }, 'My phone')
          yield* kernel.invoke(devicesTrust, { id: credentials.deviceId, owner: true }).pipe(asRoot)
          const phone = yield* clientOf(credentials)
          yield* phone.invoke(pushSubscribe, yield* browserKeys('/push/my-phone', 'Android · Chrome'))
          const owner = { id: 'root', kind: 'human' as const, installation: null }

          // The owner's own notification, as a run they started or an approval waiting on them would be addressed.
          yield* kernel.invoke(notificationsSend, { participant: owner, title: 'Approval waiting in Fix login', body: 'rm -rf build' }).pipe(asRoot)
          const arrived = yield* stub.next.pipe(Effect.timeoutOption('5 seconds'))
          if (Option.isNone(arrived)) return assert.fail('the owner’s notification never reached the owner’s phone')
          const received = arrived.value
          assert.strictEqual(received.status, 201, received.problem)
          assert.strictEqual(received.path, '/push/my-phone', 'the owner’s phone carries the owner’s notifications')
          assert.strictEqual(received.payload?.title, 'Approval waiting in Fix login')
          assert.notInclude(received.raw ?? '', 'rm -rf build', 'still the title and label only')

          // Withdrawn: the phone is a device again, and the owner's rows stay with the owner.
          yield* kernel.invoke(devicesTrust, { id: credentials.deviceId, owner: false }).pipe(asRoot)
          yield* kernel.invoke(notificationsSend, { participant: owner, title: 'Not for a plain device', body: 'x' }).pipe(asRoot)
          assert.isTrue(Option.isNone(yield* stub.next.pipe(Effect.timeoutOption('1 second'))), 'a withdrawn standing carries nothing of the owner’s')

          // Named again, then revoked: a lost phone hears nothing more.
          yield* kernel.invoke(devicesTrust, { id: credentials.deviceId, owner: true }).pipe(asRoot)
          yield* kernel.invoke(devicesRevoke, { id: credentials.deviceId, confirm: true }).pipe(asRoot)
          yield* kernel.invoke(notificationsSend, { participant: owner, title: 'Not for a revoked phone', body: 'x' }).pipe(asRoot)
          assert.isTrue(Option.isNone(yield* stub.next.pipe(Effect.timeoutOption('1 second'))), 'a revoked owner phone is pushed nothing')
        }),
      ),
    30_000,
  )
})

/** A guest's own push rows, as `push.list` answers that guest: what is left of its phone at the server. */
const guestRows = (kernel: Effect.Success<typeof installation>['kernel'], guest: string) =>
  kernel.invoke(pushList, {}).pipe(
    withInvocation({ participant: { id: guest, kind: 'human' }, scope: {}, correlationId: 'guest-rows' }),
    Effect.map(listed => listed.subscriptions),
  )

describe('a guest phone’s push rows end with it (D132)', () => {
  it.live(
    'revoking the phone, revoking its invitation, or the invitation running out deletes its push subscriptions',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, invite, pairPhone, browserKeys } = yield* installation
          /** Pairs and lets in a phone for this invitation, subscribed to push: its guest id. */
          const subscribedPhone = (id: string, path: string) =>
            Effect.gen(function* () {
              const credentials = yield* pairPhone({ invite: id, confirm: true }, `${path} phone`)
              yield* kernel.invoke(devicesConfirm, { id: credentials.deviceId, code: credentials.sas }).pipe(asRoot)
              const phone = yield* clientOf(credentials)
              yield* phone.invoke(pushSubscribe, yield* browserKeys(`/push/${path}`, `${path} · Safari`))
              assert.lengthOf(yield* guestRows(kernel, phone.participant.id), 1)
              return { guest: phone.participant.id, device: credentials.deviceId }
            })
          const person = (name: string) =>
            kernel.invoke(invitesCreate, { thread: invited.id, role: 'member', target: 'person', name, origin: 'https://mates.tail1234.ts.net:7340' }).pipe(
              asRoot,
              Effect.map(created => created.invite.id),
            )

          // Settings › Devices' Revoke (or `notre devices revoke`).
          const bea = yield* subscribedPhone(invite.id, 'bea')
          yield* kernel.invoke(devicesRevoke, { id: bea.device, confirm: true }).pipe(asRoot)
          assert.lengthOf(yield* guestRows(kernel, bea.guest), 0, 'a revoked phone keeps no push row')

          // Share's Revoke on the invitation, which revokes its phone.
          const cyInvite = yield* person('Cy')
          const cy = yield* subscribedPhone(cyInvite, 'cy')
          yield* kernel.invokeEncoded('invites.revoke', { id: cyInvite, confirm: true }).pipe(asRoot)
          assert.lengthOf(yield* guestRows(kernel, cy.guest), 0, 'a revoked invitation keeps no push row of its phone')

          // The invitation ran out, and its phone with it (D122): the serving relay's sweep forgets the row.
          const diInvite = yield* person('Di')
          const di = yield* subscribedPhone(diInvite, 'di')
          const sql = yield* SqlClient.SqlClient
          // It runs out a moment from now, as it would in time: the sweep forgets what ran out since its last look.
          const soon = Date.now() + 300
          yield* sql`UPDATE invites SET expires_at = ${soon} WHERE id = ${diInvite}`
          yield* sql`UPDATE relay_devices SET expires_at = ${soon} WHERE id = ${di.device}`
          let left = yield* guestRows(kernel, di.guest)
          for (let attempt = 0; attempt < 150 && left.length > 0; attempt++) {
            yield* Effect.sleep('20 millis')
            left = yield* guestRows(kernel, di.guest)
          }
          assert.lengthOf(left, 0, 'an expired phone keeps no push row')
        }),
      ),
    30_000,
  )
})

describe('a phone waiting on an invitation raises one inbox row (VISION §6 item 20)', () => {
  it.live(
    'the sharer gets one Needs action row with the phone’s code, Approve and Deny; Approve from the inbox lets the phone in and closes it',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pairPhone, invite } = yield* installation
          const credentials = yield* pairPhone({ invite: invite.id, confirm: true }, 'Bea phone')

          const rows = yield* raised(kernel, credentials.deviceId)
          assert.lengthOf(rows, 1, 'one row for the waiting phone')
          const row = rows[0]
          assert.include(row?.title ?? '', 'Bea')
          assert.include(row?.title ?? '', credentials.sas)
          assert.strictEqual(row?.notification?.subject.label, credentials.sas, 'the code to compare is the push label too')
          assert.notInclude(row?.body ?? '', 'ten minutes', 'a phone waits as long as its invitation, not a browser’s ten minutes')
          assert.deepStrictEqual(
            row?.notification?.actions.map(action => action.id),
            ['approve', 'deny'],
          )

          yield* kernel.invoke(inboxAct, { id: row?.id ?? '', eventId: row?.notification?.eventId ?? '', action: 'approve', confirm: true }).pipe(asRoot)
          assert.strictEqual((yield* clientOf(credentials)).participant.id, `guest:${invite.id}:1`, 'Approve from the inbox confirmed the phone')
          assert.lengthOf(yield* needsAction(kernel, credentials.deviceId), 0, 'the decided row leaves Needs action')
        }),
      ),
    30_000,
  )

  it.live(
    'Deny from the inbox turns the phone away, and a decision made in Share closes the row too',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pairPhone, invite, invited } = yield* installation
          const first = yield* pairPhone({ invite: invite.id, confirm: true }, 'Wrong phone')
          const row = (yield* raised(kernel, first.deviceId))[0]
          yield* kernel.invoke(inboxAct, { id: row?.id ?? '', eventId: row?.notification?.eventId ?? '', action: 'deny', confirm: true }).pipe(asRoot)
          const denied = (yield* kernel.invoke(devicesList, { includeRevoked: true }).pipe(asRoot)).devices.find(each => each.id === first.deviceId)
          assert.isNotNull(denied?.revokedAt ?? null, 'a denied phone is revoked')

          const second = yield* pairPhone({ invite: invite.id, confirm: true }, 'Bea phone')
          assert.lengthOf(yield* raised(kernel, second.deviceId), 1)
          const waiting = (yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending
          yield* kernel.invokeEncoded('invites.approve', { code: waiting[0]?.id ?? '' }).pipe(asRoot)
          assert.lengthOf(yield* needsAction(kernel, second.deviceId), 0, 'Share’s Approve resolves the inbox row as well')
        }),
      ),
    30_000,
  )

  it.live(
    'the row names the thread by its title, for a phone and for a browser, and by its id when the title cannot be read (D133)',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pairPhone, invite, invited } = yield* installation
          const phone = yield* pairPhone({ invite: invite.id, confirm: true }, 'Bea phone')
          const phoneBody = (yield* raised(kernel, phone.deviceId))[0]?.body ?? ''
          assert.include(phoneBody, 'waits to join “Fix login”', 'the phone’s row names the thread as its sharer sees it')
          assert.notInclude(phoneBody, invited.id)

          // A browser on the link: web-auth tells invitations as the guest, who may not read the thread yet.
          const joined = (id: string, thread: string) =>
            Effect.gen(function* () {
              yield* kernel
                .invokeEncoded('invites.joinRequested', {
                  prefix: `guest:${invite.id}`,
                  id,
                  matchCode: 'amber-otter',
                  expiresAt: Date.now() + 600_000,
                  device: 'Safari on iPhone',
                })
                .pipe(withInvocation({ participant: { id: `guest:${invite.id}:1`, kind: 'human' }, scope: {}, correlationId: id }))
              const listed = yield* kernel.invoke(inboxList, { view: 'needs-action' }).pipe(asRoot)
              const body = listed.items.find(item => item.notification?.subject.id === id)?.body ?? ''
              assert.include(body, `waits to join ${thread}`)
              return body
            })
          yield* joined('browser-request', '“Fix login”')

          // The thread can no longer be read: the row still says which one, by its id.
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE invites SET thread = ${'gone-thread'} WHERE id = ${invite.id}`
          yield* joined('browser-request-2', 'thread gone-thread')
        }),
      ),
    30_000,
  )
})

describe('a waiting phone decided outside invitations closes its row (D133)', () => {
  it.live(
    'revoking it in Settings › Devices or confirming it with `notre devices confirm` leaves nothing waiting in the inbox',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, pairPhone, invite } = yield* installation
          const first = yield* pairPhone({ invite: invite.id, confirm: true }, 'Wrong phone')
          assert.lengthOf(yield* raised(kernel, first.deviceId), 1)
          yield* kernel.invoke(devicesRevoke, { id: first.deviceId, confirm: true }).pipe(asRoot)
          assert.lengthOf(yield* needsAction(kernel, first.deviceId), 0, 'a revoked phone waits for nobody')

          const second = yield* pairPhone({ invite: invite.id, confirm: true }, 'Bea phone')
          assert.lengthOf(yield* raised(kernel, second.deviceId), 1)
          yield* kernel.invoke(devicesConfirm, { id: second.deviceId, code: second.sas }).pipe(asRoot)
          assert.lengthOf(yield* needsAction(kernel, second.deviceId), 0, 'a confirmed phone is in, so its row is decided')
        }),
      ),
    30_000,
  )
})

describe('Share’s Invite a phone (VISION §6 item 20, D133)', () => {
  it.live(
    'the sharer gets the pairing link of a named person’s invitation, and the phone that opens it waits for the code; a link for anyone has none',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invite, invited } = yield* installation
          const listed = yield* kernel.invoke(invitesList, { thread: invited.id }).pipe(asRoot)
          assert.strictEqual(listed.phones, true, 'Share offers Invite a phone where the relay is loaded')
          assert.strictEqual((yield* kernel.invoke(relayStatus, {}).pipe(asRoot)).appUrlSet, true, 'relay.url and relay.appUrl are both set')

          const shown = yield* kernel.invoke(invitesPhoneLink, { id: invite.id }).pipe(asRoot)
          assert.strictEqual(shown.id, invite.id)
          assert.isTrue(shown.link.startsWith('https://app.notrecode.test/#'), 'the link opens the relay app page')
          const link = PairingLinks.parse(shown.link)
          if (Option.isNone(link)) throw new Error(`unparseable pairing link ${shown.link}`)
          const credentials = yield* pairDevice({ link: link.value, name: 'Bea phone' })
          const rows = yield* raised(kernel, credentials.deviceId)
          assert.lengthOf(rows, 1, 'the phone waits on the invitation for its code, like `devices.pair --invite --confirm`')

          const again = yield* Effect.flip(kernel.invoke(invitesPhoneLink, { id: invite.id }).pipe(asRoot))
          assert.include(again.message, 'phone', 'one phone per invitation: a second link is refused while one waits')

          const anyone = yield* kernel
            .invoke(invitesCreate, { thread: invited.id, role: 'commenter', target: 'anyone', origin: 'https://mates.tail1234.ts.net:7340' })
            .pipe(asRoot)
          const refused = yield* Effect.flip(kernel.invoke(invitesPhoneLink, { id: anyone.invite.id }).pipe(asRoot))
          assert.strictEqual(refused._tag === 'InviteFailure' ? refused.reason : refused._tag, 'invalid')
          assert.include(refused.message, 'one person')
        }),
      ),
    30_000,
  )

  it.live('with relay.url but no relay.appUrl, relay.status says so and Share offers no Invite a phone', () =>
    provided(
      Effect.gen(function* () {
        const { kernel, invited } = yield* installationWith({ appUrl: null })
        const status = yield* kernel.invoke(relayStatus, {}).pipe(asRoot)
        assert.isString(status.relay, 'the relay itself is set')
        assert.strictEqual(status.appUrlSet, false, 'relay.status says the page a phone opens is missing')
        const listed = yield* kernel.invoke(invitesList, { thread: invited.id }).pipe(asRoot)
        assert.isUndefined(listed.phones, 'no button whose press could only be refused')
      }),
    ),
  )
})
