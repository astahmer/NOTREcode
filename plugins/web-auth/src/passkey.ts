import { Effect, Option, Result, Schema } from 'effect'
import { Base64Url } from 'effect/encoding'
import { type PasskeyAssertion, type PasskeyAttestation, WebFailure, type WebParticipant, WebRateLimited } from './contracts.ts'
import { locksAt } from './phone-pin-store.ts'
import { liveSession } from './resolver.ts'
import type { WebStore } from './store.ts'

/**
 * A paired phone's way back in once its session ended: while still signed in it saves a passkey, and later that passkey
 * mints it a fresh paired-device session. `@simplewebauthn/server` checks the signatures; everything around them is
 * here: which session may save one, which challenge it answers, which host it signs in on, and what a revoke ends.
 */

const challengeMillis = 5 * 60_000
const dayMillis = 24 * 60 * 60_000
const tokenPrefix = 'mws_'
/** Unanswered recovery challenges one address may hold, and failed recoveries it gets a minute. */
const challengesPerAddress = 5
const failuresPerMinute = 10

type RecoveryReason = 'origin' | 'challenge' | 'unknown-or-revoked' | 'host-name' | 'another-person' | 'signature' | 'counter'

type RecoveryOutcome =
  | {
      readonly _tag: 'SignedIn'
      readonly person: string
      readonly device: string
      readonly signedIn: { readonly token: string; readonly sessionId: string; readonly participant: WebParticipant; readonly expiresAt: number }
    }
  | { readonly _tag: 'Refused'; readonly reason: RecoveryReason; readonly person: string | null; readonly device: string | null }

/**
 * One record per recovery, with typed fields and nothing a replay could use: never the challenge, the signature or a token.
 */
const recordRecovery = (input: { readonly host: string; readonly outcome: RecoveryOutcome }) => {
  const fields = {
    person: input.outcome.person,
    device: input.outcome.device,
    host: input.host,
    result: input.outcome._tag === 'SignedIn' ? 'signed-in' : 'refused',
    reason: input.outcome._tag === 'Refused' ? input.outcome.reason : null,
  }
  return Effect.andThen(Effect.annotateCurrentSpan(fields), Effect.logInfo('web-auth: passkey recovery', fields))
}

/** The signature count the authenticator reported: bytes 33–36 of its data, after the RP ID hash and the flags. */
const counterWentBack = (authenticatorData: string, stored: number): boolean => {
  const bytes = Base64Url.decode(authenticatorData)
  if (Result.isFailure(bytes) || bytes.success.length < 37) return false
  const reported = new DataView(bytes.success.buffer, bytes.success.byteOffset + 33, 4).getUint32(0)
  return (reported > 0 || stored > 0) && reported <= stored
}

const ClientData = Schema.fromJsonString(Schema.Struct({ challenge: Schema.String }))
const decodeClientData = Schema.decodeUnknownOption(ClientData)

/** The library and its x509 dependency load on the first passkey request, never with the plugin. */
const library = Effect.promise(() => import('@simplewebauthn/server'))

const refused = (message: string) => new WebFailure({ message, hint: 'Sign in with a link from `notre web login`, then save a passkey again.' })

/** The RP ID is the host's name without its port: the passkey works on this name only. */
const rpIdOf = (host: string): string => host.replace(/:\d+$/u, '').toLowerCase()

/** The `Origin` the browser signed: it must name the very host the request reached. */
const originOn = (origin: string, host: string): boolean => {
  if (!URL.canParse(origin)) return false
  const parsed = new URL(origin)
  return parsed.origin === origin && parsed.host === host.toLowerCase()
}

/** The challenge the browser says it answered; the library checks the signature covers this same value. */
const challengeOf = (clientDataJSON: string) => {
  const text = Base64Url.decodeString(clientDataJSON)
  if (Result.isFailure(text)) return undefined
  const decoded = decodeClientData(text.success)
  return decoded._tag === 'Some' ? decoded.value.challenge : undefined
}

