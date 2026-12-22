import { runKind } from '@notrecode/runs/authoring'
import { Schema } from 'effect'
import { PlanRunInput, planRunKind } from './contracts.ts'
import { runPlan, type PlanSettings, PlanSteps } from './step-runner.ts'

/**
 * The `plan.run` kind: one durable run per plan, its steps in order, each proved by its own condition. The run is the
 * only state machine — its journal holds every round, receipt, refusal and park — and `plans.*` projects onto it rather
 * than keeping a second copy.
 *
 * `startOperation: 'plans.start'` is what a plan spends: a caller reaching this installation through a server needs the
 * grant, and a local caller carries none. `compensateOn` is the default (a cancelled plan; a failed one can be retried): a step that
 * declared `rollback: { _tag: 'Undo', run }` is undone newest first, which is why a plan can promise a rollback at all.
 */
export const planRun = (settings: PlanSettings = PlanSteps.settings) =>
  runKind({
    kind: planRunKind,
    description: 'A plan: ordered steps, each an attempt plus the condition that proves it, each parking for a person rather than failing the plan.',
    input: PlanRunInput,
    output: Schema.Struct({ steps: Schema.Array(Schema.Struct({ key: Schema.String, rounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })) }),
    startOperation: 'plans.start',
    run: input => runPlan(input, settings),
  })
