import { agentRun, turnRunKind } from '@notrecode/agent-loop/contracts'
import { type InvokeError, type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape, Kernel } from '@notrecode/kernel/kernel-service'
import { type OperationDef, repeatable } from '@notrecode/kernel/operation'
import { runsCancel, runsGet, runsSignal, runsStart } from '@notrecode/runs/contracts'
import { activity, awaitEvent, RunScope, StepRecords } from '@notrecode/runs/authoring'
import { messagesList, messagesSend } from '@notrecode/threads/contracts'
import type { StepAction, TriggerAction } from '@notrecode/triggers/contracts'
import { Template } from '@notrecode/triggers/template'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { Effect, Option, Schedule, Schema } from 'effect'
import { type Condition, defaultStepRounds, maxStepRounds, PlanKeys, planExtendEvent, type PlanRunInput, type Step } from './contracts.ts'
import { ConditionOutcome, evaluateCondition, PlanConditions } from './conditions.ts'
import { PlanRules } from './rules.ts'

/**
 * The step engine: a plan is its steps in order, one round at a time, and a step is done only when its own condition
 * says so. A round is one attempt — the change the step makes (its declarative actions, then its instruction to the
 * agent) — and the condition that judges it. Everything that must not happen twice is an `activity`: a round, each
 * of its actions, a checks run, a judge answer, an `after` action. Waits are not activities: they park the run and journal
 * their own outcome, so a plan can wait for a person or a webhook with no process and no token.
 *
 * A step that cannot go on parks on one event, `plan.extend` (`plans.extend` delivers it): at its round cap, on a stall,
 * on a condition this installation cannot run, after a person rejected its gate, and when a crash left nobody knowing
 * whether one of its actions happened. One channel means one recovery command, and `plans.cancel` always ends it.
 */

