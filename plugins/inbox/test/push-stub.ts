import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { Cause, Effect, Exit, Layer, Option, Queue, Schema } from 'effect'
import { Aead, CryptoError, KeyAgreement, Kdf, Signature } from 'effect/crypto'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { WebPush, webPushCryptoLayer } from '../src/web-push/crypto.ts'
import { PushPayload } from '../src/web-push/plugin.ts'

const PayloadJson = Schema.fromJsonString(PushPayload)

/**
 * A real Web Push service on port 0 (`NodeHttpServer.layerTest`), so the plugin's HTTP client, VAPID authorization and
 * RFC 8291 encryption are exercised end to end, with no mock: the stub verifies the JWT with the installation's key,
 * decrypts the body with the subscription's own private key and answers 201 like FCM or Mozilla's service do.
 * `/gone/<id>` answers 410, which is what a revoked subscription looks like.
 */

const utf8 = new TextEncoder()
const text = new TextDecoder()

const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** The UA key pair a test's subscription was made from, so the stub can decrypt what the plugin encrypted. */
interface StubSubscription {
  readonly path: string
  readonly privateKey: KeyAgreement.PrivateKey<KeyAgreement.Ecdh<'P-256'>>
  readonly uaPublic: Uint8Array
  readonly auth: Uint8Array
}

/** One request the stub answered: the test asserts on the decoded payload and headers, not on the bytes. */
interface ReceivedPush {
  readonly path: string
  readonly method: string
  readonly status: number
  readonly contentEncoding: string | undefined
  readonly contentType: string | undefined
  readonly ttl: string | undefined
  readonly urgency: string | undefined
  /** VAPID `aud`: the push service origin the JWT was signed for. */
  readonly audience: string | undefined
  readonly subject: string | undefined
  /** The decrypted JSON payload, when the stub got that far. */
  readonly payload: PushPayload | undefined
  /** The decrypted plaintext as sent, so a test proves what the push service could read and nothing more. */
  readonly raw: string | undefined
  /** Why the stub refused the request, when it did: a test failure reads this instead of guessing. */
  readonly problem: string | undefined
}

interface PushStub {
  readonly origin: string
  readonly received: Array<ReceivedPush>
  /** Blocks until the next request arrives: the ordering signal a test awaits instead of sleeping. */
  readonly next: Effect.Effect<ReceivedPush>
  /** Registers the subscription keys for one path; a push to an unregistered path answers 404. */
  readonly trust: (subscription: StubSubscription) => void
}

interface Checked {
  readonly audience: string
  readonly subject: string
}

/** What the stub refused, with the reason a failing test reads. */
interface Refused {
  readonly _tag: 'Refused'
  readonly reason: string
}

const isRefused = (checked: Checked | Refused): checked is Refused => '_tag' in checked

const refused = (reason: string): Refused => ({ _tag: 'Refused', reason })

const JwtHeader = Schema.Struct({ typ: Schema.Literal('JWT'), alg: Schema.Literal('ES256') })
const JwtClaims = Schema.Struct({ aud: Schema.String, exp: Schema.Number, sub: Schema.String })
const HeaderJson = Schema.fromJsonString(JwtHeader)
const ClaimsJson = Schema.fromJsonString(JwtClaims)

/** The JWT's header and claims, decoded by the schemas that name every field the stub reads. */
const decodeBase64UrlJson = <A>(encoded: string, schema: Schema.Codec<A, unknown>): A | undefined => {
  const bytes = WebPush.decodeBase64Url(encoded)
  if (bytes === undefined) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(schema)(text.decode(bytes)))
}

