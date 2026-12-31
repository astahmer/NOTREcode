import { defineOperation } from '@notrecode/kernel/operation'
import { ApprovalCondition, ChecksCondition, EventCondition, JudgeCondition } from '@notrecode/plans/contracts'
import { Schema } from 'effect'

/**
 * Long-running goals per thread, ported from DSH's goal domain (`@deepseek-ai/dsh-tool-goal`, via the
 * `@dshfiles/goal-tool` fork, MIT) and `@dshfiles/goal-stall-guard` (MIT): a goal keeps its thread's agent working
 * across automatic continuation rounds until it is complete, blocked, paused, out of rounds or stalled.
 */

/** Rounds a goal gets when `goals.create` names none. */
export const defaultMaxRounds = 20
/** The ceiling `goals.extend` never raises a goal past (DSH's standard 256). */
export const maxRoundsCap = 256
/** Rounds one `goals.extend` call may add. */
const maxExtension = 32

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Rounds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxRoundsCap }))

/** A sentence, not a filler: evidence, a blocking condition and a justification need at least a few words. */
const Statement = (maxLength: number) => Schema.Trimmed.check(Schema.isMinLength(12), Schema.isMaxLength(maxLength))

const Objective = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000))

/**
 * `active`: rounds continue whenever a turn of the thread ends. `paused`: kept with its budget, no rounds until a person
 * resumes it. `blocked`: the agent reported the same blocking condition for enough rounds, a person blocked it, or the
 * rounds ran out. `complete`: done, with evidence.
 */
const goalPhases = ['active', 'paused', 'blocked', 'complete'] as const
export const GoalPhase = Schema.Literals(goalPhases)
export type GoalPhase = typeof GoalPhase.Type

/**
 * Why a goal is paused or blocked. `stalled`: rounds without new messages, evidence or diff. `budget`: a guard refused a
 * round. `cancelled`: a person interrupted the turn. `round-limit`: no rounds left. `reported`: the agent reported the
 * same blocking condition across rounds. `user`: a person paused or blocked it.
 */
const reasonCodes = ['stalled', 'budget', 'cancelled', 'round-limit', 'reported', 'user', 'disputed'] as const
const ReasonCode = Schema.Literals(reasonCodes)
type ReasonCode = typeof ReasonCode.Type

export const GoalReason = Schema.Struct({ code: ReasonCode, message: Schema.String })
export type GoalReason = typeof GoalReason.Type

/** A stored guard (`guards.create`) the goal evaluates with `guards.eval`: reads and clauses, decided with no model. */
const GuardCondition = Schema.TaggedStruct('Guard', {
  guardId: Schema.NonEmptyString.annotate({ description: 'The id `guards.create` returned.' }),
})

/**
 * A goal's "done when", every condition required. `Checks` reads the project's declared checks, `Guard` evaluates a
 * stored guard, and `Judge` asks `decide.ask` only once every check and guard holds. The goal probes them before each
 * round, so a condition that already holds completes it with no model turn, and an agent's `goals.complete` is refused
 * while one fails. `Approval` (a person) and `Event` (a `runs.signal`) are waits: the goal starts a plan holding one
 * step per wait, spends no round while only waits are left, and the plan completing continues the goal.
 */
export const DoneCondition = Schema.Union([ChecksCondition, GuardCondition, JudgeCondition, ApprovalCondition, EventCondition])
export type DoneCondition = typeof DoneCondition.Type
const DoneWhen = Schema.Array(DoneCondition).check(Schema.isMinLength(1), Schema.isMaxLength(8))

/** The workstream item a goal serves (`workstream.get`), so the item's progress shows the goal working on it. */
const NodeId = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))

/**
 * What the last probe of a goal's "done when" said. `met`: every condition passed. `unmet`: one failed, `residual` says
 * what is still in the way. `unknown`: one could not be evaluated (no checks declared, no judge, an infrastructure
 * failure): never success, the goal keeps going. `flaky`: checks that passed only on a retry after a timeout or error.
 */
export const GoalVerdict = Schema.Struct({
  status: Schema.Literals(['met', 'unmet', 'unknown']),
  residual: Schema.String,
  receiptId: Schema.NullOr(Schema.String),
  flaky: Schema.Array(Schema.String),
  at: Count,
}).annotate({ identifier: 'GoalVerdict' })
export type GoalVerdict = typeof GoalVerdict.Type

