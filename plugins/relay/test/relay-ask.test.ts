import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities, type KeyIdentity } from '@notrecode/federation/identity'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxAct, inboxList } from '@notrecode/inbox/contracts'
import { invitesAskLink, invitesDeny, invitesList, invitesPending, invitesRevoke, makeInvitesPlugin } from '@notrecode/invites'
import { invitesRelayAsked } from '@notrecode/invites/contracts'
import { invitesNotificationKinds } from '@notrecode/invites/notification'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { AnyOperation, Audience } from '@notrecode/kernel/operation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsAccess, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { participantsResolve, participantsSetFor } from '@notrecode/participants/contracts'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webAuthPlugin } from '@notrecode/web-auth'
import { Clock, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Schedule, Scope, Stream } from 'effect'
import { Base64Url } from 'effect/encoding'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { relayCryptoLayer } from '../src/channel.ts'
import { askForThread, type DeviceCredentials, pairDevice, PairingLinks, RelaySocket } from '../src/client.ts'
import { devicesAsks, devicesList, devicesPair, devicesRevoke, relayServe, relayStatus } from '../src/contracts.ts'
import { ThreadLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'
import { askRefusals } from '../src/refusals.ts'

/**
 * M58 (VISION §6 item 20): a phone with no invitation opens a thread's relay link and asks for View or Comment, as a
 * browser asks from the served sign-in page. The request shows two words on both screens, reaches whoever opened the
 * thread to requests in the inbox and in Share, and ends in five minutes. Approve binds that phone as the guest of a new
 * one-person invitation to that thread, under the same ceiling and lifetime as an invitation's phone (D122, D132); Deny
 * and expiry reach the phone. The relay hub forwards the request without learning the thread or its text. The plugins
 * are the real ones an installation composes, with the loopback relay the other relay tests use as the hub.
 */

const root: Invocation = { participant: { id: 'root', kind: 'human' }, scope: {}, correlationId: 'relay-ask' }
const asRoot = withInvocation(root)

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

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay-ask.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

/** Every frame the hub forwarded, plus the bytes inside each base64url payload: what a hostile hub could read. */
const hubView = (frames: ReadonlyArray<{ readonly text: string }>) =>
  frames.flatMap(frame => {
    const payloads = [frame.text]
    const data = /"data":"([A-Za-z0-9_-]*)"/.exec(frame.text)?.[1] ?? (frame.text.startsWith('{') ? undefined : frame.text)
    const decoded = data === undefined ? undefined : Base64Url.decode(data)
    if (decoded?._tag === 'Success') payloads.push(new TextDecoder('latin1').decode(decoded.success))
    return payloads
  })

const installation = (options: { readonly askTtl?: Duration.Input; readonly serve?: boolean } = {}) =>
  Effect.gen(function* () {
    const frames: Array<{ readonly from: 'host' | 'client'; readonly text: string }> = []
    const relay = yield* serveRelay({ tap: frame => frames.push(frame) })
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      runsPlugin(),
      makeParticipantsPlugin(),
      makeMembersPlugin({ owners: ['root'] }),
      webAuthPlugin(),
      makeInvitesPlugin({ ttlSeconds: 3_600, auditEvents: 50 }),
      makeInboxPlugin({ notificationKinds: invitesNotificationKinds, notificationOwner: { id: 'root', kind: 'human' } }),
      relayPlugin({
        url: relay.wsUrl,
        appUrl: 'https://app.notrecode.test/',
        expandExposure,
        revocationCheckSeconds: 1,
        requestDecisionCheck: '50 millis',
        ...(options.askTtl === undefined ? {} : { askTtl: options.askTtl }),
      }),
    ])
    /** `notre serve`'s relay connection: forked until its scope ends, or until a test stops it like a server going down. */
    const serve = Effect.gen(function* () {
      const connected = yield* Deferred.make<void>()
      const serving = yield* kernel.stream(relayServe, {}).pipe(
        Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
        asRoot,
        Effect.forkScoped,
      )
      yield* Deferred.await(connected)

      return serving
    })
    const serving = options.serve === false ? undefined : yield* serve
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Quarterly launch plan' }).pipe(asRoot)
    const other = yield* kernel.invoke(threadsCreate, { title: 'Payroll' }).pipe(asRoot)
    const status = yield* kernel.invoke(relayStatus, {}).pipe(asRoot)

    /** The link a phone would hold for `thread` without anyone opening it to requests: the relay's public fields. */
    const unopened = (id: string) => ({ relay: relay.wsUrl, rendezvous: status.rendezvous, installation: status.installation, thread: id })
    return { kernel, frames, thread, other, unopened, serve, serving }
  })

type Installation = Effect.Success<ReturnType<typeof installation>>

/** A phone asking from the link, forked: its two words as soon as the handshake fixed them, and the fiber that waits. */
const ask = (input: {
  readonly link: ReturnType<Installation['unopened']>
  readonly role: 'viewer' | 'commenter'
  readonly name: string
  readonly device?: KeyIdentity | undefined
}) =>
  Effect.gen(function* () {
    const code = yield* Deferred.make<string>()
    const fiber = yield* askForThread({ ...input, onCode: words => Deferred.succeed(code, words).pipe(Effect.asVoid) }).pipe(Effect.forkScoped)
    const shown = yield* Deferred.await(code).pipe(Effect.raceFirst(Effect.flatMap(Fiber.join(fiber), () => Effect.die('answered before showing a code'))))

    return { code: shown, fiber }
  })

