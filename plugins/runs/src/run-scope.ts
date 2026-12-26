import { Context, Duration, Effect, Option, Predicate, type Schedule, Schema } from 'effect'
import type { OperationDenied, ProposedChange } from '@notrecode/kernel/errors'
import { type ApprovalDecision, ApprovalMode } from './approval.ts'
import { ActivityTimedOut, type ChildRunFailed, type JournalError, RunSuspended, SkipRejected, type StaleEpoch, type WaitOutcome } from './contracts.ts'
import { describe, isRunControl, type RunControl } from './run-control.ts'
import type { RunState, WaitReason } from './run-schemas.ts'

/**
 * An error a run's seam can carry across the journal. Only its tag survives a settlement or a saga step (`describe`
 * writes `Tag: message [— hint]`), so a seam typed as any error would let a bare string or a shapeless object become a
 * run's failure reason with nothing in it to branch on.
 */
export type NamedFailure = { readonly _tag: string }

/** Where a child run stands when the parent looks: settled (with its output or reason) or still going. */
export interface ChildStatus {
  readonly state: RunState
  readonly reason: string | null
  readonly output: typeof Schema.Json.Type | null
  /** The child (or one of its children) committed an activity with a compensation. */
  readonly compensable: boolean
}

/** The driver's side of a run body: journal access fenced on the drive's claim. Built by the runs plugin per drive. */
export interface RunScopeShape {
  readonly runId: string
  /**
   * The claim epoch this drive holds: a body that keeps its own state passes it to `runs.fence` inside each write's
   * transaction, so a drive another process superseded writes nothing. 0 when nothing drives (a replay, a bench).
   */
  readonly epoch: number
  /**
   * `forward` drives the run. `compensate` replays it for a saga: committed activities return their results and
   * register their compensations, and the first uncommitted step ends the replay (`RunSuspended`). `replay`
   * (`runs.replay`) answers every step from the journal in its committed order and never runs an effect: the first
   * step that differs ends it as a divergence.
   */
  readonly mode: 'forward' | 'compensate' | 'replay'
  /** False when the installation turned run records off (`runs.records: false`): `recordStep` stores nothing. */
  readonly recording: boolean
  readonly progress: (event: {
    readonly key: string
    readonly label: string | null
    readonly phase: 'started' | 'succeeded' | 'failed'
    /** A started call its CLI answers at once and runs on its own: never waited on, so never hung. */
    readonly background?: boolean
    /** A started call's own time limit: it is not hung before this passed. */
    readonly timeoutMillis?: number
  }) => Effect.Effect<void>
  /** Forward mode: stores what a step depended on in the run record (`runs.record`). Otherwise nothing. */
  readonly record: (name: string, data: typeof Schema.Json.Type) => Effect.Effect<void>
  /**
   * Forward mode: names the AI account the run runs on from now (`notre accounts list`), shown with the run in lists. The
   * body says it each time it starts on one or moves to another. Otherwise nothing.
   */
  readonly runsOn: (account: string) => Effect.Effect<void>
  /**
   * Replay mode: compares what a step would depend on now with what it recorded; a difference ends the replay as a
   * divergence (`RunSuspended`). Otherwise nothing.
   */
  readonly verify: (name: string, data: typeof Schema.Json.Type) => Effect.Effect<void, RunControl>
  /** A replay fails with `RunSuspended` when the journal has another step at this position. */
  readonly lookup: (name: string) => Effect.Effect<Option.Option<string>, RunControl>
  /** Applies pending signals; fails with `RunSuspended` once the run is no longer running (paused, cancelled). */
  readonly boundary: Effect.Effect<void, RunControl>
  /** Completes once a cancel is recorded for this run; a body cuts in-flight work with it. Never in replay or compensate. */
  readonly stopRequested: Effect.Effect<void>
  /**
   * Whether a newer claim drives this run now (another process took it once this one's lease lapsed). A body that is cut
   * asks before it stops outside work the new drive continues. False for a cancelled run: nobody continues that.
   */
  readonly takenOver: Effect.Effect<boolean>
  /** Journals the attempt and answers whether an earlier drive left this activity cut off (`ActivityContext.cutOff`). */
  readonly started: (name: string, idempotencyKey: string, attempt: number, repeatable: boolean) => Effect.Effect<boolean, JournalError>
  readonly failed: (name: string, idempotencyKey: string, error: string, attempt: number) => Effect.Effect<void, JournalError>
  readonly commit: (name: string, idempotencyKey: string, result: string, compensable: boolean) => Effect.Effect<void, JournalError | StaleEpoch>
  /** Compensate mode only: remembers the undo of a committed activity; the engine runs them newest first after the replay. */
  readonly registerCompensation: (
    name: string,
    compensation: (context: SagaAttempt) => Effect.Effect<void, NamedFailure>,
    repeatable?: boolean,
  ) => Effect.Effect<void>
  /** The `runs.skip` value waiting for this activity, if any. */
  readonly pendingSkip: (name: string) => Effect.Effect<Option.Option<{ readonly signalId: string; readonly value: typeof Schema.Json.Type }>, JournalError>
  /** Commits a skip value as the activity's result (`skipped`), or consumes a rejected one so the run fails once. */
  readonly settleSkip: (
    name: string,
    idempotencyKey: string,
    signalId: string,
    outcome: { readonly _tag: 'Accepted'; readonly result: string } | { readonly _tag: 'Rejected'; readonly error: string },
  ) => Effect.Effect<void, JournalError | StaleEpoch>
  readonly nextApprovalKey: Effect.Effect<string>
  /**
   * Persists the wait, applies signals that already arrived, and returns the journaled decision. A rejection only
   * resumes the body when it waits with `onReject: 'return'`; otherwise it fails the run and this suspends.
   */
  readonly approval: (key: string, reason: string, onReject: ApprovalMode, request?: ApprovalRequestInput) => Effect.Effect<ApprovalDecision, RunControl>
  /**
   * Persists the same wait without leaving the body: the run shows `waitingApproval` with its card while this drive
   * keeps its lease and waits for `runs.approve` / `runs.reject` here, then journals and returns the decision (a
   * rejection included). For a body that holds something an answer cannot outlive, such as an agent CLI asking for a
   * permission mid-turn. Cancelled while it waits: `RunSuspended`. A drive that lost the run to another claim gets no
   * answer at all: it ends there, and the drive that goes on with the run asks and answers.
   *
   * `settledElsewhere` ends the same wait from another surface the person answered instead (a question the CLI asked):
   * once it succeeds, the wait is approved by whoever it names, exactly as a `runs.approve` would, and the run is back to
   * `running`. With `rejected`, it ends the wait as a `runs.reject` with that reason would: what asked is gone (the CLI
   * died with its keeper), so no answer can reach it and the card must not keep waiting.
   */
  readonly liveApproval: (
    key: string,
    reason: string,
    request: ApprovalRequestInput,
    settledElsewhere?: Effect.Effect<SettledElsewhere> | undefined,
  ) => Effect.Effect<ApprovalDecision, RunControl>
  readonly nextWaitKey: Effect.Effect<string>
  /**
   * Persists a timer or event wait and suspends (`waiting`); returns the journaled outcome once the deadline passed or
   * `runs.signal` delivered the event. A deadline already in the past returns without parking.
   */
  readonly wait: (
    key: string,
    spec: { readonly kind: 'timer' | 'event'; readonly until: number | null; readonly event: string | null; readonly reason?: WaitReason },
  ) => Effect.Effect<WaitOutcome, RunControl>
  readonly nextChildKey: Effect.Effect<string>
  /**
   * Creates the child run once (same pin and thread as this run), drives it until it settles or parks, and reports it.
   * Refused with `OperationDenied` when the caller was not granted the child kind's start operation; a drive that
   * breaks under it (its row or claim moved) is `ChildRunFailed`.
   */
  readonly child: (spec: {
    readonly childRunId: string
    readonly kind: string
    readonly input: typeof Schema.Json.Type
  }) => Effect.Effect<ChildStatus, RunControl | OperationDenied | ChildRunFailed>
  /** Parks this run until the child settles; returns at once when it already has. */
  readonly awaitChild: (childRunId: string) => Effect.Effect<void, RunControl>
  /** A completed child's saga, run as part of the parent's compensation. */
  readonly compensateChild: (childRunId: string) => Effect.Effect<void, NamedFailure>
}