/**
 * Opt-in self-heal (plan 32 §7.5): when a `Guard` condition is not met or a `Checks` condition is red, a judge gives a
 * second opinion. It is journaled on the goal (and beside the guard), and a disagreement names the condition for review.
 * It completes the goal only when `complete` is on too.
 */
export const SelfHeal = Schema.Struct({
  model: Schema.optionalKey(Schema.String).annotate({ description: 'The judge model; the decide plugin’s default when omitted.' }),
  reviewAfter: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))).annotate({
    description:
      'Probes in a row the judge may call the work done beside a failing condition before the goal pauses (`disputed`) and its owner is told to review the condition; default 2.',
  }),
  complete: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Let the judge alone complete the goal: when it calls the work done beside every failing guard and red checks, the goal completes with its reasons as the evidence. Never overrules a Judge, Approval or Event condition. Off by default.',
  }),
})
export type SelfHeal = typeof SelfHeal.Type

export const Goal = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  objective: Objective,
  phase: GoalPhase,
  /** Bumped by every change, so a watcher or a compare-and-set caller sees a change it did not make. */
  revision: Count,
  /** Continuation rounds started so far. */
  rounds: Count,
  maxRounds: Rounds,
  /** Consecutive rounds that produced no new messages, evidence or diff (`goals.progress`). */
  idleRounds: Count,
  /** Consecutive rounds the agent reported a blocking condition (`goals.block`); reset by a round without one. */
  blockReports: Count,
  /** Why the goal is paused or blocked; null while active or complete. */
  reason: Schema.NullOr(GoalReason),
  /** What proved the goal complete; null until then. */
  evidence: Schema.NullOr(Schema.String),
  /** The trigger that continues the goal (`triggers.get`): its history says why each round ran or not. */
  triggerId: Schema.String,
  /** The budget `goals.create { maxCostMicros }` created for the goal's rounds, if any. */
  budgetId: Schema.NullOr(Schema.String),
  /** The person the goal works for: notifications about it go to them. */
  owner: Schema.String,
  createdBy: Schema.String,
  createdAt: Count,
  updatedAt: Count,
  /** The conditions that complete the goal on their own; absent for a goal whose agent declares it done. */
  doneWhen: Schema.optionalKey(DoneWhen),
  node: Schema.optionalKey(NodeId),
  /** The last probe of `doneWhen`; absent until one ran. */
  verdict: Schema.optionalKey(GoalVerdict),
  /** The plan (`plans.get`) holding the goal's `Approval` and `Event` waits; absent when `doneWhen` has none. */
  planId: Schema.optionalKey(Schema.String),
  /** A judge's second opinion when a guard fails; absent means none is asked. */
  selfHeal: Schema.optionalKey(SelfHeal),
})
export type Goal = typeof Goal.Type

const goalEventKinds = [
  'created',
  'edited',
  'round',
  'paused',
  'resumed',
  'completed',
  'blocked',
  'block-reported',
  'extended',
  'idle',
  'skipped',
  'probed',
  'claim-refused',
  'second-opinion',
] as const
const GoalEventKind = Schema.Literals(goalEventKinds)

/** One line of a goal's history: who changed what, and why. */
export const GoalEvent = Schema.Struct({
  seq: Count,
  at: Count,
  kind: GoalEventKind,
  by: Schema.String,
  detail: Schema.String,
})
export type GoalEvent = typeof GoalEvent.Type

export class GoalNotFound extends Schema.TaggedError<GoalNotFound>()('GoalNotFound', { message: Schema.String, hint: Schema.String }) {}

/** A transition the goal's state or the caller's authority does not allow; nothing changed. */
export class GoalsRefused extends Schema.TaggedError<GoalsRefused>()('GoalsRefused', { message: Schema.String, hint: Schema.String }) {}

