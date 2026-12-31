import type { Participant } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { type Context, Deferred, Duration, Effect, type Scope } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { type Account, InvalidAccount } from './contracts.ts'
import { type DeviceChallenge, type DeviceLoginProvider, type DeviceLoginResult, deviceLogin } from './device-login.ts'
import { notifyDeviceLoginWaiting, resolveDeviceLoginWaiting } from './device-login-notification.ts'

/**
 * A device sign-in asked for through `accounts.signIn` (`mode: 'device'`, D164): the serving machine runs the account's own
 * official CLI with its documented device flow, and the person who asked reads the page and the one-time code from the
 * answer, wherever they are. Until they approve it the login waits for them, so the `ai-accounts` producer raises the
 * blocking waiting notice in their inbox, and their routes carry it to a phone or a chat; once the login ends the notice
 * is closed.
 *
 * One login per account runs at a time and belongs to the person who started it: a repeat by them reads it again (the
 * same receipt, the same code, no second child, no second notice), anyone else is refused while it waits. The code lives
 * in this process only, for as long as the CLI waits, and never in a notice, a log or the store.
 */

/** What the caller reads back: the receipt, where the login got to and, while it waits, the page and the code. */
export interface DeviceSignInView {
  readonly receipt: string
  readonly state: 'starting' | 'waiting' | 'completed' | 'refused' | 'cancelled' | 'expired'
  readonly verificationUri?: string
  readonly userCode?: string
  readonly expiresInMinutes?: number
  /** Whether the inbox accepted the waiting notice: false with no center loaded, or for a caller that is not a person. */
  readonly notified: boolean
}

interface Session {
  readonly receipt: string
  readonly owner: Participant
  state: DeviceSignInView['state']
  challenge: DeviceChallenge | null
  notified: boolean
  /** Done once the challenge is known and its notice raised, or once the login stopped before printing one. */
  readonly ready: Deferred.Deferred<void>
}

export interface DeviceSignInStart {
  readonly account: Account
  readonly provider: DeviceLoginProvider
  readonly binary: string
  readonly prefix: ReadonlyArray<string>
  readonly profileDir: string
  readonly caller: Participant
}

export interface DeviceSignInDeps {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  /** The plugin scope: a waiting login outlives the call that started it and stops with the plugin. */
  readonly scope: Scope.Scope
  /**
   * Records a finished login the way the account's card and routing read it (the CLI status, a parked turn woken), and
   * answers whether the account is now signed in as it expects: false refuses the login (another identity, no status).
   */
  readonly completed: (account: Account, result: DeviceLoginResult) => Effect.Effect<boolean, never, Kernel>
}

/**
 * How long a start waits for the CLI to print its code before answering `starting`: a CLI reaches the provider first, and
 * the notice still follows once the code exists.
 */
const challengeWait = Duration.seconds(10)

/** `dl_` and sixteen lowercase alphanumerics: names one login in a notice and a reply, and guesses nothing. */
const newReceipt = (): string => {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz'
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  return `dl_${Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('')}`
}

const sameParticipant = (left: Participant, right: Participant) => left.id === right.id && left.kind === right.kind

const viewOf = (session: Session): DeviceSignInView => {
  const challenge = session.challenge
  const view: DeviceSignInView = { receipt: session.receipt, state: session.state, notified: session.notified }
  if (challenge === null) return view
  return {
    ...view,
    verificationUri: challenge.verificationUri,
    userCode: challenge.userCode,
    ...(challenge.expiresInMinutes === null ? {} : { expiresInMinutes: challenge.expiresInMinutes }),
  }
}

export const makeDeviceSignIns = (deps: DeviceSignInDeps) => {
  /** The waiting login of each account, by account id; an ended one is removed, so a later start runs a fresh child. */
  const sessions = new Map<string, Session>()

  /** Only a person reads a code off a screen: a service or an agent asking gets the answer without a notice. */
  const raiseNotice = (session: Session, input: DeviceSignInStart) =>
    session.owner.kind !== 'human'
      ? Effect.void
      : notifyDeviceLoginWaiting({
          participant: session.owner.id,
          receipt: session.receipt,
          account: input.account.id,
          provider: input.provider,
          where: 'on the machine that serves this installation',
          // The running server keeps the login: a one-shot `notre` refuses a device sign-in, so the line asks the server.
          command: `notre accounts sign-in ${input.account.id} --mode device --remote`,
        }).pipe(
          Effect.tap(receipt =>
            Effect.sync(() => {
              session.notified = receipt._tag === 'Accepted'
            }),
          ),
          Effect.ignore,
        )

  const finish = (session: Session, accountId: string, state: DeviceSignInView['state']) =>
    Effect.gen(function* () {
      session.state = state
      session.challenge = null
      if (sessions.get(accountId) === session) sessions.delete(accountId)
      yield* Deferred.succeed(session.ready, undefined)
      if (session.notified) yield* resolveDeviceLoginWaiting({ receipt: session.receipt, signedIn: state === 'completed' }).pipe(Effect.ignore)
    })

  /** The CLI's events arrive with no services of their own: the notice is published with the starting call's kernel. */
  const run = (session: Session, input: DeviceSignInStart, context: Context.Context<Kernel>) =>
    deviceLogin({
      provider: input.provider,
      binary: input.binary,
      prefix: input.prefix,
      profileDir: input.profileDir,
      spawner: deps.spawner,
      onEvent: event =>
        event._tag !== 'Challenge'
          ? Effect.void
          : Effect.gen(function* () {
              session.challenge = event.challenge
              session.state = 'waiting'
              yield* raiseNotice(session, input)
              yield* Deferred.succeed(session.ready, undefined)
            }).pipe(Effect.provide(context)),
    }).pipe(
      Effect.matchEffect({
        onSuccess: result =>
          deps.completed(input.account, result).pipe(Effect.flatMap(signedIn => finish(session, input.account.id, signedIn ? 'completed' : 'refused'))),
        onFailure: error => finish(session, input.account.id, error.reason === 'expired' || error.reason === 'timed-out' ? 'expired' : 'refused'),
      }),
      Effect.onInterrupt(() => finish(session, input.account.id, 'cancelled')),
      Effect.withSpan('accounts device sign-in', { attributes: { 'account.id': input.account.id } }),
    )

  /** Whether a device sign-in of this account waits right now: an interactive one is refused meanwhile. */
  const waiting = (accountId: string): boolean => sessions.has(accountId)

  const start = Effect.fn('accounts device sign-in start')(function* (input: DeviceSignInStart) {
    const known = sessions.get(input.account.id)
    if (known !== undefined) {
      if (!sameParticipant(known.owner, input.caller))
        return yield* new InvalidAccount({
          message: `a device sign-in for ${input.account.id} is already waiting for someone else`,
          hint: 'Wait until that sign-in is approved or expires, then run accounts.signIn again.',
        })
      yield* Deferred.await(known.ready).pipe(Effect.timeoutOption(challengeWait))
      return viewOf(known)
    }
    const session: Session = {
      receipt: newReceipt(),
      owner: input.caller,
      state: 'starting',
      challenge: null,
      notified: false,
      ready: yield* Deferred.make<void>(),
    }
    sessions.set(input.account.id, session)
    yield* run(session, input, yield* Effect.context<Kernel>()).pipe(Effect.forkIn(deps.scope))
    yield* Deferred.await(session.ready).pipe(Effect.timeoutOption(challengeWait))

    return viewOf(session)
  })

  return { start, waiting }
}
