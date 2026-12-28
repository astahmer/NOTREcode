// The sign-in lifecycle: one pending sign-in at a time, each with its own loopback listener. The listener answers the
// browser's redirect once; the first valid answer is taken, a stray request changes nothing. A listener closes when its
// sign-in succeeds, fails, is cancelled, is replaced or reaches the time limit.
import { makeNodeHttpServer } from '@notrecode/transport/node-server'
import { Clock, Deferred, Effect, Fiber, Redacted, Ref, Result, Semaphore } from 'effect'
import { HttpClient, HttpMiddleware, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { type CallbackAnswer, PlanOAuth, type Pending } from './oauth.ts'
import { firstClientId, type HeldSignIn, PlanError, type PlanEndpoints, type PlanSession, planAgentName } from './shared.ts'

export interface SignInOptions {
  readonly endpoints: PlanEndpoints
  /** `urn:uuid:<v4>`, stable for this installation. */
  readonly hostId: string
  /** How long the listener waits for the answer (ten minutes in the plugin). */
  readonly listenMillis: number
  /** Told of a sign-in the moment OpenAI gives it, before any check. */
  readonly hold: (held: HeldSignIn) => Effect.Effect<void>
  /** Withdraws a sign-in OpenAI gave that nobody keeps: refused by a check, or finished after its sign-in had ended. */
  readonly withdraw: (held: HeldSignIn) => Effect.Effect<void>
  /** Read from `navigator.userAgent` when not given; a Cloudflare Worker refuses the sign-in. */
  readonly userAgent?: string
}

export interface BeginInput {
  /** The saved session, or null for a first sign-in. */
  readonly saved: PlanSession | null
  /** True: a different ChatGPT account, registered anew; the saved set stays until the new one is verified. */
  readonly differentAccount: boolean
}

export interface Begun {
  readonly address: string
  /** This sign-in's verified session (it is not stored here), or the failure that ended it; its listener is closed by then. */
  readonly completed: Effect.Effect<PlanSession, PlanError>
}

export interface SignIn {
  /** Starts a sign-in and returns the address the person opens; a sign-in that is pending is ended first. */
  readonly begin: (input: BeginInput) => Effect.Effect<Begun, PlanError>
  /** The address a browser on another machine ended on, pasted by the person. */
  readonly complete: (pastedAddress: string) => Effect.Effect<void, PlanError>
  /** Ends the pending sign-in; its listener closes. */
  readonly cancel: Effect.Effect<void>
}

/** One sign-in: what the callback is checked against, and the two results it sets. */
interface Live {
  readonly pending: Pending
  readonly nonce: string
  readonly verifier: string
  /** The saved session of a later sign-in (its identity must come back); null for a first one. */
  readonly saved: PlanSession | null
  /** Set by the first valid answer: a second one never reaches the token request. */
  readonly answered: Ref.Ref<boolean>
  /** The session, or the failure that ended the sign-in. */
  readonly done: Deferred.Deferred<PlanSession, PlanError>
  /** Completed after the listener has closed. */
  readonly closed: Deferred.Deferred<void>
  readonly fiber: Fiber.Fiber<void>
}

/** What answering the callback reads: the listener's own copy of a sign-in, without its lifecycle handles. */
type Answering = Omit<Live, 'closed' | 'fiber'>

const noSignIn = () =>
  new PlanError({
    reason: 'no-sign-in',
    message: 'No sign-in is pending: it was used, cancelled or timed out.',
    hint: 'Start the sign-in again.',
  })

const unsupported = () =>
  new PlanError({
    reason: 'unsupported-host',
    message: 'This host cannot sign in: a Cloudflare Worker or a sign-in address that is neither OpenAI nor loopback.',
    hint: 'Sign in from NOTREcode on a laptop or server, with the default sign-in address.',
  })

const listenerFailed = () =>
  new PlanError({
    reason: 'unavailable',
    message: 'The sign-in could not start its listener on this machine.',
    hint: 'Try the sign-in again. If it keeps failing, check that a loopback port is free.',
  })

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')

const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)))

const challengeOf = (verifier: string) =>
  Effect.promise(async () => base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))))

/**
 * Fixed text only: no address, code, token or state is ever written into a page. The browser opened it at an address that
 * holds the one-time code, so the page takes that address out of its bar and its history entry.
 */
