import { TriggerAction, WhereClause } from '@notrecode/runtime-contracts/trigger-spec'
import { PlanDrift } from '@notrecode/kernel/errors'
import { defineOperation } from '@notrecode/kernel/operation'
import { ApprovalChanged, JournalError, RunDetail, RunNotFound, RunEvent, RunStateConflict, StaleEpoch, UnknownRunKind } from '@notrecode/runs/contracts'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({ [settingKindKey]: 'model' })

/**
 * Plans: an ordered list of steps, each an instruction plus a win condition the kernel can check. A goal is the
 * degenerate plan of one judged step, so the loop policy (rounds, stall, budget, caps) is the same; what a plan adds is
 * a condition per step and a position in a sequence. The run is the only state machine: this plugin's row is a
 * projection of it (`{ id, threadId, title, runId }`), never a second copy of its state.
 */

/** Rounds a step gets when its loop names none. */
export const defaultStepRounds = 20
/** The ceiling a step never grows past, the same 256 a goal has. */
export const maxStepRounds = 256
/** Steps one plan may have. A plan is a commitment; five hundred steps is a list nobody reviews. */
const maxSteps = 50

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Rounds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxStepRounds }))
/** A sentence, not a filler: a question, a criterion and a reason each carry a few words. */
const Statement = (maxLength: number) => Schema.Trimmed.check(Schema.isMinLength(12), Schema.isMaxLength(maxLength))
const StepKey = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/))

/**
 * Why a person is asked instead of the agent deciding. A gate is rare by design: an agent works and decides on its
 * own, and asks a person only for an action it must not take alone (a destructive write, production, money, a secret, a
 * permission change) or when the user asked to review. `requested-by-user` is the only reason that is not sensitive.
 */
export const approvalReasons = ['destructive', 'production', 'money', 'secrets', 'permissions', 'requested-by-user'] as const
export const ApprovalReason = Schema.Literals(approvalReasons)
export type ApprovalReason = typeof ApprovalReason.Type

/** The project's declared checks pass on the current revision. */
export const ChecksCondition = Schema.TaggedStruct('Checks', {
  checks: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/)))).annotate({
    description: 'Check ids of the project’s declared checks; omitted means every declared check.',
  }),
})

/** A judge (`decide.ask`) passes the work against written criteria. */
export const JudgeCondition = Schema.TaggedStruct('Judge', {
  criteria: Statement(4_000).annotate({ description: 'What a pass requires, each condition concrete and checkable.' }),
  model: Schema.optionalKey(ModelId).annotate({
    description: 'The model the judge turn uses; omitted means the installation’s configured or cheapest model.',
  }),
})

/** A stored guard (`guards.eval`) is `met`: decided by a program from query reads, with no model (plan 32 §6.4). */
const GuardCondition = Schema.TaggedStruct('Guard', {
  guardId: Schema.NonEmptyString.annotate({ description: 'The guard id, as `notre guards list` prints it; refused when no such guard exists.' }),
})

export const ApprovalCondition = Schema.TaggedStruct('Approval', {
  reason: Schema.optionalKey(ApprovalReason).annotate({
    description: 'Why a person decides, from approvalReasons. Required: a plan whose Approval step names no reason is refused.',
  }),
  by: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Participants allowed to approve, besides the plan’s owner.' }),
  note: Schema.optionalKey(Schema.String).annotate({ description: 'What the approver reads: the changes, the receipt, the URL.' }),
  timeoutHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 }))),
})

export const EventCondition = Schema.TaggedStruct('Event', {
  name: Schema.NonEmptyString.annotate({ description: 'The `runs.signal` event the step waits for.' }),
  where: Schema.optionalKey(Schema.Array(WhereClause)).annotate({ description: 'Conditions the event data must hold.' }),
  timeoutHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 }))),
})

/**
 * What makes a step done. `Checks`, `Guard` and `Judge` are mechanical, `Approval` is a person, `Event` is something
 * outside.
 */
export const Condition = Schema.Union([ChecksCondition, GuardCondition, JudgeCondition, ApprovalCondition, EventCondition])
export type Condition = typeof Condition.Type

