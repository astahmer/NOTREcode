import { decideAsk } from '@notrecode/decide/contracts'
import { guardsEval } from '@notrecode/guards/contracts'
import { type KernelShape, Kernel } from '@notrecode/kernel/kernel-service'
import { checksDone, checksRun } from '@notrecode/project-checks/contracts'
import { type RunControl, awaitEvent, RunScope } from '@notrecode/runs/authoring'
import { Template } from '@notrecode/triggers'
import { Duration, Effect, Option, Schema } from 'effect'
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

/** The operations a condition needs, present only when the plugin that serves them is loaded. */
const available = (kernel: KernelShape, id: string) => Effect.map(Effect.option(kernel.operation(id)), Option.isSome)

const failed = (reason: string, receiptId: string | null): ConditionOutcome => ({ _tag: 'Failed', reason, receiptId })

/** `done means checks passed`: run the declared checks, then read whether the receipt still holds on this revision. */
const checksOutcome = (input: { readonly plan: PlanRunInput; readonly condition: Extract<Condition, { _tag: 'Checks' }> }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, checksRun.id)))
      return {
        _tag: 'Unavailable',
        reason: 'this installation declares no project checks, so a Checks step has nothing to run',
        hint: 'Load the project-checks built-in and declare the checks (notre checks list), then continue the plan with plans.extend.',
      } satisfies ConditionOutcome
    const ran = yield* kernel.invoke(
      checksRun,
      input.condition.checks === undefined ? { threadId: input.plan.threadId } : { threadId: input.plan.threadId, checks: [...input.condition.checks] },
    )
    const receiptId = ran.id
    if (ran.status !== 'passed') return failed(ran.summary, receiptId)
    const done = yield* kernel.invoke(checksDone, { threadId: input.plan.threadId })

    // The receipt proves the checks passed; `checks.done` adds the one thing a receipt cannot: nothing moved since.
    return done.done ? ({ _tag: 'Passed', reason: ran.summary, receiptId } satisfies ConditionOutcome) : failed(`${ran.summary}, but ${done.reason}`, receiptId)
  }).pipe(
    Effect.catch(error => {
      const hint = 'hint' in error && typeof error.hint === 'string' ? error.hint : 'Read what the checks need with notre checks list, then continue the plan.'
      return Effect.succeed<ConditionOutcome>({ _tag: 'Unavailable', reason: `the checks could not run: ${describe(error)}`, hint })
    }),
  )

/**
 * `met` passes; `unmet` fails with its residual; `unknown` fails with what could not be read, so the round runs and the
 * guard is asked again, never passed on a guess. A guard that is gone or a guards plugin that is not loaded parks the step.
 */
const guardOutcome = (condition: Extract<Condition, { _tag: 'Guard' }>) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, guardsEval.id)))
      return {
        _tag: 'Unavailable',
        reason: 'the guards plugin is not loaded, so a Guard step cannot be decided',
        hint: 'Load the guards built-in (notre plugins enable guards), then continue the plan with plans.extend.',
      } satisfies ConditionOutcome
    const verdict = yield* kernel.invoke(guardsEval, { id: condition.guardId })
    const named = `guard ${verdict.guardId} r${verdict.revision}`
    if (verdict.status === 'met') return { _tag: 'Passed', reason: `${named} is met`, receiptId: null } satisfies ConditionOutcome
    const lines = verdict.status === 'unmet' ? verdict.residual : verdict.unresolved

    return failed(`${named} is ${verdict.status}: ${lines.slice(0, 5).join('; ')}`, null)
  }).pipe(
    Effect.catch(error =>
      Effect.succeed<ConditionOutcome>({
        _tag: 'Unavailable',
        reason: `the guard could not be evaluated: ${describe(error)}`,
        hint: 'Read the guard with notre guards get, fix or recreate it, then continue the plan with plans.extend.',
      }),
    ),
  )