const page = (status: number, text: string) =>
  HttpServerResponse.text(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NOTREcode</title><script>history.replaceState(null,"","/")</script></head><body><p>${text}</p></body></html>`,
    {
      status,
      contentType: 'text/html; charset=utf-8',
      headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    },
  )

const pages = {
  signedIn: page(200, 'Signed in. You can close this page and return to NOTREcode.'),
  failed: page(400, 'The sign-in did not complete. Return to NOTREcode and start the sign-in again.'),
  stray: page(400, 'This address does not answer the sign-in in progress.'),
  notFound: page(404, 'Nothing is here.'),
}

/** What one request to the callback did: `taken` is true when it was this sign-in's answer, and `outcome` its end. */
type Settled =
  /** The request answers nothing that is pending: nothing changes and the sign-in stays open. */
  | { readonly taken: false; readonly outcome: { readonly tag: 'stray'; readonly error: PlanError } }
  | {
      readonly taken: true
      readonly outcome:
        /** The session is handed to whoever waits for the sign-in. */
        | { readonly tag: 'signed-in' }
        /** The answer was for this sign-in and it failed: the sign-in ends with the error. */
        | { readonly tag: 'ended'; readonly error: PlanError }
    }

/** What a `begin` hands the attempt fiber, and what the fiber hands back once the listener is open. */
interface Ready {
  readonly authorize: string
  readonly pending: Pending
}

export const makeSignIn = Effect.fn('sign-in start')(function* (options: SignInOptions) {
  const scope = yield* Effect.scope
  const http = yield* HttpClient.HttpClient
  const current = yield* Ref.make<Live | null>(null)
  const usable = PlanOAuth.usableHere(options.endpoints, options.userAgent)

  /** The code for tokens, at the addresses discovery names. */
  const exchange = (live: Answering, answer: CallbackAnswer, given: (refresh: Redacted.Redacted<string>) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const discovery = yield* PlanOAuth.discover(options.endpoints.auth)
      const jwks = yield* PlanOAuth.fetchJwks(discovery.jwksUri)
      const tokens = yield* PlanOAuth.exchangeCode({
        tokenEndpoint: discovery.tokenEndpoint,
        clientId: answer.clientId,
        redirectUri: live.pending.redirectUri,
        code: answer.code,
        verifier: live.verifier,
        given,
      })

      return { discovery, jwks, tokens }
    })

  /** The session of an exchange whose ID token passes, and whose account is the saved one. */
  const verified = (live: Answering, answer: CallbackAnswer, { discovery, jwks, tokens }: Effect.Success<ReturnType<typeof exchange>>) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis
      const identity = yield* PlanOAuth.verifyIdToken({
        token: tokens.id_token,
        jwks,
        issuer: discovery.issuer,
        audience: answer.clientId,
        nonce: live.nonce,
        algorithms: discovery.algorithms,
        now: Math.floor(nowMs / 1000),
      })
      if (live.saved !== null && live.saved.sub !== identity.sub)
        return yield* Effect.fail(
          new PlanError({
            reason: 'other-account',
            message: 'Another ChatGPT account signed in than the saved one. The saved session is unchanged.',
            hint: 'Sign in with the saved account, or sign in with a different account on purpose.',
          }),
        )
      const session: PlanSession = {
        clientId: answer.clientId,
        hostId: options.hostId,
        sub: identity.sub,
        email: identity.email,
        tokens: {
          access: Redacted.make(tokens.access_token),
          refresh: Redacted.make(tokens.refresh_token),
          expiresAt: nowMs + tokens.expires_in * 1000,
          scopes: tokens.scope.split(' ').filter(scope => scope !== ''),
        },
      }

      return session
    })

  /**
   * Checks an answer that is ours and hands its session to whoever waits; a failure here ends the sign-in. From the moment
   * OpenAI gave the tokens they are either handed over or withdrawn, also when this is interrupted or the sign-in ended.
   */
  const finish = (live: Answering, answer: CallbackAnswer) =>
    Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const held = yield* Ref.make<HeldSignIn | null>(null)
        const withdraw = Effect.flatMap(Ref.get(held), found => (found === null ? Effect.void : options.withdraw(found)))
        const given = (refresh: Redacted.Redacted<string>) => {
          const found: HeldSignIn = { clientId: answer.clientId, refresh }

          return Effect.uninterruptible(Effect.andThen(Ref.set(held, found), options.hold(found)))
        }
        const session = yield* restore(Effect.flatMap(exchange(live, answer, given), exchanged => verified(live, answer, exchanged))).pipe(
          Effect.onError(() => withdraw),
        )
        if (yield* Deferred.succeed(live.done, session)) return
        yield* withdraw

        return yield* Effect.fail(noSignIn())
      }),
    )

  /**
   * One request to the callback. A request that is not this sign-in's callback (its path, state or client id do not
   * match) is a stray and changes nothing. The first answer that is this sign-in's is taken, and from then on every
   * failure ends the sign-in, whatever it is; a second answer is a stray. `taken` says which of the two it was.
   */
  const settle = (live: Answering, address: string): Effect.Effect<Settled, never, HttpClient.HttpClient> =>
    Effect.gen(function* () {
      const read = yield* Effect.result(PlanOAuth.readCallback({ pending: live.pending, address }))
      if (Result.isFailure(read) && read.failure.reason === 'wrong-callback') return { taken: false, outcome: { tag: 'stray', error: read.failure } }
      if (yield* Ref.getAndSet(live.answered, true)) return { taken: false, outcome: { tag: 'stray', error: noSignIn() } }
      if (Result.isFailure(read)) return { taken: true, outcome: { tag: 'ended', error: read.failure } }
      // Interrupted while the answer is checked: the sign-in ends here, so its listener does not wait out the time limit.
      const finished = yield* Effect.result(finish(live, read.success).pipe(Effect.onInterrupt(() => Deferred.fail(live.done, noSignIn()))))
      if (Result.isFailure(finished)) return { taken: true, outcome: { tag: 'ended', error: finished.failure } }

      return { taken: true, outcome: { tag: 'signed-in' } }
    })

  /**
   * Answers a sign-in with an address, from the browser or pasted. It answers as soon as the sign-in ends, so nobody waits
   * for OpenAI after that. The check itself goes on without its caller: a sign-in OpenAI still gives is then withdrawn.
   */
  const answered = (live: Answering, address: string) =>
    Effect.gen(function* () {
      if (yield* Deferred.isDone(live.done)) return { taken: false, outcome: { tag: 'stray', error: noSignIn() } } satisfies Settled
      // The check ends the sign-in itself: whoever sent the address may be gone by then.
      const check = yield* Effect.forkIn(
        Effect.tap(settle(live, address), ({ outcome }) => (outcome.tag === 'ended' ? Deferred.fail(live.done, outcome.error) : Effect.void)),
        scope,
      )
      return yield* Effect.raceFirst(
        Fiber.join(check),
        Deferred.await(live.done).pipe(
          Effect.matchEffect({
            onFailure: error => Effect.succeed<Settled>({ taken: true, outcome: { tag: 'ended', error } }),
            onSuccess: () => Effect.never,
          }),
        ),
      )
    })

  /** The callback route of the listener: only the callback path, the listener's own host, and the pending state count. */
  const callback = (live: Answering, address: string) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = URL.parse(`${address}${request.url}`)
      if (url === null || url.pathname !== '/auth/callback') return pages.notFound
      if (request.headers.host !== new URL(address).host) return pages.stray
      const settled = yield* answered(live, `${address}${request.url}`)
      if (!settled.taken) return pages.stray

      return settled.outcome.tag === 'signed-in' ? pages.signedIn : pages.failed
    })

  /** The listener and the time limit of one sign-in. Its scope ends the listener; its end closes the sign-in. */
  const runAttempt = (input: {
    readonly state: string
    readonly nonce: string
    readonly verifier: string
    readonly challenge: string
    readonly clientId: string
    readonly agentName: string | undefined
    readonly pendingClientId: string | undefined
    readonly saved: PlanSession | null
    readonly answered: Ref.Ref<boolean>
    readonly done: Deferred.Deferred<PlanSession, PlanError>
    readonly closed: Deferred.Deferred<void>
    readonly ready: Deferred.Deferred<Ready, PlanError>
  }) =>
    Effect.gen(function* () {
      const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' }).pipe(Effect.mapError(listenerFailed))
      const address = HttpServer.formatAddress(server.address)
      const pending: Pending = { state: input.state, redirectUri: `${address}/auth/callback`, clientId: input.pendingClientId }
      const live: Answering = { pending, nonce: input.nonce, verifier: input.verifier, saved: input.saved, answered: input.answered, done: input.done }
      // No span for a request here: a server span records the query, which holds the one-time code and the state.
      yield* server.serve(callback(live, address)).pipe(Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true))
      yield* Deferred.succeed(input.ready, {
        authorize: PlanOAuth.authorizeUrl({
          base: options.endpoints.auth,
          clientId: input.clientId,
          hostId: options.hostId,
          agentName: input.agentName,
          redirectUri: pending.redirectUri,
          state: input.state,
          nonce: input.nonce,
          challenge: input.challenge,
        }),
        pending,
      })
      yield* Effect.raceFirst(
        Effect.sleep(options.listenMillis).pipe(Effect.andThen(Deferred.fail(input.done, noSignIn())), Effect.asVoid),
        Deferred.await(input.done).pipe(Effect.ignore),
      )
    }).pipe(
      Effect.scoped,
      Effect.ensuring(
        Deferred.fail(input.ready, listenerFailed()).pipe(
          Effect.andThen(Deferred.fail(input.done, noSignIn())),
          Effect.andThen(Deferred.succeed(input.closed, undefined)),
          Effect.asVoid,
        ),
      ),
      Effect.ignore,
    )

  /** `begin` and `cancel` take turns, so two starts at once cannot both see no pending sign-in and leave a listener. */
  const gate = yield* Semaphore.make(1)

  /** Ends a sign-in and waits until its listener is closed. */
  const end = (live: Live) => Deferred.fail(live.done, noSignIn()).pipe(Effect.andThen(Fiber.interrupt(live.fiber)))

  const completed = ({ done, closed }: Pick<Live, 'done' | 'closed'>) =>
    Effect.gen(function* () {
      // Interruptible all the way: when the plugin stops, its scope ends this wait before it closes the listener.
      const ended = yield* Effect.exit(Deferred.await(done))
      yield* Deferred.await(closed)

      return yield* ended
    })

  /** Only the wait for the listener can be interrupted: between the other steps a listener would be left without an owner. */
  const beginAttempt = (input: BeginInput) =>
    Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        if (!usable) return yield* Effect.fail(unsupported())
        const previous = yield* Ref.getAndSet(current, null)
        if (previous !== null) yield* end(previous)
        const saved = input.differentAccount ? null : input.saved
        const clientId = saved?.clientId ?? firstClientId
        const state = randomToken()
        const nonce = randomToken()
        const verifier = randomToken()
        const challenge = yield* challengeOf(verifier)
        const answered = yield* Ref.make(false)
        const done = yield* Deferred.make<PlanSession, PlanError>()
        const closed = yield* Deferred.make<void>()
        const ready = yield* Deferred.make<Ready, PlanError>()
        const fiber = yield* Effect.forkIn(
          Effect.interruptible(
            runAttempt({
              state,
              nonce,
              verifier,
              challenge,
              clientId,
              agentName: saved === null ? planAgentName : undefined,
              pendingClientId: saved === null ? undefined : clientId,
              saved,
              answered,
              done,
              closed,
              ready,
            }),
          ),
          scope,
          // Started at once, so an interrupt always reaches its cleanup and `ready` is always answered.
          { startImmediately: true },
        )
        // Interrupted while the listener opens: the attempt is ended here, so no listener outlives this begin.
        const started = yield* restore(Deferred.await(ready)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
        yield* Ref.set(current, { pending: started.pending, nonce, verifier, saved, answered, done, closed, fiber })

        return { address: started.authorize, completed: completed({ done, closed }) }
      }),
    )

  const begin = (input: BeginInput) => gate.withPermits(1)(beginAttempt(input))

  /** The pasted address of a browser on another machine: it answers the sign-in the same way a callback does. */
  const complete = (pastedAddress: string) =>
    Effect.gen(function* () {
      const live = yield* Ref.get(current)
      if (live === null) return yield* Effect.fail(noSignIn())
      const settled = yield* answered(live, pastedAddress)
      if (settled.taken) yield* Deferred.await(live.closed)
      if (settled.outcome.tag !== 'signed-in') return yield* Effect.fail(settled.outcome.error)
    })

  const cancel = gate.withPermits(1)(
    Effect.gen(function* () {
      const live = yield* Ref.getAndSet(current, null)
      if (live !== null) yield* end(live)
    }),
  )

  const signIn: SignIn = {
    begin: input => Effect.provideService(begin(input), HttpClient.HttpClient, http),
    complete: pastedAddress => Effect.provideService(complete(pastedAddress), HttpClient.HttpClient, http),
    cancel,
  }

  return signIn
})
