import { readClauses } from '@notrecode/kernel/clause-reader'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { type RunControl, awaitEvent, RunScope } from '@notrecode/runs/authoring'
import { Template } from '@notrecode/triggers/template'
import { Duration, Effect, Schema } from 'effect'
import { ConditionProbes } from './condition-probes.ts'
import { type Condition, PlanKeys, type PlanRunInput, type Step } from './contracts.ts'

/**
 * What makes a step done, evaluated for one round: `Checks` runs the project's declared checks and reads the receipt,
 * `Guard` evaluates a stored guard with no model, `Judge` asks the decision seam, `Approval` parks on a person, `Event` waits for a `runs.signal` delivery. Each outcome
 * says whether the step is done and what to show for it — a receipt id, an approver, a reason — never a bare boolean.
 *
 * Two outcomes are not "the work failed": `Unavailable` is a condition this installation cannot run (no declared
 * checks, no judge model, the plugin not loaded) and `Expired` is a wait whose deadline passed. Both park the step, so a
 * plan never loses its work to a missing plugin or a quiet webhook; `plans.extend` continues it once that is fixed.
 */

/** What one round's condition said; it is journaled, so a replay reads it instead of checking again. */
export const ConditionOutcome = Schema.Union([
  Schema.TaggedStruct('Passed', { reason: Schema.String, receiptId: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Failed', { reason: Schema.String, receiptId: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Rejected', { by: Schema.String, reason: Schema.String }),
  Schema.TaggedStruct('Unavailable', { reason: Schema.String, hint: Schema.String }),
  Schema.TaggedStruct('Expired', { reason: Schema.String }),
])
export type ConditionOutcome = typeof ConditionOutcome.Type

const failed = (reason: string, receiptId: string | null): ConditionOutcome => ({ _tag: 'Failed', reason, receiptId })

/** `done means checks passed`: run the declared checks, then read whether the receipt still holds on this revision. */
const checksOutcome = (input: { readonly plan: PlanRunInput; readonly condition: Extract<Condition, { _tag: 'Checks' }> }) =>
  Effect.map(
    ConditionProbes.checks({ threadId: input.plan.threadId, checks: input.condition.checks, retries: 0, retryFailed: false }),
    (probe): ConditionOutcome => {
      if (probe._tag === 'Passed') return { _tag: 'Passed', reason: probe.reason, receiptId: probe.receiptId }
      if (probe._tag === 'Failed') return failed(probe.reason, probe.receiptId)

      return {
        _tag: 'Unavailable',
        reason: probe.reason,
        hint: probe.hint ?? 'Load the project-checks built-in and declare the checks (notre checks list), then continue the plan with plans.extend.',
      }
    },
  )

/**
 * `met` passes; `unmet` fails with its residual; `unknown` fails with what could not be read, so the round runs and the
 * guard is asked again, never passed on a guess. A guard that is gone or a guards plugin that is not loaded parks the step.
 */
const guardOutcome = (condition: Extract<Condition, { _tag: 'Guard' }>) =>
  Effect.map(ConditionProbes.guard(condition.guardId), (probe): ConditionOutcome => {
    if (probe._tag === 'Unavailable')
      return {
        _tag: 'Unavailable',
        reason: probe.reason,
        hint: 'Load the guards built-in (notre plugins enable guards), or read the guard with notre guards get and fix it, then continue the plan with plans.extend.',
      }
    if (probe.status === 'met') return { _tag: 'Passed', reason: `${probe.named} is met`, receiptId: null }

    return failed(`${probe.named} is ${probe.status}: ${probe.lines.slice(0, 5).join('; ')}`, null)
  })

/** A judge that answers anything but `pass` is not a pass: it is a fail with its reason, never a silent skip. */
const judgeOutcome = (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly condition: Extract<Condition, { _tag: 'Judge' }>
  readonly evidence: string
}) =>
  Effect.map(
    ConditionProbes.judge({
      question: `Is step "${input.step.key}" of the plan "${input.plan.definition.title}" done?`,
      criteria: input.condition.criteria,
      evidence: input.evidence,
      model: input.condition.model,
      timeout: null,
    }),
    (probe): ConditionOutcome => {
      if (probe._tag === 'Unavailable')
        return {
          _tag: 'Unavailable',
          reason: probe.reason,
          hint: 'A Judge step needs the decide built-in and a model (notre models use or agent-loop.modelRoute), then continue the plan with plans.extend.',
        }

      return probe.verdict === 'pass' ? { _tag: 'Passed', reason: probe.reason, receiptId: null } : failed(probe.reason, null)
    },
  )

/** The round's declared action that did not end well: `error` says why it failed, null when its result was lost and nobody knows whether it happened. */
export interface Stopped {
  readonly action: number
  readonly of: number
  readonly error: string | null
}

const stoppedWarning = ({ action, of, error }: Stopped) =>
  error === null
    ? `The work before this approval was cut off and may be half done: the server stopped during action ${action} of ${of} and its result was lost. It was not run again, so check what it left behind before you approve.`
    : `The work before this approval did not finish: action ${action} of ${of} failed. Check what is missing before you approve. ${error}`

/**
 * A person decides. The wait is keyed per step and attempt (`plan.<planId>.<stepKey>`), so `plans.approve` finds which
 * step waits and who was named, and a gate a person rejected is asked again under the next attempt's key. `return` is
 * what keeps a rejection in the plan: the wait ends with a refusal the step records, it never fails the run.
 */