/** What a round did: the instruction it followed, the turn it ran, the actions it took, and what went wrong. */
const RoundOutput = Schema.Struct({
  via: Schema.Literals(['do', 'repair', 'gate', 'probe']),
  actions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  turnRunId: Schema.NullOr(Schema.String),
  turnState: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  /** Why nobody knows whether one of the round's actions happened: the next round would repeat it, so a person decides. */
  unsure: Schema.optionalKey(Schema.String),
  /** What the round's turn metered, read by its run id; absent in rounds journaled before steps had a budget. */
  costMicros: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
type RoundOutput = typeof RoundOutput.Type

/** Why a step parked, journaled so `plans.get` and the timeline say it without reading the body. */
const ParkedOutput = Schema.Struct({ reason: Schema.String, hint: Schema.String })
const ReceiptOutput = Schema.Struct({ receiptId: Schema.String })
const RejectedOutput = Schema.Struct({ by: Schema.String, reason: Schema.String })
/** Why an action failed, null when it did not; `cutOff` when its outcome was lost and it may have happened. */
const ActionOutput = Schema.Struct({ error: Schema.NullOr(Schema.String), cutOff: Schema.Boolean })
const CountOutput = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** What `plans.extend` delivers on `plan.extend`: the rounds it grants and who justified them. */
const ExtendSignal = Schema.Struct({ rounds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), justification: Schema.String, by: Schema.String })
const decodeExtend = Schema.decodeUnknownOption(ExtendSignal)

/** The settings a plan's engine reads from the plugin's config, so a test or an installation can lower them. */
export interface PlanSettings {
  /** Rounds a step gets when its `loop` names none. */
  readonly defaultStepRounds: number
  /** Consecutive rounds that produce nothing new before a step stalls. */
  readonly stallRounds: number
}

/**
 * The durable identity of one round: its journal key flattened into the correlation its instruction is posted under and the
 * run id its turn starts with. A retry of the same round derives the same pair; another round, or the same round of another
 * step, derives another.
 */
const roundIdentityOf = (idempotencyKey: string) => ({
  correlationId: `${PlanKeys.idOf(idempotencyKey)}-instruction`,
  runId: PlanKeys.turnRunIdOf(idempotencyKey),
})

/**
 * A message on the plan's thread, posted once. Its correlation is the durable key of what posts it, so a retry after a
 * crash between the post and that activity's commit finds what it already posted instead of posting it again (the
 * `postOnce` semantics the agent loop uses for its own steps). The lookup runs first and on the caller's authority: a plan
 * never posts, and never claims a message, as anybody else.
 */
const postOnce = Effect.fn('plan post')(function* (input: {
  readonly plan: PlanRunInput
  readonly parts: (typeof messagesSend.input.Type)['parts']
  readonly correlationId: string
}) {
  const kernel = yield* Kernel
  const caller = yield* CurrentInvocation
  const read = yield* Effect.option(kernel.invoke(messagesList, { thread: input.plan.threadId, correlationId: input.correlationId, order: 'desc', limit: 1 }))
  if (Option.isNone(read))
    return {
      error: `thread ${input.plan.threadId} could not be read, so nobody can tell whether this message was already posted`,
    }
  if (read.value.messages.length > 0) return { error: null }
  const posted = yield* Effect.option(
    kernel.invoke(messagesSend, { thread: input.plan.threadId, parts: input.parts }).pipe(withInvocation({ ...caller, correlationId: input.correlationId })),
  )

  return Option.isSome(posted) ? { error: null } : { error: `the message could not be posted to thread ${input.plan.threadId}` }
})

/** What a round's turn is: the run this round started or adopted, or why it has none. */
interface TurnOutcome {
  readonly turnRunId: string | null
  readonly turnState: string | null
  readonly error: string | null
}

/**
 * One turn per round, started on the run id the round derives. The turn is looked up first, under the caller's own
 * authority: `RunNotFound` is the only answer that permits starting one. A turn that already exists is adopted with the
 * state it settled or parked in — a live one is reported as it is and left to the recovery that already drives it, never
 * joined by a second start. A turn of another kind or of another thread, a lookup this caller may not make, and a start
 * that answers with a different id are all refused instead of being claimed as this round's turn.
 */
const turnOnce = Effect.fn('plan round turn')(function* (input: { readonly plan: PlanRunInput; readonly runId: string }) {
  const kernel = yield* Kernel
  const known = yield* Effect.result(kernel.invoke(runsGet, { runId: input.runId }))
  if (known._tag === 'Failure' && known.failure._tag !== 'RunNotFound')
    return { turnRunId: null, turnState: null, error: `run ${input.runId} could not be read: ${PlanConditions.describe(known.failure)}` }
  if (known._tag === 'Success') {
    if (known.success.kind !== turnRunKind || known.success.threadId !== input.plan.threadId)
      return {
        turnRunId: null,
        turnState: null,
        error: `run ${input.runId} is a ${known.success.kind} run of ${known.success.threadId ?? 'no thread'}, not this round's turn in thread ${input.plan.threadId}`,
      }
    return { turnRunId: known.success.runId, turnState: known.success.state, error: null }
  }
  const started = yield* Effect.result(kernel.invoke(agentRun, { threadId: input.plan.threadId, runId: input.runId, wait: true }))

  // A plan round runs on its thread's route or agent: a refusal (no model picked for that thread) reaches the plan as the
  // step's error with its hint, never as a silent fallback to some default model.
  if (started._tag === 'Failure')
    return {
      turnRunId: null,
      turnState: null,
      error:
        started.failure._tag === 'ResolutionError'
          ? 'no agent loop answered: load the agent-loop plugin, or write this step without `do`'
          : withHint(started.failure),
    } satisfies TurnOutcome
  const turn = started.success
  return turn.runId === input.runId
    ? ({ turnRunId: turn.runId, turnState: turn.state, error: null } satisfies TurnOutcome)
    : ({
        turnRunId: null,
        turnState: null,
        error: `agent.run answered with run ${turn.runId}, not the run ${input.runId} this round asked for: the round joined the thread's turn instead of starting its own, so this round claims no turn`,
      } satisfies TurnOutcome)
})

/**
 * The round's turn, cancelled with the plan: a cancel waits for the plan's next activity boundary, and a round's activity
 * waits on its turn, so without this a cancelled plan runs on until the turn ends by itself. A cancel can come before the
 * turn has a run to stop, so it is asked again until there is one.
 */
const turnStoppedWithPlan = Effect.fn('plan round turn stopped with plan')(function* (input: { readonly plan: PlanRunInput; readonly runId: string }) {
  const kernel = yield* Kernel
  const scope = yield* RunScope
  const stop = scope.stopRequested.pipe(
    Effect.andThen(
      kernel
        .invoke(runsCancel, { runId: input.runId, reason: `plan ${input.plan.planId} was cancelled` })
        .pipe(Effect.retry({ while: error => error._tag === 'RunNotFound', schedule: Schedule.spaced('200 millis') })),
    ),
    Effect.ignore,
  )

  return yield* Effect.scoped(Effect.andThen(Effect.forkScoped(stop), turnOnce(input)))
})

/** The refusals of a turn with nothing it can run on (none named, or the remembered one lost): the step waits for a person to pick a model. */
const unroutedTags = ['TurnRouteMissing', 'TurnRouteLost', 'AgentModelMissing']

const HintOf = Schema.Struct({ hint: Schema.String })
const decodeHint = Schema.decodeUnknownOption(HintOf)

/** A refusal as one line with its next step, when it names one. */
const withHint = (error: unknown) =>
  Option.match(decodeHint(error), {
    onNone: () => PlanConditions.describe(error),
    onSome: ({ hint }) => `${PlanConditions.describe(error)}. ${hint}`,
  })

/**
 * What a round's turn spent: its model calls are metered under its run id. No usage plugin, or a store that fails to read,
 * counts nothing — a step's budget never fails a round.
 */
const turnSpend = Effect.fn('plan round spend')(function* (input: { readonly plan: PlanRunInput; readonly turnRunId: string | null }) {
  if (input.turnRunId === null) return 0
  const kernel = yield* Kernel
  const metered = yield* Effect.result(kernel.invoke(usageReport, { groupBy: 'run', thread: input.plan.threadId }))
  if (metered._tag === 'Failure') return 0

  return metered.success.groups.find(group => group.key === input.turnRunId)?.costMicros ?? 0
})

/**
 * One round: the change the step makes. Declarative `run` actions first (they are the step's own work, the same action
 * union a trigger fires), then its instruction posted to the plan's thread and one agent turn run to completion. A turn
 * that parks (a tool needs a person) is journaled as it is; the step then parks instead of waiting on a fiber.
 */
const roundOf = Effect.fn('plan round')(function* (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly round: number
  readonly instruction: string | null
}) {
  const name = PlanKeys.roundActivityOf(input.step.key, input.round)
  // The step's declared rollback is the round's saga step: a cancelled plan undoes the work it did. The first thing the
  // round journals carries it, so a round that never ended is undone too, and one is never undone twice.
  const rollback = input.step.rollback
  const undo = rollback?._tag === 'Undo' ? { compensate: yield* undosOf({ plan: input.plan, actions: rollback.run }) } : {}
  const declared =
    input.step.run === undefined
      ? { ran: 0, error: null, cutOff: false }
      : yield* runActions({ plan: input.plan, actions: oneByOne(input.step.run), name, first: undo })

  return yield* activity(
    name,
    ({ idempotencyKey }) =>
      Effect.gen(function* () {
        const unsure = declared.cutOff && declared.error !== null ? { unsure: `action ${declared.ran + 1}: ${declared.error}` } : {}
        if (input.instruction === null)
          return { via: 'gate', actions: declared.ran, turnRunId: null, turnState: null, error: declared.error, ...unsure } satisfies RoundOutput
        // The round's own journal key is the identity both of its effects are derived from, so a retry repeats neither.
        const identity = roundIdentityOf(idempotencyKey)
        const text = declared.error === null ? input.instruction : `${input.instruction}\n\nThe work this step runs first stopped: ${declared.error}`
        const via = declared.error === null ? 'do' : 'repair'
        const data = { planId: input.plan.planId, step: input.step.key, round: input.round, via }
        const posted = yield* postOnce({
          plan: input.plan,
          parts: [
            { _tag: 'Text', text },
            { _tag: 'Extension', kind: 'plan.step', data },
          ],
          correlationId: identity.correlationId,
        })
        if (posted.error !== null)
          return { via: 'do', actions: declared.ran, turnRunId: null, turnState: null, error: posted.error, ...unsure } satisfies RoundOutput
        const turn = yield* turnStoppedWithPlan({ plan: input.plan, runId: identity.runId })

        return {
          via: 'do',
          actions: declared.ran,
          turnRunId: turn.turnRunId,
          turnState: turn.turnState,
          error: turn.error ?? declared.error,
          costMicros: yield* turnSpend({ plan: input.plan, turnRunId: turn.turnRunId }),
          ...unsure,
        } satisfies RoundOutput
      }),
    { output: RoundOutput, ...(input.step.run === undefined ? undo : {}) },
  )
})

