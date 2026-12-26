import {
  CallerGrant,
  callerIsPerson,
  CallerOwner,
  CallerSession,
  type CallerSessionShape,
  CurrentInvocation,
  type Invocation,
} from '@notrecode/kernel/invocation'
import { OperationDenied } from '@notrecode/kernel/errors'
import { runKind, RunScope } from '@notrecode/runs/authoring'
import { Effect, Option, Schema } from 'effect'
import { PlanRunInput, planRunKind, type PlansStorageFailure, PlansRefused } from './contracts.ts'
import type { PlanStarter } from './store.ts'
import { ContinuedByPerson, runPlan, type PlanSettings, StartRoute } from './step-runner.ts'

/** A plan acts as itself, for whoever started it: the same shape an automation's actions have. */
const invocationOf = (input: { readonly plan: typeof PlanRunInput.Type; readonly starter: PlanStarter }): Invocation => ({
  participant: { id: `plan:${input.plan.planId}`, kind: 'automation', onBehalfOf: input.starter.participant },
  scope: { thread: input.plan.threadId },
  correlationId: `plan:${input.plan.planId}`,
})

/** What stands for the session a plan was started from: that one may be gone, so it vouches for nothing. */
const endedSession: CallerSessionShape = {
  source: {},
  connection: undefined,
  check: operationId =>
    Effect.fail(
      new OperationDenied({
        operationId,
        reason: 'a plan step has no live session',
        by: 'plans',
        hint: `Call ${operationId} yourself, from the session the plan was started from.`,
      }),
    ),
}

/**
 * Runs `body` for the plan's starter, whoever drives the run now: the one who started it, somebody who approved, continued,
 * resumed or cancelled it, a timer, or the installation after a restart. None of them lends the plan their rights.
 */
const forStarter =
  (input: { readonly plan: typeof PlanRunInput.Type; readonly starter: PlanStarter }) =>
  <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(callerIsPerson, person =>
      body.pipe(
        Effect.provideService(CurrentInvocation, invocationOf(input)),
        Effect.provideService(CallerOwner, false),
        Effect.provideService(CallerGrant, input.starter.grant === null || input.starter.rooted ? undefined : new Set(input.starter.grant)),
        Effect.provideService(CallerSession, input.starter.rooted ? undefined : endedSession),
        Effect.provideService(ContinuedByPerson, person),
        Effect.provideService(StartRoute, input.starter.route),
      ),
    )

/**
 * The `plan.run` kind: one durable run per plan, its steps in order, each proved by its own condition. The run is the
 * only state machine — its journal holds every round, receipt, refusal and park — and `plans.*` projects onto it rather
 * than keeping a second copy. Its steps act for the plan's starter, which only `plans.start` records.
 *
 * `startOperation: 'plans.start'` is what a plan spends: a caller reaching this installation through a server needs the
 * grant, and a local caller carries none. `compensateOn` is the default (a cancelled plan; a failed one can be retried): a step that
 * declared `rollback: { _tag: 'Undo', run }` is undone newest first, which is why a plan can promise a rollback at all.
 */
export const planRun = (options: {
  readonly settings: PlanSettings
  readonly starterOf: (plan: { readonly id: string; readonly runId: string }) => Effect.Effect<Option.Option<PlanStarter>, PlansStorageFailure>
}) =>
  runKind({
    kind: planRunKind,
    description: 'A plan: ordered steps, each an attempt plus the condition that proves it, each parking for a person rather than failing the plan.',
    input: PlanRunInput,
    output: Schema.Struct({ steps: Schema.Array(Schema.Struct({ key: Schema.String, rounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })) }),
    startOperation: 'plans.start',
    run: Effect.fn('plan body')(function* (plan) {
      const { runId } = yield* RunScope
      const starter = yield* options.starterOf({ id: plan.planId, runId })
      if (Option.isNone(starter))
        return yield* new PlansRefused({
          message: `run ${runId} is not a plan that plans.start started, so nobody is known to run its steps for`,
          hint: 'Start the plan with plans.start (notre plans start).',
        })

      return yield* runPlan(plan, options.settings).pipe(forStarter({ plan, starter: starter.value }))
    }),
  })
