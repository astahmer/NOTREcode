import type { KeyIdentity } from '@notrecode/federation/identity'
import { KeyIdentities } from '@notrecode/federation/identity'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { ServerConnections } from '@notrecode/server-clients/contracts'
import { Authenticate, serveSocket, Unauthenticated } from '@notrecode/transport'
import { Cause, Clock, Duration, Effect, Match, Option, type PubSub, Queue, Ref, Schedule, Schema, Stream } from 'effect'
import { Digest, Signature } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { Socket } from 'effect/socket'
import { type Carrier, CarrierClosed, type CarrierPath, CarrierMalformed, CarrierWriteFailed, type DirectCarrier, type DirectReach } from './carrier.ts'
import { acceptClient, askCodeOf, Bytes, channelError, ClientAuth, ChannelMessages, HostAuth, type SecureSession, sasOf } from './channel.ts'
import { PortalRecordTooLarge, portalRecordBytes, RelayPortals, type PortalChannel } from './config.ts'
import type { Device, RelayEvent } from './contracts.ts'
import { type PeerApp, serveHttpTunnel } from './peer.ts'
import { decodeRelayFrame, encodeHostFrame, type HostToRelay, Rendezvous, rendezvousOf } from './hub.ts'
import { defaultLinkPacing, defaultPortalPacing, makeRelayPacer, type RelayPacer, type RelayPacing } from './pace.ts'
import type { DeviceStore } from './store.ts'
import { DeviceRules } from './store.ts'
import { askRefusals, waitingRefusal } from './refusals.ts'

/** Close codes the installation sends a device through the relay. */
const HostCloseCodes = {
  /** Pairing done: reconnect in resume mode with the new credentials. */
  paired: 4000,
  /** Handshake, authentication or record failure; the reason says which. */
  refused: 4403,
  /** The device was revoked while connected. */
  revoked: 4410,
  /** The device reached its pairing lifetime while connected. */
  expired: 4411,
  /** The device paired for confirmation and its owner has not compared the match code yet. */
  unconfirmed: 4412,
} as const

/** Frames a device may have queued at the installation before it is dropped. */
const mailboxCapacity = 256

/**
 * The largest message a paired device may send in parts: the transport's own largest frame (`maxFrameBytes`, 32 MiB),
 * so the channel never refuses what the transport takes and a device cannot make the installation hold more.
 */
const messageBytes = 32 * 1024 * 1024

const defaultReconnect = Schedule.min([Schedule.exponential(Duration.millis(200)), Schedule.spaced(Duration.seconds(30))])

/** The raw Ed25519 public key of the installation and its rendezvous id. */
export const installationAddress = Effect.fn('relay installation address')(function* (identity: KeyIdentity) {
  const signature = yield* Signature.Signature
  const privateKey = yield* Effect.orDie(Signature.privateKey(Signature.ed25519, identity.seed))
  const publicKey = yield* Effect.orDie(Effect.flatMap(signature.publicKeyOf(privateKey), Signature.toBytes))

  return { privateKey, publicKey, rendezvous: yield* rendezvousOf(publicKey) }
})

export interface RelayHostOptions {
  /** The relay's WebSocket base URL, such as `wss://relay.example.com`. */
  readonly relay: string
  readonly identity: KeyIdentity
  readonly store: DeviceStore
  /** The operation ids one device's calls may reach (its `expose` entries, expanded). */
  readonly exposureOf: (device: Device) => ReadonlySet<string>
  /** Device ids revoked in this process: their open sessions close at once. */
  readonly revoked: PubSub.PubSub<string>
  /** Open device sessions, for `relay.status`. */
  readonly sessions: Ref.Ref<number>
  readonly reconnect?: Schedule.Schedule<unknown> | undefined
  readonly rekeyEvery?: number | undefined
  /** How often an open session re-reads its device row, to see a revocation made by another process. Default 30 s. */
  readonly revocationCheck?: Duration.Input | undefined
  /** How often a parked `request`-mode joiner re-reads its request, to see the owner's decision made elsewhere. Default 1 s. */
  readonly requestDecisionCheck?: Duration.Input | undefined
  readonly helloTimeout?: Duration.Input | undefined
  /** Sees the devices that pair while this host runs, with the path their records take: `notre serve` prints their match code for the owner to confirm. */
  readonly paired?: ((device: Device, path: CarrierPath) => Effect.Effect<void>) | undefined
  /** Sees each device session that opens, with the path its records take: `relay.status` lists them. */
  readonly connected?: ((device: Device, path: CarrierPath) => Effect.Effect<void>) | undefined
  /** The peer-facing app (federation's) a paired installation reaches over an `http` channel; none refuses such channels. */
  readonly peerApp?: Option.Option<PeerApp> | undefined
  /** Records per second the outbound relay socket may send before its records queue on this side. Default 150. */
  readonly linkRecordsPerSecond?: number | undefined
  /** Records the outbound relay socket may send at once before it queues. Default 300. */
  readonly linkBurst?: number | undefined
  /** How fast portal records leave the shared socket, across every open portal. Default 120/s, burst 240. */
  readonly portalPacing?: RelayPacing | undefined
  /** The portal pacer this connection holds; created per relay connection, absent over a direct carrier. */
  readonly portalPacer?: RelayPacer | undefined
  /** Where a phone asking for a thread (M58) is raised and let go; absent refuses every such phone as a closed thread. */
  readonly asks?: AskDoor | undefined
}