/** What a judge reads: the instruction, the turn it ran and the agent's own words, never the working context itself. */
const evidenceOf = Effect.fn('evidence of')(function* (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly round: number
  readonly instruction: string | null
  readonly roundOutput: RoundOutput
}) {
  const kernel = yield* Kernel
  const page = yield* kernel
    .invoke(messagesList, { thread: input.plan.threadId, order: 'desc', limit: 20 })
    .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))

  const said = page.messages
    .filter(message => message.author.kind === 'agent')
    .slice(0, 6)
    .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' && 'text' in part && typeof part.text === 'string' ? [part.text] : [])))
    .join('\n')
    .slice(0, 8_000)
  const head = [
    `Plan: ${input.plan.definition.title}`,
    `Step: ${input.step.key}${input.step.title === undefined ? '' : ` (${input.step.title})`}`,
    `Round: ${input.round}`,
    input.instruction === null ? 'Instruction: none (the step declares no `do`)' : `Instruction: ${input.instruction}`,
    input.roundOutput.turnRunId === null ? 'Turn: none' : `Turn: ${input.roundOutput.turnRunId} ended ${input.roundOutput.turnState ?? 'unknown'}`,
    ...(input.roundOutput.error === null ? [] : [`Error: ${input.roundOutput.error}`]),
  ].join('\n')
  return said === '' ? head : `${head}\n\nWhat the agent said and did:\n${said}`
})