/** A judge that answers anything but `pass` is not a pass: it is a fail with its reason, never a silent skip. */
const judgeOutcome = (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly condition: Extract<Condition, { _tag: 'Judge' }>
  readonly evidence: string
}) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (!(yield* available(kernel, decideAsk.id)))
      return {
        _tag: 'Unavailable',
        reason: 'no decision seam is loaded, so a Judge step cannot be judged',
        hint: 'Load the decide built-in (notre plugins enable decide), then continue the plan with plans.extend.',
      } satisfies ConditionOutcome
    const question = {
      question: `Is step "${input.step.key}" of the plan "${input.plan.definition.title}" done?`,
      criteria: input.condition.criteria,
      evidence: input.evidence,
    }
    const verdict = yield* kernel.invoke(decideAsk, input.condition.model === undefined ? question : { ...question, model: input.condition.model })

    return verdict.verdict === 'pass' ? ({ _tag: 'Passed', reason: verdict.reason, receiptId: null } satisfies ConditionOutcome) : failed(verdict.reason, null)
  }).pipe(
    Effect.catch(error =>
      Effect.succeed<ConditionOutcome>({
        _tag: 'Unavailable',
        reason: `the judge could not answer: ${describe(error)}`,
        hint: 'A Judge step needs a model: set one with notre models use or agent-loop.modelRoute, then continue the plan with plans.extend.',
      }),
    ),
  )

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
}) {
  const scope = yield* RunScope
  const reason = input.condition.note ?? `Step "${input.step.title ?? input.step.key}" waits for a person (${input.condition.reason ?? 'gate'}).`
  // The gate binds like a tool call (multiplayer M6): an approve names the digest of the plan, step and attempt it read.
  const request = { tool: 'plans.step', input: { plan: input.plan.planId, step: input.step.key, attempt: input.attempt, reason }, cwd: null, agent: null }
  const decision = yield* scope.approval(PlanKeys.approvalKeyOf(input.plan.planId, input.step.key, input.attempt), reason, 'return', request)

  return decision._tag === 'Approved'
    ? ({ _tag: 'Passed', reason: `approved by ${decision.by}`, receiptId: null } satisfies ConditionOutcome)
    : ({
        _tag: 'Rejected',
        by: decision.by,
        reason: decision.reason ?? `${decision.by} rejected the gate`,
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
}) {
  let waits = 0
  while (true) {
    waits += 1
    const key = `${input.step.key}:event-${waits}`
    const outcome = yield* awaitEvent(input.condition.name, input.timeout === null ? { key } : { key, timeout: input.timeout })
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
        : Template.matchesAll(input.condition.where, { event: input.condition.name, by: outcome.by, data: outcome.data })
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

/** What a refusal or a defect carries that is worth a reader's line: its tag and its own message, when it has them. */
const FailureFields = Schema.Struct({ _tag: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) })
const decodeFailure = Schema.decodeUnknownOption(FailureFields)

/** A refusal or a defect as one line a person can read: the tag, then whatever it says. */
const describe = (error: unknown): string => {
  const fields = decodeFailure(error)
  if (Option.isNone(fields)) return String(error)
  const tag = fields.value._tag ?? 'Error'
  return fields.value.message === undefined ? tag : `${tag}: ${fields.value.message}`
}

/**
 * What one round's condition said about the step. `attempt` keys the approval wait of a gate that is asked again, and
 * `evidence` is what a judge reads: it never sees the working thread, only what the step points at.
 */
export const evaluateCondition = (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly attempt: number
  readonly evidence: string
}): Effect.Effect<ConditionOutcome, RunControl, RunScope | Kernel> => {
  const condition = input.step.condition
  if (condition._tag === 'Checks') return checksOutcome({ plan: input.plan, condition })
  if (condition._tag === 'Guard') return guardOutcome(condition)
  if (condition._tag === 'Judge') return judgeOutcome({ plan: input.plan, step: input.step, condition, evidence: input.evidence })
  if (condition._tag === 'Approval') return approvalOutcome({ plan: input.plan, step: input.step, condition, attempt: input.attempt })
  return eventOutcome({ step: input.step, condition, timeout: timeoutOf({ step: input.step, condition }) })
}

/** The conditions a plan step can wait on, for a caller that wants to know what an outcome would need. */
export class PlanConditions {
  static readonly evaluate = evaluateCondition
  static readonly timeoutOf = timeoutOf
  static readonly describe = describe
}