/**
 * M58: the installation's side of a phone asking to view or comment on one thread. `raise` parks the request and tells
 * whoever opened the thread to requests, or answers why not; `ended` closes what `raise` told them once the request ends
 * without an approval (turned down, out of time, or the phone hung up). The plugin owns both; the host only waits.
 */
interface AskDoor {
  readonly raise: (ask: {
    readonly thread: string
    readonly role: 'viewer' | 'commenter'
    readonly name: string
    readonly did: string
    readonly code: string
  }) => Effect.Effect<{ readonly _tag: 'Parked'; readonly id: string } | { readonly _tag: 'Refused'; readonly reason: string }>
  readonly ended: (id: string) => Effect.Effect<void>
}

/** The relay socket answered something other than the handshake the installation sent; `attempt` retries it. */
class LinkDropped extends Schema.TaggedError<LinkDropped>()('LinkDropped', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The installation's side of the relay, for as long as the returned effect runs: one outbound WebSocket to the relay,
 * a handshake per device, and the transport protocol served over each decrypted channel. Reconnects with backoff.
 */
export const runRelayHost = Effect.fn('relay host run')(function* (options: RelayHostOptions, emit: (event: RelayEvent) => Effect.Effect<void>) {
  const kernel = yield* Kernel
  const address = yield* installationAddress(options.identity)
  const signature = yield* Signature.Signature
  const socketUrl = `${options.relay.replace(/\/+$/, '')}/v1/rendezvous/${address.rendezvous}?role=host`
  const path: CarrierPath = { kind: 'relay', via: options.relay }

  const link = Effect.gen(function* () {
    yield* emit({ _tag: 'Connecting', relay: options.relay })
    const makeWebSocket = yield* Socket.WebSocketConstructor
    const socket = yield* Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.try({
          try: () => makeWebSocket(socketUrl),
          catch: cause => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: 'Unknown', cause }) }),
        }),
        webSocket => Effect.sync(() => webSocket.close(1000)),
      ),
      { disableReconnects: true },
    )
    const pull = yield* Socket.readerString(socket)
    const writer = yield* socket.writer
    // Every frame of this connection shares one bucket: a page load's burst queues here instead of tripping the hub's limit.
    const linkPacer = yield* makeRelayPacer({
      recordsPerSecond: options.linkRecordsPerSecond ?? defaultLinkPacing.recordsPerSecond,
      burst: options.linkBurst ?? defaultLinkPacing.burst,
    })
    const send = (frame: HostToRelay) => linkPacer.acquire.pipe(Effect.andThen(writer.write(encodeHostFrame(frame))))
    // Portal records have their own bucket: a page load through a portal must leave the hub's headroom to device traffic.
    const portalPacer = yield* makeRelayPacer(options.portalPacing ?? defaultPortalPacing)
    const frames = pull.pipe(Effect.map(texts => texts.flatMap(text => Option.toArray(decodeRelayFrame(text)))))

    const [challenge] = yield* frames
    if (challenge?._tag !== 'Challenge')
      return yield* new LinkDropped({
        message: 'the relay did not send a challenge',
        hint: `Check \`plugins.builtin.relay.config.url\` names a notrecode relay (${options.relay} answered something else), then reconnect.`,
      })
    const sig = yield* Effect.orDie(signature.sign(address.privateKey, Rendezvous.challengePayload(address.rendezvous, challenge.nonce)))
    yield* send({ _tag: 'Auth', key: Base64Url.encode(address.publicKey), sig: Base64Url.encode(sig) })
    const [ready] = yield* frames
    if (ready?._tag !== 'Ready')
      return yield* new LinkDropped({
        message: 'the relay refused the installation key',
        hint: 'The relay rejected this installation: check that its URL belongs to this installation, then restart `notre serve`.',
      })
    yield* emit({ _tag: 'Connected', relay: options.relay, rendezvous: address.rendezvous, path })

    const mailboxes = new Map<string, Queue.Queue<string, Cause.Done>>()
    const closeClient = (client: string, code: number, reason: string) =>
      send({ _tag: 'Close', client, code, reason }).pipe(Effect.ignore({ log: 'Debug' }), Effect.andThen(Effect.sync(() => mailboxes.delete(client))))

    const open = Effect.fn('relay device open')(function* (client: string) {
      const mailbox = yield* Queue.bounded<string, Cause.Done>(mailboxCapacity)
      mailboxes.set(client, mailbox)
      const carrier = relayCarrier({ client, path, mailbox, send })
      yield* serveDevice({ ...options, kernel, client, rendezvous: address.rendezvous, carrier, portalPacer }).pipe(
        Effect.catchTag('ChannelError', error =>
          Effect.logDebug('relay device refused', error.reason).pipe(Effect.andThen(closeClient(client, HostCloseCodes.refused, error.message))),
        ),
        Effect.catchTag('DeviceClosed', closed => closeClient(client, closed.code, closed.reason)),
        Effect.ensuring(Effect.sync(() => mailboxes.delete(client))),
        Effect.forkScoped,
      )
    })

    yield* frames.pipe(
      Effect.flatMap(batch =>
        Effect.forEach(
          batch,
          frame =>
            Match.valueTags(frame, {
              Open: opened => open(opened.client),
              Data: data => {
                const mailbox = mailboxes.get(data.client)
                if (mailbox === undefined || Queue.offerUnsafe(mailbox, data.data)) return Effect.void
                return closeClient(data.client, HostCloseCodes.refused, 'too many frames queued')
              },
              Closed: closed =>
                Effect.sync(() => {
                  const mailbox = mailboxes.get(closed.client)
                  if (mailbox !== undefined) Queue.endUnsafe(mailbox)
                  mailboxes.delete(closed.client)
                }),
              Challenge: () => Effect.void,
              Ready: () => Effect.void,
            }),
          { discard: true },
        ),
      ),
      Effect.forever,
    )
  }).pipe(Effect.scoped, Effect.withSpan('relay link'))

  // A drop after `Ready` ends the attempt normally, so the backoff restarts; failures before it are retried with backoff.
  const connected = yield* Ref.make(false)
  const attempt = link.pipe(
    Effect.tap(() => Ref.set(connected, true)),
    Effect.catchCause(cause =>
      Effect.gen(function* () {
        const wasConnected = yield* Ref.getAndSet(connected, false)
        yield* emit({ _tag: 'Disconnected', reason: Cause.pretty(cause).split('\n')[0] ?? 'dropped' })
        if (!wasConnected) return yield* Effect.fail(cause)
      }),
    ),
  )
  return yield* Effect.forever(Effect.retry(attempt, { schedule: options.reconnect ?? defaultReconnect }))
})