const approvalOutcome = Effect.fn('approval outcome')(function* (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly condition: Extract<Condition, { _tag: 'Approval' }>
  readonly attempt: number
  readonly stopped: Stopped | null
}) {
  const scope = yield* RunScope
  const asked = input.condition.note ?? `Step "${input.step.title ?? input.step.key}" waits for a person (${input.condition.reason ?? 'plan approval'}).`
  // First, because a list row shows only a reason's first line.
  const reason = input.stopped === null ? asked : `${stoppedWarning(input.stopped)}\n${asked}`
  // The gate binds like a tool call (multiplayer M6): an approve names the digest of the plan, step and attempt it read.
  const request = { tool: 'plans.step', input: { plan: input.plan.planId, step: input.step.key, attempt: input.attempt, reason }, cwd: null, agent: null }
  const decision = yield* scope.approval(PlanKeys.approvalKeyOf(input.plan.planId, input.step.key, input.attempt), reason, 'return', request)

  return decision._tag === 'Approved'
    ? ({ _tag: 'Passed', reason: `approved by ${decision.by}`, receiptId: null } satisfies ConditionOutcome)
    : ({
        _tag: 'Rejected',
        by: decision.by,
        reason: decision.reason ?? `${decision.by} rejected the plan approval`,
      } satisfies ConditionOutcome)
})

/**
 * Something outside says the step is done: one wait per delivery, its `where` matched against the event data, and its
 * `timeoutHours` as the deadline. A delivery whose data does not hold is consumed and the wait re-arms, so an unrelated
 * event never satisfies the step.
 */
const eventOutcome = Effect.fn('event outcome')(function* (input: {
  readonly step: Step
  readonly condition: Extract<Condition, { _tag: 'Event' }>
  readonly timeout: Duration.Duration | null
  readonly stopped: Stopped | null
}) {
  // No delivery can meet a pattern that cannot run: the step says so now instead of waiting for one.
  const { refused } = yield* readClauses(input.condition.where ?? [])
  if (refused !== null) return { _tag: 'Unavailable', reason: `where.${refused.path}: ${refused.message}`, hint: refused.hint } satisfies ConditionOutcome

  const { stopped } = input
  const reason =
    stopped === null
      ? {}
      : {
          reason: {
            label: 'Waiting for an event',
            detail:
              stopped.error === null
                ? `Action ${stopped.action} of ${stopped.of} of step ${input.step.key} was cut off. Its result was lost, so it may already have taken effect.`
                : `action ${stopped.action} of ${stopped.of} of step ${input.step.key} failed: ${stopped.error}`,
            hint:
              stopped.error === null
                ? `The step still waits for "${input.condition.name}". The action was not run again. Check what it did before repeating any work.`
                : `The step still waits for "${input.condition.name}". If that needs what the action should have done, do it yourself, or cancel the plan.`,
            attempt: null,
            attempts: null,
            retryNow: null,
          },
        }
  let waits = 0
  while (true) {
    waits += 1
    const key = `${input.step.key}:event-${waits}`
    const outcome = yield* awaitEvent(input.condition.name, input.timeout === null ? { key, ...reason } : { key, timeout: input.timeout, ...reason })
    if (outcome._tag !== 'Received')
      return {
        _tag: 'Expired',
        reason: `no "${input.condition.name}" delivery held its \`where\` within the step’s timeout`,
      } satisfies ConditionOutcome
    // `where` reads the delivery the way a trigger reads an event: `{ event, by, data }`, so `data.conclusion` is the
    // payload's field and the event's own facts stay addressable.
    const matched =
      input.condition.where === undefined
        ? { ok: true, failed: null }
        : yield* Template.matchesAll(input.condition.where, { event: input.condition.name, by: outcome.by, data: outcome.data })
    if (matched.ok) return { _tag: 'Passed', reason: `"${input.condition.name}" was delivered by ${outcome.by}`, receiptId: null } satisfies ConditionOutcome
  }
})

/** The deadline a step's `loop.timeoutMillis` and its condition's own timeout leave for one wait. */
const timeoutOf = (input: { readonly step: Step; readonly condition: Condition }): Duration.Duration | null => {
  const stepMillis = input.step.loop?.timeoutMillis
  const conditionHours = input.condition._tag === 'Event' || input.condition._tag === 'Approval' ? (input.condition.timeoutHours ?? null) : null
  const conditionMillis = conditionHours === null ? null : conditionHours * 3_600_000
  if (stepMillis === undefined) return conditionMillis === null ? null : Duration.millis(conditionMillis)
  const bounded = conditionMillis === null ? stepMillis : Math.min(stepMillis, conditionMillis)
  return Duration.millis(bounded)
}

/**
 * What one round's condition said about the step. `attempt` keys the approval wait of a gate that is asked again, and
 * `evidence` is what a judge reads: it never sees the working thread, only what the step points at. `stopped` is what an
 * approver is warned about before they answer.
 */
export const evaluateCondition = (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly attempt: number
  readonly evidence: string
  readonly stopped: Stopped | null
}): Effect.Effect<ConditionOutcome, RunControl, RunScope | Kernel> => {
  const condition = input.step.condition
  if (condition._tag === 'Checks') return checksOutcome({ plan: input.plan, condition })
  if (condition._tag === 'Guard') return guardOutcome(condition)
  if (condition._tag === 'Judge') return judgeOutcome({ plan: input.plan, step: input.step, condition, evidence: input.evidence })
  if (condition._tag === 'Approval') return approvalOutcome({ plan: input.plan, step: input.step, condition, attempt: input.attempt, stopped: input.stopped })
  return eventOutcome({ step: input.step, condition, timeout: timeoutOf({ step: input.step, condition }), stopped: input.stopped })
}

/** The conditions a plan step can wait on, for a caller that wants to know what an outcome would need. */
export class PlanConditions {
  static readonly evaluate = evaluateCondition
  static readonly timeoutOf = timeoutOf
  static readonly describe = ConditionProbes.describe
}