/** How many rounds a step gets and what one round may spend. */
const StepLoop = Schema.Struct({
  maxRounds: Schema.optionalKey(Rounds).annotate({ description: 'Rounds this step may use. Default 20, never past 256.' }),
  maxCostMicros: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'Spend limit of this step’s rounds, in micro-dollars.',
  }),
  timeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 * 24 * 3_600_000 }))).annotate({
    description: 'How long each wait of this step may last, in ms: an event or a person that never arrives parks the step instead of holding it open.',
  }),
  stallRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 50 }))).annotate({
    description: 'Consecutive rounds that produced nothing new before the step parks. Default 3.',
  }),
})
type StepLoop = typeof StepLoop.Type

/**
 * When a step asks its own check before it spends a round. `first` probes once, before the step's first round: a check
 * that already holds marks the step done with its receipt and no agent turn (`via: "probe"`), which is what makes a
 * re-run of a landed plan free. `never` (the default) spends the round first, as every plan did before this field.
 */
const StepProbe = Schema.Literals(['first', 'never'])

/**
 * What undoes a step, or why nothing can. The run is a saga (`runs` compensates a failed or cancelled plan), so a step
 * that changes something outside the workspace says what reverts it; a step that only reads says why it needs no undo,
 * which is the one field that makes "this step is reversible" a claim and not a hope.
 */
const StepRollback = Schema.Union([
  Schema.TaggedStruct('Undo', {
    run: Schema.NonEmptyArray(TriggerAction).annotate({
      description: 'The actions that undo this step, run in order when the plan is cancelled, or when a person compensates its failed run.',
    }),
  }),
  Schema.TaggedStruct('None', {
    reason: Statement(1_000).annotate({ description: 'Why this step needs no undo: it reads, or it is the last word on what it changes.' }),
  }),
])
type StepRollback = typeof StepRollback.Type

export const Step = Schema.Struct({
  key: StepKey.annotate({ description: 'Stable journal key of this step; unique in the plan.' }),
  title: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))),
  run: Schema.optionalKey(Schema.NonEmptyArray(TriggerAction)).annotate({
    description: 'Declarative work, run before the instruction: the trigger action union.',
  }),
  do: Schema.optionalKey(Statement(4_000)).annotate({
    description: 'The instruction an agent round follows; empty for a step that only waits for a plan approval.',
  }),
  condition: Condition,
  needs: Schema.optionalKey(Schema.Array(StepKey)).annotate({
    description:
      'Step keys this step waits for: it starts only once every step it needs proved its own condition. Omitted means it needs nothing, which is what a plain ordered plan declares.',
  }),
  probe: Schema.optionalKey(StepProbe).annotate({
    description:
      '`first` asks this step’s `Checks` or `Guard` condition before its first round and skips the agent turn when it already holds; `never` (default) spends the round first. Only a `Checks` or `Guard` step can be probed.',
  }),
  loop: Schema.optionalKey(StepLoop),
  onFail: Schema.optionalKey(Schema.Struct({ repair: Statement(4_000) })).annotate({
    description: 'One repair round with this instruction when the condition fails, then the loop continues.',
  }),
  rollback: Schema.optionalKey(StepRollback).annotate({
    description: 'What undoes this step (`{ _tag: "Undo", run: [...] }`), or why nothing can (`{ _tag: "None", reason }`).',
  }),
  after: Schema.optionalKey(Schema.NonEmptyArray(TriggerAction)).annotate({ description: 'Runs once the condition holds, before the next step.' }),
})
export type Step = typeof Step.Type

/** What `plans.start` accepts: the definition, or the thread's todos promoted one step per item. */
export const PlanDefinition = Schema.Struct({
  title: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  steps: Schema.NonEmptyArray(Step).check(Schema.isMaxLength(maxSteps)),
  concurrency: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSteps }))).annotate({
    description: 'Steps that may run at once inside one layer of the graph. Default 1: steps run one at a time, in declaration order within a layer.',
  }),
  budgetMicros: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({ description: 'Spend limit of the whole plan, in micro-dollars.' }),
  onComplete: Schema.optionalKey(Schema.NonEmptyArray(TriggerAction)).annotate({ description: 'Runs once every step passed.' }),
})
export type PlanDefinition = typeof PlanDefinition.Type

/** The stored projection: which run a plan is, never what state it is in (the run is). */
export const PlanRow = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  runId: Schema.String,
  owner: Schema.String,
  createdBy: Schema.String,
  createdAt: Count,
  updatedAt: Count,
})
export type PlanRow = typeof PlanRow.Type

