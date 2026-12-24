import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { Duration, Effect, Schema } from 'effect'
import { type JournaledStep, RunBodyFailed, RunKindInfo, runsBody, runsForkInput, runsKinds } from './contracts.ts'
import { describe, isRunControl } from './run-control.ts'
import { CurrentRunScope, type NamedFailure, RunScope } from './run-scope.ts'

interface KindInfoFields {
  kind: string
  description: string
  compensateOn?: ReadonlyArray<'failed' | 'cancelled'>
  timeoutMillis?: number
  startOperation?: string | null
  ownerOnly?: boolean
  repinOnDrift?: boolean
  worksInThread?: boolean
}

/** The `runs.kinds` entry of a kind: only the fields it set, so an absent timeout stays absent. */
const kindInfo = (definition: {
  readonly kind: string
  readonly description: string
  readonly compensateOn?: ReadonlyArray<'failed' | 'cancelled'>
  readonly timeout?: Duration.Input
  readonly startOperation?: string | null
  readonly ownerOnly?: boolean
  readonly repinOnDrift?: boolean
  readonly worksInThread?: boolean
}): typeof RunKindInfo.Type => {
  const info: KindInfoFields = { kind: definition.kind, description: definition.description }
  if (definition.compensateOn !== undefined) info.compensateOn = [...definition.compensateOn]
  if (definition.timeout !== undefined) info.timeoutMillis = Duration.toMillis(Duration.fromInputUnsafe(definition.timeout))
  if (definition.startOperation !== undefined) info.startOperation = definition.startOperation
  if (definition.ownerOnly === true) info.ownerOnly = true
  if (definition.repinOnDrift === true) info.repinOnDrift = true
  if (definition.worksInThread === true) info.worksInThread = true
  return info
}

/**
 * Registers a run kind: `runs.start { kind }` runs `run` as a durable body. Put the result in a plugin's setup. The body
 * may use `activity`, `awaitApproval`, `awaitTimer`, `awaitEvent` and `runChild`; any other failure fails the run with its message, and `runs.retry` replays it.
 */
export const runKind = <I, O, E>(definition: {
  readonly kind: string
  readonly description: string
  readonly input: Schema.Codec<I, unknown>
  readonly output: Schema.Codec<O, unknown>
  /**
   * The states that start the saga on their own when a committed activity declared `compensate` (default both).
   * `['cancelled']` keeps a failed run retryable; `[]` leaves every saga to an explicit `runs.compensate`.
   */
  readonly compensateOn?: ReadonlyArray<'failed' | 'cancelled'>
  /**
   * The operation a caller must be granted to start this kind. Every kind declares it, because starting one may spend
   * the owner's resources (model calls, a machine, a workspace): name the operation a user would call to start it
   * (`agent.turn` uses `agent.run`, provisioning uses `compute.provision`), or `null` for a kind that spends nothing and
   * any caller the server exposes `runs.start` to may start.
   *
   * Leaving it out is undeclared, and a caller that reached this installation through a server is refused (fail closed):
   * a missing declaration never silently becomes public, so a new kind has to say what it costs. A local caller (the
   * person at the keyboard) carries no grant and can start anything.
   */
  readonly startOperation?: string | null
  /**
   * Only the installation owner may start, re-drive or spawn this kind: the person at this keyboard or the owner's own
   * session. No grant covers it, so a paired device, a token, an agent, a trigger or a delegation is refused even when
   * granted `runs.start` and the start operation.
   */
  readonly ownerOnly?: boolean
  /**
   * Recovery after a restart, and an explicit resume or retry, continue a run of this kind on the current plugins even
   * when a plugin it depends on is gone (its kind's plugin, or one its steps called), instead of failing it with the
   * `runs retry --re-pin` command. A plugin it never called does not stop it either way. Declare it only for a kind
   * whose body does not depend on the code it started on, such as a wait for an event the current plugins still deliver, or
   * one that re-attaches to work running outside the server, such as an external agent's CLI turn.
   */
  readonly repinOnDrift?: boolean
  /**
   * The body works as its thread's agent: the thread's folder, settings and approvals, whoever started it (an agent
   * turn). Its run belongs to the project of the thread, so only that project's settings hold it and that project's
   * runtime recovers it. Declare it only for a body that uses nothing of its caller's folder; without it a run belongs
   * to the project its caller works in.
   */
  readonly worksInThread?: boolean
  /** Default run timeout; `runs.start { timeoutMillis }` overrides it. A run past it is cancelled. */
  readonly timeout?: Duration.Input
  readonly run: (input: I) => Effect.Effect<O, E, RunScope | Kernel>
  /**
   * `runs.fork`: the input of a "what if" branch that keeps `kept` (the first steps of `journal`) and runs the rest
   * live. Without it a fork reuses the input and thread. An agent turn forks its thread here, so the branch never
   * posts into the original one.
   */
  readonly fork?: (context: {
    readonly input: I
    readonly threadId: string | null
    readonly kept: ReadonlyArray<JournaledStep>
    readonly journal: ReadonlyArray<JournaledStep>
  }) => Effect.Effect<{ readonly input: I; readonly threadId: string | null }, NamedFailure, Kernel>
}): ReadonlyArray<Contribution> => {
  const decodeInput = Schema.decodeUnknownEffect(Schema.toCodecJson(definition.input))
  const encodeOutput = Schema.encodeUnknownEffect(Schema.toCodecJson(definition.output))
  const encodeInput = Schema.encodeUnknownEffect(Schema.toCodecJson(definition.input))
  const toJson = Schema.decodeUnknownEffect(Schema.Json)
  return [
    contribute(runsBody).impl({
      name: definition.kind,
      match: { keys: [definition.kind] },
      run: body =>
        Effect.gen(function* () {
          const scope = yield* CurrentRunScope
          if (scope === undefined) return yield* Effect.die(`runs.body ${definition.kind} called outside runs.drive`)
          const input = yield* Effect.mapError(
            decodeInput(body.input),
            error => new RunBodyFailed({ message: `invalid input for ${definition.kind}: ${error.message}` }),
          )
          const output = yield* definition.run(input).pipe(
            Effect.provideService(RunScope, scope),
            Effect.mapError(error => (isRunControl(error) ? error : new RunBodyFailed({ message: describe(error) }))),
          )
          return yield* Effect.flatMap(encodeOutput(output), toJson).pipe(
            Effect.mapError(error => new RunBodyFailed({ message: `invalid output of ${definition.kind}: ${error.message}` })),
          )
        }).pipe(Effect.catchDefect(defect => Effect.fail(new RunBodyFailed({ message: `defect: ${describe(defect)}` })))),
    }),
    ...(definition.fork === undefined
      ? []
      : [
          contribute(runsForkInput).impl({
            name: definition.kind,
            match: { keys: [definition.kind] },
            run: request =>
              Effect.gen(function* () {
                const input = yield* decodeInput(request.input)
                const forked = yield* (
                  definition.fork?.({ input, threadId: request.threadId, kept: request.kept, journal: request.journal }) ??
                  Effect.succeed({ input, threadId: request.threadId })
                )
                const encoded = yield* Effect.flatMap(encodeInput(forked.input), toJson)

                return { input: encoded, threadId: forked.threadId }
              }).pipe(Effect.mapError(error => new RunBodyFailed({ message: `${definition.kind} could not fork: ${describe(error)}` }))),
          }),
        ]),
    contribute(runsKinds).finalize({
      name: definition.kind,
      map: kinds => Effect.succeed([...kinds, kindInfo(definition)]),
    }),
  ]
}
