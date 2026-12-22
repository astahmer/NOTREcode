import { Effect, Option, Result, Schema } from 'effect'
import { Base64Url } from 'effect/encoding'

/**
 * The browser half of passkey recovery: a paired phone saves a passkey (`navigator.credentials.create`) and, once its
 * session ended, answers a recovery challenge with it (`navigator.credentials.get`). Every server answer is decoded here.
 */
class PasskeyFailed extends Schema.TaggedError<PasskeyFailed>()('PasskeyFailed', { message: Schema.String, hint: Schema.String }) {}

const Refusal = Schema.Struct({ error: Schema.String, hint: Schema.optionalKey(Schema.String) })

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : 'the server did not answer')

const pairAgainHint = 'Pair this phone again from a signed-in browser.'

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => {
  const decoded = Base64Url.decode(text)
  return new Uint8Array(Result.isSuccess(decoded) ? decoded.success : new Uint8Array())
}

const textOf = (buffer: ArrayBuffer | null): string => (buffer === null ? '' : Base64Url.encode(new Uint8Array(buffer)))

/** A same-origin JSON `POST` to a passkey route; the server's refusal keeps its own words. */
const postPasskey = Effect.fn('passkey step post')(function* <A>(options: {
  readonly path: string
  readonly body?: unknown
  readonly token?: string
  readonly answer: Schema.Codec<A, unknown>
}) {
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(options.path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
        },
        body: JSON.stringify(options.body ?? {}),
      }),
    catch: error => new PasskeyFailed({ message: `could not reach this server: ${reasonOf(error)}`, hint: 'Check that `notre serve` still runs.' }),
  })
  const text = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: error => new PasskeyFailed({ message: `the passkey answer could not be read: ${reasonOf(error)}`, hint: pairAgainHint }),
  })
  if (!response.ok) {
    const refusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))(text)
    return yield* new PasskeyFailed(
      Option.match(refusal, {
        onNone: () => ({ message: `the passkey was refused (HTTP ${response.status})`, hint: pairAgainHint }),
        onSome: value => ({ message: value.error, hint: value.hint ?? pairAgainHint }),
      }),
    )
  }
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(options.answer))(text)
  if (Option.isNone(decoded)) return yield* new PasskeyFailed({ message: 'the server answered a passkey step this page cannot read', hint: pairAgainHint })

  return decoded.value
})

/** The browser's passkey prompt: a person who dismisses it gets a plain refusal, never a stack. */
const prompted = <A>(ask: () => Promise<A | null>) =>
  Effect.tryPromise({
    try: ask,
    catch: error =>
      new PasskeyFailed({ message: `the passkey prompt ended: ${reasonOf(error)}`, hint: 'Try again, and confirm with Face ID, Touch ID or the screen lock.' }),
  }).pipe(
    Effect.flatMap(answer =>
      answer === null ? Effect.fail(new PasskeyFailed({ message: 'no passkey was chosen', hint: pairAgainHint })) : Effect.succeed(answer),
    ),
  )

const SaveChallenge = Schema.Struct({
  challenge: Schema.String,
  rpId: Schema.String,
  userId: Schema.String,
  userName: Schema.String,
  excludeCredentials: Schema.Array(Schema.String),
})
const RecoverChallenge = Schema.Struct({ challenge: Schema.String, rpId: Schema.String })
const Saved = Schema.Struct({ credentialId: Schema.String })

/** The session a recovery signs in: the same shape a redeemed link answers. */
const Recovered = Schema.Struct({
  token: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  participant: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  expiresAt: Schema.Int,
})

/**
 * Saves a passkey for this paired phone. The key may sync to the person's other devices (iCloud Keychain, Google
 * Password Manager): whoever unlocks that passkey account can then sign this server back in.
 */
export const savePasskey = Effect.fn('save passkey')(function* (token: string) {
  const asked = yield* postPasskey({ path: '/web/passkey/challenge', token, answer: SaveChallenge })
  const created = yield* prompted(() =>
    navigator.credentials.create({
      publicKey: {
        challenge: bytesOf(asked.challenge),
        rp: { id: asked.rpId, name: 'NOTREcode' },
        user: { id: bytesOf(asked.userId), name: asked.userName, displayName: asked.userName },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: asked.excludeCredentials.map(id => ({ type: 'public-key' as const, id: bytesOf(id) })),
        attestation: 'none',
        timeout: 300_000,
      },
    }),
  )
  if (!(created instanceof PublicKeyCredential) || !(created.response instanceof AuthenticatorAttestationResponse))
    return yield* new PasskeyFailed({ message: 'the browser answered no passkey', hint: pairAgainHint })
  const credential = {
    id: created.id,
    type: 'public-key',
    response: { clientDataJSON: textOf(created.response.clientDataJSON), attestationObject: textOf(created.response.attestationObject) },
  }

  return yield* postPasskey({ path: '/web/passkey/save', token, body: { credential }, answer: Saved })
})

/** Signs this phone back in with the passkey it saved; the caller keeps the session like a redeemed link. */
export const recoverWithPasskey = Effect.fn('recover with passkey')(function* () {
  const asked = yield* postPasskey({ path: '/web/passkey/recover/challenge', answer: RecoverChallenge })
  const answered = yield* prompted(() =>
    navigator.credentials.get({ publicKey: { challenge: bytesOf(asked.challenge), rpId: asked.rpId, userVerification: 'required', timeout: 300_000 } }),
  )
  if (!(answered instanceof PublicKeyCredential) || !(answered.response instanceof AuthenticatorAssertionResponse))
    return yield* new PasskeyFailed({ message: 'the browser answered no passkey', hint: pairAgainHint })
  const credential = {
    id: answered.id,
    type: 'public-key',
    response: {
      clientDataJSON: textOf(answered.response.clientDataJSON),
      authenticatorData: textOf(answered.response.authenticatorData),
      signature: textOf(answered.response.signature),
      userHandle: textOf(answered.response.userHandle),
    },
  }
  return yield* postPasskey({ path: '/web/passkey/recover', body: { credential }, answer: Recovered })
})

/** Whether this browser offers passkeys at all: the button stays hidden where it cannot work. */
export const passkeysOffered = (): boolean => typeof globalThis.PublicKeyCredential === 'function' && globalThis.isSecureContext