export class GoalsStorageFailure extends Schema.TaggedError<GoalsStorageFailure>()('GoalsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The id cannot name one goal: shorter than the prefix `goals.list` prints, or a prefix several goals share. Every
 * command that takes a goal id accepts the first 8+ characters `notre goals list` prints.
 */
export class GoalIdInvalid extends Schema.TaggedError<GoalIdInvalid>()('GoalIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The goals the prefix matches, in list order; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A goal on a thread nothing gives a route (council 2026-12-15): its rounds would have nothing to run on, so it is not created. */
export class GoalRouteMissing extends Schema.TaggedError<GoalRouteMissing>()('GoalRouteMissing', {
  thread: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const GoalsError = Schema.Union([GoalNotFound, GoalsRefused, GoalIdInvalid, GoalsStorageFailure, GoalRouteMissing])

/** Which goal: `id`, else the newest goal of `threadId`, else of the calling thread (an agent's turn). */
const Target = {
  id: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The full id, or any unique prefix of at least 8 characters that `notre goals list` prints.',
  }),
  threadId: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Defaults to the calling thread.' }),
}

export const goalsCreate = defineOperation({
  id: 'goals.create',
  kind: 'mutation',
  description:
    'Creates a long-running goal on a thread: whenever a turn of the thread ends without the goal complete, the agent gets another round, up to `maxRounds` (default 20). Use it when the person asks for a long-running objective, not for single-turn work. A person creating it starts the first round at once unless `start: false`; an agent creating it continues after its current turn. `maxCostMicros` also creates a budget on the goal’s rounds. One open goal per thread. Runs only when the person asked.',
  input: Schema.Struct({
    ...Target,
    objective: Objective.annotate({ description: 'The concrete completion objective.' }),
    doneWhen: Schema.optionalKey(DoneWhen).annotate({
      description:
        'Conditions that complete the goal on their own, all required: `{ "_tag": "Checks", "checks"?: [ids] }` (the declared project checks pass), `{ "_tag": "Guard", "guardId": "…" }` (a stored guard holds, decided with no model) and `{ "_tag": "Judge", "criteria": "…" }` (a judge passes the work, asked only once the checks and guards pass), `{ "_tag": "Approval", "reason": "…" }` (a person approves) and `{ "_tag": "Event", "name": "…" }` (a `runs.signal` arrives). Probed before every round, so a goal already met costs no turn. Approval and Event start a plan (`planId`) with one step per wait: no round runs while only waits are left, and the plan completing continues the goal.',
    }),
    node: Schema.optionalKey(NodeId).annotate({ description: 'The workstream item the goal serves.' }),
    selfHeal: Schema.optionalKey(SelfHeal).annotate({
      description:
        'Opt in to a judge’s second opinion whenever a `Guard` condition is not met or a `Checks` condition is red (the failing output as evidence): each answer is journaled (a `second-opinion` event), a judge that calls the work done names the condition for review, and the condition still decides. Costs at most one judge call per failing condition per distinct evidence.',
    }),
    maxRounds: Schema.optionalKey(Rounds),
    maxCostMicros: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
      description: 'Spend limit of the goal’s rounds in micro-dollars (a `trigger` budget); needs the budgets plugin.',
    }),
    start: Schema.optionalKey(Schema.Boolean),
    route: Schema.optionalKey(
      Schema.Struct({
        model: Schema.NonEmptyString.annotate({ description: 'The model its rounds run, `<provider>/<model>`.' }),
        account: Schema.NullOr(Schema.String).annotate({ description: 'The account that pays for it; null: the provider’s first payer.' }),
        effort: Schema.NullOr(Schema.String).annotate({ description: 'The reasoning effort; null: the model’s own.' }),
      }),
    ).annotate({
      description:
        "The route its rounds run on, saved as the thread's; default: the thread's own, else its creator's (a person's Use for new threads, an agent's own route). An MCP client names one when the thread has none.",
    }),
  }),
  output: Goal,
  error: GoalsError,
})

export const goalsGet = defineOperation({
  id: 'goals.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'The current goal of a thread (or one goal by id) with its phase, rounds, why it is paused or blocked, and its recent history; `goal: null` when the thread has none. Read-only.',
  input: Schema.Struct(Target),
  output: Schema.Struct({ goal: Schema.NullOr(Goal), events: Schema.Array(GoalEvent) }),
  error: GoalsError,
})

export const goalsList = defineOperation({
  id: 'goals.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Goals, newest first; filter by thread or phase. Read-only.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.NonEmptyString),
    phase: Schema.optionalKey(GoalPhase),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Array(Goal),
  error: GoalsError,
})

