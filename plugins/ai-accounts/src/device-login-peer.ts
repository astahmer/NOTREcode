import { Participants } from '@notrecode/kernel/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Ref, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { type Account, AccountId, AccountKind, accountsList, localHost } from './contracts.ts'
import { deviceLogin, type DeviceChallenge, type DeviceLoginFailed, type DeviceLoginOptions, type DeviceLoginResult } from './device-login.ts'
import { notifyDeviceLoginWaiting } from './device-login-notification.ts'
import { accountProvisionResourceOf, type GrantedCapability, type ProvisionPeerAuthority } from './provision-transport-federation.ts'

/* oxlint-disable antislop/no-export-bag -- this module is one seam: the target mounts its peer-facing half and the sender its caller half, so the operations, the schemas and the mount lists they need travel together. */
/**
 * Relaying one provider device challenge to the installation owner, and nothing else
 * (`plugins/ai-accounts/README.md`). A subscription cannot be copied, so the target's own official CLI
 * signs in there; a person still has to read a page and approve a code. This module carries the challenge — the page and
 * the one-time code — from the target that prints it to the owner who approves it, over the same signed peer channel
 * every other peer call uses, and carries nothing else in either direction.
 *
 * Five decisions shape it:
 *
 * 1. **A grant, three verbs, one resource kind.** The owner of the target grants `peers.accounts.deviceLoginStart`,
 *    `...Read` and `...Cancel` together, on the target's own `account-provision/<device id>` resource, to the source
 *    installation's did. The address comes from the resource id and no field of a call: a url, a bare did or a local
 *    account is refused at the boundary.
 * 2. **Start names a plan, never a command.** A start carries the receipt it belongs to, that plan's digest, the
 *    provider, the target's own account id and the expiry — no argv, no binary, no profile path. The argv is the
 *    documented device flow of the adapter the target already runs (`device-login.ts`, C11), and the profile is that
 *    account's own.
 * 3. **One login per receipt and account.** The session is keyed by the authenticated source did, the receipt and the
 *    digest, so a repeated start is the same login instead of a second child, a second receipt names another digest is
 *    refused as a conflict, and a second start on the same account is refused while the first waits.
 * 4. **The challenge is a typed value, in memory, while it waits.** `Read` answers the provider-validated one-time
 *    `{verificationUri, userCode}` only while the session is `waiting`, and never after it stopped. Nothing here
 *    persists, logs, traces or notifies a code: the profile, the account loop and the CLI's own login stay the only
 *    places a credential lands (`completed` is the CLI's own status read, never a token).
 * 5. **The target forgets rather than invents.** Sessions live in memory: after a restart `Read` and `Cancel` answer a
 *    typed `lost` that names the one next step — a new approval — instead of starting a login behind the owner's back.
 *
 * A `POST` never stays open for a login: `Start` answers as soon as the challenge exists (or the acknowledge deadline
 * passes) and the session is read afterwards.
 */

/** The resource kind a target owns one entry per device of, unchanged from provisioning: one grant, one resource. */
const accountProvisionResourceKind = 'account-provision'

const startOperationId = 'peers.accounts.deviceLoginStart'
const readOperationId = 'peers.accounts.deviceLoginRead'
const cancelOperationId = 'peers.accounts.deviceLoginCancel'

/**
 * The allowlist entries a target adds with `allowPeerOperations`: three verbs, one resource kind, no `requires`, so
 * sharing anything else with an installation never lets it sign this machine's CLI in.
 */
export const deviceLoginPeerAccess: ReadonlyArray<{
  readonly operation: string
  readonly resourceKind: string
  readonly resourceField: string
}> = [
  { operation: startOperationId, resourceKind: accountProvisionResourceKind, resourceField: 'target' },
  { operation: readOperationId, resourceKind: accountProvisionResourceKind, resourceField: 'target' },
  { operation: cancelOperationId, resourceKind: accountProvisionResourceKind, resourceField: 'target' },
]

