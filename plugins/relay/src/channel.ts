import { canonicalJson, KeyIdentities, type KeyIdentity } from '@notrecode/federation/identity'
import { wordCodeOf } from '@notrecode/web-auth/contracts'
import { Effect, Layer, Result, Schema, Semaphore } from 'effect'
import { Aead, Digest, Kdf, KeyAgreement, SecureRandom, Signature } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'

/**
 * The end-to-end channel between a device and the installation, carried by the relay as opaque strings.
 *
 * Handshake: the client sends its ephemeral X25519 key and a nonce; the installation answers with its own ephemeral key
 * and an Ed25519 signature, by the installation's did:key, over the whole transcript. The client pins that did (it came
 * from the pairing link), so a relay that swaps keys fails the signature. Both sides derive one AES-256-GCM key per
 * direction with HKDF-SHA-256 over the X25519 secret (plus the one-time pairing secret in pair mode), salted with the
 * transcript hash. Every record carries a 64-bit counter that must be exactly the next one: a replayed, dropped,
 * reordered or reflected record ends the session. Keys ratchet forward (HKDF) every `rekeyEvery` records.
 *
 * A message larger than one record travels as several: two bits above the counter say that more follows and that the
 * record goes on from the one before. They are authenticated with the counter, so a relay can neither cut a message
 * short nor join two.
 */
const protocolId = 'notrecode-relay/1'

const ChannelErrorReason = Schema.Literals(['handshake', 'tampered', 'replayed', 'refused', 'too-large'])

/** A relay channel failure: the handshake, a tampered or replayed record, a message past its limit, or the installation's refusal. */
export class ChannelError extends Schema.TaggedError<ChannelError>()('ChannelError', {
  reason: ChannelErrorReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The recovery path each reason calls for, one entry per reason the channel can fail with. */
const channelHints = {
  handshake: 'Check relay.url and that the link or stored device belongs to this installation; pair again with `notre pair` if it moved.',
  tampered: 'Something between the device and the installation altered a frame; reconnect, and change relay if it keeps happening.',
  replayed: 'A frame was replayed or lost on the way; reconnect to start a fresh session.',
  refused: 'Pair this device again with a fresh link from `notre pair`, or ask the owner to check `notre devices list`.',
  'too-large': 'Send less in one message: pass large content as a picture or a file, then reconnect.',
} satisfies Record<typeof ChannelErrorReason.Type, string>

/** A channel failure with the recovery path its reason calls for. */
export const channelError = (reason: typeof ChannelErrorReason.Type, message: string) => new ChannelError({ reason, message, hint: channelHints[reason] })

/** Crockford base32: no I, L, O or U, so nobody reads a 1 for an I or a 0 for an O when repeating a code. */
const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const base32Of = (bytes: Uint8Array, at: number) => [...bytes.subarray(at, at + 4)].map(byte => crockford[byte % crockford.length]).join('')

/**
 * The 8-character match code both people compare when pairing: the first 40 bits of SHA-256 over the session
 * transcript, as Crockford base32 `XXXX-XXXX`. The transcript holds both ephemeral keys and the pinned installation
 * did, and neither side picks it alone, so a relay that terminates two handshakes makes the two screens read two
 * different codes. It is derived here from the transcript hash: never sent, never stored.
 */
export const sasOf = Effect.fn('relay match code')(function* (transcriptHash: string) {
  const digest = yield* Digest.Digest
  const raw = yield* Effect.orDie(digest.digest(Digest.sha256, utf8.encode(`${protocolId} sas${transcriptHash}`)))

  return `${base32Of(raw, 0)}-${base32Of(raw, 4)}`
})

/**
 * M58: the two words a phone asking for a thread and the person deciding compare, the same kind of code the served
 * sign-in page shows (`wordCodeOf`). Derived from this session's transcript like the 8-character match code, under its
 * own label, so a hub that terminates two handshakes makes the two screens read two different pairs of words. Never sent.
 */
export const askCodeOf = Effect.fn('relay ask code')(function* (transcriptHash: string) {
  const digest = yield* Digest.Digest
  const raw = yield* Effect.orDie(digest.digest(Digest.sha256, utf8.encode(`${protocolId} ask${transcriptHash}`)))

  return wordCodeOf(raw)
})

/** The crypto every side of the channel needs, all on WebCrypto, so the same code runs in Node, workerd and a browser. */
export const relayCryptoLayer = Layer.mergeAll(
  KeyAgreement.layerWebCrypto,
  Kdf.layerWebCrypto,
  Aead.layerWebCrypto,
  Digest.layerWebCrypto,
  KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto)),
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

type RelayCrypto = Layer.Success<typeof relayCryptoLayer>

const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder()

const bytesOfBase64Url = (text: string): Uint8Array | undefined => {
  const decoded = Base64Url.decode(text)
  return Result.isSuccess(decoded) ? decoded.success : undefined
}

const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Set on a record when more of the same message follows it, and on every record of a message after its first. */
const moreFollows = 1n << 63n
const continues = 1n << 62n
const counterMask = continues - 1n

/** What a record adds to the bytes it carries: its counter and the AES-GCM tag. */
const recordOverhead = 8 + 16

/** Leaves a record, in base64url and inside the relay's JSON envelope, under the 1 MiB frame the relay takes. */
const defaultRecordBytes = 512 * 1024

const counterBytes = (counter: bigint): Uint8Array => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, counter)
  return bytes
}