export const goalsUpdate = defineOperation({
  id: 'goals.update',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Edits an open goal’s objective, round limit or workstream node. A person may edit any goal; the agent of the goal’s own thread may edit it too, but only a person may change `doneWhen` or `selfHeal` (the conditions that decide its completion). `revision`, when given, must be the current one (compare-and-set). Runs only when the person asked or the goal’s round calls for it.',
  input: Schema.Struct({
    ...Target,
    objective: Schema.optionalKey(Objective),
    maxRounds: Schema.optionalKey(Rounds),
    doneWhen: Schema.optionalKey(Schema.NullOr(DoneWhen)).annotate({
      description: 'Replaces the goal’s conditions; null removes them. The plan holding the old waits is stopped, and new waits start a new one.',
    }),
    node: Schema.optionalKey(Schema.NullOr(NodeId)).annotate({ description: 'The workstream item the goal serves; null removes it.' }),
    selfHeal: Schema.optionalKey(Schema.NullOr(SelfHeal)).annotate({
      description: 'Switches the judge’s second opinion on (as on goals.create) or, with null, off.',
    }),
    revision: Schema.optionalKey(Count),
  }),
  output: Goal,
  error: GoalsError,
})

export const goalsPause = defineOperation({
  id: 'goals.pause',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Pauses an active goal: no more rounds until goals.resume; its rounds and budget are kept. A person or the agent of the goal’s own thread may pause it. Runs only when the person asked or the goal’s round calls for it.',
  input: Schema.Struct({ ...Target, reason: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(500))) }),
  output: Goal,
  error: GoalsError,
})

export const goalsResume = defineOperation({
  id: 'goals.resume',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Resumes a paused or blocked goal (a stall, a budget refusal, a stopped turn, a reported block) and starts the next round when no turn is running. A person or the agent of the goal’s own thread may resume it; a goal out of rounds needs goals.extend. Runs only when the person asked or the goal’s round calls for it.',
  input: Schema.Struct(Target),
  output: Goal,
  error: GoalsError,
})

export const goalsComplete = defineOperation({
  id: 'goals.complete',
  kind: 'mutation',
  description:
    'Marks the goal complete. Call it only when every requirement of the objective is met and verified, with concrete `evidence` (commands run and their result, files changed, tests passing). Rounds stop. A goal with `doneWhen` checks its conditions first and refuses an agent while one fails, with what is still in the way. Runs only when the person asked or the goal’s round calls for it.',
  input: Schema.Struct({ ...Target, evidence: Statement(4_000).annotate({ description: 'Concrete evidence that every requirement is met and verified.' }) }),
  output: Goal,
  error: GoalsError,
})

export const BlockOutcome = Schema.Struct({
  goal: Goal,
  /** True once the goal is blocked; false while the report still waits for more consecutive rounds. */
  blocked: Schema.Boolean,
  /** Consecutive rounds reported so far, and how many an agent needs before the goal blocks. */
  reports: Count,
  needed: Count,
  note: Schema.String,
})
export type BlockOutcome = typeof BlockOutcome.Type

export const goalsBlock = defineOperation({
  id: 'goals.block',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Reports that the goal cannot progress, with the concrete blocking `reason`. A person blocks it at once. An agent blocks it only after reporting the same condition in enough consecutive rounds (default 3): earlier reports are recorded and the goal keeps going. Difficulty, uncertainty or remaining work is not a block. Runs only when the person asked or the goal’s round calls for it.',
  input: Schema.Struct({ ...Target, reason: Statement(2_000).annotate({ description: 'The concrete condition that blocks progress.' }) }),
  output: BlockOutcome,
  error: GoalsError,
})

export const goalsExtend = defineOperation({
  id: 'goals.extend',
  kind: 'mutation',
  description:
    'Adds 1–32 rounds to a goal (never past 256), never changing its objective. An agent may extend only on its last round or once the rounds ran out, with concrete progress and why more rounds stay within what the person asked; a goal blocked by its round limit becomes active again. Do not use it to re-poll work waiting on a person. Runs only when the person asked or the goal’s last round calls for it.',
  input: Schema.Struct({
    ...Target,
    rounds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxExtension })),
    justification: Statement(2_000).annotate({ description: 'Progress so far, remaining work, and why more rounds are justified.' }),
  }),
  output: Goal,
  error: GoalsError,
})