/** The only shape a peer call accepts as an address: an owner-keyed `account-provision` resource. */
const AccountProvisionResource = Schema.String.check(
  Schema.isPattern(/^notre:\/\/[1-9A-HJ-NP-Za-km-z]+\/account-provision\/[A-Za-z0-9_:.-]+$/),
  Schema.isMaxLength(400),
)

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** The plan receipt a login belongs to, as `accounts.provision.plan` prints it. */
const ProvisionReceiptId = Schema.String.check(Schema.isPattern(/^prv_[0-9a-hjkmnp-tv-z]{16}$/))

/** What every one of the three calls names: the target's resource, the receipt and that plan's digest. */
const DeviceLoginAsk = Schema.Struct({
  target: AccountProvisionResource,
  receipt: ProvisionReceiptId,
  digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
})

/** `Start` adds the plan it is about: which provider, which account of the target, and when the ask stops. Never argv. */
const DeviceLoginStartAsk = Schema.Struct({
  ...DeviceLoginAsk.fields,
  provider: AccountKind,
  /** The target-local account id the login runs in: the target resolves its own binary and profile from it. */
  account: AccountId,
  /** When this ask stops being true, in epoch millis, inside the login's own fifteen-minute bound. */
  expiresAt: Millis,
})

/** Where a login is in its life: `starting` before the CLI answered, then `waiting` for the person, then one ending. */
export const DeviceLoginState = Schema.Literals(['starting', 'waiting', 'completed', 'refused', 'cancelled', 'expired'])
export type DeviceLoginState = typeof DeviceLoginState.Type

/**
 * The one thing a peer reads: the state, the challenge while it waits, how the CLI confirmed the login, and why it
 * stopped. Never a token, never a line of CLI output, never a profile path.
 */
const DeviceLoginView = Schema.Struct({
  receipt: Schema.String,
  state: DeviceLoginState,
  /** Present only while `waiting`: the page the owner opens and the one-time code they enter. */
  challenge: Schema.optionalKey(
    Schema.Struct({
      verificationUri: Schema.String.check(Schema.isMaxLength(400)),
      userCode: Schema.String.check(Schema.isMaxLength(40)),
    }),
  ),
  /** What proved the login, once something did: the CLI's status command or its recorded exit. */
  confirmed: Schema.optionalKey(Schema.Literals(['status', 'recorded'])),
  /** Why it stopped, in this contract's own words. */
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
})
export type DeviceLoginView = typeof DeviceLoginView.Type

/**
 * Why a relayed login did nothing. `not-enrolled` and `not-owner` are the resource and the grant, `conflict` is the
 * same receipt asking for another login, `busy` is the one active login this account may have, `not-local` and
 * `unsupported` are this machine's own account and CLI, `lost` is a session this process never had or no longer has,
 * `expired` is the ask's own deadline.
 */