/** VAPID (RFC 8292): an ES256 JWT over the signing input, signed by the key the header names. */
const verifyVapid = (
  authorization: string | undefined,
  origin: string,
  expectedPublicKey: string,
): Effect.Effect<Checked | Refused, never, Signature.Signature> =>
  Effect.gen(function* () {
    if (authorization === undefined) return refused('no Authorization header')
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(authorization)
    if (match === null) return refused('the Authorization header is not `vapid t=<jwt>, k=<key>`')
    const [, header = '', claims = '', encodedSignature = '', key = ''] = match
    if (key !== expectedPublicKey) return refused('the VAPID key is not this installation’s application server key')

    if (decodeBase64UrlJson(header, HeaderJson) === undefined) return refused('the JWT header is not { typ: "JWT", alg: "ES256" }')
    const claim = decodeBase64UrlJson(claims, ClaimsJson)
    if (claim === undefined) return refused('the JWT claims are not { aud, exp, sub }')
    if (claim.aud !== origin) return refused(`the JWT aud is ${claim.aud}, not the stub origin`)
    if (!/^(mailto:|https:\/\/)/.test(claim.sub)) return refused('the JWT sub is not a mailto: or https: URL')

    const point = WebPush.decodeBase64Url(key)
    if (point === undefined || point.length !== 65 || point[0] !== 0x04) return refused('the VAPID key is not an uncompressed P-256 point')
    const signatureBytes = WebPush.decodeBase64Url(encodedSignature)
    if (signatureBytes === undefined) return refused('the JWT signature is not base64url')
    const signatures = yield* Signature.Signature
    const publicKey = yield* Signature.publicKey(Signature.ecdsaP256, point).pipe(Effect.exit)
    if (Exit.isFailure(publicKey)) return refused('the VAPID key is not a point on P-256')
    // ES256 is P1363 (64-byte r‖s); a DER signature fails here, which is half the point of the check.
    const verified = yield* signatures.verify(publicKey.value, signatureBytes, utf8.encode(`${header}.${claims}`)).pipe(Effect.exit)

    if (Exit.isFailure(verified) || !verified.value) return refused('the JWT signature does not verify')
    return { audience: origin, subject: claim.sub }
  })

/** RFC 8291 §3.4, the receiver's half: ECDH, HKDF over the auth secret and both points, then AES-128-GCM. */
const decryptBody = (
  body: Uint8Array,
  subscription: StubSubscription,
): Effect.Effect<{ readonly payload: PushPayload; readonly raw: string }, CryptoError.CryptoError | string, KeyAgreement.KeyAgreement | Kdf.Kdf | Aead.Aead> =>
  Effect.gen(function* () {
    if (body.length < 16 + 4 + 1 + 65 + 16) return yield* Effect.fail('the body is shorter than one aes128gcm record')
    const salt = body.slice(0, 16)
    const recordSize = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16)
    const idLength = body[20] ?? 0
    if (recordSize !== 4096) return yield* Effect.fail(`the record size is ${recordSize}, not 4096`)
    if (idLength !== 65) return yield* Effect.fail(`the key id is ${idLength} bytes, not an uncompressed P-256 point`)
    const senderPoint = body.slice(21, 21 + idLength)
    if (senderPoint[0] !== 0x04) return yield* Effect.fail('the sender key is not uncompressed')
    const sealed = body.slice(21 + idLength)

    const agreement = yield* KeyAgreement.KeyAgreement
    const kdf = yield* Kdf.Kdf
    const aead = yield* Aead.Aead
    const sender = yield* KeyAgreement.publicKey(KeyAgreement.ecdhP256, senderPoint)
    const shared = yield* agreement.deriveSharedSecret(subscription.privateKey, sender)
    const ikm = yield* kdf.derive(Kdf.hkdfSha256, shared, {
      salt: subscription.auth,
      info: concat(utf8.encode('WebPush: info\x00'), subscription.uaPublic, senderPoint),
      length: 32,
    })
    const cek = yield* Aead.key(
      Aead.aes128Gcm,
      yield* kdf.derive(Kdf.hkdfSha256, ikm, { salt, info: utf8.encode('Content-Encoding: aes128gcm\x00'), length: 16 }),
    )
    const nonce = yield* kdf.derive(Kdf.hkdfSha256, ikm, { salt, info: utf8.encode('Content-Encoding: nonce\x00'), length: 12 })
    const plaintext = yield* aead.decrypt(cek, sealed, { nonce })
    // One record: the last byte is the padding delimiter 0x02 (RFC 8188 §2).
    if (plaintext[plaintext.length - 1] !== 0x02) return yield* Effect.fail('the record has no 0x02 padding delimiter')
    const raw = text.decode(plaintext.slice(0, -1))
    const payload = yield* Schema.decodeUnknownEffect(PayloadJson)(raw).pipe(Effect.mapError(() => 'the decrypted record is not a push payload'))

    return { payload, raw }
  })