const nonceOf = (direction: number, counter: bigint): Uint8Array => {
  const nonce = new Uint8Array(12)
  nonce[3] = direction
  nonce.set(counterBytes(counter), 4)
  return nonce
}

export const PairingMode = Schema.Literals(['pair', 'resume', 'request'])
export type PairingMode = typeof PairingMode.Type

const ClientHello = Schema.Struct({
  v: Schema.Literal(1),
  mode: PairingMode,
  /** Ephemeral X25519 public key, base64url. */
  e: Schema.String,
  n: Schema.String,
  /**
   * Pair mode: which pending pairing the client holds the secret of. Request mode: which door it asks at (mode `request`
   * mixes no pairing secret into the keys, so the owner's `pairing.decide` is the admission).
   */
  pairing: Schema.optional(Schema.String),
})
type ClientHello = typeof ClientHello.Type

const HostHello = Schema.Struct({ e: Schema.String, did: Schema.String, sig: Schema.String })

const decodeJson =
  <S extends Schema.Codec<unknown, unknown>>(schema: S) =>
  (bytes: Uint8Array) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(fromUtf8.decode(bytes)).pipe(
      Effect.mapError(error => channelError('handshake', `undecodable handshake message: ${error.message}`)),
    )

/** What the two sides sign: plain data, and an absent `pairing` simply not there (canonical JSON hashes it so). */
type Transcript = {
  readonly protocol: string
  readonly rendezvous: string
  readonly mode: PairingMode
  readonly clientKey: string
  readonly clientNonce: string
  readonly hostKey: string
  readonly pairing?: string
}

/** A transcript's optional pairing: absent when there is none, so canonical JSON hashes the same bytes on both sides. */
const pairingOf = (pairing: string | undefined): { readonly pairing?: string } => (pairing === undefined ? {} : { pairing })

/** Who the device proves it is: a signature over the transcript hash, so the proof cannot be replayed into another session. */
const devicePayload = (transcriptHash: string) => ({ purpose: `${protocolId} device`, transcript: transcriptHash })

interface DirectionState {
  key: Aead.Key
  raw: Uint8Array
  counter: bigint
}

export interface ChannelOptions {
  /** Records per direction before both sides ratchet the key forward. Default 2^20. */
  readonly rekeyEvery?: number | undefined
  /** The largest record this side writes, which is what its carrier takes (`Carrier.maxRecordBytes`). Default 512 KiB. */
  readonly recordBytes?: number | undefined
}