/** One device session ended, with the close code its device reads; every site names the next step it leaves. */
class DeviceClosed extends Schema.TaggedError<DeviceClosed>()('DeviceClosed', {
  code: Schema.Number,
  reason: Schema.String,
  hint: Schema.String,
}) {}

/**
 * One device's records as the relay carries them: base64url frames waiting in its mailbox, `Data` frames back. The
 * installation's end of the seam: `serveDevice` runs the same handshake and transport over it as over any carrier.
 */
const relayCarrier = (options: {
  readonly client: string
  readonly path: CarrierPath
  readonly mailbox: Queue.Queue<string, Cause.Done>
  readonly send: (frame: HostToRelay) => Effect.Effect<void, Socket.SocketError>
}): Carrier => ({
  path: options.path,
  receive: Queue.take(options.mailbox).pipe(
    Effect.catchTag('Done', () => Effect.fail(new CarrierClosed({ code: 1000, reason: 'closed' }))),
    Effect.flatMap(text => {
      const bytes = Bytes.fromBase64Url(text)
      return bytes === undefined ? Effect.fail(new CarrierMalformed({ message: 'a relay frame is not base64url' })) : Effect.succeed(bytes)
    }),
  ),
  send: (record: Uint8Array) =>
    options
      .send({ _tag: 'Data', client: options.client, data: Base64Url.encode(record) })
      .pipe(Effect.mapError(error => new CarrierWriteFailed({ message: error.message }))),
})

/** When a device's lifetime ran out, for the refusal text. */
const expiryOf = (device: Device) => (device.expiresAt === null ? 'now' : new Date(device.expiresAt).toISOString().replace(/\.\d+Z$/, 'Z'))

const refused = (message: string) => channelError('refused', message)