/** The checks receipt as an activity name, so `plans.get` shows which receipt proved the step without reading outputs. */
const journalReceipt = (input: { readonly step: Step; readonly round: number; readonly receiptId: string }) =>
  activity(PlanKeys.receiptActivityOf(input.step.key, input.round, input.receiptId), Effect.succeed({ receiptId: input.receiptId }), {
    output: ReceiptOutput,
  })

/**
 * The cheap pre-round guard: the step's own `Checks` condition asked before the step spends a round. It is the same
 * evaluation a round would make afterwards, so a probe that passes proves exactly what the round would have proved, at
 * the price of a checks run instead of a model turn. The probe is journaled either way, so a failed probe is evidence the
 * round was needed rather than an attempt nobody can see.
 */
const probed = (input: { readonly plan: PlanRunInput; readonly step: Step; readonly round: number }) =>
  activity(
    PlanKeys.probeActivityOf(input.step.key, input.round),
    () => evaluateCondition({ plan: input.plan, step: input.step, attempt: 1, evidence: '', cutOff: null }),
    {
      output: ConditionOutcome,
    },
  )

/**
 * What a step reports once its condition holds, whether a round or a probe proved it: the receipt's own activity, then the
 * work the step declared for after. Both are activities, so neither runs twice on a replay.
 */
const proved = Effect.fn('plan step proved')(function* (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly round: number
  readonly outcome: Extract<ConditionOutcome, { _tag: 'Passed' }>
}) {
  // Journaled first, so the plan reads the step done from here on, even from its own `after` and `onComplete` work.
  yield* activity(PlanKeys.passedActivityOf(input.step.key), Effect.succeed(null), { output: Schema.Null })
  if (input.outcome.receiptId !== null) yield* journalReceipt({ step: input.step, round: input.round, receiptId: input.outcome.receiptId })
  if (input.step.after !== undefined) {
    const name = PlanKeys.afterActivityOf(input.step.key)
    yield* finalActions({ plan: input.plan, actions: input.step.after, name, after: `step ${input.step.key}` })
  }

  return { key: input.step.key, rounds: input.round }
})

/** One condition, evaluated the way it can be replayed: checks and judge as an activity, a person and an event as a wait. */
const evaluated = Effect.fn('plans evaluated')(function* (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly round: number
  readonly attempt: number
  readonly instruction: string | null
  readonly roundOutput: RoundOutput
}) {
  const condition: Condition = input.step.condition
  const cutOff = input.roundOutput.unsure === undefined ? null : { action: input.roundOutput.actions + 1, of: oneByOne(input.step.run ?? []).length }
  const run =
    condition._tag === 'Judge'
      ? Effect.flatMap(
          evidenceOf({ plan: input.plan, step: input.step, round: input.round, instruction: input.instruction, roundOutput: input.roundOutput }),
          evidence => evaluateCondition({ plan: input.plan, step: input.step, attempt: input.attempt, evidence, cutOff }),
        )
      : evaluateCondition({ plan: input.plan, step: input.step, attempt: input.attempt, evidence: '', cutOff })
  // A person and an event journal their own wait and its outcome; what a check or a judge said has to be journaled here.
  if (condition._tag === 'Approval' || condition._tag === 'Event') return yield* run
  return yield* activity(PlanKeys.checkActivityOf(input.step.key, input.round), () => run, { output: ConditionOutcome })
})