/**
 * One established session. `send` seals and hands records to `write` in counter order, under a lock, so concurrent
 * writers never put records on the wire out of order. A message larger than one record is written as several, and
 * `receive` joins them. Both readers accept only the next counter.
 */
export interface SecureSession {
  /** base64url SHA-256 of the transcript: what the device signs to prove its key. */
  readonly transcriptHash: string
  readonly send: <E, R>(plaintext: Uint8Array, write: (record: Uint8Array) => Effect.Effect<void, E, R>) => Effect.Effect<void, E, R>
  /** A message that is one record; a part of a longer one is refused, so a peer not proven yet cannot make this side hold bytes. */
  readonly open: (record: Uint8Array) => Effect.Effect<Uint8Array, ChannelError>
  /** The next whole message, read from `next` record by record. One larger than `maxBytes` (default: any size) ends the session. */
  readonly receive: <E, R>(next: Effect.Effect<Uint8Array, E, R>, maxBytes?: number) => Effect.Effect<Uint8Array, E | ChannelError, R>
}

const makeSession = Effect.fn('relay session make')(function* (options: {
  readonly transcriptHash: string
  readonly sendKey: Uint8Array
  readonly receiveKey: Uint8Array
  readonly sendDirection: number
  readonly rekeyEvery: number
  readonly recordBytes: number
}) {
  const aead = yield* Aead.Aead
  const kdf = yield* Kdf.Kdf
  const direction = (raw: Uint8Array) => Effect.map(Aead.key(Aead.aes256Gcm, raw), key => ({ key, raw, counter: 0n }) satisfies DirectionState)
  const sending = yield* Effect.orDie(direction(options.sendKey))
  const receiving = yield* Effect.orDie(direction(options.receiveKey))
  const sendLock = yield* Semaphore.make(1)
  const receiveLock = yield* Semaphore.make(1)
  const rekeyEvery = BigInt(options.rekeyEvery)
  const ratchet = (state: DirectionState) =>
    Effect.gen(function* () {
      if (state.counter === 0n || state.counter % rekeyEvery !== 0n) return
      const raw = yield* kdf.derive(Kdf.hkdfSha256, state.raw, { salt: new Uint8Array(32), info: utf8.encode(`${protocolId} rekey`), length: 32 })
      state.raw = raw
      state.key = yield* Aead.key(Aead.aes256Gcm, raw)
    }).pipe(Effect.orDie)

  const partBytes = Math.max(1, options.recordBytes - recordOverhead)

  const openRecord = (record: Uint8Array) =>
    receiveLock.withPermit(
      Effect.gen(function* () {
        if (record.length < recordOverhead) return yield* channelError('tampered', 'a record is shorter than its counter and tag')
        const header = new DataView(record.buffer, record.byteOffset, 8).getBigUint64(0)
        const counter = header & counterMask
        if (counter !== receiving.counter)
          return yield* channelError('replayed', `record ${counter} arrived where ${receiving.counter} was expected; the session ends`)
        yield* ratchet(receiving)
        const plaintext = yield* aead
          .decrypt(receiving.key, record.subarray(8), { nonce: nonceOf(1 - options.sendDirection, counter), aad: record.subarray(0, 8) })
          .pipe(Effect.mapError(() => channelError('tampered', 'a record failed authentication; the session ends')))

        receiving.counter += 1n
        return { plaintext, more: (header & moreFollows) !== 0n, continued: (header & continues) !== 0n }
      }),
    )

  /** The parts of the message being read. They outlive one `receive`, so a reader interrupted between two parts goes on. */
  let parts: Array<Uint8Array> = []
  let held = 0

  const session: SecureSession = {
    transcriptHash: options.transcriptHash,
    send: (plaintext, write) =>
      sendLock.withPermit(
        Effect.gen(function* () {
          let sent = 0
          do {
            const end = Math.min(sent + partBytes, plaintext.length)
            yield* ratchet(sending)
            const header = counterBytes(sending.counter | (end < plaintext.length ? moreFollows : 0n) | (sent > 0 ? continues : 0n))
            const nonce = nonceOf(options.sendDirection, sending.counter)
            const sealed = yield* Effect.orDie(aead.encrypt(sending.key, plaintext.subarray(sent, end), { nonce, aad: header }))
            sending.counter += 1n
            yield* write(concat(header, sealed))
            sent = end
          } while (sent < plaintext.length)
        }),
      ),
    open: record =>
      Effect.flatMap(openRecord(record), opened =>
        opened.more || opened.continued
          ? channelError('tampered', 'a part of a longer message arrived where a whole one was expected')
          : Effect.succeed(opened.plaintext),
      ),
    receive: (next, maxBytes = Number.POSITIVE_INFINITY) =>
      Effect.gen(function* () {
        for (;;) {
          const opened = yield* Effect.flatMap(next, openRecord)
          // A writer interrupted between two parts leaves a message without its end; the next one starts afresh.
          if (!opened.continued) {
            parts = []
            held = 0
          } else if (parts.length === 0) return yield* channelError('tampered', 'a message arrived without its beginning')
          held += opened.plaintext.length
          if (held > maxBytes) return yield* channelError('too-large', `a message is larger than the ${maxBytes} bytes this side takes; the session ends`)
          if (!opened.more && parts.length === 0) return opened.plaintext
          parts.push(opened.plaintext)
          if (opened.more) continue
          const whole = concat(...parts)
          parts = []
          return whole
        }
      }),
  }
  return session
})