/** One device, from its hello to its last frame, over the carrier it arrived on. */
const serveDevice = (
  options: RelayHostOptions & {
    readonly kernel: KernelShape
    readonly client: string
    readonly rendezvous: string
    readonly carrier: Carrier
  },
) =>
  Effect.gen(function* () {
    const identities = yield* KeyIdentities
    const digest = yield* Digest.Digest
    const next = options.carrier.receive.pipe(
      Effect.mapError(error =>
        error._tag === 'CarrierMalformed'
          ? new DeviceClosed({ code: HostCloseCodes.refused, reason: error.message, hint: error.hint })
          : new DeviceClosed({ code: error.code, reason: error.reason, hint: error.hint }),
      ),
    )
    const sendRaw = (bytes: Uint8Array) => options.carrier.send(bytes)
    const sealed = (session: SecureSession, plaintext: Uint8Array) => session.send(plaintext, sendRaw)

    const accepted = yield* acceptClient({
      hello: yield* next,
      rendezvous: options.rendezvous,
      identity: options.identity,
      rekeyEvery: options.rekeyEvery,
      recordBytes: options.carrier.maxRecordBytes,
      pairingSecret: pairing =>
        options.store
          .pairingSecret(pairing)
          .pipe(Effect.catchTag('RelayFailure', error => Effect.as(Effect.logWarning('relay pairing lookup failed', error.message), undefined))),
    })
    yield* sendRaw(accepted.reply)
    const session = accepted.session
    // Derived from this handshake only: the code the device shows and the one the owner confirms are the same bits.
    const sas = yield* sasOf(session.transcriptHash)
    const auth = yield* Effect.flatMap(Effect.flatMap(next, session.open), ChannelMessages.decode(ClientAuth))
    const proven = yield* identities.verify({ did: auth.device, payload: ChannelMessages.devicePayload(session.transcriptHash), signature: auth.sig })
    if (!proven) return yield* refused('the device signature does not match this session')
    const answer = (message: HostAuth) => sealed(session, ChannelMessages.encode(HostAuth, message))

    if (auth._tag === 'Pair') {
      if (accepted.mode !== 'pair' || accepted.pairing === undefined) return yield* refused('a Pair request needs a pair-mode handshake')
      const paired = yield* options.store
        .completePairing({ pairing: accepted.pairing, did: auth.device, name: auth.name, sas })
        .pipe(Effect.mapError(error => refused(error.message)))
      if (paired === undefined) return yield* refused('this pairing link expired or was already used; run notre pair again')
      yield* answer({ _tag: 'Paired', deviceId: paired.device.id, token: paired.token, installation: options.identity.did, sas })
      // Before the device is cut off: a device that waits for confirmation is reported so the owner has its code to compare.
      if (options.paired !== undefined) yield* options.paired(paired.device, options.carrier.path)
      return yield* new DeviceClosed({
        code: HostCloseCodes.paired,
        reason: 'paired; reconnect with the device credentials',
        hint: 'Nothing to do: the device reconnects in resume mode with the token it just received.',
      })
    }

    if (auth._tag === 'Request') {
      // A `code` joiner: no secret was mixed into the keys, so the owner's decision is the only way in, and their approval
      // is what creates the device. Until then no device exists at all for this request.
      if (accepted.mode !== 'request' || accepted.pairing === undefined) return yield* refused('a Request needs a request-mode handshake')
      const parked = yield* options.store
        .createRequest({ door: accepted.pairing, did: auth.device, name: auth.name, sas })
        .pipe(Effect.mapError(error => refused(error.message)))
      if (parked === undefined)
        return yield* refused('this pairing code expired or was refused too many times; ask for a fresh pairing code with notre get-help')
      const decided = yield* options.store.request(parked.id).pipe(
        Effect.repeat({
          until: row => row === undefined || row.status !== 'pending',
          schedule: Schedule.spaced(options.requestDecisionCheck ?? Duration.seconds(1)),
        }),
        Effect.mapError(error => refused(error.message)),
      )
      // The token is minted here, in memory, for this channel only: the approval stored none.
      const handed =
        decided !== undefined && decided.status === 'allowed'
          ? yield* options.store.handOverToken(parked.id).pipe(Effect.mapError(error => refused(error.message)))
          : undefined
      if (handed === undefined) {
        yield* options.store
          .refuseRequest(parked.id)
          .pipe(Effect.catchTag('RelayFailure', error => Effect.logWarning('relay request could not be refused', error.message)))
        yield* answer({ _tag: 'Refused', reason: 'the owner did not approve this pairing request' })
        return yield* new DeviceClosed({
          code: HostCloseCodes.refused,
          reason: 'pairing request not approved',
          hint: 'Approve the request from `notre devices` on the installation, then pair again with `notre pair`.',
        })
      }
      yield* answer({ _tag: 'Paired', deviceId: handed.deviceId, token: handed.token, installation: options.identity.did, sas })
      const device = yield* options.store.byId(handed.deviceId)
      if (options.paired !== undefined && device !== undefined) yield* options.paired(device, options.carrier.path)
      return yield* new DeviceClosed({
        code: HostCloseCodes.paired,
        reason: 'paired; reconnect with the device credentials',
        hint: 'Nothing to do: the device reconnects in resume mode with the token it just received.',
      })
    }

    if (auth._tag === 'Ask') {
      // M58: no door and no secret, like a `code` joiner; the thread came inside the channel. Nothing exists for this phone
      // until the person who shares the thread approves, and the approval is what creates its device.
      if (accepted.mode !== 'request' || accepted.pairing !== undefined) return yield* refused('an Ask needs a request-mode handshake with no door')
      const turnedAway = (reason: string) =>
        Effect.andThen(
          answer({ _tag: 'Refused', reason }),
          new DeviceClosed({
            code: HostCloseCodes.refused,
            reason: 'request not approved',
            hint: 'Ask the person who shares the thread for a new link, or ask again from the same one.',
          }),
        )
      const door = options.asks
      if (door === undefined) return yield* turnedAway(askRefusals.closed)
      const raised = yield* door.raise({
        thread: auth.thread,
        role: auth.role,
        name: auth.name,
        did: auth.device,
        code: yield* askCodeOf(session.transcriptHash),
      })
      if (raised._tag === 'Refused') return yield* turnedAway(raised.reason)
      const decided = options.store.ask(raised.id).pipe(
        Effect.repeat({
          until: row => row === undefined || row.status !== 'pending',
          schedule: Schedule.spaced(options.requestDecisionCheck ?? Duration.seconds(1)),
        }),
        Effect.mapError(error => refused(error.message)),
      )
      // The phone reading nothing until the answer, any record or a close means it left: its request stops waiting.
      const hungUp = Effect.forever(next).pipe(Effect.catch(() => Effect.succeed('gone' as const)))
      const outcome = yield* Effect.raceFirst(decided, hungUp).pipe(
        Effect.onInterrupt(() => options.store.endAsk(raised.id, 'gone').pipe(Effect.andThen(door.ended(raised.id)), Effect.ignore)),
      )
      if (outcome === 'gone' || outcome === undefined || outcome.status !== 'allowed') {
        const status = outcome === 'gone' ? 'gone' : outcome?.status === 'refused' ? 'refused' : 'expired'
        yield* options.store.endAsk(raised.id, status).pipe(Effect.ignore({ log: 'Debug' }))
        yield* door.ended(raised.id)
        if (status === 'gone')
          return yield* new DeviceClosed({ code: 1000, reason: 'request left', hint: 'Nothing to do: the phone closed its page before an answer.' })
        return yield* turnedAway(status === 'refused' ? askRefusals.denied : askRefusals.expired)
      }
      const handed = yield* options.store.handOverAskToken(raised.id).pipe(Effect.mapError(error => refused(error.message)))
      if (handed === undefined) return yield* turnedAway(askRefusals.denied)
      yield* answer({ _tag: 'Paired', deviceId: handed.deviceId, token: handed.token, installation: options.identity.did, sas })
      const device = yield* options.store.byId(handed.deviceId)
      if (options.paired !== undefined && device !== undefined) yield* options.paired(device, options.carrier.path)
      return yield* new DeviceClosed({
        code: HostCloseCodes.paired,
        reason: 'paired; reconnect with the device credentials',
        hint: 'Nothing to do: the phone reconnects in resume mode with the token it just received.',
      })
    }

    if (accepted.mode !== 'resume') return yield* refused('a Resume request needs a resume-mode handshake')
    const device = yield* options.store.byDid(auth.device).pipe(Effect.mapError(error => refused(error.message)))
    if (device === undefined) return yield* refused('this device is not paired with the installation; pair it again with notre pair')
    const refusal = DeviceRules.refusal(device, yield* Clock.currentTimeMillis)
    if (refusal === 'revoked') {
      yield* answer({ _tag: 'Refused', reason: 'this device was revoked; pair it again with notre pair' })
      return yield* new DeviceClosed({
        code: HostCloseCodes.revoked,
        reason: 'device revoked',
        hint: 'Pair the device again with `notre pair`: a revoked device has no way back in on its own.',
      })
    }
    if (refusal === 'expired') {
      yield* answer({ _tag: 'Refused', reason: `this device's access expired ${expiryOf(device)}; pair it again with notre pair` })
      return yield* new DeviceClosed({
        code: HostCloseCodes.expired,
        reason: 'device expired',
        hint: 'Pair the device again with `notre pair`, and give it a later access end when you do.',
      })
    }
    if (refusal === 'unconfirmed') {
      yield* answer({ _tag: 'Refused', reason: waitingRefusal })
      return yield* new DeviceClosed({
        code: HostCloseCodes.unconfirmed,
        reason: 'waiting for confirmation',
        hint: 'On the installation run `notre devices list`, then `notre devices confirm <id> --code XXXX-XXXX` with the code the device shows.',
      })
    }
    // Ends the session when the device is revoked here (at once) or by another process, or when its lifetime runs out.
    const revokedHere = Stream.fromPubSub(options.revoked).pipe(
      Stream.filter(id => id === device.id),
      Stream.runHead,
      Effect.as('revoked' as const),
    )
    const endedElsewhere = options.store.byId(device.id).pipe(
      Effect.flatMap(current =>
        Effect.map(Clock.currentTimeMillis, now => {
          if (current === undefined) return 'revoked' as const
          const seen = DeviceRules.refusal(current, now)
          // Only revocation and expiry end a live session: a device waiting for confirmation never opened one.
          return seen === 'unconfirmed' ? undefined : seen
        }),
      ),
      Effect.orElseSucceed(() => undefined),
      Effect.repeat({ until: reason => reason !== undefined, schedule: Schedule.spaced(options.revocationCheck ?? Duration.seconds(30)) }),
    )
    const revocation = Effect.raceFirst(revokedHere, endedElsewhere).pipe(
      Effect.flatMap(reason =>
        Effect.fail(
          reason === 'expired'
            ? new DeviceClosed({
                code: HostCloseCodes.expired,
                reason: 'device expired',
                hint: 'Pair the device again with `notre pair`, and give it a later access end when you do.',
              })
            : new DeviceClosed({
                code: HostCloseCodes.revoked,
                reason: 'device revoked',
                hint: 'Pair the device again with `notre pair`: a revoked device has no way back in on its own.',
              }),
        ),
      ),
    )
    if (auth.channel === 'portal') {
      const portal = auth.portal
      const refuse = (reason: string, hint: string) =>
        Effect.andThen(answer({ _tag: 'Refused', reason }), new DeviceClosed({ code: HostCloseCodes.refused, reason, hint }))
      if (portal === undefined || portal.length === 0)
        return yield* refuse(
          'a portal channel names the portal it opens; open the portal again from the thread, or run notre portals list',
          'Open the portal again from the thread (`notre portals open`); `notre portals list` shows the open ones.',
        )
      const registry = Option.getOrUndefined(yield* Effect.serviceOption(RelayPortals))
      const server = registry === undefined ? undefined : (yield* registry.current)[0]
      if (server === undefined)
        return yield* refuse(
          'this installation serves no portals; on it run `notre plugins enable portals`, then open the portal again',
          'Run `notre plugins enable portals` on the installation, then open the portal again from the thread.',
        )
      // The one authz decision every portal carrier makes, as the viewer: a closed, expired or forbidden portal stops here.
      // An invitation's guest opens a portal as that guest (D122), so the portal's own rule sees who it is for.
      const viewer = DeviceRules.guest(device) ?? device.did
      const admitted = yield* Effect.result(server.admit({ portal, participant: viewer, path: options.carrier.path }))
      if (admitted._tag === 'Failure') return yield* refuse(`${admitted.failure.reason}; ${admitted.failure.hint}`, admitted.failure.hint)
      yield* answer({ _tag: 'Resumed', deviceId: device.id })
      yield* options.store.touch(device.id).pipe(Effect.ignore({ log: 'Debug' }))
      const tooLarge = (bytes: number) =>
        new PortalRecordTooLarge({ bytes, max: portalRecordBytes, hint: 'A portal mux splits a response into 16 KiB records; lower its payload size.' })
      const channel: PortalChannel = {
        portal,
        participant: viewer,
        path: options.carrier.path,
        receive: next.pipe(
          Effect.flatMap(session.open),
          Effect.mapError(error =>
            error._tag === 'ChannelError' ? new CarrierMalformed({ message: error.message }) : new CarrierClosed({ code: error.code, reason: error.reason }),
          ),
          Effect.flatMap(record => (record.length > portalRecordBytes ? Effect.fail(tooLarge(record.length)) : Effect.succeed(record))),
        ),
        send: record =>
          record.length > portalRecordBytes
            ? Effect.fail(tooLarge(record.length))
            : (options.portalPacer?.acquire ?? Effect.void).pipe(Effect.andThen(sealed(session, record))),
      }
      yield* server.serve(channel).pipe(Effect.raceFirst(revocation))
      return yield* new DeviceClosed({
        code: 1000,
        reason: 'portal channel closed',
        hint: 'Open the portal again from the thread (`notre portals open`); the closed channel is not resumed.',
      })
    }
    if (auth.channel === 'http') {
      const app = options.peerApp ?? Option.none()
      // The peer channel is another installation's federation door; a phone paired as an invitation's guest never opens it.
      if (DeviceRules.guest(device) !== undefined) {
        yield* answer({ _tag: 'Refused', reason: 'an invitation’s guest reaches this installation as a phone, not as a peer installation' })
        return yield* new DeviceClosed({
          code: HostCloseCodes.refused,
          reason: 'guest device on the peer channel',
          hint: 'Open the app on the phone instead; a peer installation pairs with `notre devices pair --peer`.',
        })
      }
      if (Option.isNone(app)) {
        yield* answer({ _tag: 'Refused', reason: 'this installation serves no peer app over the relay; enable federation on it' })
        return yield* new DeviceClosed({
          code: HostCloseCodes.refused,
          reason: 'no peer app',
          hint: 'Enable federation on the installation (`notre plugins enable federation`), then reconnect the peer.',
        })
      }
      yield* answer({ _tag: 'Resumed', deviceId: device.id })
      yield* options.store.touch(device.id).pipe(Effect.ignore({ log: 'Debug' }))
      // Exchanges follow one another on this channel until the peer closes it or is revoked. A response body never reads
      // the carrier, so a pump does: the peer closing its channel ends the watch it was reading, even an idle one.
      const requests = yield* Queue.bounded<Uint8Array>(mailboxCapacity)
      const pump = next.pipe(
        Effect.flatMap(record => Queue.offer(requests, record)),
        Effect.forever,
      )
      const exchanges = serveHttpTunnel({ session, next: Queue.take(requests), maxBytes: messageBytes, sealed, app: app.value }).pipe(Effect.forever)
      yield* pump.pipe(Effect.raceFirst(exchanges), Effect.raceFirst(revocation))
      return yield* new DeviceClosed({
        code: 1000,
        reason: 'channel closed',
        hint: 'Reconnect the peer: the relay opens a fresh channel on its next request.',
      })
    }
    yield* answer({ _tag: 'Resumed', deviceId: device.id })
    yield* options.store.touch(device.id).pipe(Effect.ignore({ log: 'Debug' }))
    if (options.connected !== undefined) yield* options.connected(device, options.carrier.path)
    yield* Ref.update(options.sessions, count => count + 1)
    yield* Effect.addFinalizer(() => Ref.update(options.sessions, count => count - 1))

    // The transport sees an ordinary socket: decrypted frames in, frames sealed on their way out.
    const inbound = yield* Queue.bounded<string, Cause.Done>(mailboxCapacity)
    const writeError = (cause: unknown) => new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) })
    const write = (chunk: Uint8Array | string | Socket.CloseEvent): Effect.Effect<void, Socket.SocketError> => {
      if (Socket.isCloseEvent(chunk)) return Effect.sync(() => Queue.endUnsafe(inbound))
      return sealed(session, typeof chunk === 'string' ? Bytes.fromText(chunk) : chunk).pipe(Effect.mapError(writeError))
    }
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.takeAll(inbound).pipe(
          Effect.catchTag('Done', () => Effect.fail(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }))),
        ),
        upgrade: () => Effect.fail(new Socket.SocketError({ reason: new Socket.SocketUpgradeError({}) })),
      }),
      writer: Effect.succeed({ write, writeAll: chunks => Effect.forEach(chunks, write, { discard: true }) }),
    })
    /** Refuses a device row that no longer admits calls: about this instant, never a moment before it. */
    const admits = (found: Device) =>
      Effect.gen(function* () {
        const refusal = DeviceRules.refusal(found, yield* Clock.currentTimeMillis)
        if (refusal === 'revoked') return yield* Effect.fail(new Unauthenticated({ reason: 'this device was revoked; pair it again with notre pair' }))
        if (refusal === 'expired')
          return yield* Effect.fail(new Unauthenticated({ reason: `this device's access expired ${expiryOf(found)}; pair it again with notre pair` }))
        // The same for a device the owner has not let in yet: no call runs before the code check.
        if (refusal === 'unconfirmed') return yield* Effect.fail(new Unauthenticated({ reason: waitingRefusal }))
      })
    // Every call re-reads the row, whatever operation it names: a revocation or expiry written by any process (or a
    // lifetime that ran out) refuses the next call, not only the next handshake or the session's periodic check. The
    // owner flag is read again too: a device named (or no longer named) the owner's own reconnects to carry that standing,
    // so a withdrawn standing stops answering owner-only operations on the very next call.
    const recheck = options.store.byId(device.id).pipe(
      Effect.mapError(error => new Unauthenticated({ reason: `${error.message}; ask the owner to check notre devices list` })),
      Effect.flatMap(current =>
        current === undefined
          ? Effect.fail(new Unauthenticated({ reason: 'this device was revoked; pair it again with notre pair' }))
          : Effect.andThen(
              admits(current),
              current.owner === device.owner
                ? Effect.void
                : Effect.fail(new Unauthenticated({ reason: "this device's owner standing changed since it connected; reconnect to pick it up" })),
            ),
      ),
    )
    const authenticate = Authenticate.of({
      authenticate: token =>
        Effect.gen(function* () {
          const found = yield* options.store.byToken(token).pipe(
            Effect.provideService(Digest.Digest, digest),
            Effect.mapError(error => new Unauthenticated({ reason: error.message })),
          )
          if (found === undefined || found.id !== device.id)
            return yield* Effect.fail(new Unauthenticated({ reason: 'this token does not belong to the paired device; pair again with notre pair' }))
          yield* admits(found)

          // D122: a phone paired from an invitation speaks for that invitation's guest, with the guest ceiling a browser on the
          // link carries, so the members rule confines it to the invited thread and a widened exposure never widens it.
          const guest = DeviceRules.guest(found)
          if (guest !== undefined) {
            const ceiling = options.exposureOf(found)
            return { participant: { id: guest, kind: 'human' as const }, scope: {}, owner: false, recheck, granted: ceiling, ceiling }
          }
          const credential = { participant: { id: found.did, kind: 'human' as const }, scope: {}, owner: found.owner, recheck }
          // An owner device acts as the owner, not as a granted caller: no `CallerGrant`, like the runtime's owner credential.
          return found.owner ? credential : { ...credential, granted: options.exposureOf(found) }
        }),
    })
    const exposure = options.exposureOf(device)
    // The owner's own device reaches every operation this server serves, exactly like the runtime's owner credential;
    // every other device stays within its pairing's exposure.
    const owned = device.owner && DeviceRules.guest(device) === undefined
    // A relay channel is always remote, and the peer it speaks for is the paired device, not the socket's address.
    const connections = Option.getOrUndefined(yield* Effect.serviceOption(ServerConnections))
    const transport = serveSocket({
      socket,
      connectionId: `relay:${device.id}:${options.client}`,
      expose: operation => owned || exposure.has(operation.id),
      helloTimeout: options.helloTimeout,
      connections,
      transport: 'relay',
      remoteAddress: `relay:${device.id}`,
    }).pipe(Effect.provideService(Kernel, options.kernel), Effect.provideService(Authenticate, authenticate))

    const pump = session.receive(next, messageBytes).pipe(
      Effect.flatMap(plaintext => Queue.offer(inbound, Bytes.toText(plaintext))),
      Effect.forever,
    )
    yield* pump.pipe(Effect.raceFirst(transport), Effect.raceFirst(revocation))
    return yield* new DeviceClosed({
      code: 1000,
      reason: 'session ended',
      hint: 'Reconnect the device; `notre relay status` lists the sessions that are open now.',
    })
  }).pipe(Effect.scoped, Effect.withSpan('relay device serve', { attributes: { client: options.client } }))