export class DeviceLoginRefused extends Schema.TaggedError<DeviceLoginRefused>()('DeviceLoginRefused', {
  reason: Schema.Literals(['not-enrolled', 'not-owner', 'conflict', 'busy', 'not-local', 'unsupported', 'lost', 'expired', 'invalid']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const refused = (reason: DeviceLoginRefused['reason'], message: string, hint: string) => new DeviceLoginRefused({ reason, message, hint })

const decodeInstallationInfo = Schema.decodeUnknownOption(Schema.Struct({ did: Schema.String }))

/** This installation's own did, read from federation: the owner half of every resource it answers for. */
const installationDid = (kernel: KernelShape): Effect.Effect<string, DeviceLoginRefused> =>
  kernel.invokeEncoded('federation.installation.info', {}).pipe(
    Effect.map(decodeInstallationInfo),
    Effect.flatMap(decoded =>
      Option.isSome(decoded)
        ? Effect.succeed(decoded.value.did)
        : Effect.fail(refused('not-enrolled', 'this installation answered an identity this version cannot read', 'Update NOTREcode, then retry.')),
    ),
    Effect.mapError(() =>
      refused(
        'not-enrolled',
        'this installation answers no federation identity, so no owner can grant a device login to anyone',
        'Enable the federation plugin (`notre plugins enable federation`) on both machines, then retry.',
      ),
    ),
  )

/** Who called a peer-facing login, as the target's own signed request named them. */
interface PeerCaller {
  readonly installation: string
  readonly participant: string
  readonly capability: GrantedCapability | undefined
}

/** The fields a peer or kernel wrapper may carry a refusal in. */
const Words = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
})
const said = (value: string | undefined) => (value === undefined || value.length === 0 ? undefined : value)

/** What a failure says in its own words, as far as any level of a wrapper lets it be read. */
interface PeerWords {
  readonly message: string | undefined
  readonly hint: string | undefined
}

/**
 * The words a failure already offers, in its own reason or message and its hint, at whatever level of a peer or kernel
 * wrapper it says them: a wrapper in between often carries an empty field, which is not an answer.
 */
const wordsOf = (error: unknown, depth: number): PeerWords => {
  const own = Option.getOrUndefined(Schema.decodeUnknownOption(Words)(error))
  if (own === undefined) return { message: said(typeof error === 'string' ? error : undefined), hint: undefined }
  const words = { message: said(own.message) ?? said(own.reason), hint: said(own.hint) }
  if (depth >= 3 || own.error === undefined || own.error === null) return words
  const inner = wordsOf(own.error, depth + 1)
  return { message: words.message ?? inner.message, hint: words.hint ?? inner.hint }
}

/** A caller that could not be read from a signed request: a local call, in this contract's words. */
const whoCalled = (authority: ProvisionPeerAuthority): Effect.Effect<PeerCaller, DeviceLoginRefused, Kernel> =>
  authority.pipe(
    Effect.mapError(error => {
      const words = wordsOf(error, 0)
      return refused(
        'not-owner',
        words.message ?? 'a device login only arrives over a signed peer channel, and this call came from here',
        words.hint ?? 'Call it through `peers.call` from the installation the target granted, or run `notre accounts sign-in` here.',
      )
    }),
  )

const deviceOf = (resource: string): string | undefined => {
  const marker = `/${accountProvisionResourceKind}/`
  const at = resource.indexOf(marker)
  return at === -1 ? undefined : resource.slice(at + marker.length)
}

/** One live login, in memory only: what it is about, where it got to, and the fiber that runs it. */
interface LoginSession {
  readonly key: string
  readonly receipt: string
  readonly digest: string
  readonly provider: AccountKind
  readonly account: AccountId
  readonly expiresAt: number
  /**
   * Resolves with the challenge once the CLI printed one, and stops with `'stopped'` when the login ends without one, so
   * a start answers as soon as the question is settled instead of waiting out its own deadline.
   */
  readonly awaiting: Deferred.Deferred<DeviceChallenge, 'stopped'>
  state: DeviceLoginState
  /** The one-time challenge, kept only while `waiting`; cleared the moment the login stops. */
  challenge: DeviceChallenge | null
  confirmed: 'status' | 'recorded' | null
  reason: string | null
  fiber: Fiber.Fiber<void, never> | null
}

/**
 * What one peer reads back. `Read` is the only caller that may ask for the challenge: a start answers the state, so a
 * write call never carries the code and a caller cannot mistake it for one.
 */
const viewOf = (session: LoginSession, withChallenge = true): DeviceLoginView => {
  const optional: { -readonly [Key in 'challenge' | 'confirmed' | 'reason']?: DeviceLoginView[Key] } = {}
  if (withChallenge && session.state === 'waiting' && session.challenge !== null)
    optional.challenge = { verificationUri: session.challenge.verificationUri, userCode: session.challenge.userCode }
  if (session.confirmed !== null) optional.confirmed = session.confirmed
  if (session.reason !== null) optional.reason = session.reason
  return { receipt: session.receipt, state: session.state, ...optional }
}

/** The key one login is single-flighted by: the authenticated source did, the receipt and the plan's digest. */
const keyOf = (caller: PeerCaller, ask: { readonly receipt: string; readonly digest: string }) => `${caller.participant}\u0000${ask.receipt}\u0000${ask.digest}`

const active = (session: LoginSession) => session.state === 'starting' || session.state === 'waiting'

/** The binary this machine runs for one of its own accounts: the plugin's configured one, or nothing at all. */
type DeviceLoginBinaryOf = (account: Account) => Option.Option<string>

/** What the target's side needs: its device id, who called, and how its own accounts reach their CLI. */
export interface DeviceLoginPeerIngressOptions {
  /** The device id this installation answers as on its own `account-provision` resource. */
  readonly localDeviceId: string
  /** Who called, read from the signed request the target authenticated; a local call sees nothing. */
  readonly peerAuthority: ProvisionPeerAuthority
  /** The trusted official CLI this machine configured for that account, by absolute path. */
  readonly binaryOf: DeviceLoginBinaryOf
  /** The adapter that runs the login here (C11); the real one unless a test stands its fixture beside it. */
  readonly login?: (options: DeviceLoginOptions) => Effect.Effect<DeviceLoginResult, DeviceLoginFailed>
  /** How long one login may stay open from its start; the adapter's own fifteen minutes and the ask's expiry bound it. */
  readonly maxDeadline?: Duration.Input
  /** How long a start waits for the challenge before answering anyway; a peer request has its own finite deadline. */
  readonly ackDeadline?: Duration.Input
  /** The platform child-process service the adapter runs the CLI with, from the mount site's own context. */
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}

/** A login's own bound: as long as the ask's expiry allows, inside one person's attention. */
const defaultMaxDeadline = Duration.minutes(15)
/** What a start waits for the CLI's first challenge: the peer request's own deadline is ten seconds. */
const defaultAckDeadline = Duration.seconds(5)

/**
 * The target's half: three private operations a peer reaches under the grant its owner issued, the store of its live
 * logins, and no persistence of any of it. Nothing here reads or forwards a credential: the login is the CLI's own, and
 * what leaves this machine is a page and a code while a person is deciding.
 */
export const deviceLoginPeerIngress = Effect.fn('accounts device login ingress')(function* (options: DeviceLoginPeerIngressOptions) {
  const login = options.login ?? deviceLogin
  const maxDeadline = Duration.fromInputUnsafe(options.maxDeadline ?? defaultMaxDeadline)
  const ackDeadline = Duration.fromInputUnsafe(options.ackDeadline ?? defaultAckDeadline)
  const sessions = yield* Ref.make<ReadonlyMap<string, LoginSession>>(new Map())

  /** The authenticated caller, on the resource this machine answers for, holding one of the three verbs. */
  const authorize = (
    input: { readonly target: string },
    verb: string,
    authority: ProvisionPeerAuthority,
  ): Effect.Effect<PeerCaller, DeviceLoginRefused, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const caller = yield* whoCalled(authority)
      const self = yield* installationDid(kernel)
      const mine = accountProvisionResourceOf({ owner: self, deviceId: options.localDeviceId })
      if (input.target !== mine)
        return yield* refused(
          'not-enrolled',
          `the login names ${deviceOf(input.target) ?? input.target}, and this installation answers as ${options.localDeviceId}`,
          `Send it to the resource of \`${options.localDeviceId}\` on this installation (\`${mine}\`), or change this machine's device id in its deployment settings.`,
        )
      const grant = caller.capability
      if (grant === undefined)
        return yield* refused(
          'not-owner',
          'the login carried no grant, so this machine cannot tell who was allowed to ask for it',
          `Ask this machine's owner for an invitation (\`notre capabilities grant --resource ${mine} --grantee <their did> --operation ${verb}\`), accept it there, then retry.`,
        )
      if (grant.resource !== input.target || grant.issuer !== self)
        return yield* refused(
          'not-owner',
          `the grant the login carried is not this machine's grant on ${input.target}`,
          "Ask this machine's owner for a grant on that exact resource, accept it on the calling installation, then retry.",
        )
      if (grant.grantee !== caller.participant)
        return yield* refused(
          'not-owner',
          `the grant names ${grant.grantee}, and the request was signed by ${caller.participant}`,
          'The calling installation must sign as the did the grant names; retry from the installation that accepted the invitation.',
        )
      if (!grant.operations.includes(verb))
        return yield* refused(
          'not-owner',
          `the grant does not include ${verb}`,
          'Ask this machine’s owner for one invitation naming all three verbs (start, read and cancel), then retry.',
        )
      const now = yield* Clock.currentTimeMillis
      if (grant.expiresAt <= now)
        return yield* refused(
          'expired',
          `the grant to ${caller.installation} expired, so nothing was started`,
          "Ask this machine's owner to issue a new grant here, then retry.",
        )

      return caller
    })

  /** The account a start names, checked here rather than trusted: it must be this machine's, enabled and a CLI kind. */
  const accountOf = (account: AccountId, provider: AccountKind): Effect.Effect<Account, DeviceLoginRefused, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const listed = yield* kernel.invoke(accountsList, {}).pipe(
        Effect.mapError(error => {
          const words = wordsOf(error, 0)
          return refused(
            'not-local',
            words.message ?? 'this machine could not read its own account store',
            words.hint ?? 'Run `notre doctor` on this machine, then retry.',
          )
        }),
      )
      const found = listed.find(view => view.account.id === account)?.account
      if (found === undefined)
        return yield* refused(
          'not-local',
          `no account ${account} exists on this machine, so there is no CLI here to sign in`,
          `Add it there (\`notre accounts add --id ${account} --kind ${provider}\`), then start the login again.`,
        )
      if (found.host !== localHost)
        return yield* refused(
          'not-local',
          `account ${account} lives on ${found.host}, not here, so its login runs there`,
          `Run the login where that profile lives, or move the account here, then retry.`,
        )
      if (!found.enabled)
        return yield* refused(
          'not-local',
          `account ${account} is disabled here`,
          `Enable it on this machine (\`notre accounts enable ${account}\`), then retry.`,
        )
      if (found.kind !== provider)
        return yield* refused(
          'invalid',
          `account ${account} is a ${found.kind} account, and the login said ${provider}`,
          'Start the login for the kind the account is, then retry.',
        )

      return found
    })

  /**
   * Ends one session once, whatever ended it: the challenge stops being readable, the fiber is put away, and a start
   * still waiting on this login is answered now instead of at the end of its own acknowledge deadline.
   */
  const finish = (session: LoginSession, state: DeviceLoginState, reason: string | null) =>
    Effect.sync(() => {
      session.state = state
      session.challenge = null
      session.reason = reason
      session.fiber = null
    }).pipe(Effect.andThen(Deferred.done(session.awaiting, Exit.fail('stopped')).pipe(Effect.ignore)))

  /**
   * Runs one login and records where it got to. The adapter is the target's own (C11): its argv is the documented device
   * flow, its profile is this account's, and its result is the only thing that makes a session `completed`.
   */
  const run = (session: LoginSession, binary: string, profileDir: string, spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const remaining = Math.max(0, session.expiresAt - now)
      const attempt = login({
        provider: session.provider,
        binary,
        profileDir,
        spawner,
        deadline: Duration.millis(remaining),
        onEvent: event =>
          Effect.gen(function* () {
            if (event._tag !== 'Challenge') return
            session.challenge = event.challenge
            session.state = 'waiting'
            yield* Deferred.succeed(session.awaiting, event.challenge)
          }).pipe(Effect.ignore),
      }).pipe(
        Effect.matchEffect({
          onSuccess: result =>
            Effect.sync(() => {
              session.confirmed = result.confirmed
            }).pipe(Effect.andThen(finish(session, 'completed', null))),
          onFailure: error => finish(session, error.reason === 'timed-out' || error.reason === 'expired' ? 'expired' : 'refused', error.message),
        }),
      )
      // A session that outlived its own ask is over: the child is interrupted rather than left waiting for a person.
      yield* Effect.raceFirst(attempt, Effect.sleep(Duration.millis(remaining)).pipe(Effect.andThen(finish(session, 'expired', null))))
    }).pipe(Effect.catchCause(() => finish(session, 'refused', 'the login stopped before it answered')))

  /** One start: the checks, then the one session for this receipt, then its fiber, then an answer that waits only for the code. */
  const start = (input: typeof DeviceLoginStartAsk.Type): Effect.Effect<DeviceLoginView, DeviceLoginRefused, Kernel> =>
    Effect.gen(function* () {
      const caller = yield* authorize(input, startOperationId, options.peerAuthority)
      if (input.provider !== 'codex' && input.provider !== 'copilot')
        return yield* refused(
          'unsupported',
          `${input.provider} has no device-code sign-in in its official CLI, so notrecode does not synthesize one`,
          `Run \`notre accounts sign-in ${input.account}\` on that machine by hand: the device flow exists only for codex and copilot.`,
        )
      const now = yield* Clock.currentTimeMillis
      const bound = now + Duration.toMillis(maxDeadline)
      if (input.expiresAt <= now)
        return yield* refused(
          'expired',
          `the ask for receipt ${input.receipt} expired at ${new Date(input.expiresAt).toISOString()}`,
          'Plan and approve the provisioning again, then start its login.',
        )
      if (input.expiresAt > bound)
        return yield* refused(
          'invalid',
          `the ask for receipt ${input.receipt} would stay open past ${Duration.format(maxDeadline)}`,
          'Name an expiry inside the login’s own bound; a device code waits for one person, not for a day.',
        )
      const key = keyOf(caller, input)
      const known = yield* Ref.get(sessions)
      const sameKey = known.get(key)
      if (sameKey !== undefined) {
        // A repeated start is the same login: nothing new is spawned, and a stopped one keeps its answer.
        if (!active(sameKey)) return viewOf(sameKey, false)
        yield* Effect.raceFirst(Deferred.await(sameKey.awaiting), Effect.sleep(ackDeadline)).pipe(Effect.ignore)
        return viewOf(sameKey, false)
      }
      for (const session of known.values()) {
        if (session.receipt === input.receipt && session.digest !== input.digest)
          return yield* refused(
            'conflict',
            `receipt ${input.receipt} is already a login for another plan digest, so this ask is not the one the owner approved`,
            'Start the login the approved plan names, or plan and approve that receipt again.',
          )
        if (session.receipt === input.receipt && session.account !== input.account)
          return yield* refused(
            'conflict',
            `receipt ${input.receipt} is already a login for account ${session.account}`,
            'Start the login for the account that receipt names, or plan it again for this one.',
          )
        if (session.account === input.account && active(session))
          return yield* refused(
            'busy',
            `account ${input.account} already has a login waiting for its owner`,
            `Allow or stop that one first (\`notre accounts sign-in ${input.account}\` names it), then start this one.`,
          )
      }
      const account = yield* accountOf(input.account, input.provider)
      const binary = options.binaryOf(account)
      if (Option.isNone(binary))
        return yield* refused(
          'not-local',
          `account ${account.id} configures no CLI on this machine, so its login has nothing to run`,
          `Point this plugin's \`cli.${input.provider}.binary\` at the official CLI's absolute path, then retry.`,
        )
      if (account.profileDir === null)
        return yield* refused(
          'not-local',
          `account ${account.id} has no profile home, so a login run here would write nowhere it owns`,
          `Add the account again so it gets a profile (\`notre accounts add --id ${account.id} --kind ${input.provider}\`), then retry.`,
        )
      const awaiting = yield* Deferred.make<DeviceChallenge, 'stopped'>()
      const session: LoginSession = {
        key,
        receipt: input.receipt,
        digest: input.digest,
        provider: input.provider,
        account: input.account,
        expiresAt: input.expiresAt,
        awaiting,
        state: 'starting',
        challenge: null,
        confirmed: null,
        reason: null,
        fiber: null,
      }
      yield* Ref.update(sessions, current => new Map([...current, [key, session]]))
      session.fiber = yield* run(session, binary.value, account.profileDir, options.spawner).pipe(Effect.forkDetach)
      yield* Effect.raceFirst(Deferred.await(awaiting), Effect.sleep(ackDeadline)).pipe(Effect.ignore)

      return viewOf(session, false)
    }).pipe(
      Effect.withSpan('accounts device login start', {
        attributes: { receipt: input.receipt, provider: String(input.provider), account: input.account },
      }),
    )

  /** One read: the same principal and the same handle, never a new login and never a session that forgot it. */
  const read = (input: typeof DeviceLoginAsk.Type): Effect.Effect<DeviceLoginView, DeviceLoginRefused, Kernel> =>
    Effect.gen(function* () {
      const caller = yield* authorize(input, readOperationId, options.peerAuthority)
      const session = (yield* Ref.get(sessions)).get(keyOf(caller, input))
      if (session === undefined)
        return yield* refused(
          'lost',
          `no sign-in for receipt ${input.receipt} waits here any more`,
          'A sign-in lives in the target’s memory only: a restart loses it, so ask the owner to approve the provisioning again and start a new sign-in.',
        )

      return viewOf(session)
    }).pipe(Effect.withSpan('accounts device login read', { attributes: { receipt: input.receipt } }))

  /** One cancel: the owner's way out, from either machine, without waiting for the code to expire. */
  const cancel = (input: typeof DeviceLoginAsk.Type): Effect.Effect<DeviceLoginView, DeviceLoginRefused, Kernel> =>
    Effect.gen(function* () {
      const caller = yield* authorize(input, cancelOperationId, options.peerAuthority)
      const key = keyOf(caller, input)
      const session = (yield* Ref.get(sessions)).get(key)
      if (session === undefined)
        return yield* refused(
          'lost',
          `no sign-in for receipt ${input.receipt} waits here any more`,
          'A sign-in lives in the target’s memory only: a restart loses it, so start a new one if it is still needed.',
        )
      const fiber = session.fiber
      yield* finish(session, 'cancelled', null)
      if (fiber !== null) yield* Fiber.interrupt(fiber)

      return viewOf(session)
    }).pipe(Effect.withSpan('accounts device login cancel', { attributes: { receipt: input.receipt } }))

  const startLogin = defineOperation({
    id: startOperationId,
    kind: 'mutation',
    description:
      "One machine's half of a relayed device sign-in: start the sign-in its own official CLI documents for one of its accounts, on the plan receipt a grant names, and answer where it got to. The calling installation must hold the grant this machine's owner issued for this verb on this `account-provision` resource; the ask names no argv, binary or profile path. One sign-in per receipt, one waiting sign-in per account, in memory only. Internal: people never call it, and no code is ever persisted or notified. Runs only when an installation the owner granted asks.",
    input: DeviceLoginStartAsk,
    output: DeviceLoginView,
    error: DeviceLoginRefused,
  })

  const readLogin = defineOperation({
    id: readOperationId,
    kind: 'query',
    description:
      'The state of one relayed device sign-in of this machine, and — only while it waits — the provider-validated one-time page and code its CLI printed, for the installation owner its grant names. The same signed principal and the same receipt that started it; it never starts a sign-in and never answers one that stopped. Internal: another installation reads it, a person does not.',
    input: DeviceLoginAsk,
    output: DeviceLoginView,
    error: DeviceLoginRefused,
  })

  const cancelLogin = defineOperation({
    id: cancelOperationId,
    kind: 'mutation',
    description:
      'Stop one relayed device sign-in of this machine: the child process stops, the challenge stops being readable and the session answers `cancelled`. The same signed principal and receipt a start used. Internal: another installation cancels it, a person runs the stop on that machine.',
    input: DeviceLoginAsk,
    output: DeviceLoginView,
    error: DeviceLoginRefused,
  })

  const contributions = [
    contribute(startLogin).impl({ name: 'grant-bound', strength: 'default', run: start }),
    contribute(readLogin).impl({ name: 'grant-bound', strength: 'default', run: read }),
    contribute(cancelLogin).impl({ name: 'grant-bound', strength: 'default', run: cancel }),
  ] as const

  return { operations: [startLogin, readLogin, cancelLogin] as const, contributions, start, read, cancel }
})