/** The thread's waiting rows in Share once the host parked the ask; polled briefly, never slept on blindly. */
const waitingIn = (kernel: Installation['kernel'], thread: string, count: number) =>
  kernel.invoke(invitesPending, { thread }).pipe(
    asRoot,
    Effect.map(answer => answer.pending),
    Effect.repeat({ until: pending => pending.length === count, schedule: Schedule.spaced('50 millis') }),
    Effect.timeout('5 seconds'),
  )

const needsAction = (kernel: Installation['kernel'], id: string, as: Invocation = root) =>
  kernel.invoke(inboxList, { view: 'needs-action' }).pipe(
    withInvocation(as),
    Effect.map(listed => listed.items.filter(item => item.notification?.subject.id === id && item.resolvedAt === null)),
  )

/** Every row about one request in someone's inbox, open or closed: where a decided request is read afterwards. */
const rowsAbout = (kernel: Installation['kernel'], id: string, as: Invocation = root) =>
  kernel.invoke(inboxList, { view: 'all' }).pipe(
    withInvocation(as),
    Effect.map(listed => listed.items.filter(item => item.notification?.subject.id === id)),
  )

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

const refusalOf = (fiber: Fiber.Fiber<unknown, { readonly message: string }>) => Effect.map(Effect.flip(Fiber.join(fiber)), error => error.message)

