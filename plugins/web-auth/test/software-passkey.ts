import { Effect } from 'effect'
import { Base64Url } from 'effect/encoding'

const encoder = new TextEncoder()
const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  parts.reduce((offset, part) => (joined.set(part, offset), offset + part.length), 0)
  return joined
}
const sha256 = (bytes: Uint8Array) => Effect.promise(async () => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))))

/** Just enough CBOR for an attestation object and a COSE key: unsigned and negative ints, text, bytes and maps. */
type Cbor = number | string | Uint8Array | ReadonlyMap<Cbor, Cbor>
const head = (major: number, length: number): Uint8Array =>
  length < 24
    ? Uint8Array.of((major << 5) | length)
    : length < 256
      ? Uint8Array.of((major << 5) | 24, length)
      : Uint8Array.of((major << 5) | 25, length >> 8, length & 255)
const cbor = (value: Cbor): Uint8Array => {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (typeof value === 'string') return concat(head(3, encoder.encode(value).length), encoder.encode(value))
  if (value instanceof Uint8Array) return concat(head(2, value.length), value)
  return concat(head(5, value.size), ...[...value].flatMap(([key, entry]) => [cbor(key), cbor(entry)]))
}

/** WebCrypto signs ECDSA as r‖s; WebAuthn carries it DER-encoded. */
const derInteger = (raw: Uint8Array): Uint8Array => {
  const first = raw.findIndex(byte => byte !== 0)
  const trimmed = raw.slice(first === -1 ? raw.length - 1 : first)
  const positive = (trimmed[0] ?? 0) & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed
  return concat(Uint8Array.of(2, positive.length), positive)
}
const der = (raw: Uint8Array): Uint8Array => {
  const body = concat(derInteger(raw.slice(0, 32)), derInteger(raw.slice(32)))
  return concat(Uint8Array.of(0x30, body.length), body)
}

const userPresent = 0x01
const userVerified = 0x04
const backupEligible = 0x08
const backedUp = 0x10
const attested = 0x40

/** What the phone is asked, and what a test bends: another origin, another RP ID, no user verification, a counter. */
export interface Ceremony {
  readonly challenge: string
  readonly origin?: string
  readonly rpId?: string
  readonly verified?: boolean
  readonly counter?: number
  readonly userHandle?: string
}

/**
 * A real P-256 authenticator in software: the same bytes a phone sends, signed with its own key pair, for the RP ID and
 * origin it was made on unless a ceremony bends them.
 */
export const makeSoftwarePasskey = (options: { readonly rpId: string; readonly origin: string; readonly synced?: boolean }) =>
  Effect.gen(function* () {
    const keys = yield* Effect.promise(() => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']))
    const jwk = yield* Effect.promise(() => crypto.subtle.exportKey('jwk', keys.publicKey))
    const coordinate = (value: string | undefined) =>
      Base64Url.decode(value ?? '').pipe(result => (result._tag === 'Success' ? result.success : new Uint8Array()))
    const credentialId = crypto.getRandomValues(new Uint8Array(16))
    const coseKey = cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, coordinate(jwk.x)],
        [-3, coordinate(jwk.y)],
      ]),
    )
    let savedHandle = ''
    const authenticatorData = (ceremony: Ceremony, extra: number, tail: Uint8Array) =>
      Effect.gen(function* () {
        const flags = userPresent | (ceremony.verified === false ? 0 : userVerified) | (options.synced === true ? backupEligible | backedUp : 0) | extra
        const counter = new Uint8Array(4)
        new DataView(counter.buffer).setUint32(0, ceremony.counter ?? 0)
        return concat(yield* sha256(encoder.encode(ceremony.rpId ?? options.rpId)), Uint8Array.of(flags), counter, tail)
      })
    const clientData = (type: string, ceremony: Ceremony) =>
      encoder.encode(JSON.stringify({ type, challenge: ceremony.challenge, origin: ceremony.origin ?? options.origin, crossOrigin: false }))

    const create = (ceremony: Ceremony & { readonly userId: string }) =>
      Effect.gen(function* () {
        savedHandle = ceremony.userId
        const credential = concat(new Uint8Array(16), Uint8Array.of(0, credentialId.length), credentialId, coseKey)
        const data = yield* authenticatorData(ceremony, attested, credential)
        const attestation = cbor(
          new Map<Cbor, Cbor>([
            ['fmt', 'none'],
            ['attStmt', new Map()],
            ['authData', data],
          ]),
        )

        return {
          id: Base64Url.encode(credentialId),
          type: 'public-key' as const,
          response: { clientDataJSON: Base64Url.encode(clientData('webauthn.create', ceremony)), attestationObject: Base64Url.encode(attestation) },
        }
      })

    const get = (ceremony: Ceremony) =>
      Effect.gen(function* () {
        const client = clientData('webauthn.get', ceremony)
        const data = yield* authenticatorData(ceremony, 0, new Uint8Array())
        const signed = concat(data, yield* sha256(client))
        const signature = yield* Effect.promise(() => crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new Uint8Array(signed)))

        return {
          id: Base64Url.encode(credentialId),
          type: 'public-key' as const,
          response: {
            clientDataJSON: Base64Url.encode(client),
            authenticatorData: Base64Url.encode(data),
            signature: Base64Url.encode(der(new Uint8Array(signature))),
            userHandle: ceremony.userHandle ?? savedHandle,
          },
        }
      })

    return { create, get, handle: () => savedHandle }
  })

export type SoftwarePasskey = Effect.Success<ReturnType<typeof makeSoftwarePasskey>>
