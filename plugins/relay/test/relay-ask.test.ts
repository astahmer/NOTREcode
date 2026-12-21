import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { KeyIdentities, type KeyIdentity } from '@notrecode/federation/identity'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxAct, inboxList } from '@notrecode/inbox/contracts'
import { invitesAskLink, invitesDeny, invitesList, invitesPending, invitesRevoke, makeInvitesPlugin } from '@notrecode/invites'
import { invitesNotificationKinds } from '@notrecode/invites/notification'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { AnyOperation, Audience } from '@notrecode/kernel/operation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webAuthPlugin } from '@notrecode/web-auth'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Schedule, Scope, Stream } from 'effect'
import { Base64Url } from 'effect/encoding'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { askForThread, type DeviceCredentials, RelaySocket } from '../src/client.ts'
import { devicesList, relayServe, relayStatus } from '../src/contracts.ts'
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

const installation = (options: { readonly askTtl?: Duration.Input } = {}) =>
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
    const connected = yield* Deferred.make<void>()
    yield* kernel.stream(relayServe, {}).pipe(
      Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
      asRoot,
      Effect.forkScoped,
    )
    yield* Deferred.await(connected)
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Quarterly launch plan' }).pipe(asRoot)
    const other = yield* kernel.invoke(threadsCreate, { title: 'Payroll' }).pipe(asRoot)
    const status = yield* kernel.invoke(relayStatus, {}).pipe(asRoot)
    /** The link a phone would hold for `thread` without anyone opening it to requests: the relay's public fields. */
    const unopened = (id: string) => ({ relay: relay.wsUrl, rendezvous: status.rendezvous, installation: status.installation, thread: id })
    return { kernel, frames, thread, other, unopened }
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

const needsAction = (kernel: Installation['kernel'], id: string) =>
  kernel.invoke(inboxList, { view: 'needs-action' }).pipe(
    asRoot,
    Effect.map(listed => listed.items.filter(item => item.notification?.subject.id === id && item.resolvedAt === null)),
  )

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

const refusalOf = (fiber: Fiber.Fiber<unknown, { readonly message: string }>) => Effect.map(Effect.flip(Fiber.join(fiber)), error => error.message)

describe('asking for a thread through the relay (M58)', () => {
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
          assert.isAtMost((device?.expiresAt ?? Number.POSITIVE_INFINITY) - Date.now(), 7 * 86_400_000)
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
    'a link that keeps asking and hanging up stops raising rows once ten requests started on the thread within its five minutes',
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