describe.concurrent('asking for a thread through the relay (M58)', () => {
  it.live(
    'nothing is raised for a thread nobody opened to requests, and closing them refuses the next phone',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, unopened } = yield* installation()
          const unknown = yield* ask({ link: unopened('thr_nope'), role: 'viewer', name: 'Cleo' })
          const closed = yield* ask({ link: unopened(thread.id), role: 'viewer', name: 'Cleo' })
          // The same words for a thread that does not exist and one that takes no requests: a link never probes threads.
          assert.strictEqual(yield* refusalOf(unknown.fiber), askRefusals.closed)
          assert.strictEqual(yield* refusalOf(closed.fiber), askRefusals.closed)
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(asRoot)).pending, 0)
          assert.lengthOf((yield* kernel.invoke(inboxList, { view: 'needs-action' }).pipe(asRoot)).items, 0)

          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          assert.isTrue(opened.open)
          const link = ThreadLinks.parse(opened.link ?? '')
          assert.isTrue(Option.isSome(link))
          assert.strictEqual(Option.getOrThrow(link).thread, thread.id)
          assert.include(opened.link ?? '', 'https://app.notrecode.test/#')

          const shut = yield* kernel.invoke(invitesAskLink, { thread: thread.id, close: true }).pipe(asRoot)
          assert.isFalse(shut.open)
          assert.isNull(shut.link)
          assert.isUndefined((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, 'Share reads it closed')
          const after = yield* ask({ link: Option.getOrThrow(link), role: 'commenter', name: 'Cleo' })
          assert.strictEqual(yield* refusalOf(after.fiber), askRefusals.closed)

          // Only who may manage the thread opens it: a stranger's call is refused before anything is stored.
          const stranger = yield* Effect.flip(
            kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(withInvocation({ ...root, participant: { id: 'mallory', kind: 'human' } })),
          )
          assert.notStrictEqual(stranger, undefined)
        }),
      ),
    30_000,
  )

  it.live(
    'a sharer who no longer manages the thread hears of no request, and the phone reads a closed link',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const sam: Invocation = { ...root, participant: { id: 'sam', kind: 'human' } }
          yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(asRoot)
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'sam', role: 'viewer' }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'sam', rights: ['read', 'manage'] }).pipe(asRoot)
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(withInvocation(sam))
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))

          // The owner takes the thread back: the link Sam opened must not keep raising requests nobody named can decide.
          yield* kernel.invoke(threadsUnshare, { thread: thread.id, with: 'sam' }).pipe(asRoot)
          const phone = yield* ask({ link, role: 'viewer', name: 'Cleo' })
          assert.strictEqual(yield* refusalOf(phone.fiber), askRefusals.closed)
          assert.lengthOf((yield* kernel.invoke(inboxList, { view: 'needs-action' }).pipe(withInvocation(sam))).items, 0, 'Sam hears of nobody')
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(asRoot)).pending, 0, 'nothing waits')
        }),
      ),
    30_000,
  )

  it.live(
    'Approve binds the asking phone as a guest of that one thread, after both screens showed the same two words',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, frames, thread, other } = yield* installation()
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))
          const phone = yield* ask({ link, role: 'viewer', name: 'Cleo' })
          assert.match(phone.code, /^[a-z]+-[a-z]+$/, 'two words, like the served sign-in page')

          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          assert.strictEqual(waiting?.matchCode, phone.code)
          assert.strictEqual(waiting?.name, 'Cleo')
          assert.include(waiting?.device ?? '', 'relay')
          assert.include(waiting?.device ?? '', 'view')
          assert.isAtMost((waiting?.expiresAt ?? 0) - (waiting?.createdAt ?? 0), 5 * 60_000, 'a request lasts five minutes')

          const [row] = yield* needsAction(kernel, waiting?.id ?? '')
          assert.include(row?.title ?? '', phone.code)
          assert.include(row?.title ?? '', 'Quarterly launch plan', 'the sharer reads the thread by its title')
          yield* kernel.invoke(inboxAct, { id: row?.id ?? '', eventId: row?.notification?.eventId ?? '', action: 'approve', confirm: true }).pipe(asRoot)

          const credentials = yield* Fiber.join(phone.fiber)
          assert.strictEqual(credentials.thread, thread.id)
          const client = yield* clientOf(credentials)
          assert.match(client.participant.id, /^guest:inv_[A-Za-z0-9_-]+:1$/, 'the phone speaks for a new one-person invitation')
          assert.strictEqual((yield* client.invoke(threadsGet, { thread: thread.id })).id, thread.id)
          assert.notStrictEqual(yield* Effect.flip(client.invoke(threadsGet, { thread: other.id })), undefined, 'another thread stays out of reach')
          assert.include(JSON.stringify(yield* Effect.flip(client.invoke(threadsCreate, { title: 'mine' }))), 'not exposed', 'the @guest ceiling')
          assert.lengthOf(yield* needsAction(kernel, waiting?.id ?? ''), 0, 'the decided row leaves Needs action')
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(asRoot)).pending, 0)

          // The same lifetime as an invitation's phone (D122): seven days at most, and the invitation is its one way out.
          const device = (yield* kernel.invoke(devicesList, {}).pipe(asRoot)).devices.find(each => each.id === credentials.deviceId)
          assert.deepStrictEqual(device?.expose, ['@guest'])
          assert.isAtMost((device?.expiresAt ?? Number.POSITIVE_INFINITY) - (yield* Clock.currentTimeMillis), 7 * 86_400_000)
          const invitation = (yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).invites.find(
            each => `guest:${each.id}:1` === client.participant.id,
          )
          assert.strictEqual(invitation?.role, 'viewer', 'never more than was asked')
          assert.strictEqual(invitation?.name, 'Cleo')
          yield* kernel.invoke(invitesRevoke, { id: invitation?.id ?? '', confirm: true }).pipe(asRoot)
          assert.strictEqual((yield* Effect.flip(clientOf(credentials)))._tag, 'Unauthenticated', 'revoking the invitation cuts the phone')

          // The hub carried the whole exchange and never read the thread it was about.
          for (const secret of [thread.id, 'Quarterly launch plan', '"Ask"', phone.code])
            assert.isFalse(
              hubView(frames).some(payload => payload.includes(secret)),
              `the hub saw ${secret}`,
            )
        }),
      ),
    30_000,
  )

  it.live(
    'Deny and expiry reach the phone, and the inbox row closes with them',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation({ askTtl: '1500 millis' })
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))

          const denied = yield* ask({ link, role: 'commenter', name: 'Dan' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          // Typed on the CLI as the phone shows them, like `notre invites deny amber-otter`.
          yield* kernel.invoke(invitesDeny, { code: denied.code }).pipe(asRoot)
          assert.strictEqual(yield* refusalOf(denied.fiber), askRefusals.denied)
          assert.lengthOf(yield* needsAction(kernel, waiting?.id ?? ''), 0)

          const ignored = yield* ask({ link, role: 'viewer', name: 'Eve' })
          const [late] = yield* waitingIn(kernel, thread.id, 1)
          assert.strictEqual(yield* refusalOf(ignored.fiber), askRefusals.expired)
          assert.lengthOf(yield* waitingIn(kernel, thread.id, 0), 0)
          assert.lengthOf(yield* needsAction(kernel, late?.id ?? ''), 0, 'an expired request leaves nothing to decide')
          const gone = yield* Effect.flip(kernel.invoke(invitesDeny, { code: ignored.code }).pipe(asRoot))
          assert.include(gone.message, ignored.code)
        }),
      ),
    30_000,
  )

  it.live(
    'one pending request per phone per thread, a cap per thread, and a phone that hangs up stops waiting',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const identities = yield* KeyIdentities
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))

          const device = yield* identities.generate
          const first = yield* ask({ link, role: 'viewer', name: 'Fay', device })
          yield* waitingIn(kernel, thread.id, 1)
          const again = yield* ask({ link, role: 'commenter', name: 'Fay', device })
          assert.strictEqual(yield* refusalOf(again.fiber), askRefusals.busy, 'one pending request per phone per thread')

          const second = yield* ask({ link, role: 'viewer', name: 'Gus' })
          const third = yield* ask({ link, role: 'viewer', name: 'Hal' })
          yield* waitingIn(kernel, thread.id, 3)
          const fourth = yield* ask({ link, role: 'viewer', name: 'Ida' })
          assert.strictEqual(yield* refusalOf(fourth.fiber), askRefusals.busy, 'three waiting phones fill a thread')

          // A phone that closes its page stops waiting: its row and its inbox entry go, and the door has room again.
          yield* Fiber.interrupt(first.fiber)
          const left = yield* waitingIn(kernel, thread.id, 2)
          assert.sameMembers(
            left.map(each => each.matchCode),
            [second.code, third.code],
          )
          const fifth = yield* ask({ link, role: 'viewer', name: 'Jo' })
          yield* waitingIn(kernel, thread.id, 3)
          yield* Effect.forEach([second, third, fifth], phone => Fiber.interrupt(phone.fiber), { discard: true })
          yield* waitingIn(kernel, thread.id, 0)
        }),
      ),
    30_000,
  )

  it.live(
    'a link that keeps asking and hanging up stops raising rows once ten requests started on one opening of it',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))
          // Each hang-up frees its slot, so without a count of the requests started the sharer's bell (and push) rang without end.
          yield* Effect.forEach(
            Array.from({ length: 10 }, (_, index) => index),
            index =>
              Effect.gen(function* () {
                const phone = yield* ask({ link, role: 'viewer', name: `Spam ${String(index)}` })
                yield* waitingIn(kernel, thread.id, 1)
                yield* Fiber.interrupt(phone.fiber)
                yield* waitingIn(kernel, thread.id, 0)
              }),
            { discard: true },
          )
          const raised = (yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length
          const eleventh = yield* ask({ link, role: 'viewer', name: 'Spam 10' })
          assert.strictEqual(yield* refusalOf(eleventh.fiber), askRefusals.busy)
          assert.strictEqual((yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length, raised, 'nothing more is raised')
        }),
      ),
    60_000,
  )
})

