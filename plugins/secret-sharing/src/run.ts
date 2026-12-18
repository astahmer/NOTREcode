import { openEnvelope } from '@notrecode/drop/seal'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Context, Duration, Effect, Fiber, Option, Redacted, Schema, Stream } from 'effect'
import { Aead, Kdf, KeyAgreement, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SealedSecret, SharingFailure, secretsShareLease, secretsShareResolve } from './contracts.ts'
import { makeMasker } from './mask.ts'

/**
 * The worker side, `op run`-shaped: make a key for this run only, ask the owner machine for the run's secrets over the
 * signed peer channel, open them in memory, start the program with them in its environment and nowhere else, mask them
 * in its output, and stop it when its lease ends. An unreachable owner is waited for; nothing is ever cached.
 */

const failure = (reason: SharingFailure['reason'], message: string, hint: string) => new SharingFailure({ reason, message, hint })

const ResolveAnswer = Schema.decodeUnknownOption(Schema.Struct({ lease: Schema.String, expiresAt: Schema.Int, sealed: Schema.Array(SealedSecret) }))
const LeaseAnswer = Schema.decodeUnknownOption(Schema.Struct({ live: Schema.Boolean }))

/** The peer client's error, or the owner's own refusal it carries (`PeerCallFailed.error`: message and hint). */
const PeerFault = Schema.Struct({ _tag: Schema.String, error: Schema.optionalKey(Schema.Struct({ message: Schema.String, hint: Schema.String })) })
type PeerFault = typeof PeerFault.Type

/** A call by id wraps the peer client's error in `OperationFailed`; the inner error is what decides. */
const decodeFault = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ _tag: Schema.Literal('OperationFailed'), operationId: Schema.String, error: PeerFault }), PeerFault]),
)

const faultOf = (decoded: Option.Option<{ readonly _tag: string; readonly operationId: string; readonly error: PeerFault } | PeerFault>) =>
  Option.map(decoded, fault => ('operationId' in fault ? fault.error : fault))

const isUnreachable = (fault: Option.Option<PeerFault>) => Option.isSome(fault) && fault.value._tag === 'HostUnreachable'

/** The owner's own refusal (no grant, not owner-rooted…) carries its message and hint back to the person here. */
const refusalOf = (fault: Option.Option<PeerFault>) => {
  if (Option.isSome(fault) && fault.value.error !== undefined) return failure('owner-refused', fault.value.error.message, fault.value.error.hint)
  return failure(
    'owner-refused',
    `the owner machine refused the request (${Option.isSome(fault) ? fault.value._tag : 'unknown error'})`,
    'Check that secret-sharing is enabled on the owner machine (`notre plugins enable secret-sharing`) and that it knows this machine, then retry.',
  )
}

/**
 * Calls the owner until it answers: an unreachable owner is retried every `retryMs` until `waitMs` ran out, and a refusal
 * fails at once. Answers the result and how many attempts found the owner unreachable.
 */
export const untilOwnerAnswers = Effect.fn('secret owner wait')(function* <A, E, R>(options: {
  readonly call: Effect.Effect<A, E, R>
  readonly retryMs: number
  readonly waitMs: number
}) {
  const deadline = (yield* Clock.currentTimeMillis) + options.waitMs
  let waited = 0
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each attempt waits for the previous one: a retry loop, not a fan-out
  while (true) {
    const attempt = yield* Effect.result(options.call)
    if (attempt._tag === 'Success') return { value: attempt.success, waited }
    const fault = faultOf(decodeFault(attempt.failure))
    if (!isUnreachable(fault)) return yield* refusalOf(fault)
    waited += 1
    yield* Effect.annotateCurrentSpan({ waiting: 'waiting for owner machine', attempts: waited })
    if ((yield* Clock.currentTimeMillis) + options.retryMs > deadline)
      return yield* failure(
        'owner-unreachable',
        `waiting for owner machine: it did not answer after ${waited} attempts`,
        'Start NOTREcode on the owner machine (`notre serve`) and check this machine reaches it, then run the command again. No value is cached here.',
      )
    yield* Effect.sleep(Duration.millis(options.retryMs))
  }
})

/** The participant a run is rooted at: the first in its `onBehalfOf` chain. */
const rootOf = (participant: Participant): Participant => (participant.onBehalfOf === undefined ? participant : rootOf(participant.onBehalfOf))

const outputLimit = 64_000

const keep = (text: string) => (text.length > outputLimit ? text.slice(-outputLimit) : text)

export interface RunDeps {
  readonly crypto: Context.Context<KeyAgreement.KeyAgreement | Kdf.Kdf | Aead.Aead | SecureRandom.SecureRandom>
  readonly retryMs: number
  readonly defaultWaitMs: number
  readonly leaseCheckMs: number
}

/**
 * One resolution from the owner machine: a key made for this call only, the resolve over the signed peer channel, and
 * every envelope opened in memory. Answers the values by alias, the lease and how often the owner was unreachable.
 */
