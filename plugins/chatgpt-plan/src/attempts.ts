import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Deferred, Effect, Ref, Result, Scope } from 'effect'
import { HttpClient } from 'effect/http'
import { type Begun, makeSignIn, type SignIn } from './sign-in.ts'
import { PlanError, type PlanEndpoints, type PlanTokensShape } from './shared.ts'
import { type Attempt, makePlanState, type PlanState } from './state.ts'

const listenMillis = 10 * 60_000

const noneWaiting = () =>
  new PlanError({
    reason: 'no-sign-in',
    message: 'No sign-in is waiting: it was used, cancelled or timed out.',
    hint: 'Start the sign-in again.',
  })

const interrupted = () =>
  new PlanError({
    reason: 'no-sign-in',
    message: 'The sign-in ended because NOTREcode loaded its plugins again.',
    hint: 'Start the sign-in again.',
  })

/** Nothing usable is known of the saved sign-in: the entry says nothing, or the store that may hold it cannot be read. */
const nothingKnown = <A>(read: Effect.Effect<A, PlanError>) =>
  Effect.catchIf(
    read,
    error => error.reason === 'signed-out' || error.reason === 'not-readable',
    () => Effect.succeed(null),
  )

/**
 * The sign-ins a person starts, one at a time, and what each leaves: its session kept by `tokens`, or a problem in words.
 * Starting, keeping and signing out take turns, so a sign-in that ends late never comes back after a sign-out.
 */
export const makeAttempts = Effect.fn('chatgpt-plan attempts')(function* (options: {
  readonly endpoints: PlanEndpoints
  readonly tokens: PlanTokensShape
  /** Shared by every load of the plugin; one of its own when not given. */
  readonly state?: PlanState
}) {
  const { endpoints, tokens } = options
  const { turn, waiting, problem } = options.state ?? makePlanState()
  const scope = yield* Effect.scope
  const http = yield* HttpClient.HttpClient
  const manager = yield* Ref.make<SignIn | null>(null)

  /** Built at the first sign-in: the installation's id is the kept registration's, or a new random one. */
  const signInFor = (hostId: string | undefined) =>
    Effect.gen(function* () {
      const made = yield* Ref.get(manager)
      if (made !== null) return made
      const next = yield* makeSignIn({
        endpoints,
        hostId: hostId ?? `urn:uuid:${WallClock.randomId()}`,
        listenMillis,
        hold: tokens.hold,
        withdraw: tokens.withdraw,
      }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provideService(HttpClient.HttpClient, http))
      yield* Ref.set(manager, next)

      return next
    })

  /** Waits for the browser, then keeps the session, unless a newer sign-in, a cancel or a sign-out took this one's place. */
  const follow = (attempt: Attempt, completed: Begun['completed'], kept: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const answer = yield* Effect.result(completed)
      const adopted = yield* turn.withPermits(1)(
        Effect.gen(function* () {
          if ((yield* Ref.get(waiting)) !== attempt) {
            const late = Result.isSuccess(answer) ? answer.success : null
            if (late !== null && late.tokens !== null) yield* tokens.withdraw({ clientId: late.clientId, refresh: late.tokens.refresh })
            yield* Deferred.succeed(attempt.settled, false)
            return false
          }
          const failed = Result.isFailure(answer)
            ? answer.failure
            : yield* tokens.adopt(answer.success).pipe(Effect.match({ onFailure: error => error, onSuccess: () => null }))
          yield* Ref.set(waiting, null)
          yield* attempt.signIn.cancel
          yield* Ref.set(problem, failed)
          // Said before this can be interrupted: whoever waits hears what was kept, not that the load ended.
          yield* Deferred.succeed(attempt.settled, failed === null)

          return failed === null
        }).pipe(Effect.uninterruptible),
      )
      if (adopted) yield* kept
    }).pipe(
      // The load that started it ends: nobody listens for its browser any more.
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const ended = yield* Ref.modify(waiting, now => (now === attempt ? [true, null] : [false, now]))
          if (ended) yield* Ref.set(problem, interrupted())
        }),
      ),
      Effect.ensuring(Deferred.succeed(attempt.settled, false)),
    )

  const stop = Effect.gen(function* () {
    const attempt = yield* Ref.getAndSet(waiting, null)
    if (attempt !== null) yield* attempt.signIn.cancel
  })

  return {
    waiting: Effect.map(Ref.get(waiting), attempt => attempt !== null),
    problem: Ref.get(problem),
    /** `kept` runs after the sign-in is stored. */
    begin: (input: { readonly differentAccount: boolean; readonly kept: Effect.Effect<void> }) =>
      turn.withPermits(1)(
        Effect.gen(function* () {
          // Nobody is kept from signing in by a locked store: what is kept then is noted as replacing one that nobody saw.
          const session = yield* nothingKnown(tokens.session)
          yield* stop
          yield* Ref.set(problem, null)
          const signIn = yield* signInFor(session?.hostId)
          const saved = session === null ? null : { clientId: session.clientId, hostId: session.hostId, sub: session.sub, email: session.email, tokens: null }
          // In one piece: a sign-in that began is one that waits, so whoever stops it finds it.
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const { address, completed } = yield* signIn.begin({ saved, differentAccount: input.differentAccount })
              const attempt: Attempt = { signIn, settled: yield* Deferred.make<boolean>() }
              yield* Ref.set(waiting, attempt)
              // Started at once: a fiber interrupted before its first step never runs its cleanup, and this would wait for good.
              yield* Effect.forkIn(Effect.interruptible(follow(attempt, completed, input.kept)), scope, { startImmediately: true })

              return { address }
            }),
          )
        }),
      ),
    /** Finishes the waiting sign-in with a pasted address, and answers once it is kept or refused, also when the browser was first. */
    complete: (address: string) =>
      Effect.gen(function* () {
        const attempt = yield* Ref.get(waiting)
        if (attempt === null) return yield* noneWaiting()
        yield* attempt.signIn.complete(address).pipe(
          // The browser may have been first: what counts is how the sign-in ended.
          Effect.catchIf(
            error => error.reason === 'no-sign-in',
            () => Effect.void,
          ),
        )
        if (yield* Deferred.await(attempt.settled)) return

        return yield* (yield* Ref.get(problem)) ?? noneWaiting()
      }),
    cancel: turn.withPermits(1)(stop),
    /** A waiting sign-in ends first, so it cannot sign in again after this. */
    signOut: turn.withPermits(1)(
      Effect.gen(function* () {
        yield* stop
        const held = yield* nothingKnown(tokens.session)
        const { withdrawn } = yield* tokens.signOut
        yield* Ref.set(problem, null)

        return held?.signedIn !== true && withdrawn ? ('nothing-held' as const) : withdrawn ? ('withdrawn' as const) : ('unconfirmed' as const)
      }),
    ),
  }
})