/**
 * Parks the step until a person decides: journals why, waits on `plan.extend`, and reports how many rounds the answer
 * granted (0 when the answer is unreadable, which parks again under a fresh key).
 */
const parked = Effect.fn('plans parked')(function* (input: {
  readonly plan: PlanRunInput
  readonly step: Step
  readonly park: number
  readonly reason: string
  readonly hint: string
}) {
  yield* activity(PlanKeys.parkedActivityOf(input.step.key, input.park), Effect.succeed({ reason: input.reason, hint: input.hint }), { output: ParkedOutput })
  const outcome = yield* awaitEvent(planExtendEvent, { key: `${input.step.key}:extend-${input.park}` })

  if (outcome._tag !== 'Received') return 0
  return Option.match(decodeExtend(outcome.data), { onNone: () => 0, onSome: granted => granted.rounds })
})

/**
 * One step, round after round, until its condition holds. A failing condition buys another round with the step's `onFail`
 * repair instruction (or its `do`), a condition that repeats itself stalls the step, the round cap stops it, and each of
 * those parks it on `plan.extend` so a person decides. A gate a person rejected parks the same way and asks again on the
 * next round, under that attempt's own approval key.
 */
const runStep = Effect.fn('step run')(function* (input: { readonly plan: PlanRunInput; readonly step: Step; readonly settings: PlanSettings }) {
  const loop = input.step.loop ?? {}
  let allowed = loop.maxRounds ?? input.settings.defaultStepRounds
  let round = 0
  let attempt = 0
  let park = 0
  let previous: string | null = null
  let idle = 0
  let repair = false
  // What the step's rounds spent since its budget was last granted: a `plan.extend` past the budget buys another one.
  let spent = 0
  while (true) {
    round += 1
    const instruction = repair ? (input.step.onFail?.repair ?? input.step.do ?? null) : (input.step.do ?? null)
    // Before the step's first round, ask its own check: a guard that already holds marks the step done with its receipt
    // and spends no agent round at all. Off unless the step declares `probe: "first"`; only a `Checks` step may.
    if (round === 1 && !repair && input.step.probe === 'first') {
      const probe = yield* probed({ plan: input.plan, step: input.step, round })
      if (probe._tag === 'Passed') {
        // The step's declared `run` actions are its work, and the passing check is the proof that work is already done:
        // skipping the round skips them too, so a re-run never repeats a side effect the guard says has happened.
        yield* activity(
          PlanKeys.roundActivityOf(input.step.key, round),
          Effect.succeed<RoundOutput>({ via: 'probe', actions: 0, turnRunId: null, turnState: null, error: null }),
          { output: RoundOutput },
        )
        yield* activity(PlanKeys.heldActivityOf(input.step.key, round), Effect.succeed(null), { output: Schema.Null })
        return yield* proved({ plan: input.plan, step: input.step, round, outcome: probe })
      }
    }
    const roundOutput = yield* roundOf({ plan: input.plan, step: input.step, round, instruction })
    spent += roundOutput.costMicros ?? 0
    // What a person reads at any park below: continuing runs the step's actions again, one that may have happened included.
    const unsure = roundOutput.unsure === undefined ? '' : `; ${roundOutput.unsure}`
    // A round whose turn nothing names a model for did no work: the step parks with the refusal's own hint instead of
    // judging work that never happened (plans/09-decisions.md: no turn starts on a default).
    const refusal = roundOutput.error
    if (roundOutput.turnRunId === null && refusal !== null && unroutedTags.some(tag => refusal.startsWith(tag))) {
      park += 1
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `round ${round} of step ${input.step.key} could not start a turn: ${refusal}${unsure}`,
          hint: `Pick a model for thread ${input.plan.threadId} (its composer's model picker), then continue the step with plans.extend (notre plans extend ${input.plan.planId} --rounds 1 --justification "…").`,
        }))
      continue
    }
    // A person cancelled the round's turn: another round would only redo what they stopped, so the step asks them first.
    if (roundOutput.turnState === 'cancelled') {
      park += 1
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `the turn of round ${round} of step ${input.step.key} was cancelled${unsure}`,
          hint: `Continue the step with plans.extend (notre plans extend ${input.plan.planId} --rounds 1 --justification "…"), or cancel the plan.`,
        }))
      repair = false
      continue
    }
    attempt += 1
    const outcome = yield* evaluated({ plan: input.plan, step: input.step, round, attempt, instruction, roundOutput })
    if (outcome._tag === 'Passed') return yield* proved({ plan: input.plan, step: input.step, round, outcome })
    if (outcome._tag === 'Rejected') {
      yield* activity(PlanKeys.rejectedActivityOf(input.step.key, round), Effect.succeed({ by: outcome.by, reason: outcome.reason }), {
        output: RejectedOutput,
      })
      park += 1
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `a person rejected the gate of step ${input.step.key}: ${outcome.reason}${unsure}`,
          hint: `Ask them what to change, then continue the step with plans.extend (notre plans extend ${input.plan.planId} --rounds 1 --justification "…"): the next round asks again.`,
        }))
      repair = true
      continue
    }
    if (outcome._tag === 'Unavailable' || outcome._tag === 'Expired') {
      park += 1
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `${outcome.reason}${unsure}`,
          hint:
            outcome._tag === 'Unavailable'
              ? outcome.hint
              : 'Check that the sender still delivers this event (notre triggers list), then continue the step with plans.extend.',
        }))
      repair = false
      continue
    }
    // The condition failed and one of the step's actions may have happened: another round would run it again unasked.
    if (unsure !== '') {
      park += 1
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `the condition of step ${input.step.key} does not hold: ${outcome.reason}${unsure}`,
          hint: `Check what that action left behind. To run the step's actions again, continue it with plans.extend (notre plans extend ${input.plan.planId} --rounds 1 --justification "…"); otherwise cancel the plan.`,
        }))
      repair = input.step.onFail !== undefined
      continue
    }
    if (loop.maxCostMicros !== undefined && spent >= loop.maxCostMicros) {
      park += 1
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `step ${input.step.key} spent ${spent} of its ${loop.maxCostMicros} micro-dollars without its condition holding: ${outcome.reason}`,
          hint: `Grant it another budget with plans.extend (notre plans extend ${input.plan.planId} --rounds 1 --justification "…"), or cancel the plan.`,
        }))
      spent = 0
      repair = input.step.onFail !== undefined
      continue
    }
    // A condition that failed: did this round produce anything the last one did not? What it cost is not what it produced.
    const { costMicros: _cost, ...produced } = roundOutput
    const current = StepRecords.fingerprint({ round: produced, outcome })
    const account = PlanRules.accountRound({ previous, current, idle, threshold: loop.stallRounds ?? input.settings.stallRounds })
    previous = current
    idle = account.idle
    if (account.stalled) {
      park += 1
      idle = 0
      allowed =
        Math.max(allowed, round) +
        (yield* parked({
          plan: input.plan,
          step: input.step,
          park,
          reason: `step ${input.step.key} produced nothing new in ${account.idle + 1} rounds: ${outcome.reason}`,
          hint: 'Something has to change before another round helps (the failing check, the missing tool, the flaky test). Fix it, then continue the step with plans.extend.',
        }))
      repair = false
      continue
    }
    if (round >= allowed) {
      park += 1
      allowed = Math.min(
        round +
          (yield* parked({
            plan: input.plan,
            step: input.step,
            park,
            reason: `step ${input.step.key} used its ${allowed} rounds without its condition holding: ${outcome.reason}`,
            hint: `Add rounds with plans.extend (notre plans extend ${input.plan.planId} --rounds 5 --justification "…"), or cancel the plan.`,
          })),
        maxStepRounds,
      )
      repair = input.step.onFail !== undefined
      continue
    }
    repair = input.step.onFail !== undefined
  }
})