const deriveSession = Effect.fn('relay session derive')(function* (options: {
  readonly transcript: Transcript
  readonly shared: Uint8Array
  readonly psk: Uint8Array
  readonly side: 'client' | 'host'
  readonly rekeyEvery: number
  readonly recordBytes: number
}) {
  const digest = yield* Digest.Digest
  const kdf = yield* Kdf.Kdf
  const salt = yield* Effect.orDie(digest.digest(Digest.sha256, utf8.encode(canonicalJson(options.transcript))))
  const ikm = concat(options.shared, options.psk)
  const derive = (label: string) => Effect.orDie(kdf.derive(Kdf.hkdfSha256, ikm, { salt, info: utf8.encode(`${protocolId} ${label}`), length: 32 }))
  const clientToHost = yield* derive('c2s')
  const hostToClient = yield* derive('s2c')
  return yield* makeSession({
    transcriptHash: Base64Url.encode(salt),
    sendKey: options.side === 'client' ? clientToHost : hostToClient,
    receiveKey: options.side === 'client' ? hostToClient : clientToHost,
    sendDirection: options.side === 'client' ? 0 : 1,
    rekeyEvery: options.rekeyEvery,
    recordBytes: options.recordBytes,
  })
})

const defaultRekeyEvery = 2 ** 20

const ephemeral = Effect.gen(function* () {
  const agreement = yield* KeyAgreement.KeyAgreement
  const pair = yield* Effect.orDie(agreement.generateKeyPair(KeyAgreement.x25519))
  const publicBytes = yield* Effect.orDie(KeyAgreement.toBytes(pair.publicKey))

  return { pair, publicKey: Base64Url.encode(publicBytes) }
})

const sharedSecret = Effect.fn('shared secret')(function* (privateKey: KeyAgreement.PrivateKey<KeyAgreement.X25519>, peer: string) {
  const agreement = yield* KeyAgreement.KeyAgreement
  const raw = bytesOfBase64Url(peer)
  if (raw === undefined) return yield* channelError('handshake', 'the peer key is not base64url')
  const publicKey = yield* KeyAgreement.publicKey(KeyAgreement.x25519, raw).pipe(
    Effect.mapError(() => channelError('handshake', 'the peer key is not an X25519 key')),
  )
  return yield* agreement
    .deriveSharedSecret(privateKey, publicKey)
    .pipe(Effect.mapError(() => channelError('handshake', 'the peer key gives no shared secret')))
})