export const makePasskeys = (deps: {
  readonly store: WebStore
  readonly hash: (secret: string) => Effect.Effect<string>
  readonly randomToken: (bytes: number) => Effect.Effect<string>
  readonly now: Effect.Effect<number>
  readonly idleHours: number
  readonly deviceDays: number
}) => {
  const { store, hash, randomToken, now } = deps
  /** Failed recoveries per address, in process memory like the redeem limit. */
  const failures = new Map<string, ReadonlyArray<number>>()

  const pairedSession = (input: { readonly token: string; readonly host: string }) =>
    Effect.gen(function* () {
      const found = yield* liveSession({ store, hash, now, idleHours: deps.idleHours }, input.token, { host: input.host.toLowerCase() })
      if (found._tag !== 'Live') return yield* refused('this browser session was revoked or expired')
      if (!found.session.paired) return yield* refused('only a paired phone saves a passkey: this is a browser session')

      // A passkey signs in past the PIN, so a locked phone saves none.
      const locked = locksAt(found.session, yield* store.phonePins.find(found.session.participant.id))
      if (locked !== null && (yield* now) >= locked)
        return yield* new WebFailure({ message: 'this phone is locked', hint: 'Unlock it with your PIN, then save a passkey.' })

      return found.session
    })

  const challenge = (input: { readonly token: string; readonly host: string }) =>
    Effect.gen(function* () {
      const session = yield* pairedSession(input)
      const at = yield* now
      const value = yield* randomToken(32)
      const userId = yield* randomToken(32)
      const inserted = yield* store.insertPasskeyChallenge({
        challengeHash: yield* hash(value),
        sessionId: session.id,
        userHandle: userId,
        host: input.host.toLowerCase(),
        address: null,
        createdAt: at,
        expiresAt: at + challengeMillis,
        perAddressLimit: challengesPerAddress,
      })
      if (inserted === 'limited') return yield* refused('this device has too many passkey challenges open')
      const saved = yield* store.devicePasskeys(session.id)

      return {
        challenge: value,
        rpId: rpIdOf(input.host),
        userId,
        userName: session.participant.id,
        excludeCredentials: saved.map(passkey => passkey.credential_id),
      }
    }).pipe(Effect.withSpan('web passkey challenge'))

  const save = (input: { readonly token: string; readonly host: string; readonly origin: string; readonly credential: PasskeyAttestation }) =>
    Effect.gen(function* () {
      const session = yield* pairedSession(input)
      if (!originOn(input.origin, input.host)) return yield* refused('the passkey was made on another origin')
      const answered = challengeOf(input.credential.response.clientDataJSON)
      if (answered === undefined) return yield* refused('the passkey answer names no challenge')
      const at = yield* now
      const host = input.host.toLowerCase()
      const consumed = yield* store.consumePasskeyChallenge({ challengeHash: yield* hash(answered), sessionId: session.id, host, at })
      if (consumed === null || consumed.user_handle === null) return yield* refused('this passkey challenge expired, was used, or belongs to another device')
      const webauthn = yield* library
      const verified = yield* Effect.tryPromise({
        try: () =>
          webauthn.verifyRegistrationResponse({
            response: {
              id: input.credential.id,
              rawId: input.credential.id,
              type: 'public-key',
              response: { clientDataJSON: input.credential.response.clientDataJSON, attestationObject: input.credential.response.attestationObject },
              clientExtensionResults: {},
            },
            expectedChallenge: answered,
            expectedOrigin: input.origin,
            expectedRPID: rpIdOf(host),
            requireUserVerification: true,
          }),
        catch: cause => refused(`the passkey did not verify: ${cause instanceof Error ? cause.message : String(cause)}`),
      })
      if (!verified.verified) return yield* refused('the passkey did not verify')
      const credentialId = verified.registrationInfo.credential.id
      yield* store.insertPasskey({
        credential_id: credentialId,
        // The handle this challenge gave the phone: the passkey answers with it, and a recovery must match it.
        user_handle: consumed.user_handle,
        session_id: session.id,
        rp_id: rpIdOf(host),
        public_key: Base64Url.encode(verified.registrationInfo.credential.publicKey),
        counter: verified.registrationInfo.credential.counter,
        backup_eligible: verified.registrationInfo.credentialDeviceType === 'multiDevice' ? 1 : 0,
        backed_up: verified.registrationInfo.credentialBackedUp ? 1 : 0,
        created_at: at,
      })

      return { credentialId }
    }).pipe(Effect.withSpan('web passkey save'))

  const recoverChallenge = (input: { readonly host: string; readonly address?: string | undefined }) =>
    Effect.gen(function* () {
      const at = yield* now
      const value = yield* randomToken(32)
      const inserted = yield* store.insertPasskeyChallenge({
        challengeHash: yield* hash(value),
        sessionId: null,
        userHandle: null,
        host: input.host.toLowerCase(),
        address: input.address ?? null,
        createdAt: at,
        expiresAt: at + challengeMillis,
        perAddressLimit: challengesPerAddress,
      })
      if (inserted === 'limited')
        return yield* new WebRateLimited({
          message: `too many passkey sign-ins pending from ${input.address ?? 'this address'}`,
          hint: 'Wait five minutes, then try the passkey again.',
        })

      return { challenge: value, rpId: rpIdOf(input.host) }
    }).pipe(Effect.withSpan('web passkey recover challenge'))

  /**
   * Every refusal reads the same to the phone, whether the passkey is unknown, another person's, revoked or saved under
   * another host name: the answer must not tell a stranger which passkeys exist. The precise reason goes to the record.
   */
  const recoveryRefused = new WebFailure({
    message: 'this passkey does not sign in here',
    hint: 'Pair this phone again from a signed-in browser: a passkey works only on the host name it was saved on, and ends when its device is revoked.',
  })

  const recover = (input: {
    readonly host: string
    readonly origin: string
    readonly credential: PasskeyAssertion
    readonly userAgent?: string | undefined
    readonly address?: string | undefined
  }) =>
    Effect.gen(function* () {
      const at = yield* now
      const address = input.address ?? 'unknown'
      const recent = (failures.get(address) ?? []).filter(time => at - time < 60_000)
      if (recent.length >= failuresPerMinute)
        return yield* new WebRateLimited({ message: `too many failed passkey sign-ins from ${address}`, hint: 'Wait a minute and try again.' })
      const host = input.host.toLowerCase()
      const outcome = yield* verifyAndMint({ ...input, host, at })
      yield* recordRecovery({ host, outcome })
      if (outcome._tag === 'Refused') {
        failures.set(address, [...recent, at])
        return yield* recoveryRefused
      }
      failures.delete(address)

      return outcome.signedIn
    }).pipe(Effect.withSpan('web passkey recover'))

  const verifyAndMint = (input: {
    readonly host: string
    readonly origin: string
    readonly credential: PasskeyAssertion
    readonly userAgent?: string | undefined
    readonly address?: string | undefined
    readonly at: number
  }): Effect.Effect<RecoveryOutcome, WebFailure> =>
    Effect.gen(function* () {
      const refuse = (reason: RecoveryReason, known?: { readonly person: string; readonly device: string }): RecoveryOutcome => ({
        _tag: 'Refused',
        reason,
        person: known?.person ?? null,
        device: known?.device ?? null,
      })
      if (!originOn(input.origin, input.host)) return refuse('origin')
      const answered = challengeOf(input.credential.response.clientDataJSON)
      if (answered === undefined) return refuse('challenge')
      const consumed = yield* store.consumePasskeyChallenge({ challengeHash: yield* hash(answered), sessionId: null, host: input.host, at: input.at })
      if (consumed === null) return refuse('challenge')
      const passkey = yield* store.livePasskey(input.credential.id)
      if (passkey === null) return refuse('unknown-or-revoked')
      const device = yield* store.findSession(passkey.session_id)
      if (device === null || device.revokedAt !== null) return refuse('unknown-or-revoked')
      const known = { person: device.participant.id, device: device.id }
      if (passkey.rp_id !== rpIdOf(input.host)) return refuse('host-name', known)
      if (passkey.user_handle !== input.credential.response.userHandle) return refuse('another-person', known)
      const publicKey = Base64Url.decode(passkey.public_key)
      if (Result.isFailure(publicKey)) return refuse('signature', known)
      const webauthn = yield* library
      const verified = yield* Effect.tryPromise(() =>
        webauthn.verifyAuthenticationResponse({
          response: {
            id: input.credential.id,
            rawId: input.credential.id,
            type: 'public-key',
            response: {
              clientDataJSON: input.credential.response.clientDataJSON,
              authenticatorData: input.credential.response.authenticatorData,
              signature: input.credential.response.signature,
              userHandle: input.credential.response.userHandle,
            },
            clientExtensionResults: {},
          },
          expectedChallenge: answered,
          expectedOrigin: input.origin,
          expectedRPID: passkey.rp_id,
          credential: { id: passkey.credential_id, publicKey: new Uint8Array(publicKey.success), counter: passkey.counter },
          requireUserVerification: true,
        }),
      ).pipe(Effect.option)
      // The library throws on a counter that did not move forward; a synced passkey reports 0 every time and passes.
      if (Option.isNone(verified)) return refuse(counterWentBack(input.credential.response.authenticatorData, passkey.counter) ? 'counter' : 'signature', known)
      if (!verified.value.verified) return refuse('signature', known)
      const advanced = yield* store.advancePasskey({
        credentialId: passkey.credential_id,
        from: passkey.counter,
        to: verified.value.authenticationInfo.newCounter,
        backedUp: verified.value.authenticationInfo.credentialBackedUp,
        at: input.at,
      })
      if (!advanced) return refuse('counter', known)

      const token = `${tokenPrefix}${yield* randomToken(32)}`
      const sessionId = yield* randomToken(16)
      const expiresAt = input.at + deps.deviceDays * dayMillis
      yield* store.insertSession({
        id: sessionId,
        tokenHash: yield* hash(token),
        participant: device.participant,
        createdAt: input.at,
        expiresAt,
        userAgent: input.userAgent ?? null,
        address: input.address ?? null,
        ceiling: device.ceiling,
        deviceDays: deps.deviceDays,
        // Under the device that saved the passkey: a revoke of either ends both, and the passkey with them.
        pairedBy: device.id,
        host: input.host,
      })
      yield* store.retireOnHost({ device: device.id, keep: sessionId, host: input.host, at: input.at })

      return {
        _tag: 'SignedIn',
        person: known.person,
        device: known.device,
        signedIn: { token, sessionId, participant: device.participant, expiresAt },
      } as const
    })

  const remove = (input: { readonly id: string; readonly at: number }) =>
    Effect.map(store.removeDevicePasskeys({ sessionId: input.id, at: input.at }), removed => ({ removed }))

  return { challenge, save, recoverChallenge, recover, remove }
}