/**
 * The plan: its graph run layer by layer, then the work it declared for when every step passed. A step starts only once
 * every step it `needs` proved its own condition, which is exactly what an earlier layer holds; a step whose check never
 * passes parks and holds its own dependents, while a step of its layer that needs nothing of it can finish beside it.
 * `definition.concurrency` sets how many steps of one layer may run at once (default 1: declaration order). Each step
 * returns the rounds it took, so the run's output says how much each one cost.
 */
export const runPlan = Effect.fn('plan run')(function* (input: PlanRunInput, settings: PlanSettings) {
  const concurrency = input.definition.concurrency ?? 1
  const layers = PlanRules.layersOf(input.definition)
  const steps = yield* Effect.forEach(layers, layer => Effect.forEach(layer, step => runStep({ plan: input, step, settings }), { concurrency }), {
    concurrency: 1,
  })
  if (input.definition.onComplete !== undefined)
    yield* finalActions({ plan: input, actions: input.definition.onComplete, name: 'plan:on-complete', after: 'its last step' })

  return { steps: steps.flat() }
})

/** `{{plan.id}}`, `{{plan.thread}}`, `{{plan.title}}` and `{{plan.runId}}`: the only variables a plan's actions read. */
const contextOf = (plan: PlanRunInput) =>
  Schema.decodeUnknownSync(Schema.Json)({
    plan: { id: plan.planId, runId: plan.runId, thread: plan.threadId, title: plan.definition.title },
  })