/** Where a plan is, read from its run: the run is the state machine and this is the word a person reads. */
export const PlanPhase = Schema.Literals(['none', 'pending', 'running', 'waiting', 'complete', 'failed', 'cancelled'])
export type PlanPhase = typeof PlanPhase.Type

/**
 * How far one step got. `done` once its condition held, `waiting` while it is parked on that condition, `rejected` when
 * a person refused its gate (the next round asks again), `failed` when the plan ended on it.
 */
export const PlanStepState = Schema.Literals(['pending', 'running', 'waiting', 'done', 'rejected', 'failed'])
export type PlanStepState = typeof PlanStepState.Type

/** One step as the CLI, the TUI and the palette read it: its key, how far it got, and its kind of condition. */
export const PlanStepLine = Schema.Struct({
  key: StepKey,
  state: PlanStepState,
  /** The condition's kind, lower-case: `checks`, `judge`, `approval` or `event`. */
  condition: Schema.String,
  rounds: Count,
})
export type PlanStepLine = typeof PlanStepLine.Type

/** One step as the UI reads it: its instruction, its condition, and how far it got. */
export const PlanStepView = Schema.Struct({
  key: StepKey,
  title: Schema.NullOr(Schema.String),
  condition: Condition,
  state: PlanStepState,
  rounds: Count,
  /** The receipt a `Checks` condition produced, when the journal names one. */
  receiptId: Schema.NullOr(Schema.String),
  /** What undoes the step, or why nothing can; null when the step declared neither. */
  rollback: Schema.NullOr(StepRollback),
  /** `probe` when the step's own check proved it before any turn, `rounds` once a round ran; null before either. */
  decidedBy: Schema.NullOr(Schema.Literals(['probe', 'rounds'])),
  /** Tokens (input + output) the step's round turns metered, read by each turn's run id; null when usage is not loaded. */
  roundTokens: Schema.NullOr(Count),
})
export type PlanStepView = typeof PlanStepView.Type

export const PlanSummary = Schema.Struct({
  ...PlanRow.fields,
  /** The run's own state, read from the run at read time. */
  state: Schema.String,
  currentStep: Schema.NullOr(Schema.String),
  steps: Count,
})
export type PlanSummary = typeof PlanSummary.Type

export const PlanDetail = Schema.Struct({
  plan: PlanRow,
  /** The run, with its journal: a step's rounds, receipt and approval are activities, not a second record. */
  run: RunDetail,
  definition: PlanDefinition,
  steps: Schema.Array(PlanStepView),
})
export type PlanDetail = typeof PlanDetail.Type

export class PlanNotFound extends Schema.TaggedError<PlanNotFound>()('PlanNotFound', { message: Schema.String, hint: Schema.String }) {}

/** A request the plan or the caller’s authority does not allow; nothing changed. */
export class PlansRefused extends Schema.TaggedError<PlansRefused>()('PlansRefused', { message: Schema.String, hint: Schema.String }) {}