export const askOwner = Effect.fn('secret owner ask')(function* (request: {
  readonly crypto: RunDeps['crypto']
  readonly owner: string
  readonly scope: string
  readonly secrets: ReadonlyArray<string>
  readonly run: { readonly id: string; readonly owner: string }
  readonly retryMs: number
  readonly waitMs: number
}) {
  const kernel = yield* Kernel
  const random = Context.get(request.crypto, SecureRandom.SecureRandom)
  const agreement = Context.get(request.crypto, KeyAgreement.KeyAgreement)
  const privateRaw = yield* random.randomBytes(32)
  const privateKey = yield* KeyAgreement.privateKey(KeyAgreement.x25519, privateRaw).pipe(Effect.orDie)
  const publicKey = yield* agreement.publicKeyOf(privateKey).pipe(Effect.orDie)
  const key = Base64Url.encode(yield* KeyAgreement.toBytes(publicKey).pipe(Effect.orDie))
  const secrets = [...new Set(request.secrets)]

  const asked = yield* untilOwnerAnswers({
    call: kernel.invokeEncoded('peers.ask', {
      url: request.owner,
      operation: secretsShareResolve.id,
      input: { secrets, scope: request.scope, run: request.run, key },
    }),
    retryMs: request.retryMs,
    waitMs: request.waitMs,
  })
  const answer = ResolveAnswer(asked.value)
  if (Option.isNone(answer))
    return yield* failure('owner-refused', 'the owner machine answered a shape this version cannot read', 'Update NOTREcode on both machines, then retry.')
  const privateText = Base64Url.encode(privateRaw)
  const values = new Map<string, string>()
  yield* Effect.forEach(
    answer.value.sealed,
    each =>
      Effect.map(
        // The key exists only in this call's memory, so only envelopes sealed for this call open with it.
        openEnvelope({ privateKey: privateText, envelope: each.envelope }).pipe(
          Effect.provide(request.crypto),
          Effect.mapError(error => failure('invalid', error.message, error.hint)),
        ),
        bytes => values.set(each.secret, new TextDecoder().decode(bytes)),
      ),
    { discard: true },
  )
  const missing = secrets.filter(secret => !values.has(secret))
  if (missing.length > 0)
    return yield* failure(
      'owner-refused',
      `the owner machine did not send ${missing.join(', ')}`,
      'Retry; if it repeats, check the grants on the owner machine.',
    )

  return { lease: answer.value.lease, values, waited: asked.waited }
})

export const makeRun = (deps: RunDeps) =>
  Effect.fn('secret run')(function* (input: {
    readonly owner: string
    readonly scope: string
    readonly secrets: ReadonlyArray<{ readonly secret: string; readonly env?: string }>
    readonly command: ReadonlyArray<string>
    readonly cwd?: string
    readonly waitMs?: number
  }) {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const random = Context.get(deps.crypto, SecureRandom.SecureRandom)
    const { lease, values, waited } = yield* askOwner({
      crypto: deps.crypto,
      owner: input.owner,
      scope: input.scope,
      secrets: input.secrets.map(each => each.secret),
      run: { id: `run_${Base64Url.encode(yield* random.randomBytes(9))}`, owner: rootOf(invocation.participant).id },
      retryMs: deps.retryMs,
      waitMs: input.waitMs ?? deps.defaultWaitMs,
    })

    const env: Record<string, Redacted.Redacted<string>> = {}
    for (const each of input.secrets) env[each.env ?? each.secret] = Redacted.make(values.get(each.secret) ?? '')
    const known = [...values].map(([name, value]) => ({ name, value }))
    const program = input.command[0] ?? ''

    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner
          .spawn(ChildProcess.make(program, input.command.slice(1), { cwd: input.cwd, env, extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }))
          .pipe(
            Effect.mapError(error =>
              failure('invalid', `could not start ${program}: ${error.message}`, 'Check the command and that it is installed on this machine.'),
            ),
          )
        const drain = (stream: Stream.Stream<Uint8Array, unknown>) => {
          const masker = makeMasker(known)
          let text = ''
          return Stream.runForEach(Stream.decodeText(stream), chunk => Effect.sync(() => (text = keep(text + masker.push(chunk))))).pipe(
            Effect.ignore,
            Effect.map(() => keep(text + masker.flush())),
          )
        }
        const finished = Effect.all([Effect.result(handle.exitCode), drain(handle.stdout), drain(handle.stderr)], { concurrency: 'unbounded' })
        const leaseEnded = Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one lease check per interval while the process lives
          while (true) {
            yield* Effect.sleep(Duration.millis(deps.leaseCheckMs))
            const checked = yield* Effect.result(kernel.invokeEncoded('peers.ask', { url: input.owner, operation: secretsShareLease.id, input: { lease } }))
            // An unreachable owner does not end a lease: only its own answer does.
            if (checked._tag === 'Failure' && isUnreachable(faultOf(decodeFault(checked.failure)))) continue
            const live = checked._tag === 'Success' ? LeaseAnswer(checked.success) : Option.none()
            if (Option.isNone(live) || !live.value.live) return 'lease-ended' as const
          }
        })
        const watcher = yield* Effect.forkScoped(leaseEnded)
        const raced = yield* Effect.raceFirst(
          Effect.map(finished, done => ({ _tag: 'done' as const, done })),
          Effect.map(Fiber.join(watcher), () => ({ _tag: 'ended' as const })),
        )

        if (raced._tag === 'ended') return { exitCode: null, stdout: '', stderr: '', stoppedBy: 'lease-ended' as const }
        const [exit, stdout, stderr] = raced.done
        return { exitCode: exit._tag === 'Success' ? Number(exit.success) : null, stdout, stderr, stoppedBy: null }
      }),
    )

    values.clear()
    return { ...outcome, lease, waited }
  })