/** The declared actions one by one: a group's are actions of their own, so what finished in it is never repeated either. */
const oneByOne = (actions: ReadonlyArray<TriggerAction>): ReadonlyArray<StepAction> =>
  actions.flatMap((action): ReadonlyArray<StepAction> => (action._tag === 'Steps' ? action.steps : [action]))

/** Whether an action whose outcome was lost can run again: a call of an operation that says so, or a run started under its own id. */
const repeatableAction = Effect.fnUntraced(function* (action: StepAction) {
  if (action._tag === 'StartRun') return true
  if (action._tag !== 'Invoke') return false
  const kernel = yield* Kernel
  const operation = yield* Effect.option(kernel.operation(action.operation))

  return Option.exists(operation, repeatable)
})

const cutOffAction =
  'the server stopped while this action ran and its result was lost. It may already have happened, so it was not run again; check its effect first, then repeat it only if it is missing'

/**
 * The declarative work a step (or the plan's last action) declares: the trigger action union, rendered with the plan's own
 * variables. The first failure is reported and stops the list — a step whose `run` half-failed has not made its change —
 * and the caller decides what that means for the round. Each action is an activity of its own under the caller's `name`:
 * a crash later in the round (its turn can last an hour) repeats none of them, and a cancel stops between two.
 */
const runActions = Effect.fn('actions run')(function* (input: {
  readonly plan: PlanRunInput
  readonly actions: ReadonlyArray<StepAction>
  readonly name: string
  /** The rollback the first action carries for the whole list. */
  readonly first?: { readonly compensate?: Effect.Success<ReturnType<typeof undosOf>> }
}) {
  let ran = 0
  for (const action of input.actions) {
    const done = yield* activity(`${input.name}:action-${ran + 1}`, context => attemptedOnce({ plan: input.plan, action, ...context }), {
      output: ActionOutput,
      repeatable: yield* repeatableAction(action),
      ...(ran === 0 ? input.first : {}),
    })
    if (done.error !== null) return { ran, ...done }
    ran += 1
  }

  return { ran, error: null, cutOff: false }
})

/** One declared action, and in words why it failed; one whose earlier attempt was lost is not run, and says nobody knows. */
const attemptedOnce = Effect.fn('action attempt')(function* (input: {
  readonly plan: PlanRunInput
  readonly action: StepAction
  readonly idempotencyKey: string
  readonly cutOff: boolean
}) {
  if (input.cutOff) return { error: cutOffAction, cutOff: true }
  const result = yield* Effect.result(runAction({ ...input, key: input.idempotencyKey, context: contextOf(input.plan) }))

  return { error: result._tag === 'Failure' ? PlanConditions.describe(result.failure) : null, cutOff: false }
})

/**
 * The work declared for after a step, or the plan, was proved. Nothing waits on it, so a list that stopped halfway is told
 * in the plan's thread instead of parking a plan that did what it was for.
 */