/**
 * M63 (M58's review leftovers): a request reaches everyone who may decide it and closes for all of them with who answered;
 * a request the server stopped under ends instead of lingering; and the one-request-per-phone limit is about phones the
 * installation knows (its relay devices), since a key is something any page can mint.
 */
describe.concurrent('asking for a thread through the relay, the rest (M63)', () => {
  it.live(
    'a request is raised to every person who may manage the thread, and an answer closes it for all of them with who answered',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const sam: Invocation = { ...root, participant: { id: 'sam', kind: 'human' } }
          const vic: Invocation = { ...root, participant: { id: 'vic', kind: 'human' } }
          yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(asRoot)
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'sam', role: 'viewer' }).pipe(asRoot)
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'vic', role: 'viewer' }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'sam', rights: ['read', 'manage'] }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'vic', rights: ['read'] }).pipe(asRoot)

          // Root opened the link; Sam manages the thread too and hears of the phone as root does. Vic only reads it.
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          // Share reads the open state back (its Phone requests row after a reload), the same link it was opened with.
          assert.strictEqual((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, opened.link ?? '')
          const phone = yield* ask({ link: Option.getOrThrow(ThreadLinks.parse(opened.link ?? '')), role: 'viewer', name: 'Cleo' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          const id = waiting?.id ?? ''
          assert.lengthOf(yield* needsAction(kernel, id), 1, 'the opener hears of it')
          const [samRow] = yield* needsAction(kernel, id, sam)
          assert.include(samRow?.title ?? '', phone.code, 'another manager hears of it too')
          assert.lengthOf(yield* needsAction(kernel, id, vic), 0, 'a reader who may not decide it does not')

          yield* kernel
            .invoke(inboxAct, { id: samRow?.id ?? '', eventId: samRow?.notification?.eventId ?? '', action: 'approve', confirm: true })
            .pipe(withInvocation(sam))
          assert.strictEqual((yield* Fiber.join(phone.fiber)).thread, thread.id)

          // Root's row closed with Sam's answer: nothing is left to decide, and the row says who decided it.
          assert.lengthOf(yield* needsAction(kernel, id), 0)
          assert.lengthOf(yield* needsAction(kernel, id, sam), 0)
          const [rootRow] = yield* rowsAbout(kernel, id)
          assert.isNotNull(rootRow?.resolvedAt ?? null)
          assert.match(rootRow?.title ?? '', /approved by sam/i)
          assert.include(rootRow?.title ?? '', phone.code)
          const [samClosed] = yield* rowsAbout(kernel, id, sam)
          assert.match(samClosed?.title ?? '', /approved by sam/i)
        }),
      ),
    30_000,
  )

  it.live(
    'a server that stops under a waiting phone tells it so, and leaves nothing waiting',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, serving } = yield* installation()
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const phone = yield* ask({ link: Option.getOrThrow(ThreadLinks.parse(opened.link ?? '')), role: 'viewer', name: 'Kim' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)

          if (serving !== undefined) yield* Fiber.interrupt(serving)
          assert.strictEqual(yield* refusalOf(phone.fiber), askRefusals.stopped, 'the phone reads that the installation went away')
          assert.lengthOf(yield* waitingIn(kernel, thread.id, 0), 0)
          assert.lengthOf(yield* needsAction(kernel, waiting?.id ?? ''), 0)
        }),
      ),
    30_000,
  )

  it.live(
    'a request left waiting by a server that went down without stopping is ended when it starts again, and its row closes',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, serve } = yield* installation({ serve: false })
          yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          // What a crash leaves: the request still pending in the database and its row in the sharer's inbox, with no
          // host left to end either (its phone's channel died with the process).
          const sql = yield* SqlClient.SqlClient
          const at = yield* Clock.currentTimeMillis
          yield* sql`INSERT INTO relay_asks (id, thread, role, did, name, code, status, created_at, expires_at)
            VALUES ('ask_left', ${thread.id}, 'viewer', 'did:key:zleft', 'Kim', 'amber-otter', 'pending', ${at}, ${at + 5 * 60_000})`
          yield* kernel
            .invoke(invitesRelayAsked, {
              id: 'ask_left',
              thread: thread.id,
              role: 'viewer',
              name: 'Kim',
              matchCode: 'amber-otter',
              expiresAt: at + 5 * 60_000,
              openedBy: 'root',
            })
            .pipe(asRoot)
          assert.lengthOf(yield* waitingIn(kernel, thread.id, 1), 1)
          assert.lengthOf(yield* needsAction(kernel, 'ask_left'), 1)

          yield* serve
          assert.lengthOf(yield* waitingIn(kernel, thread.id, 0), 0, 'nobody can answer a phone that is gone')
          assert.lengthOf(yield* needsAction(kernel, 'ask_left'), 0, 'and its row does not wait five minutes for it')
          const [ended] = (yield* kernel.invoke(devicesAsks, { id: 'ask_left' }).pipe(asRoot)).asks
          assert.strictEqual(ended?.status, 'expired')
        }),
      ),
    30_000,
  )

  it.live(
    'a paired device that opens a thread link is told it is already let in, and nobody is asked',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation({ askTtl: '1 second' })
          const pairing = yield* kernel.invoke(devicesPair, { expose: ['@default'] }).pipe(asRoot)
          const device = yield* (yield* KeyIdentities).generate
          yield* pairDevice({ link: Option.getOrThrow(PairingLinks.parse(pairing.link)), name: 'Lou', device })
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))

          // The person's own phone, no invitation's guest: a request would let it in a second time, as a guest.
          const asked = yield* ask({ link, role: 'viewer', name: 'Lou', device })
          assert.strictEqual(yield* refusalOf(asked.fiber), askRefusals.already)
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(asRoot)).pending, 0)
        }),
      ),
    30_000,
  )

  it.live(
    'a phone already let in counts as that relay device: asking again raises nothing and leaves its access as it was',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const identities = yield* KeyIdentities
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))
          const device = yield* identities.generate
          const first = yield* ask({ link, role: 'viewer', name: 'Lou', device })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          const [row] = yield* needsAction(kernel, waiting?.id ?? '')
          yield* kernel.invoke(inboxAct, { id: row?.id ?? '', eventId: row?.notification?.eventId ?? '', action: 'approve', confirm: true }).pipe(asRoot)
          const credentials = yield* Fiber.join(first.fiber)
          const raised = (yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length

          // The same phone, its same key: a relay device of this installation now, so it is that device asking, not a new phone.
          const again = yield* ask({ link, role: 'commenter', name: 'Lou', device })
          assert.strictEqual(yield* refusalOf(again.fiber), askRefusals.already)
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(asRoot)).pending, 0)
          assert.strictEqual((yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length, raised, 'nothing more is raised')
          const client = yield* clientOf(credentials)
          assert.strictEqual((yield* client.invoke(threadsGet, { thread: thread.id })).id, thread.id, 'its access is the one it had')
        }),
      ),
    30_000,
  )

  it.live(
    'Share reads a thread closed once whoever opened it to requests no longer manages it, as the phones do, and opening it again works',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const sam: Invocation = { ...root, participant: { id: 'sam', kind: 'human' } }
          yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(asRoot)
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'sam', role: 'viewer' }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'sam', rights: ['read', 'manage'] }).pipe(asRoot)
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(withInvocation(sam))
          assert.strictEqual((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, opened.link ?? '')

          // Sam's link raises nothing once Sam stops managing the thread, so Share must not read it as open: the owner
          // would wait on requests no phone can make.
          yield* kernel.invoke(threadsUnshare, { thread: thread.id, with: 'sam' }).pipe(asRoot)
          assert.isUndefined((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, 'Share reads it closed')

          // Open to phone requests from Share then takes it over, and the next phone is raised to the owner.
          const reopened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          assert.strictEqual((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, reopened.link ?? '')
          const phone = yield* ask({ link: Option.getOrThrow(ThreadLinks.parse(reopened.link ?? '')), role: 'viewer', name: 'Cleo' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          assert.strictEqual(waiting?.matchCode, phone.code)
        }),
      ),
    30_000,
  )

  it.live(
    'a Deny that lands after someone else already decided the phone says nobody waits, and no row reads it denied',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const phone = yield* ask({ link: Option.getOrThrow(ThreadLinks.parse(opened.link ?? '')), role: 'viewer', name: 'Cleo' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          const id = waiting?.id ?? ''
          // Two managers answer at once: another one's Approve settles the request between this Deny's read of what
          // waits and its turning the phone down. The database plays that order back: the Deny finds it already let in.
          const sql = yield* SqlClient.SqlClient
          yield* sql`CREATE TRIGGER approved_first BEFORE UPDATE OF status ON relay_asks WHEN NEW.status = 'refused' AND OLD.status = 'pending'
            BEGIN UPDATE relay_asks SET status = 'allowed' WHERE id = OLD.id; SELECT RAISE(IGNORE); END`

          const denied = yield* Effect.flip(kernel.invoke(invitesDeny, { code: phone.code }).pipe(asRoot))
          assert.include(denied.message, phone.code, 'the one denying learns nobody waits on those words any more')
          const rows = yield* rowsAbout(kernel, id)
          assert.isFalse(
            rows.some(row => /denied by/i.test(row.title)),
            'no row says a phone someone let in was denied',
          )
        }),
      ),
    30_000,
  )
})