interface ClientStart {
  /** The first message, to send as is. */
  readonly hello: Uint8Array
  /** Verifies the installation's answer against the pinned did and derives the session. */
  readonly finish: (hostHello: Uint8Array) => Effect.Effect<SecureSession, ChannelError, RelayCrypto>
}

/** The device's side. `installationDid` comes from the pairing link and is pinned: any other signer is refused. */
export const startClient = Effect.fn('relay client handshake')(function* (
  options: {
    readonly rendezvous: string
    readonly installationDid: string
    readonly mode: PairingMode
    /** Pair mode: the pending pairing id and its one-time secret from the link. */
    readonly pairing?: { readonly id: string; readonly secret: Uint8Array } | undefined
  } & ChannelOptions,
) {
  const random = yield* SecureRandom.SecureRandom
  const own = yield* ephemeral
  const nonce = Base64Url.encode(yield* random.randomBytes(16))

  const hello: ClientHello = {
    v: 1,
    mode: options.mode,
    e: own.publicKey,
    n: nonce,
    pairing: options.pairing?.id,
  }
  const start: ClientStart = {
    hello: encodeMessage(ClientHello, hello),
    finish: bytes =>
      Effect.gen(function* () {
        const reply = yield* decodeJson(HostHello)(bytes)
        if (reply.did !== options.installationDid)
          return yield* channelError(
            'handshake',
            `the installation answered as ${reply.did}, not the paired ${options.installationDid}; pair again from a fresh link`,
          )
        const transcript: Transcript = {
          protocol: protocolId,
          rendezvous: options.rendezvous,
          mode: options.mode,
          clientKey: own.publicKey,
          clientNonce: nonce,
          hostKey: reply.e,
          ...pairingOf(options.pairing?.id),
        }
        const identities = yield* KeyIdentities
        const valid = yield* identities.verify({ did: options.installationDid, payload: transcript, signature: reply.sig })
        if (!valid)
          return yield* channelError('handshake', 'the installation signature does not match the transcript; someone between you and it changed the keys')
        const shared = yield* sharedSecret(own.pair.privateKey, reply.e)
        return yield* deriveSession({
          transcript,
          shared,
          psk: options.pairing?.secret ?? new Uint8Array(0),
          side: 'client',
          rekeyEvery: options.rekeyEvery ?? defaultRekeyEvery,
          recordBytes: options.recordBytes ?? defaultRecordBytes,
        })
      }),
  }
  return start
})

interface HostAccepted {
  readonly mode: PairingMode
  readonly pairing: string | undefined
  readonly reply: Uint8Array
  readonly session: SecureSession
}

/** The installation's side: answers one client hello, signing the transcript with the installation key. */
export const acceptClient = Effect.fn('relay host handshake')(function* (
  options: {
    readonly hello: Uint8Array
    readonly rendezvous: string
    readonly identity: KeyIdentity
    /** The one-time secret of a pending pairing, or `undefined` when it does not exist or expired. */
    readonly pairingSecret: (pairing: string) => Effect.Effect<Uint8Array | undefined>
  } & ChannelOptions,
) {
  const hello = yield* decodeJson(ClientHello)(options.hello)
  let psk: Uint8Array = new Uint8Array(0)
  if (hello.mode === 'pair') {
    if (hello.pairing === undefined) return yield* channelError('refused', 'pair mode needs a pairing id')
    const secret = yield* options.pairingSecret(hello.pairing)
    if (secret === undefined) return yield* channelError('refused', 'this pairing link expired or was already used; run notre pair again')
    psk = secret
  }
  const own = yield* ephemeral
  const transcript: Transcript = {
    protocol: protocolId,
    rendezvous: options.rendezvous,
    mode: hello.mode,
    clientKey: hello.e,
    clientNonce: hello.n,
    hostKey: own.publicKey,
    ...pairingOf(hello.pairing),
  }
  const shared = yield* sharedSecret(own.pair.privateKey, hello.e)
  const session = yield* deriveSession({
    transcript,
    shared,
    psk,
    side: 'host',
    rekeyEvery: options.rekeyEvery ?? defaultRekeyEvery,
    recordBytes: options.recordBytes ?? defaultRecordBytes,
  })
  const signature = yield* options.identity.sign(transcript)

  const accepted: HostAccepted = {
    mode: hello.mode,
    pairing: hello.pairing,
    reply: encodeMessage(HostHello, { e: own.publicKey, did: options.identity.did, sig: signature }),
    session,
  }
  return accepted
})