export class RunScope extends Context.Service<RunScope, RunScopeShape>()('notrecode/runs/RunScope') {}

/** Set by `runs.drive` around its `runs.body` call; the body's `impl` reads it, since kernel calls carry no services. */
export const CurrentRunScope = Context.Reference<RunScopeShape | undefined>('notrecode/runs/CurrentRunScope', { defaultValue: () => undefined })

const Envelope = Schema.fromJsonString(Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }))
const decodeEnvelope = Schema.decodeUnknownEffect(Envelope)
const encodeEnvelope = Schema.encodeEffect(Envelope)

/** What the engine knows of an undo's earlier attempts. */
export interface SagaAttempt {
  readonly cutOff: boolean
  /** Why the last attempt failed, null when none did: an undo a person finished by hand reads it to go on after it. */
  readonly failure: string | null
}

type Undo<A, RC> = (result: A, context: ActivityContext & SagaAttempt) => Effect.Effect<unknown, NamedFailure, RC>

/** One journaled step of an undo; `repeatable` as for an activity. */
interface UndoStep<A, RC> {
  readonly undo: Undo<A, RC>
  readonly repeatable?: boolean
}

export interface ActivityOptions<A, E = never, RC = never> {
  /** Codec of the result: the journal stores it as JSON and a replay decodes it instead of running the effect. */
  readonly output: Schema.Codec<A, unknown>
  /** Key the side effect deduplicates itself with, so a crash between the effect and its commit cannot repeat it. Defaults to `<runId>/<name>`. */
  readonly idempotencyKey?: string
  /** Bounds each attempt; an attempt that runs longer is interrupted and fails with `ActivityTimedOut`. */
  readonly timeout?: Duration.Input
  /**
   * Runs the effect again on a typed failure (a timeout included) as long as the schedule continues, e.g.
   * `Schedule.exponential('1 second').pipe(Schedule.take(3))`. Every attempt is journaled (`started`/`failed` with its
   * number); the engine's control flow (cancel, pause, fencing) is never retried.
   */
  readonly retry?: Schedule.Schedule<unknown, E | ActivityTimedOut>
  /**
   * The saga step that undoes this activity, given its committed result. A failed or cancelled run (per its kind's
   * `compensateOn`) or `runs.compensate` runs the compensations of committed activities, newest first, each once.
   * It receives `<idempotencyKey>/compensate` so the undo can reconcile too, and `cutOff` when it cannot. A list is
   * undone in its order, each entry journaled by itself: a saga that stopped continues with the entry that stopped it.
   */
  readonly compensate?: Undo<A, RC> | ReadonlyArray<UndoStep<A, RC>>
  /**
   * The effect may run twice as its plugin declares it now (`repeatable(operation)`). Each start journals it, so an
   * attempt whose end was lost runs again unasked only when that start and this one both say so; otherwise the effect
   * reads `cutOff`. Default false.
   */
  readonly repeatable?: boolean
  /**
   * `runs.replay` only: recomputes from the committed result what this step depended on (its prompt, tool definitions,
   * model), in the shape the effect stored with `recordStep(name, …)`; only the keys it returns are compared. It must
   * only read. Never runs in a forward drive, so it costs nothing there.
   */
  readonly replayCheck?: (committed: A) => Effect.Effect<typeof Schema.Json.Type, NamedFailure, RC>
}