/**
 * M68 (M63's leftovers): the thread's request budget counts what a phone cannot mint (the requests one opening of the
 * thread's link took), not time, which a stranger with fresh keys only has to wait out; and with no organization a
 * person shared `manage` is not a manager, so the request reaches the installation's owners only (D152).
 */
describe.concurrent('asking for a thread through the relay, the budget and who hears (M68)', () => {
  it.live(
    'a link that took ten requests nobody let in takes no more once their window passed: it closes until a manager opens it again',
    () =>
      provided(
        Effect.gen(function* () {
          // A one-second request lifetime: the M58 count (requests started within one lifetime) empties after it.
          const { kernel, thread } = yield* installation({ askTtl: '1 second' })
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))
          // Each phone a fresh key, as any page mints one: no per-key limit holds them back.
          yield* Effect.forEach(
            Array.from({ length: 10 }, (_, index) => index),
            index =>
              Effect.gen(function* () {
                const phone = yield* ask({ link, role: 'viewer', name: `Spam ${String(index)}` })
                yield* waitingIn(kernel, thread.id, 1)
                yield* Fiber.interrupt(phone.fiber)
                yield* waitingIn(kernel, thread.id, 0)
              }),
            { discard: true },
          )
          const raised = (yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length
          // Past the lifetime of every request above: a time window would let the next ten in and ring the bell again.
          const windowEnds = (yield* Clock.currentTimeMillis) + 1200
          yield* Clock.currentTimeMillis.pipe(Effect.repeat({ until: at => at >= windowEnds, schedule: Schedule.spaced('50 millis') }))
          const eleventh = yield* ask({ link, role: 'viewer', name: 'Spam 10' })
          assert.strictEqual(yield* refusalOf(eleventh.fiber), askRefusals.busy)
          assert.strictEqual((yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length, raised, 'nothing more is raised')
          assert.isUndefined((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, 'Share reads the link closed')

          // A manager opening it again gives it a new budget: the next phone is raised.
          const reopened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const phone = yield* ask({ link: Option.getOrThrow(ThreadLinks.parse(reopened.link ?? '')), role: 'viewer', name: 'Cleo' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          assert.strictEqual(waiting?.matchCode, phone.code)
        }),
      ),
    60_000,
  )

  it.live(
    'a phone let in does not spend the link: approved requests leave the budget whole',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))
          // A room of twelve people asking from one shared link, each let in: none of them is a stranger's noise.
          yield* Effect.forEach(
            Array.from({ length: 12 }, (_, index) => index),
            index =>
              Effect.gen(function* () {
                const phone = yield* ask({ link, role: 'viewer', name: `Guest ${String(index)}` })
                const [waiting] = yield* waitingIn(kernel, thread.id, 1)
                const [row] = yield* needsAction(kernel, waiting?.id ?? '')
                yield* kernel.invoke(inboxAct, { id: row?.id ?? '', eventId: row?.notification?.eventId ?? '', action: 'approve', confirm: true }).pipe(asRoot)
                assert.strictEqual((yield* Fiber.join(phone.fiber)).thread, thread.id)
              }),
            { discard: true },
          )
          assert.strictEqual((yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink, opened.link ?? '', 'the link stays open')
        }),
      ),
    60_000,
  )

  it.live(
    'every manager who heard of a request reads who answered it among the answered rows, and nothing still waiting or unanswered is there',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const sam: Invocation = { ...root, participant: { id: 'sam', kind: 'human' } }
          yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(asRoot)
          yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'sam', role: 'viewer' }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'sam', rights: ['read', 'manage'] }).pipe(asRoot)
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const link = Option.getOrThrow(ThreadLinks.parse(opened.link ?? ''))
          const answeredRows = (as: Invocation) =>
            kernel.invoke(inboxList, { status: 'all', view: 'answered' }).pipe(
              withInvocation(as),
              Effect.map(listed => listed.items),
            )

          // Sam lets one phone in; root turns the next away; a third still waits.
          const cleo = yield* ask({ link, role: 'viewer', name: 'Cleo' })
          const [first] = yield* waitingIn(kernel, thread.id, 1)
          const [samRow] = yield* needsAction(kernel, first?.id ?? '', sam)
          yield* kernel
            .invoke(inboxAct, { id: samRow?.id ?? '', eventId: samRow?.notification?.eventId ?? '', action: 'approve', confirm: true })
            .pipe(withInvocation(sam))
          yield* Fiber.join(cleo.fiber)
          const dan = yield* ask({ link, role: 'commenter', name: 'Dan' })
          yield* waitingIn(kernel, thread.id, 1)
          yield* kernel.invoke(invitesDeny, { code: dan.code }).pipe(asRoot)
          assert.strictEqual(yield* refusalOf(dan.fiber), askRefusals.denied)
          const eve = yield* ask({ link, role: 'viewer', name: 'Eve' })
          yield* waitingIn(kernel, thread.id, 1)

          for (const who of [root, sam]) {
            const rows = yield* answeredRows(who)
            assert.sameMembers(
              rows.map(row => row.title.replace(/ · .*? · /u, ' · <words> · ')),
              [
                'Cleo asked to view “Quarterly launch plan” · <words> · approved by sam',
                'Dan asked to comment on “Quarterly launch plan” · <words> · denied by root',
              ],
              `${who.participant.id} reads who answered each request`,
            )
            assert.isTrue(
              rows.every(row => row.resolvedAt !== null && (row.notification?.actions ?? []).length === 0),
              'an answered row is closed and offers nothing to decide',
            )
            assert.isFalse(
              rows.some(row => row.title.includes(eve.code)),
              'a request still waiting is not among them',
            )
          }
          yield* Fiber.interrupt(eve.fiber)
        }),
      ),
    30_000,
  )

  it.live(
    'with no organization, a person shared manage hears of no request: the installation owners decide (D152)',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread } = yield* installation()
          const sam: Invocation = { ...root, participant: { id: 'sam', kind: 'human' } }
          yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'sam', rights: ['read', 'manage'] }).pipe(asRoot)
          const opened = yield* kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(asRoot)
          const phone = yield* ask({ link: Option.getOrThrow(ThreadLinks.parse(opened.link ?? '')), role: 'viewer', name: 'Cleo' })
          const [waiting] = yield* waitingIn(kernel, thread.id, 1)
          const id = waiting?.id ?? ''
          assert.lengthOf(yield* needsAction(kernel, id), 1, 'the owner hears of it')
          assert.lengthOf(yield* rowsAbout(kernel, id, sam), 0, 'membership is off, so manage grants no inviting and Sam hears nothing')
          // Nor can Sam open the link: with membership off only an owner invites, so the two agree.
          const refused = yield* Effect.flip(kernel.invoke(invitesAskLink, { thread: thread.id }).pipe(withInvocation(sam)))
          assert.isString(refused.message)
          yield* Fiber.interrupt(phone.fiber)
        }),
      ),
    30_000,
  )
})

