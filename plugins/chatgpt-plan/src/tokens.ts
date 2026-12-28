import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { type Duration, Effect, Fiber, Option, Redacted, Ref, Result, Schema, Scope } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { type HeldSignIn, PlanError, planResource, planScope, type PlanEndpoints, type PlanSession, PlanVault } from './shared.ts'
import { makePlanState, type PlanState, type Unsaved } from './state.ts'

export interface PlanTokensOptions {
  /** The pause between two tries of a sign-out revocation. Defaults to one second; tests pass zero. */
  readonly retryDelay?: Duration.Input
  /** How long the end of the plugin takes at most to store or withdraw what is left. Defaults to five seconds. */
  readonly endTimeout?: Duration.Input
  /** Shared by every load of the plugin; one of its own when not given. */
  readonly state?: PlanState
}

/** A bearer is renewed when the access token ends within this many milliseconds. */
const renewWithinMillis = 60_000

/** How long one request to OpenAI may take before it counts as unavailable. */
const requestTimeout = '30 seconds'

/** The codes that mean the refresh token is no longer valid: the tokens go, the registration stays. */
const signedOutCodes = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])

const userAgent = `notrecode/${notrecodeVersion}`

/** What one request answered. `status: 0` is a network or timeout failure: nothing was answered. */
interface Answer {
  readonly status: number
  readonly text: string
}

const RefreshAnswer = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.optionalKey(Schema.NonEmptyString),
  expires_in: Schema.Number,
  scope: Schema.optionalKey(Schema.String),
})

/** What an answer that is not usable as a whole can still hold: OpenAI may have ended the old refresh token already. */
const PartialAnswer = Schema.Struct({ refresh_token: Schema.NonEmptyString })
const decodePartial = Schema.decodeUnknownOption(Schema.fromJsonString(PartialAnswer))

const ErrorAnswer = Schema.Struct({ error: Schema.optionalKey(Schema.String) })
const decodeErrorCode = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorAnswer))
const decodeRefresh = Schema.decodeUnknownOption(Schema.fromJsonString(RefreshAnswer))
const DiscoveryDocument = Schema.Struct({ revocation_endpoint: Schema.optionalKey(Schema.String) })
const decodeDiscovery = Schema.decodeUnknownOption(Schema.fromJsonString(DiscoveryDocument))

/** The time now, from the clock the caller provides: tests set it, nothing reads the wall clock directly. */
const now = Effect.clockWith(clock => clock.currentTimeMillis)

const unavailable = (hint = 'Nothing was lost: try again in a moment.') =>
  new PlanError({ reason: 'unavailable', message: 'ChatGPT could not be reached to renew the sign-in.', hint })

const signedOut = () =>
  new PlanError({
    reason: 'signed-out',
    message: 'The ChatGPT sign-in is no longer valid.',
    hint: 'Please sign in again: the saved registration is kept, so only the sign-in is repeated.',
  })

const storeFailed = (message: string) =>
  new PlanError({ reason: 'not-stored', message, hint: 'Check where secrets are kept with `notre secrets backends`, then send the message again.' })

/** The refresh token of a set, or null when it holds none. */
const refreshOf = (session: PlanSession | null) => (session === null || session.tokens === null ? null : Redacted.value(session.tokens.refresh))

/** Whether two sets are the same one: the same registration with the same tokens, or both without. */
const sameSet = (left: PlanSession | null, right: PlanSession) =>
  left !== null &&
  left.clientId === right.clientId &&
  refreshOf(left) === refreshOf(right) &&
  (left.tokens === null || right.tokens === null || Redacted.value(left.tokens.access) === Redacted.value(right.tokens.access))

const tokenOf = (session: PlanSession | null) => session?.tokens?.refresh ?? null

/** Whether the store still holds what an unsaved set was made from. */
const stillFrom = ({ from }: Unsaved, stored: PlanSession | null) => refreshOf(stored) === (from === null ? null : Redacted.value(from))

/** The refresh tokens that count now: the one in memory, and the saved one unless the one in memory was made from it. */
const newest = (kept: Unsaved | null, stored: PlanSession | null): ReadonlyArray<HeldSignIn> => {
  const inMemory = kept === null ? null : tokenOf(kept.session)
  const inStore = tokenOf(stored)

  return [
    ...(kept === null || inMemory === null ? [] : [{ clientId: kept.session.clientId, refresh: inMemory }]),
    ...(stored === null ||
    inStore === null ||
    (kept !== null && inMemory !== null && (stillFrom(kept, stored) || refreshOf(kept.session) === refreshOf(stored)))
      ? []
      : [{ clientId: stored.clientId, refresh: inStore }]),
  ]
}