interface ActivityContext {
  readonly idempotencyKey: string
  /**
   * An earlier drive started this activity, its end was never journaled (a crash, a kill) and it is not `repeatable`:
   * its effect may have happened. An effect that cannot reconcile on the key reads this and reports it instead of
   * running again.
   */
  readonly cutOff: boolean
}

/** The effect, or a function of its context for effects that reconcile (tool calls, payments, appends). */
export type ActivityEffect<A, E, R> = Effect.Effect<A, E, R> | ((context: ActivityContext) => Effect.Effect<A, E, R>)

/**
 * A journaled step of a run body. `name` is unique within the run. On replay a committed activity returns its
 * journaled result without running; otherwise pending signals apply first (cancel and pause take effect here), then the
 * effect runs and its result is committed. A crash between the effect and its commit runs it again with the same
 * idempotency key: the effect must reconcile on it. A `runs.skip` value, when one waits, replaces the effect.
 */
export const activity = <A, E, R, RC = never>(
  name: string,
  effect: ActivityEffect<A, E, R>,
  options: ActivityOptions<A, E, RC>,
): Effect.Effect<A, E | RunControl | ActivityTimedOut | SkipRejected, R | RC | RunScope> =>
  Effect.gen(function* () {
    const scope = yield* RunScope
    const idempotencyKey = options.idempotencyKey ?? `${scope.runId}/${name}`
    const codec = Schema.toCodecJson(options.output)
    const register = (result: A) => {
      const { compensate } = options
      if (compensate === undefined || scope.mode !== 'compensate') return Effect.void
      const undos = Predicate.isFunction(compensate)
        ? [{ name, undo: compensate, repeatable: false, key: `${idempotencyKey}/compensate` }]
        : compensate.map(({ undo, repeatable = false }, index) => ({
            name: `${name}:${index + 1}`,
            undo,
            repeatable,
            key: `${idempotencyKey}/compensate-${index + 1}`,
          }))
      return Effect.flatMap(Effect.context<RC>(), context =>
        // The saga runs the newest registration first, so a list goes in backwards to run in its own order.
        Effect.forEach(
          undos.toReversed(),
          each =>
            scope.registerCompensation(
              each.name,
              attempt =>
                Effect.asVoid(
                  Effect.provideContext(
                    Effect.suspend(() => each.undo(result, { idempotencyKey: each.key, ...attempt })),
                    context,
                  ),
                ),
              each.repeatable,
            ),
          { discard: true },
        ),
      )
    }
    const committed = yield* scope.lookup(name)
    if (Option.isSome(committed)) {
      const envelope = yield* Effect.orDie(decodeEnvelope(committed.value))
      const value = yield* Effect.orDie(Schema.decodeUnknownEffect(codec)(envelope.value))
      yield* register(value)
      if (scope.mode === 'replay' && options.replayCheck !== undefined) {
        const now = yield* Effect.result(options.replayCheck(value))
        yield* scope.verify(name, now._tag === 'Success' ? now.success : { unavailable: describe(now.failure) })
      }
      return value
    }
    // A saga or debug replay ends at the first step that never committed: nothing after it ran, and nothing runs now.
    if (scope.mode !== 'forward') return yield* new RunSuspended()
    yield* scope.boundary
    const skip = yield* scope.pendingSkip(name)
    if (Option.isSome(skip)) {
      const decoded = yield* Effect.result(Schema.decodeUnknownEffect(codec)(skip.value.value))
      if (decoded._tag === 'Failure') {
        const message = `runs.skip value for ${name} does not match its output: ${decoded.failure.message}`
        yield* scope.settleSkip(name, idempotencyKey, skip.value.signalId, { _tag: 'Rejected', error: message })
        return yield* new SkipRejected({ runId: scope.runId, activity: name, message })
      }
      const result = yield* Effect.orDie(encodeEnvelope({ value: skip.value.value }))
      yield* scope.settleSkip(name, idempotencyKey, skip.value.signalId, { _tag: 'Accepted', result })
      return decoded.success
    }
    let attempt = 0
    const once = Effect.suspend(() => {
      const current = ++attempt
      const bounded = (run: Effect.Effect<A, E, R>) =>
        options.timeout === undefined
          ? run
          : Effect.timeoutOrElse(run, {
              duration: options.timeout,
              orElse: () => {
                const timeoutMillis = Duration.toMillis(Duration.fromInputUnsafe(options.timeout ?? 0))
                return Effect.fail(
                  new ActivityTimedOut({
                    activity: name,
                    timeoutMillis,
                    attempt: current,
                    message: `activity ${name} timed out after ${timeoutMillis} ms (attempt ${current})`,
                  }),
                )
              },
            })
      // Journaling an attempt is not a failure of the attempt: a journal error here is a defect, so `retry` only sees the effect's errors.
      return Effect.flatMap(Effect.orDie(scope.started(name, idempotencyKey, current, options.repeatable === true)), cutOff =>
        bounded(Effect.isEffect(effect) ? effect : effect({ idempotencyKey, cutOff })).pipe(
          Effect.tapError(error => (isRunControl(error) ? Effect.void : Effect.orDie(scope.failed(name, idempotencyKey, describe(error), current)))),
        ),
      )
    })
    const result: A = options.retry === undefined ? yield* once : yield* Effect.retry(once, { schedule: options.retry, while: error => !isRunControl(error) })
    const encoded = yield* Effect.orDie(Effect.flatMap(Schema.encodeUnknownEffect(codec)(result), value => encodeEnvelope({ value })))
    yield* scope.commit(name, idempotencyKey, encoded, options.compensate !== undefined)

    return result
  }).pipe(Effect.withSpan('run activity', { attributes: { name } }))