const finalActions = Effect.fn('final actions')(function* (input: {
  readonly plan: PlanRunInput
  readonly actions: ReadonlyArray<TriggerAction>
  readonly name: string
  readonly after: string
}) {
  const actions = oneByOne(input.actions)
  const { ran, error } = yield* runActions({ plan: input.plan, actions, name: input.name })
  yield* activity(
    input.name,
    ({ idempotencyKey }) =>
      Effect.gen(function* () {
        if (error === null) return { ran, error }
        const text = `Plan "${input.plan.definition.title}": the work after ${input.after} stopped at action ${ran + 1} of ${actions.length}, and the ones after it did not run. ${error}`
        const posted = yield* postOnce({ plan: input.plan, parts: [{ _tag: 'Text', text }], correlationId: `${PlanKeys.idOf(idempotencyKey)}-stopped` })
        if (posted.error === null) return { ran, error }
        yield* Effect.logWarning(`${text}. Its thread was not told (${posted.error}); notre threads unarchive brings an archived one back`)

        return { ran, error: `${error}; ${posted.error}` }
      }),
    { output: Schema.Struct({ ran: CountOutput, error: Schema.NullOr(Schema.String) }) },
  )
})

/** Read by the saga, which journals it with its hint: what stopped a rollback, and how it goes on. */
class RollbackStopped extends Schema.TaggedError<RollbackStopped>()('RollbackStopped', { message: Schema.String, hint: Schema.String }) {}

/** A step's rollback, run by the saga after the plan's body ended; an action that fails stops the saga and says why. */
const undosOf = Effect.fnUntraced(function* (input: { readonly plan: PlanRunInput; readonly actions: ReadonlyArray<TriggerAction> }) {
  return yield* Effect.forEach(oneByOne(input.actions), action =>
    Effect.map(repeatableAction(action), again => ({
      repeatable: again,
      undo: (_: typeof ActionOutput.Type | typeof RoundOutput.Type, context: { readonly idempotencyKey: string; readonly cutOff: boolean }) =>
        Effect.gen(function* () {
          const { error } = yield* attemptedOnce({ plan: input.plan, action, ...context })
          if (error !== null)
            return yield* new RollbackStopped({
              message: error,
              hint: `Run this action and the rest of the rollback with runs.compensate (notre runs compensate ${input.plan.runId} --yes)`,
            })
        }),
    })),
  )
})

/** The failure an operation declares, before the kernel adds its own `InvokeError` to the call. */
type OperationFailure<O> = O extends OperationDef<infer _Input, infer _Output, infer Failure, infer _Kind> ? Failure : never

/**
 * What one declared action or rollback step can fail with: the refusals the operations it calls declare, plus the
 * kernel's. Naming them keeps a plan step's error honest; the caller describes it into the step's `error`.
 */
type ActionFailure =
  | InvokeError
  | WireError
  | OperationFailure<typeof runsSignal>
  | OperationFailure<typeof runsStart>
  | OperationFailure<typeof messagesSend>
  | OperationFailure<typeof agentRun>

/** One declared action or rollback step. */
const runAction = Effect.fn('action run')(function* (input: {
  readonly plan: PlanRunInput
  readonly action: StepAction
  readonly key: string
  readonly context: typeof Schema.Json.Type
}): Effect.fn.Return<void, ActionFailure, Kernel> {
  const kernel: KernelShape = yield* Kernel
  const action = input.action
  if (action._tag === 'Invoke') {
    yield* kernel.invokeEncoded(action.operation, Template.render(action.input, input.context))
    return
  }
  if (action._tag === 'Signal') {
    const runId = action.runId === undefined ? input.plan.runId : Template.renderText(action.runId, input.context)
    yield* kernel.invoke(
      runsSignal,
      action.data === undefined ? { event: action.event, runId } : { event: action.event, runId, data: Template.render(action.data, input.context) },
    )
    return
  }
  if (action._tag === 'StartRun') {
    yield* kernel.invoke(runsStart, {
      kind: action.kind,
      runId: `${PlanKeys.idOf(input.key)}-run`,
      input: Template.render(action.input, input.context),
      ...(action.threadId === undefined ? { threadId: input.plan.threadId } : { threadId: Template.renderText(action.threadId, input.context) }),
    })
    return
  }
  yield* kernel.invoke(messagesSend, {
    thread: Template.renderText(action.threadId, input.context),
    parts: [{ _tag: 'Text', text: Template.renderText(action.message ?? `Woken by plan ${input.plan.definition.title}`, input.context) }],
  })
  yield* kernel.invoke(agentRun, { threadId: Template.renderText(action.threadId, input.context), wait: false })
})

/** The step engine, for a caller that wants to run a plan body itself (a test, or another run kind). */
export class PlanSteps {
  static readonly run = runPlan
  static readonly settings = { defaultStepRounds, stallRounds: 3 } satisfies PlanSettings
  static readonly extendEvent = planExtendEvent
}