export class PlansStorageFailure extends Schema.TaggedError<PlansStorageFailure>()('PlansStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PlanIdInvalid extends Schema.TaggedError<PlanIdInvalid>()('PlanIdInvalid', {
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * What a plan operation can refuse with: this plugin's own refusals, plus the runs errors its calls keep their meaning
 * from (`RunNotFound` stays `RunNotFound`, never a storage failure) — a caller reads the tag and its hint.
 */
/** A plan on a thread nothing gives a route (council 2026-12-15): its steps would have nothing to run on, so it is not started. */
export class PlanRouteMissing extends Schema.TaggedError<PlanRouteMissing>()('PlanRouteMissing', {
  thread: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const PlansError = Schema.Union([
  PlanRouteMissing,
  PlanNotFound,
  PlansRefused,
  PlanIdInvalid,
  PlansStorageFailure,
  RunNotFound,
  RunStateConflict,
  UnknownRunKind,
  PlanDrift,
  JournalError,
  StaleEpoch,
])
type PlansError = typeof PlansError.Type

const Target = {
  id: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The full id, or any unique prefix of at least 8 characters that `notre plans list` prints.',
  }),
  threadId: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Defaults to the calling thread.' }),
}

/** Orders one request may hold: a batch a person reviews, not a backlog. */
const maxOrders = 32
/** Files one order may own: an order that names more is a directory, and a directory is not exact ownership. */
const maxOrderPaths = 64

/**
 * One executor order as a planner hands it over: the backlog item it executes, the exact files it may write, and who
 * runs it. The paths are declared, never enforced — a landed order is still checked against what it changed.
 */
const OrderEntry = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/)).annotate({ description: 'Stable key of this order; unique in the request.' }),
  itemId: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
    description: 'The backlog item this order executes (`backlog.list` prints its id).',
  }),
  title: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  own: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
    .check(Schema.isMaxLength(maxOrderPaths))
    .annotate({
      description: 'The exact POSIX files this order may write, relative to the workspace root. Nothing else, and no rule for a set of files.',
    }),
  instructions: Schema.Trimmed.check(Schema.isMinLength(12), Schema.isMaxLength(8_000)).annotate({
    description: 'What the executor is told, in full: the change, its proof and what it must not touch.',
  }),
  agent: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({ description: 'The executor session that runs this order.' }),
  model: Schema.optionalKey(ModelId).annotate({
    description: 'The model the executor runs on; omitted means the executor’s own.',
  }),
  hostHint: Schema.optionalKey(Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(200))).annotate({
    description: 'Where the order is expected to run. A hint, never a promise of placement.',
  }),
})
type OrderEntry = typeof OrderEntry.Type

/** What a planner hands `plans.previewOrders`: one versioned batch of orders, self-contained, with no inventory read. */
export const OrdersRequest = Schema.Struct({
  version: Schema.Literal(1).annotate({ description: 'The request format: always 1, so a caller can refuse a batch it does not understand.' }),
  title: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(300)).annotate({
    description: 'A short name for the batch: what the packet and the dispatch are called.',
  }),
  landing: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)).annotate({
    description: 'The named landing bookmark every order is stacked onto.',
  }),
  base: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)).annotate({ description: 'The full base commit the batch was planned against.' }),
  orders: Schema.NonEmptyArray(OrderEntry).check(Schema.isMaxLength(maxOrders)),
})
export type OrdersRequest = typeof OrdersRequest.Type

/** One order as the packet carries it: every field present, its ownership sorted, so two calls encode the same bytes. */
const OrderRecord = Schema.Struct({
  key: Schema.String,
  itemId: Schema.String,
  title: Schema.String,
  own: Schema.Array(Schema.String),
  instructions: Schema.String,
  agent: Schema.String,
  model: Schema.NullOr(Schema.String),
  hostHint: Schema.NullOr(Schema.String),
})
type OrderRecord = typeof OrderRecord.Type

/** The canonical packet: what the digest is computed over, before the digest itself. */
export const OrdersPacket = Schema.Struct({
  version: Schema.Literal(1),
  title: Schema.String,
  landing: Schema.String,
  base: Schema.String,
  count: Count,
  orders: Schema.Array(OrderRecord),
})
export type OrdersPacket = typeof OrdersPacket.Type

/** What a preview answers: the packet, its orders in the caller's order, and one digest over the canonical encoding. */
export const OrdersPreview = Schema.Struct({ ...OrdersPacket.fields, digest: Schema.String })
export type OrdersPreview = typeof OrdersPreview.Type

export const plansPreviewOrders = defineOperation({
  id: 'plans.previewOrders',
  kind: 'query',
  description:
    'Reads a batch of executor orders as inspectable data: one versioned request of 1–32 orders, each naming its backlog item, the exact POSIX files it may write, its instructions, its agent and optionally its model and host hint. Refuses ownership that is not exact and disjoint — an absolute, Windows, glob, traversal, control or non-NFC path, a reserved `.git`/`.jj`/`.notrecode` segment, an empty Own, two orders overlapping on a file or a folder, two paths that differ only by case, a repeated order key or backlog item — naming the recovery for each. Returns the canonical packet with each order’s ownership sorted, the caller’s order kept, the count and one stable digest. It starts nothing, writes nothing and reads no inventory. Read-only.',
  input: OrdersRequest,
  output: OrdersPreview,
  error: PlansError,
})