/**
 * Waits for a human approval inside a run body. The wait is persisted (`waitingApproval`) and the run suspends; a
 * `runs.approve` from any process resumes it and this returns the approver. `key` names the wait across replays; it
 * defaults to the position of the call in the body, which is stable as long as the body is deterministic.
 *
 * `onReject` decides what a rejection does. The default (`'fail'`) fails the run, and `runs.retry` asks again. With
 * `'return'` the rejection is journaled and the call returns `{ _tag: 'Rejected', by, reason? }` instead, so the body
 * can tell a model or an operator and keep going; a replay returns the same decision without asking again.
 */
export interface AwaitApprovalOptions {
  readonly key?: string
  readonly onReject?: ApprovalMode
  /** The tool call the approval is for: the wait shows its tool, agent and directory and binds to its digest (M6). */
  readonly request?: ApprovalRequestInput
}

/** How a live wait ended on another surface: approved by `by`, or rejected by `by` with the reason in `rejected`. */
export interface SettledElsewhere {
  readonly by: string
  readonly rejected?: string
}

/** The tool call an approval is asked for, before the run digests it. */
export interface ApprovalRequestInput {
  readonly tool: string
  readonly input: Schema.Json
  readonly cwd: string | null
  readonly agent: string | null
  /** The AI account the run spends, when known (`notre accounts list`); absent or null: no named account. */
  readonly account?: string | null | undefined
  /** The call's id in the thread, when it has one; no part of the digest. */
  readonly callId?: string | undefined
  /** The body asks again for the next call whatever is answered, so the card offers this call only. */
  readonly once?: boolean | undefined
  /** What a yes would change, when the guard described it. Its yes is for this one call, and the wait ends by itself after a day. */
  readonly change?: ProposedChange | undefined
}