export const goalsWatch = defineOperation({
  id: 'goals.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default'],
  description: 'The current goal of a thread, then the goal again each time it changes (rounds, phase, evidence). Read-only.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString }),
  output: Schema.Struct({ goal: Schema.NullOr(Goal) }),
  error: GoalsError,
})

export const ContinueOutcome = Schema.Struct({
  /** `round`: the next round started. `none`: nothing to do (why in `note`). `paused` / `blocked`: the goal stopped. `complete`: its `doneWhen` passed. */
  action: Schema.Literals(['round', 'none', 'paused', 'blocked', 'complete']),
  goalId: Schema.String,
  round: Count,
  runId: Schema.NullOr(Schema.String),
  note: Schema.String,
})
export type ContinueOutcome = typeof ContinueOutcome.Type

/**
 * Internal: the goal trigger's action. A turn of the goal's thread ended (`runId`, `state`), or a kick (`runId: null`)
 * from goals.create, goals.resume or goals.extend: account the ended round, then start the next one or stop.
 */
export const goalsContinue = defineOperation({
  id: 'goals.continue',
  kind: 'mutation',
  description:
    'Internal: a turn of a goal’s thread ended; counts the round, detects a stall, then starts the next round or stops the goal. The goal’s trigger calls it. Runs only when a goal trigger ran.',
  input: Schema.Struct({ goalId: Schema.NonEmptyString, runId: Schema.NullOr(Schema.String), state: Schema.String }),
  output: ContinueOutcome,
  error: GoalsError,
})

/**
 * Internal seam: what a finished round produced. The default reads the round's agent messages; `signals` counts text and
 * tool calls, `fingerprint` identifies them. A plugin adds a signal (a workspace diff, a test run) with a `finalize`.
 */
export const goalsProgress = defineOperation({
  id: 'goals.progress',
  kind: 'query',
  description: 'Internal: what a goal round produced (messages, evidence, changes) as a fingerprint and a signal count; the stall check compares rounds.',
  input: Schema.Struct({ goalId: Schema.String, threadId: Schema.String, runId: Schema.String }),
  output: Schema.Struct({ fingerprint: Schema.String, signals: Count }),
  error: GoalsError,
})

/**
 * Internal: the `<goals>` block a turn of this thread opens with. A CLI runtime gets no agent-loop context injection, so
 * this is how an open goal — and a goal nothing moved for `staleAfterMinutes` — reaches a turn that runs on one. It reads
 * the thread's open goal and the open goals of the threads it delegated to (`delegation.childThreads` by id, when that plugin is
 * loaded), and answers `text: null` when it has none.
 */
export const goalsBrief = defineOperation({
  id: 'goals.brief',
  kind: 'query',
  description:
    'Internal: the `<goals>` block a turn of this thread opens with (its open goal, then its delegated threads’), or null when none is open. Read-only.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString }),
  output: Schema.Struct({ text: Schema.NullOr(Schema.String) }),
  error: GoalsError,
})

/**
 * Internal: the staleness sweep. Every active goal whose last round is older than `staleAfterMinutes` and whose thread
 * runs no turn gets its trigger fired, so an idle lead wakes and continues its goal. Runs on a timer in the plugin and
 * by hand in tests.
 */
export const goalsSweep = defineOperation({
  id: 'goals.sweep',
  kind: 'mutation',
  description:
    'Internal: runs the trigger of every idle active goal whose thread runs no turn, so an idle lead wakes. Read-only apart from the goal rounds it starts. Runs only when the sweep interval is due.',
  input: Schema.Struct({}),
  output: Schema.Struct({ swept: Count, goalIds: Schema.Array(Schema.String) }),
  error: GoalsError,
})

export const operations = [
  goalsCreate,
  goalsGet,
  goalsList,
  goalsUpdate,
  goalsPause,
  goalsResume,
  goalsComplete,
  goalsBlock,
  goalsExtend,
  goalsWatch,
  goalsContinue,
  goalsProgress,
  goalsBrief,
  goalsSweep,
]