/**
 * The installation's direct listeners beside the relay, for as long as the caller's scope lives: one per registered
 * carrier (iroh), each peer it accepts served exactly as a relay client is, with the same handshake, pairing and
 * transport. Answers the reaches an offer lists. A carrier this platform lacks (`CarrierUnavailable`) or that cannot
 * bind (`CarrierDialFailed`) is logged with its hint and left out: the relay path still serves every device.
 */
export const listenDirect = (
  options: RelayHostOptions & { readonly kernel: KernelShape; readonly rendezvous: string; readonly carriers: ReadonlyArray<DirectCarrier> },
) =>
  Effect.gen(function* () {
    const listened = yield* Effect.forEach(options.carriers, carrier =>
      Effect.gen(function* () {
        const listening = yield* carrier.listen({ identity: options.identity, rendezvous: options.rendezvous }).pipe(
          Effect.map(Option.some),
          Effect.catchTags({
            CarrierUnavailable: error =>
              Effect.as(Effect.logInfo('relay direct carrier absent', { kind: error.kind, reason: error.message, hint: error.hint }), Option.none()),
            CarrierDialFailed: error =>
              Effect.as(Effect.logWarning('relay direct carrier did not bind', { kind: error.kind, reason: error.message, hint: error.hint }), Option.none()),
          }),
        )
        if (Option.isNone(listening)) return Option.none<DirectReach>()
        let accepted = 0
        yield* listening.value.accept.pipe(
          Effect.flatMap(peer =>
            serveDevice({ ...options, client: `${carrier.kind}:${(accepted += 1)}`, carrier: peer }).pipe(
              Effect.ensuring(peer.close ?? Effect.void),
              Effect.catchTag('ChannelError', error => Effect.logDebug('relay device refused', error.reason)),
              Effect.catchTag('DeviceClosed', closed => Effect.logDebug('relay direct device closed', { code: closed.code, reason: closed.reason })),
              Effect.forkScoped,
            ),
          ),
          Effect.forever,
          Effect.catchTag('CarrierDialFailed', error =>
            Effect.logWarning('relay direct listener stopped', { kind: error.kind, reason: error.message, hint: error.hint }),
          ),
          Effect.forkScoped,
        )

        return Option.some(listening.value.reach)
      }),
    )

    const reaches: ReadonlyArray<DirectReach> = listened.flatMap(Option.toArray)
    return reaches
  }).pipe(Effect.withSpan('relay direct listen', { attributes: { carriers: options.carriers.length } }))

/**
 * The installation's side of the carrier seam: the carrier the relay produces for one device, and the handshake and
 * transport that run over it. Another carrier (LAN, iroh) plugs into `serve` unchanged.
 */
export const DeviceCarrier = {
  /** One device's records as the relay carries them: base64url frames waiting in its mailbox, `Data` frames back. */
  fromRelay: relayCarrier,
  /** One device, from its hello to its last frame, over the carrier it arrived on. */
  serve: serveDevice,
}