export function awaitApproval(
  reason: string,
  options?: AwaitApprovalOptions & { readonly onReject?: 'fail' },
): Effect.Effect<{ readonly by: string }, RunControl, RunScope>
export function awaitApproval(
  reason: string,
  options: AwaitApprovalOptions & { readonly onReject: 'return' },
): Effect.Effect<ApprovalDecision, RunControl, RunScope>
/**
 * `live`: asks while the body keeps running (`RunScopeShape.liveApproval`), for a body holding something an answer
 * cannot outlive, such as an agent CLI's permission request. The card and inbox entry are an ordinary approval's, the
 * decision is journaled under the key so a replay never asks twice, and a rejection is returned, never a failed run.
 */
export function awaitApproval(
  reason: string,
  options: {
    readonly key: string
    readonly request: ApprovalRequestInput
    readonly live: true
    readonly settledElsewhere?: Effect.Effect<SettledElsewhere> | undefined
  },
): Effect.Effect<ApprovalDecision, RunControl, RunScope>
export function awaitApproval(
  reason: string,
  options: AwaitApprovalOptions & { readonly live?: true; readonly settledElsewhere?: Effect.Effect<SettledElsewhere> | undefined } = {},
): Effect.Effect<ApprovalDecision | { readonly by: string }, RunControl, RunScope> {
  return Effect.gen(function* () {
    const scope = yield* RunScope
    const key = options.key === undefined ? yield* scope.nextApprovalKey : `approval:${options.key}`
    if (options.live === true && options.request !== undefined) return yield* scope.liveApproval(key, reason, options.request, options.settledElsewhere)
    const onReject = options.onReject ?? 'fail'
    const decision = yield* scope.approval(key, reason, onReject, options.request)

    if (onReject === 'return') return decision
    return decision._tag === 'Approved' ? { by: decision.by } : decision
  })
}