/**
 * Starts the stub. `vapidPublicKey` is the installation's application server key (base64url): a request signed for any
 * other key is refused, so a test proves the plugin used the configured secret.
 */
export const makePushStub = (options: { readonly vapidPublicKey: string }) =>
  Effect.gen(function* () {
    const subscriptions = new Map<string, StubSubscription>()
    const received: Array<ReceivedPush> = []
    const arrivals = yield* Queue.unbounded<ReceivedPush>()
    const context = yield* Layer.build(Layer.mergeAll(NodeHttpServer.layerTest, webPushCryptoLayer))
    // The server's own origin is the JWT audience; it is known once the port is bound, after `serveEffect`.
    const bound = { origin: '' }

    const handle = (request: HttpServerRequest.HttpServerRequest, body: Uint8Array) =>
      Effect.gen(function* () {
        const url = new URL(request.url, 'http://stub')
        const subscription = subscriptions.get(url.pathname)
        const capture = (
          status: number,
          decrypted: { readonly payload: PushPayload; readonly raw: string } | undefined,
          checked: Checked | undefined,
          reason: string | undefined,
        ) => {
          const entry: ReceivedPush = {
            path: url.pathname,
            method: request.method,
            status,
            contentEncoding: request.headers['content-encoding'],
            contentType: request.headers['content-type'],
            ttl: request.headers['ttl'],
            urgency: request.headers['urgency'],
            audience: checked?.audience,
            subject: checked?.subject,
            payload: decrypted?.payload,
            raw: decrypted?.raw,
            problem: reason,
          }
          received.push(entry)
          return Queue.offer(arrivals, entry)
        }
        const answer = (status: number, reason: string) =>
          Effect.map(capture(status, undefined, undefined, reason), () => HttpServerResponse.text(reason, { status }))

        if (url.pathname.startsWith('/gone/')) {
          yield* capture(410, undefined, undefined, undefined)
          return HttpServerResponse.empty({ status: 410 })
        }
        if (subscription === undefined) return yield* answer(404, 'unknown subscription')
        if (request.method !== 'POST') return yield* answer(405, `method ${request.method}`)
        if (request.headers['content-encoding'] !== 'aes128gcm')
          return yield* answer(400, `content-encoding is ${String(request.headers['content-encoding'])}, not aes128gcm`)

        const checked = yield* verifyVapid(request.headers['authorization'], bound.origin, options.vapidPublicKey).pipe(Effect.provideContext(context))
        if (isRefused(checked)) return yield* answer(400, checked.reason)

        const decrypted = yield* decryptBody(body, subscription).pipe(Effect.provideContext(context), Effect.exit)
        if (Exit.isFailure(decrypted)) return yield* answer(400, Cause.pretty(decrypted.cause))
        yield* capture(201, decrypted.value, checked, undefined)

        return HttpServerResponse.empty({ status: 201 })
      })

    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const body = new Uint8Array(yield* request.arrayBuffer)
        const outcome = yield* handle(request, body).pipe(Effect.exit)
        if (Exit.isFailure(outcome)) {
          yield* Effect.logError(`push stub defect: ${Cause.pretty(outcome.cause)}`)
          return HttpServerResponse.empty({ status: 500 })
        }

        return outcome.value
      }),
    ).pipe(Effect.provideContext(context))
    bound.origin = yield* HttpServer.addressFormattedWith(address => Effect.succeed(address)).pipe(Effect.provideContext(context))

    return {
      origin: bound.origin,
      received,
      next: Queue.take(arrivals),
      trust: (subscription: StubSubscription) => {
        subscriptions.set(subscription.path, subscription)
      },
    } satisfies PushStub
  })

/** The `push.subscribe` input for one stub path: the endpoint plus the base64url keys a browser would send. */
export const subscriptionInput = (input: {
  readonly stubOrigin: string
  readonly path: string
  readonly uaPublic: Uint8Array
  readonly auth: Uint8Array
  readonly label?: string
}) => {
  const keys = { p256dh: WebPush.encodeBase64Url(input.uaPublic), auth: WebPush.encodeBase64Url(input.auth) }
  const endpoint = `${input.stubOrigin}${input.path}`
  return input.label === undefined ? { endpoint, keys } : { endpoint, keys, label: input.label }
}