export const plansStart = defineOperation({
  id: 'plans.start',
  kind: 'mutation',
  description:
    'Starts a plan: an ordered list of steps, each an instruction (`do`) or declarative work (`run`) plus the condition that makes it done. It runs as a durable `plan.run`, so it survives a restart, waits for a person or an event without a process, and journals every round. `stepsFrom: "todos"` promotes the thread’s todo list instead of passing `plan`, one step per item. A plan approval is rare by design: an `Approval` condition MUST carry `reason` from destructive, production, money, secrets, permissions or requested-by-user — ask a person for those, or when a person asked to review, and decide everything else yourself; a plan whose Approval step names no reason is refused. Runs only when the person asked.',
  input: Schema.Struct({
    ...Target,
    plan: Schema.optionalKey(PlanDefinition).annotate({ description: 'The plan to run; omit it with `stepsFrom: "todos"`.' }),
    stepsFrom: Schema.optionalKey(Schema.Literal('todos')).annotate({ description: 'Build the steps from the thread’s todos, one step per item.' }),
  }),
  output: PlanSummary,
  error: PlansError,
})

export const plansFromTodos = defineOperation({
  id: 'plans.fromTodos',
  kind: 'query',
  description:
    'Reads the thread’s todo list as a plan draft: one step per open todo, in the list’s order, each step’s instruction the todo’s own words and each win condition the recorded check the project’s declared checks leave behind. A completed todo is left out. The draft is the `plan` `plans.start` takes, so drafting costs nothing and starting stays the caller’s decision. Read-only.',
  input: Schema.Struct({ threadId: Target.threadId }),
  output: PlanDefinition,
  error: PlansError,
})

export const plansGet = defineOperation({
  id: 'plans.get',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The plan of a thread (or one plan by id): `phase`, its steps (`key`, `state`, kind of `condition`, `rounds`) and the run behind it with each step’s condition and how far it got. `plan: null` and `phase: "none"` when the thread has none. Read-only.',
  input: Schema.Struct(Target),
  output: Schema.Struct({
    plan: Schema.NullOr(PlanDetail),
    /** The plan's phase, `none` when the thread has no plan. */
    phase: PlanPhase,
    /** Every step in order, flat: what a render shows and a script reads. */
    steps: Schema.Array(PlanStepLine),
  }),
  error: PlansError,
})

export const plansList = defineOperation({
  id: 'plans.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'Plans, newest first; filter by thread. Each row names its run’s state and current step. Read-only.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Filter plans to this thread; omitted lists plans from all threads.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
      description: 'Maximum number of plans to return, from 1 to 100.',
    }),
  }),
  output: Schema.Array(PlanSummary),
  error: PlansError,
})

export const plansPause = defineOperation({
  id: 'plans.pause',
  kind: 'mutation',
  description: 'Pauses a running plan at its next activity boundary; `plans.resume` continues it from its journal. Runs only when the person asked.',
  input: Schema.Struct(Target),
  output: PlanSummary,
  error: PlansError,
})

export const plansResume = defineOperation({
  id: 'plans.resume',
  kind: 'mutation',
  description:
    'Resumes a paused plan from its journal. Only a person may resume: a plan a budget, a stall or an interrupt stopped waits for the person who decided to stop it. Runs only when the person asked.',
  input: Schema.Struct(Target),
  output: PlanSummary,
  error: PlansError,
})

export const plansCancel = defineOperation({
  id: 'plans.cancel',
  kind: 'mutation',
  description: 'Cancels a plan: a parked plan at once, a running one at its next activity boundary. Idempotent. Runs only when the person asked.',
  input: Schema.Struct({
    ...Target,
    reason: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(500))).annotate({ description: 'Why the plan is being cancelled.' }),
  }),
  output: PlanSummary,
  error: PlansError,
})

export const plansExtend = defineOperation({
  id: 'plans.extend',
  kind: 'mutation',
  description:
    'Continues the step a plan is parked on (`runs.signal` `plan.extend`): 1–32 rounds, never past 256. A step parks at its round cap, on a stall (rounds that produced nothing new), on a condition it cannot run (no declared checks, no judge model), after a person said no to its plan, which the next round asks again, when a crash hid whether one of its actions happened, which the next round runs again, and on an action it was refused, which a person does themselves: continuing counts it as done and goes on after it, and only a person may. Otherwise a person may extend any parked step; an agent only one it stalled or ran out of rounds on, with a justification. Runs only when the person asked or the plan’s last round calls for it.',
  input: Schema.Struct({
    ...Target,
    rounds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })).annotate({ description: 'Number of additional rounds, from 1 to 32.' }),
    justification: Statement(2_000).annotate({ description: 'Progress so far, remaining work, and why more rounds are justified.' }),
  }),
  output: PlanSummary,
  error: PlansError,
})