/** What a source names to relay one login: the target's resource and the plan it belongs to. */
export interface DeviceLoginRelayAsk {
  readonly resource: string
  readonly receipt: string
  readonly digest: string
  readonly provider: AccountKind
  readonly account: AccountId
  readonly expiresAt: number
}

/** The source's own refusal: the target's words when it refused, ours when the channel did. */
export class DeviceLoginRelayFailed extends Schema.TaggedError<DeviceLoginRelayFailed>()('DeviceLoginRelayFailed', {
  resource: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const relayFailure = (resource: string, error: unknown): DeviceLoginRelayFailed => {
  const direct = Option.getOrUndefined(Schema.decodeUnknownOption(DeviceLoginRefused)(error))
  if (direct !== undefined) return new DeviceLoginRelayFailed({ resource, message: direct.message, hint: direct.hint })
  const words = wordsOf(error, 0)
  return new DeviceLoginRelayFailed({
    resource,
    message: words.message ?? 'the sign-in could not be carried to that machine',
    hint: words.hint ?? 'Run `notre doctor` on both machines, then retry.',
  })
}

const call = Effect.fn('accounts device login peer call')(function* (options: {
  readonly resource: string
  readonly operation: string
  readonly input: Readonly<Record<string, Schema.Json>>
}) {
  const kernel = yield* Kernel
  const answer = yield* Participants.asPartOf('ai-accounts')(
    kernel.invokeEncoded('peers.call', { resource: options.resource, operation: options.operation, input: options.input }),
  ).pipe(Effect.mapError(error => relayFailure(options.resource, error)))
  return yield* Schema.decodeUnknownEffect(DeviceLoginView)(answer).pipe(
    Effect.mapError(
      () =>
        new DeviceLoginRelayFailed({
          resource: options.resource,
          message: 'the target answered a sign-in shape this version cannot read.',
          hint: 'Update NOTREcode on this installation and on that machine, then read the sign-in again.',
        }),
    ),
  )
})

/**
 * The calling installation's half: start, read and cancel a login on the machine its owner shared, as the participant
 * that holds the grant. No url and no argv: the resource is the address and the target resolves the rest. The caller
 * signs as the participant the target granted the three verbs to, so the session this starts is the session it reads.
 */
export const relayDeviceLogin = {
  start: (ask: DeviceLoginRelayAsk): Effect.Effect<DeviceLoginView, DeviceLoginRelayFailed, Kernel> =>
    call({
      resource: ask.resource,
      operation: startOperationId,
      input: {
        target: ask.resource,
        receipt: ask.receipt,
        digest: ask.digest,
        provider: ask.provider,
        account: ask.account,
        expiresAt: ask.expiresAt,
      },
    }).pipe(Effect.withSpan('accounts device login relay start', { attributes: { receipt: ask.receipt, account: ask.account } })),
  read: (ask: Pick<DeviceLoginRelayAsk, 'resource' | 'receipt' | 'digest'>): Effect.Effect<DeviceLoginView, DeviceLoginRelayFailed, Kernel> =>
    call({ resource: ask.resource, operation: readOperationId, input: { target: ask.resource, receipt: ask.receipt, digest: ask.digest } }),
  cancel: (ask: Pick<DeviceLoginRelayAsk, 'resource' | 'receipt' | 'digest'>): Effect.Effect<DeviceLoginView, DeviceLoginRelayFailed, Kernel> =>
    call({ resource: ask.resource, operation: cancelOperationId, input: { target: ask.resource, receipt: ask.receipt, digest: ask.digest } }),
}

/**
 * The step a person on the asking machine runs: relay the start to the target its owner shared, and tell that owner one
 * login is waiting. It notifies only when a login really is waiting — a repeat of a login that already stopped answers
 * its state without a second notice, and the caller's own delivery dedupes the repeat.
 */
export const startRelayedDeviceLogin = Effect.fn('accounts device login relay')(function* (input: {
  readonly ask: DeviceLoginRelayAsk
  /** The authenticated owner to tell: the participant that holds the grant and signs the call. */
  readonly participant: string
}) {
  const view = yield* relayDeviceLogin.start(input.ask)
  if (view.state !== 'starting' && view.state !== 'waiting') return { view, notified: false }
  yield* notifyDeviceLoginWaiting({
    participant: input.participant,
    receipt: input.ask.receipt,
    account: input.ask.account,
    provider: String(input.ask.provider),
  })

  return { view, notified: true }
})