/** The first record a client sends: who the device is, proven by a signature over this session's transcript. */
export const ClientAuth = Schema.Union([
  Schema.TaggedStruct('Pair', { device: Schema.String, name: Schema.String.check(Schema.isMaxLength(80)), sig: Schema.String }),
  /** Request mode: the device asks at a door, shows the code its handshake fixed, and waits for the owner's decision. */
  Schema.TaggedStruct('Request', { device: Schema.String, name: Schema.String.check(Schema.isMaxLength(80)), sig: Schema.String }),
  /**
   * M58, request mode with no door: a phone with no invitation asks to view or comment on one thread. The thread rides
   * here, inside the encrypted channel, so the hub never learns it; the person who shares the thread decides.
   */
  Schema.TaggedStruct('Ask', {
    device: Schema.String,
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    sig: Schema.String,
    thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    role: Schema.Literals(['viewer', 'commenter']),
  }),
  /** `channel: 'http'` asks for the peer app (an installation peer) instead of transport frames; `'portal'` asks for one
   * portal's raw records, served by the portals plugin's multiplexer. */
  Schema.TaggedStruct('Resume', {
    device: Schema.String,
    sig: Schema.String,
    channel: Schema.optional(Schema.Literals(['http', 'portal'])),
    /** The portal the device opens (`ptl_…`); only a `portal` channel carries it. */
    portal: Schema.optional(Schema.String),
  }),
])
export type ClientAuth = typeof ClientAuth.Type

/** The installation's answer to `ClientAuth`; after `Paired` or `Resumed`, records carry transport frames. */
export const HostAuth = Schema.Union([
  /** `sas` is the 8-character match code both screens show; the owner confirms it before the device reaches anything. */
  Schema.TaggedStruct('Paired', { deviceId: Schema.String, token: Schema.String, installation: Schema.String, sas: Schema.String }),
  Schema.TaggedStruct('Resumed', { deviceId: Schema.String }),
  Schema.TaggedStruct('Refused', { reason: Schema.String }),
])
export type HostAuth = typeof HostAuth.Type

const encodeMessage = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S['Type']): Uint8Array =>
  utf8.encode(Schema.encodeSync(Schema.fromJsonString(schema))(value))

const decodeMessage =
  <S extends Schema.Codec<unknown, unknown>>(schema: S) =>
  (bytes: Uint8Array) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(fromUtf8.decode(bytes)).pipe(
      Effect.mapError(error => channelError('handshake', `undecodable channel message: ${error.message}`)),
    )

const textBytes = (text: string) => utf8.encode(text)
const bytesText = (bytes: Uint8Array) => fromUtf8.decode(bytes)

/** Byte and text conversions both ends of the channel use for relay frames. */
export const Bytes = { fromBase64Url: bytesOfBase64Url, fromText: textBytes, toText: bytesText }

/** Channel messages as JSON bytes, and what a device signs to prove its key on one session. */
export const ChannelMessages = { encode: encodeMessage, decode: decodeMessage, devicePayload }