const notCompleteUnread =
  'Sign-out is not complete: the secret store could not be read, so a saved ChatGPT sign-in may be left. Unlock it and run sign-out again.'

const notComplete = 'Sign-out is not complete: the ChatGPT sign-in could not be cleared from the secret store. Run sign-out again.'

/** The origin of an address, or undefined when it is not an address. */
const originOf = (address: string): string | undefined => {
  try {
    return new URL(address).origin
  } catch {
    return undefined
  }
}

/**
 * The renewal and sign-out of the ChatGPT tokens. One renewal at a time: every caller queues on one lock, and a caller
 * that queues behind a renewal re-reads what it stored. The renewal runs in its own fiber under the caller's scope, so a
 * caller that is interrupted does not stop it: the new refresh token is stored either way. A set that cannot be stored is
 * kept in memory and the turn fails with a message; the next try stores it without asking OpenAI again. A sign-in OpenAI
 * gave is noted until it is kept or withdrawn, and the end of the plugin withdraws what is left.
 */
export const makePlanTokens = Effect.fn('chatgpt-plan tokens')(function* (endpoints: PlanEndpoints, options: PlanTokensOptions = {}) {
  const vault = yield* PlanVault
  const client = HttpClient.followRedirects(yield* HttpClient.HttpClient, 0)
  const scope = yield* Scope.Scope
  const state = options.state ?? makePlanState()
  const { lock, pending, withdrawalUnconfirmed } = state
  /** The sign-ins OpenAI gave that are neither kept nor withdrawn yet, by refresh token. */
  const owed = new Map<string, HeldSignIn>()
  const retryDelay = options.retryDelay ?? '1 second'
  const endTimeout = options.endTimeout ?? '5 seconds'
  /**
   * One request. A redirect is never followed: `fetch` would resend the form, with the refresh token, to the address
   * the redirect names. A 3xx answer comes back as it is.
   */
  const exchange = (request: HttpClientRequest.HttpClientRequest): Effect.Effect<Answer> =>
    Effect.gen(function* () {
      const response = yield* client.execute(request)
      const text = yield* response.text

      return { status: response.status, text }
    }).pipe(
      // The renewal runs uninterruptible; only the request itself may be cut, by its timeout or by the scope closing.
      Effect.interruptible,
      Effect.timeout(requestTimeout),
      Effect.match({
        onFailure: (): Answer => ({ status: 0, text: '' }),
        onSuccess: (answer: Answer) => answer,
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // The span below names the request and its status; the client's own would add its address and headers.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.tap(answer => Effect.annotateCurrentSpan('status', answer.status)),
      Effect.withSpan('chatgpt-plan request'),
    )

  const post = (url: string, form: Readonly<Record<string, string>>) =>
    exchange(HttpClientRequest.bodyUrlParams(HttpClientRequest.setHeader(HttpClientRequest.post(url), 'user-agent', userAgent), form))

  /** Writes the whole set. A write that reports a failure after the store took the set counts as done. */
  const write = (session: PlanSession) =>
    vault.write(session).pipe(
      Effect.catch(error =>
        vault.read.pipe(
          Effect.option,
          Effect.flatMap(stored => (Option.isSome(stored) && sameSet(stored.value, session) ? Effect.void : Effect.fail(error))),
        ),
      ),
    )

  /** Writes a set over the one it was made from. On a failure it stays in memory and the caller gets `failure`. */
  const persist = (unsaved: Unsaved, failure: PlanError) =>
    write(unsaved.session).pipe(
      Effect.matchEffect({
        onFailure: () => Ref.set(pending, Option.some(unsaved)).pipe(Effect.andThen(Effect.fail(failure))),
        onSuccess: () => Ref.set(pending, Option.none()),
      }),
    )

  const renewalNotStored = () =>
    storeFailed('The renewed ChatGPT sign-in could not be stored, so this turn stops. It is kept in memory: the next try stores it.')

  /** What is saved. An entry that is there and says nothing usable is `damaged`; a store that cannot be read still fails. */
  const saved = vault.read.pipe(
    Effect.map(session => ({ damaged: false, session })),
    Effect.catchIf(
      error => error.reason === 'signed-out',
      () => Effect.succeed({ damaged: true, session: null }),
    ),
  )

  /**
   * A set gives way to what the store holds now. Another set of the same registration may be the same sign-in, renewed by
   * another process, and a withdrawal could end that one too: it is noted as unconfirmed instead.
   */
  const giveWay = (lost: PlanSession, stored: PlanSession | null) =>
    Effect.gen(function* () {
      if (lost.tokens === null || refreshOf(lost) === refreshOf(stored)) return
      if (stored !== null && stored.tokens !== null && stored.clientId === lost.clientId) yield* Ref.set(withdrawalUnconfirmed, true)
      else yield* withdraw({ clientId: lost.clientId, refresh: lost.tokens.refresh })
    })

  /** What is saved, after a set kept in memory is written again, or gave way to a change made elsewhere. Runs under the lock. */
  const settle = Effect.gen(function* () {
    const kept = Option.getOrNull(yield* Ref.get(pending))
    if (kept === null) return yield* vault.read
    const stored = yield* saved
    if (stored.damaged || stillFrom(kept, stored.session) || sameSet(stored.session, kept.session)) {
      yield* persist(kept, storeFailed('The ChatGPT sign-in could not be stored, so this turn stops. It is kept in memory: the next try stores it.'))

      return kept.session
    }
    yield* Ref.set(pending, Option.none())
    yield* giveWay(kept.session, stored.session)

    return stored.session
  })

  /** What is known now, with no write and no request. A set in memory counts while the store does not show another one. */
  const current = Effect.gen(function* () {
    const kept = Option.getOrNull(yield* Ref.get(pending))
    if (kept === null) return yield* vault.read
    const stored = yield* Effect.option(vault.read)

    return Option.isSome(stored) && !stillFrom(kept, stored.value) ? stored.value : kept.session
  })

  /**
   * Asks OpenAI for a new set. Its refusals and failures are mapped here; nothing is stored. A set whose `expiresAt` is 0
   * holds a new refresh token out of an answer that was not usable otherwise: it is stored, and the next try renews with it.
   */
  const refresh = (session: PlanSession, tokens: NonNullable<PlanSession['tokens']>) =>
    Effect.gen(function* () {
      const answer = yield* post(`${endpoints.auth}/api/accounts/oauth/token`, {
        grant_type: 'refresh_token',
        client_id: session.clientId,
        refresh_token: Redacted.value(tokens.refresh),
        resource: planResource,
      })
      if (answer.status === 200) {
        const body = Option.getOrNull(decodeRefresh(answer.text))
        const expiresAt = body === null ? 0 : Math.floor((yield* now) + body.expires_in * 1000)
        // A lifetime that is not a finite positive number has no expiry to store.
        if (body === null || !(body.expires_in > 0) || !Number.isSafeInteger(expiresAt)) {
          const given = Option.getOrNull(decodePartial(answer.text))
          if (given === null || given.refresh_token === Redacted.value(tokens.refresh)) return yield* Effect.fail(unavailable())

          return { ...session, tokens: { ...tokens, refresh: Redacted.make(given.refresh_token), expiresAt: 0 } } satisfies PlanSession
        }
        return {
          ...session,
          tokens: {
            access: Redacted.make(body.access_token),
            refresh: Redacted.make(body.refresh_token ?? Redacted.value(tokens.refresh)),
            expiresAt,
            scopes: body.scope === undefined ? tokens.scopes : body.scope.split(' ').filter(scope => scope !== ''),
          },
        } satisfies PlanSession
      }
      const code = Option.getOrUndefined(Option.flatMap(decodeErrorCode(answer.text), body => Option.fromNullishOr(body.error)))
      if (code === 'invalid_client')
        return yield* Effect.fail(
          new PlanError({
            reason: 'invalid-client',
            message: 'OpenAI refused the registration of this app.',
            hint: 'Signing in again does not help. The saved registration is kept: try again later.',
          }),
        )
      if (code !== undefined && signedOutCodes.has(code)) return yield* Effect.fail(signedOut())
      // Network error, timeout, a redirect, 429, 5xx, or a code we do not know: nothing is cleared.
      return yield* Effect.fail(unavailable())
    })

  const hold = (held: HeldSignIn) => Effect.sync(() => void owed.set(Redacted.value(held.refresh), held))

  /** One withdrawal to its end. It stays noted until then, so one that is cut off is made again at the end of the plugin. */
  const withdrawNow = (held: HeldSignIn) =>
    Effect.gen(function* () {
      if (!(yield* revoke(held.clientId, Redacted.value(held.refresh)))) yield* Ref.set(withdrawalUnconfirmed, true)
      owed.delete(Redacted.value(held.refresh))
    })

  const withdraw = (held: HeldSignIn) => hold(held).pipe(Effect.andThen(Effect.forkIn(Effect.interruptible(withdrawNow(held)), scope)), Effect.asVoid)

  /**
   * The last load ends with a set the store refused. It is stored once more over the one it was made from; when that
   * fails, or the store cannot be read, it is withdrawn: nobody could use it or sign it out later.
   */
  const forget = Effect.gen(function* () {
    yield* Ref.set(state.waiting, null)
    yield* Ref.set(state.problem, null)
    const kept = Option.getOrNull(yield* Ref.getAndSet(pending, Option.none()))
    if (kept === null) return
    const { session } = kept
    const refresh = tokenOf(session)
    // Noted first: a stop that is cut short still says that something was left.
    if (refresh !== null) yield* hold({ clientId: session.clientId, refresh })
    const stored = yield* Effect.option(saved)
    if (Option.isNone(stored)) return
    const found = stored.value.session
    const done = sameSet(found, session) || ((stored.value.damaged || stillFrom(kept, found)) && (yield* Effect.isSuccess(write(session))))
    if (refresh === null) return
    if (done) owed.delete(Redacted.value(refresh))
    else if (found !== null && found.tokens !== null && found.clientId === session.clientId && !stillFrom(kept, found)) {
      owed.delete(Redacted.value(refresh))
      yield* Ref.set(withdrawalUnconfirmed, true)
    }
  })

  yield* Ref.update(state.loads, count => count + 1)
  // Added before anything is forked, so it runs once every check and withdrawal of this load has ended.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(state.loads, count => count - 1)) === 0) yield* forget
      yield* Effect.forEach([...owed.values()], withdrawNow, { concurrency: 'unbounded', discard: true })
    }).pipe(
      Effect.interruptible,
      Effect.timeoutOption(endTimeout),
      Effect.andThen(Effect.suspend(() => (owed.size === 0 ? Effect.void : Ref.set(withdrawalUnconfirmed, true)))),
    ),
  )

  /** The renewal itself, under the lock. Stores the new set before it returns. */
  const renewIfNeeded = Effect.gen(function* () {
    const session = yield* settle
    if (session === null)
      return yield* Effect.fail(
        new PlanError({
          reason: 'no-sign-in',
          message: 'No ChatGPT sign-in is saved.',
          hint: 'Sign in to ChatGPT from the account settings, then try again.',
        }),
      )
    if (session.tokens === null)
      return yield* Effect.fail(
        new PlanError({ reason: 'signed-out', message: 'The ChatGPT sign-in is signed out.', hint: 'Please sign in again: the saved registration is kept.' }),
      )
    if (session.tokens.expiresAt - (yield* now) > renewWithinMillis) return session
    const answer = yield* Effect.result(refresh(session, session.tokens))
    if (Result.isFailure(answer) && answer.failure.reason !== 'signed-out') return yield* Effect.fail(answer.failure)
    const from = session.tokens.refresh
    const stored = yield* Effect.result(saved)
    if (Result.isFailure(stored)) {
      // Nobody can say what is saved now: a refusal clears nothing, and a new set waits in memory, never withdrawn.
      if (Result.isFailure(answer)) return yield* Effect.fail(stored.failure)
      yield* Ref.set(pending, Option.some({ session: answer.success, from }))

      return yield* Effect.fail(renewalNotStored())
    }
    const found = stored.success.session
    if (!stored.success.damaged && refreshOf(found) !== refreshOf(session)) {
      // Changed by another process on this store: signed out, signed in anew, or renewed first.
      if (Result.isSuccess(answer)) yield* giveWay(answer.success, found)
      if (found === null || found.tokens === null) return yield* Effect.fail(signedOut())
      if (found.tokens.expiresAt - (yield* now) <= renewWithinMillis) return yield* Effect.fail(unavailable())

      return found
    }
    if (Result.isFailure(answer)) {
      yield* persist({ session: { ...session, tokens: null }, from }, storeFailed('The ChatGPT sign-in could not be cleared from the secret store.'))

      return yield* Effect.fail(answer.failure)
    }
    yield* persist({ session: answer.success, from }, renewalNotStored())
    if (answer.success.tokens.expiresAt === 0) return yield* Effect.fail(unavailable())

    return answer.success
  })

  /** The answer of one revocation try: confirmed, refused for good, or worth another try. */
  const revokeOnce = (url: string, clientId: string, token: string) =>
    post(url, { token, token_type_hint: 'refresh_token', client_id: clientId }).pipe(
      Effect.map(answer => (answer.status >= 200 && answer.status < 300 ? 'confirmed' : answer.status === 0 || answer.status >= 500 ? 'retry' : 'refused')),
    )

  /** Revokes the refresh token at the address discovery names, up to three tries on a network error or a 5xx. */
  const revoke = (clientId: string, token: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const discovery = yield* exchange(
        HttpClientRequest.setHeader(HttpClientRequest.get(`${endpoints.auth}/.well-known/openid-configuration`), 'user-agent', userAgent),
      )
      const document = discovery.status === 200 ? decodeDiscovery(discovery.text) : Option.none()
      const address = Option.flatMap(document, body => Option.fromNullishOr(body.revocation_endpoint))
      // The revocation must live at the origin of the auth address; another origin is never sent a token.
      const url = Option.filter(address, found => originOf(found) !== undefined && originOf(found) === originOf(endpoints.auth))
      if (Option.isNone(url)) return false
      const attempt = (left: number): Effect.Effect<boolean> =>
        revokeOnce(url.value, clientId, token).pipe(
          Effect.flatMap(outcome => {
            if (outcome === 'confirmed') return Effect.succeed(true)
            if (outcome === 'refused' || left <= 1) return Effect.succeed(false)
            return Effect.sleep(retryDelay).pipe(Effect.andThen(attempt(left - 1)))
          }),
        )
      return yield* attempt(3)
    })

  return {
    bearer: Effect.gen(function* () {
      // Forked under the scope: an interrupted caller does not stop a renewal that already started.
      const fiber = yield* Effect.forkIn(lock.withPermits(1)(Effect.uninterruptible(renewIfNeeded)), scope)
      const session = yield* Fiber.join(fiber)
      if (session.tokens === null) return yield* Effect.fail(signedOut())

      return session.tokens.access
    }),

    session: current.pipe(
      Effect.map(session => {
        if (session === null) return null
        const { tokens, ...rest } = session
        return { ...rest, signedIn: tokens !== null, granted: tokens !== null && tokens.scopes.includes(planScope) }
      }),
    ),

    adopt: (session: PlanSession) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const kept = Option.getOrNull(yield* Ref.get(pending))
          const stored = Option.getOrNull(yield* Effect.option(saved))
          const incoming = refreshOf(session)
          // The write goes first. When it fails, `pending` and the store stay as they were, and the new refresh token is withdrawn (best effort).
          yield* write(session).pipe(
            Effect.matchEffect({
              onFailure: () =>
                (session.tokens === null ? Effect.void : withdraw({ clientId: session.clientId, refresh: session.tokens.refresh })).pipe(
                  Effect.andThen(Effect.fail(storeFailed('The new ChatGPT sign-in could not be stored, so it is not used.'))),
                ),
              onSuccess: () => Ref.set(pending, Option.none()),
            }),
          )
          if (incoming !== null) owed.delete(incoming)
          // One that nobody could read may be a sign-in that goes on at OpenAI: the next sign-out does not claim otherwise.
          if (stored === null || stored.damaged) yield* Ref.set(withdrawalUnconfirmed, true)
          yield* Effect.forEach(newest(kept, stored?.session ?? null), old => (Redacted.value(old.refresh) === incoming ? Effect.void : withdraw(old)), {
            discard: true,
          })
        }).pipe(Effect.uninterruptible),
      ),

    hold,
    withdraw,

    signOut: lock.withPermits(1)(
      Effect.gen(function* () {
        const kept = Option.getOrNull(yield* Ref.get(pending))
        const stored = yield* Effect.result(saved)
        const found = Result.isSuccess(stored) ? stored.success.session : null
        const held = newest(kept, found)
        const answers = yield* Effect.forEach(held, old => revoke(old.clientId, Redacted.value(old.refresh)))
        if (answers.includes(false)) yield* Ref.set(withdrawalUnconfirmed, true)
        if (Result.isFailure(stored)) {
          // What is in memory is withdrawn by now, and what the store holds is not known: the next sign-out ends it.
          if (kept !== null) yield* Ref.set(pending, Option.some({ ...kept, session: { ...kept.session, tokens: null } }))

          return yield* Effect.fail(new PlanError({ reason: 'not-readable', message: notCompleteUnread, hint: stored.failure.hint }))
        }
        const last = found ?? kept?.session ?? null
        // An entry that says nothing usable names no client and no token: nothing is withdrawn and nothing is written.
        if (stored.success.damaged && held.length === 0) return { withdrawn: false }
        if (held.length > 0 && last !== null) yield* persist({ session: { ...last, tokens: null }, from: tokenOf(found) }, storeFailed(notComplete))
        else yield* Ref.set(pending, Option.none())

        // One that an earlier sign-in or sign-out left unconfirmed is said here too: nothing else would say it.
        return { withdrawn: !(yield* Ref.get(withdrawalUnconfirmed)) }
      }),
    ),
  }
})