/**
 * M71 (D153 as amended 2026-12-21, D168, D169): a phone already let in to one thread asks for another from that thread's
 * link. It is the same relay device asking, so the request goes to that thread's managers like any phone's, and Approve
 * adds the thread to that device rather than replacing it; each thread stays its own invitation, removed on its own.
 */
describe.concurrent('one phone reaching several threads (M71)', () => {
  /** Opens `thread` to requests and lets the phone with `device` in for `role`, the way a manager does from the inbox. */
  const letIn = (
    kernel: Installation['kernel'],
    options: { readonly thread: string; readonly role: 'viewer' | 'commenter'; readonly name: string; readonly device: KeyIdentity },
  ) =>
    Effect.gen(function* () {
      const opened = yield* kernel.invoke(invitesAskLink, { thread: options.thread }).pipe(asRoot)
      const phone = yield* ask({
        link: Option.getOrThrow(ThreadLinks.parse(opened.link ?? '')),
        role: options.role,
        name: options.name,
        device: options.device,
      })
      const [waiting] = yield* waitingIn(kernel, options.thread, 1)
      const [row] = yield* needsAction(kernel, waiting?.id ?? '')
      assert.isDefined(row, 'the request reaches the thread’s manager like any phone’s')
      yield* kernel.invoke(inboxAct, { id: row?.id ?? '', eventId: row?.notification?.eventId ?? '', action: 'approve', confirm: true }).pipe(asRoot)
      return yield* Fiber.join(phone.fiber)
    })

  const linkOf = (kernel: Installation['kernel'], thread: string) =>
    Effect.map(kernel.invoke(invitesAskLink, { thread }).pipe(asRoot), opened => Option.getOrThrow(ThreadLinks.parse(opened.link ?? '')))

  const reaches = (credentials: DeviceCredentials, thread: string) =>
    Effect.gen(function* () {
      const client = yield* clientOf(credentials)
      return yield* client.invoke(threadsGet, { thread }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
    })

  const inviteOn = (kernel: Installation['kernel'], thread: string) =>
    Effect.map(kernel.invoke(invitesList, { thread }).pipe(asRoot), listed => listed.invites.filter(each => each.revokedAt === null))

  it.live(
    'Approve adds the second thread to the same device; the phone lists exactly its two threads, and asking again for either says already',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, other } = yield* installation()
          const third = yield* kernel.invoke(threadsCreate, { title: 'Hiring' }).pipe(asRoot)
          const device = yield* (yield* KeyIdentities).generate
          const first = yield* letIn(kernel, { thread: thread.id, role: 'viewer', name: 'Lou', device })
          const participant = (yield* clientOf(first)).participant.id

          const second = yield* letIn(kernel, { thread: other.id, role: 'commenter', name: 'Lou', device })
          assert.strictEqual(second.deviceId, first.deviceId, 'the same relay device, not a new one replacing it')
          assert.strictEqual(second.thread, other.id, 'the app opens on the thread just let in')
          const client = yield* clientOf(second)
          assert.strictEqual(client.participant.id, participant, 'the same guest speaks on both threads')
          assert.isTrue(yield* reaches(second, thread.id), 'the first thread stays as it was')
          assert.isTrue(yield* reaches(second, other.id))
          assert.isFalse(yield* reaches(second, third.id), 'a thread nobody let it in to stays out of reach')
          const listed = yield* client.invoke(threadsList, {})
          assert.sameMembers(
            listed.threads.map(each => each.id),
            [thread.id, other.id],
            'its thread list is the two it reaches',
          )
          const live = (yield* kernel.invoke(devicesList, {}).pipe(asRoot)).devices.filter(each => each.did === device.did)
          assert.lengthOf(live, 1)

          // Each thread is its own invitation, capped at seven days and never outliving the phone.
          const [onSecond] = yield* inviteOn(kernel, other.id)
          assert.strictEqual(onSecond?.role, 'commenter')
          assert.isAtMost((onSecond?.expiresAt ?? Number.POSITIVE_INFINITY) - (yield* Clock.currentTimeMillis), 7 * 86_400_000)
          assert.isAtMost(onSecond?.expiresAt ?? Number.POSITIVE_INFINITY, live[0]?.expiresAt ?? 0)
          assert.deepStrictEqual(
            onSecond?.joined.map(each => each.participant),
            [participant],
            'Share for the second thread lists the phone as joined',
          )
          assert.strictEqual(onSecond?.grantee, participant, 'its grant names the phone’s own guest, which Share’s role acts on')

          // Asking again for a thread it reaches raises nothing.
          const raised = (yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length
          for (const reached of [thread.id, other.id]) {
            const again = yield* ask({ link: yield* linkOf(kernel, reached), role: 'viewer', name: 'Lou', device })
            assert.strictEqual(yield* refusalOf(again.fiber), askRefusals.already)
          }
          assert.strictEqual((yield* kernel.invoke(inboxList, { view: 'all' }).pipe(asRoot)).items.length, raised, 'nothing more is raised')
        }),
      ),
    60_000,
  )

  it.live(
    'the phone reads the names of people on its threads and no one else’s',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, other } = yield* installation()
          const third = yield* kernel.invoke(threadsCreate, { title: 'Hiring' }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: other.id, with: 'dan', rights: ['read'] }).pipe(asRoot)
          yield* kernel.invoke(threadsShare, { thread: third.id, with: 'eve', rights: ['read'] }).pipe(asRoot)
          yield* kernel.invoke(participantsSetFor, { participant: 'dan', name: 'Dan Visible' }).pipe(asRoot)
          yield* kernel.invoke(participantsSetFor, { participant: 'eve', name: 'Eve Hidden' }).pipe(asRoot)
          const device = yield* (yield* KeyIdentities).generate
          yield* letIn(kernel, { thread: thread.id, role: 'viewer', name: 'Lou', device })
          const second = yield* letIn(kernel, { thread: other.id, role: 'viewer', name: 'Lou', device })
          const client = yield* clientOf(second)
          const names = (yield* client.invoke(participantsResolve, { ids: ['dan', 'eve'] })).profiles.map(profile => profile.name)
          assert.include(names, 'Dan Visible', 'someone on a thread it reaches')
          assert.notInclude(names, 'Eve Hidden', 'someone only on a thread it does not reach')
        }),
      ),
    60_000,
  )

  it.live(
    'Deny leaves the phone as it was, and its requests spend only the asked thread’s budget',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, other } = yield* installation()
          const device = yield* (yield* KeyIdentities).generate
          const first = yield* letIn(kernel, { thread: thread.id, role: 'viewer', name: 'Lou', device })
          const firstLink = (yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink
          const link = yield* linkOf(kernel, other.id)
          // Ten requests from the phone turned down on the second thread: that opening's whole budget (D163).
          yield* Effect.forEach(
            Array.from({ length: 10 }, (_, index) => index),
            () =>
              Effect.gen(function* () {
                const phone = yield* ask({ link, role: 'viewer', name: 'Lou', device })
                yield* waitingIn(kernel, other.id, 1)
                yield* kernel.invoke(invitesDeny, { code: phone.code }).pipe(asRoot)
                assert.strictEqual(yield* refusalOf(phone.fiber), askRefusals.denied)
              }),
            { discard: true },
          )
          assert.isTrue(yield* reaches(first, thread.id), 'its first thread stays')
          assert.isFalse(yield* reaches(first, other.id), 'nothing was added')
          assert.lengthOf(yield* inviteOn(kernel, other.id), 0, 'no invitation was left behind')
          const eleventh = yield* ask({ link, role: 'viewer', name: 'Lou', device })
          assert.strictEqual(yield* refusalOf(eleventh.fiber), askRefusals.busy, 'the second thread’s opening is spent')
          assert.isUndefined((yield* kernel.invoke(invitesList, { thread: other.id }).pipe(asRoot)).askLink)
          assert.strictEqual(
            (yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).askLink,
            firstLink,
            'the first thread’s link spent nothing and stays open',
          )
        }),
      ),
    90_000,
  )

  it.live(
    'revoking one thread’s invitation cuts that thread only, in either order, and the last one ends the phone',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, other } = yield* installation()
          const device = yield* (yield* KeyIdentities).generate
          yield* letIn(kernel, { thread: thread.id, role: 'viewer', name: 'Lou', device })
          const both = yield* letIn(kernel, { thread: other.id, role: 'viewer', name: 'Lou', device })
          const [onSecond] = yield* inviteOn(kernel, other.id)
          yield* kernel.invoke(invitesRevoke, { id: onSecond?.id ?? '', confirm: true }).pipe(asRoot)
          assert.isTrue(yield* reaches(both, thread.id), 'the first thread stays')
          assert.isFalse(yield* reaches(both, other.id), 'the revoked one is cut')

          // It may ask for that thread again, and is the same device once let back in.
          const back = yield* letIn(kernel, { thread: other.id, role: 'viewer', name: 'Lou', device })
          assert.strictEqual(back.deviceId, both.deviceId)
          assert.isTrue(yield* reaches(back, other.id))

          // Revoking the first thread's invitation leaves the phone on the second.
          const [onFirst] = yield* inviteOn(kernel, thread.id)
          yield* kernel.invoke(invitesRevoke, { id: onFirst?.id ?? '', confirm: true }).pipe(asRoot)
          assert.isFalse(yield* reaches(back, thread.id), 'the first thread is cut')
          assert.isTrue(yield* reaches(back, other.id), 'the second stays')
          const firstRow = (yield* kernel.invoke(invitesList, { thread: thread.id }).pipe(asRoot)).invites.find(each => each.id === onFirst?.id)
          assert.lengthOf(firstRow?.joined ?? [], 0, 'Share no longer lists the phone on the thread it lost')

          // The last thread going ends the phone: nothing is left for it to reach.
          const [last] = yield* inviteOn(kernel, other.id)
          yield* kernel.invoke(invitesRevoke, { id: last?.id ?? '', confirm: true }).pipe(asRoot)
          assert.strictEqual((yield* Effect.flip(clientOf(back)))._tag, 'Unauthenticated')
        }),
      ),
    90_000,
  )

  it.live(
    'revoking the device cuts every thread it reached',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, thread, other } = yield* installation()
          const device = yield* (yield* KeyIdentities).generate
          yield* letIn(kernel, { thread: thread.id, role: 'viewer', name: 'Lou', device })
          const both = yield* letIn(kernel, { thread: other.id, role: 'viewer', name: 'Lou', device })
          const participant = (yield* clientOf(both)).participant.id
          yield* kernel.invoke(devicesRevoke, { id: both.deviceId, confirm: true }).pipe(asRoot)
          assert.strictEqual((yield* Effect.flip(clientOf(both)))._tag, 'Unauthenticated')
          // The thread added to it ends with it: its grant named the phone's guest, which the first thread's invitation can
          // let in again (Show code, Invite a phone), so a grant left behind would hand that thread to whoever joins next.
          const access = yield* kernel.invoke(threadsAccess, { thread: other.id }).pipe(asRoot)
          assert.notInclude(
            access.grants.map(grant => grant.participant),
            participant,
            'no grant on the added thread outlives the phone',
          )
          assert.lengthOf(yield* inviteOn(kernel, other.id), 0, 'its invitation ends with the phone')
        }),
      ),
    60_000,
  )
})