export const plansApprove = defineOperation({
  id: 'plans.approve',
  kind: 'mutation',
  approval: true,
  description:
    'Approves the person a plan step waits for and resumes the plan. `key` names the step whose plan approval to answer, when the plan has several; it defaults to the step waiting now. The approvers are the plan’s owner plus the participants the step names in `by`; the agent or run that did the step’s work can never approve it, and neither can an agent, bot or service. Recorded once per wait. Runs only when the person asked.',
  input: Schema.Struct({
    ...Target,
    key: Schema.optionalKey(StepKey).annotate({ description: 'The step whose plan approval to answer; defaults to the step waiting now.' }),
    request: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'The digest of the plan approval the person read (`pendingApproval.request.digest` from runs.get on the plan’s run): a plan approval that changed since is refused with ApprovalChanged.',
      }),
    ),
  }),
  output: PlanSummary,
  error: Schema.Union([PlansError, ApprovalChanged]),
})

export const plansReject = defineOperation({
  id: 'plans.reject',
  kind: 'mutation',
  approval: true,
  description:
    'Rejects the person a plan step waits for, with the reason the approver gives. The step parks (`ApprovalMode` return): the plan records what was rejected and waits, instead of failing and losing the work; a later `plans.extend` runs a repair round and asks again. Same approvers as `plans.approve`. Runs only when the person asked.',
  input: Schema.Struct({
    ...Target,
    key: Schema.optionalKey(StepKey).annotate({ description: 'The step whose plan approval to answer; defaults to the step waiting now.' }),
    reason: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(2_000))).annotate({ description: 'Why the approval was rejected.' }),
  }),
  output: PlanSummary,
  error: Schema.Union([PlansError, ApprovalChanged]),
})

/** One plan event: the run’s own event, so a watcher of a plan needs no second stream. */
const PlanWatchEvent = Schema.Struct({ planId: Schema.String, runId: Schema.String, event: RunEvent })
type PlanWatchEvent = typeof PlanWatchEvent.Type

export const plansWatch = defineOperation({
  id: 'plans.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description: 'The plan of a thread, then each event of its run (a step’s round, a wait, a person’s decision). Read-only.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString }),
  output: PlanWatchEvent,
  error: PlansError,
})

/** The run kind a plan runs as. */
export const planRunKind = 'plan.run'

/**
 * The event a parked step waits for: one channel for every reason a step stops (its round cap, a stall, a condition it
 * cannot run, a gate a person rejected, an action only a person may do). `plans.extend` delivers it, so a person has one
 * command to continue a plan.
 */
export const planExtendEvent = 'plan.extend'

/** The activity a step's first round journals; a later round appends `:round-<n>`. */
const stepActivityOf = (stepKey: string) => `step:${stepKey}`

/**
 * The approval wait a gate parks on, so `plans.approve` can find which step and who was named. A gate a person rejected
 * is asked again by the next round under the attempt's own key: a decision is recorded once per wait.
 */
const approvalKeyOf = (planId: string, stepKey: string, attempt = 1) => (attempt <= 1 ? `plan.${planId}.${stepKey}` : `plan.${planId}.${stepKey}.${attempt}`)

/** The step an approval key names, or null when the key is not a plan approval. */
const stepOfApprovalKey = (key: string): string | null => {
  const parts = key.split('.')
  return parts.length >= 3 && parts[0] === 'plan' && parts[2] !== undefined && parts[2] !== '' ? parts[2] : null
}

/**
 * The journal names a plan derives. A step is its own namespace: `step:<key>:round-<n>` is one attempt (the change it
 * makes), `:round-<n>:action-<m>` one action it ran first, `:check-<n>` what its condition said, `:probe-<n>` the check asked before that round, `:receipt-<id>` the checks
 * receipt it produced, `:held-<n>` that the probe proved the step with no turn, `:rejected-<n>` a person's
 * refusal, `:passed` that its condition held, `:after` the work that ran then.
 */
const roundActivityOf = (stepKey: string, round: number) => `${stepActivityOf(stepKey)}:round-${round}`
const probeActivityOf = (stepKey: string, round: number) => `${stepActivityOf(stepKey)}:probe-${round}`
const checkActivityOf = (stepKey: string, round: number) => `${stepActivityOf(stepKey)}:check-${round}`
const receiptActivityOf = (stepKey: string, round: number, receiptId: string) => `${stepActivityOf(stepKey)}:receipt-${round}-${receiptId}`
const rejectedActivityOf = (stepKey: string, attempt: number) => `${stepActivityOf(stepKey)}:rejected-${attempt}`
const parkedActivityOf = (stepKey: string, park: number) => `${stepActivityOf(stepKey)}:parked-${park}`
/** The wait a parked step sits on; one that waits for work only a person may do is named apart, so nobody else continues it. */
const parkedWaitOf = (stepKey: string, park: number) => `${stepKey}:extend-${park}`
/** The run journal prefixes a named wait with `wait:`. Match the step and park at the end of the key. */
const stepOfParkedWait = (key: string) => /(?:^|:)([a-z0-9-]+):extend-\d+$/.exec(key)?.[1]
const personWaitOf = (stepKey: string, park: number) => `${stepKey}:person-${park}`
const waitsForPerson = (waitKey: string) => /:person-\d+$/.test(waitKey)
const afterActivityOf = (stepKey: string) => `${stepActivityOf(stepKey)}:after`
const heldActivityOf = (stepKey: string, round: number) => `${stepActivityOf(stepKey)}:held-${round}`
const passedActivityOf = (stepKey: string) => `${stepActivityOf(stepKey)}:passed`
/** A journal key as an id: a correlation and a run id end up in a CLI argument and a URL, and neither may carry `/` or `:`. */
const idOf = (idempotencyKey: string) => idempotencyKey.replaceAll('/', '-').replaceAll(':', '-')
/** The agent turn a round starts is named after the round's own journal key, so a retry finds the same turn. */
const turnRunIdOf = (idempotencyKey: string) => `${idOf(idempotencyKey)}-turn`
/** The turn run a round of a plan run started: the run id its usage is metered under. */
const roundTurnOf = (input: { readonly runId: string; readonly stepKey: string; readonly round: number }) =>
  turnRunIdOf(`${input.runId}/${roundActivityOf(input.stepKey, input.round)}`)

/** The journal keys a plan derives: a step's activity, its round's names, and the approval wait a gate parks on. */
export class PlanKeys {
  static readonly stepActivityOf = stepActivityOf
  static readonly approvalKeyOf = approvalKeyOf
  static readonly stepOfApprovalKey = stepOfApprovalKey
  static readonly roundActivityOf = roundActivityOf
  static readonly probeActivityOf = probeActivityOf
  static readonly checkActivityOf = checkActivityOf
  static readonly receiptActivityOf = receiptActivityOf
  static readonly rejectedActivityOf = rejectedActivityOf
  static readonly parkedActivityOf = parkedActivityOf
  static readonly parkedWaitOf = parkedWaitOf
  static readonly stepOfParkedWait = stepOfParkedWait
  static readonly personWaitOf = personWaitOf
  static readonly waitsForPerson = waitsForPerson
  static readonly afterActivityOf = afterActivityOf
  static readonly heldActivityOf = heldActivityOf
  static readonly passedActivityOf = passedActivityOf
  static readonly idOf = idOf
  static readonly turnRunIdOf = turnRunIdOf
  static readonly roundTurnOf = roundTurnOf
}

export const PlanRunInput = Schema.Struct({ planId: Schema.String, threadId: Schema.String, definition: PlanDefinition, runId: Schema.String })
export type PlanRunInput = typeof PlanRunInput.Type

/** What a finished plan run reports: every step that ran, and in how many rounds it proved itself. */
const PlanRunOutput = Schema.Struct({ steps: Schema.Array(Schema.Struct({ key: Schema.String, rounds: Count })) })
type PlanRunOutput = typeof PlanRunOutput.Type

export const operations = [
  plansStart,
  plansFromTodos,
  plansPreviewOrders,
  plansGet,
  plansList,
  plansPause,
  plansResume,
  plansCancel,
  plansExtend,
  plansApprove,
  plansReject,
  plansWatch,
]
