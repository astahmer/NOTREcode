import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const userAsked = 'Runs only when the person or an agent asked.'
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How a task's completion is checked before it counts as done: a command that must exit 0, or a reviewer agent's verdict. */
export const Verification = Schema.Union([
  Schema.TaggedStruct('Command', {
    command: Schema.NonEmptyString.annotate({ description: 'Run with shell.run in the workspace; exit code 0 passes.' }),
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_600_000 }))),
  }),
  Schema.TaggedStruct('Reviewer', {
    agent: Schema.NonEmptyString.annotate({ description: 'The agent that reviews the contributions; its answer must contain VERDICT: PASS.' }),
    model: Schema.optionalKey(Schema.String),
  }),
])
export type Verification = typeof Verification.Type

/**
 * What a passing verification does to the backlog item: `review` (default) moves it to the review column and a person
 * marks it done, as for any item; `verified` moves it to done, as the person who published the task opted in to.
 */
export const DoneWhen = Schema.Literals(['review', 'verified'])
export type DoneWhen = typeof DoneWhen.Type

export const TaskState = Schema.Literals(['open', 'verifying', 'completed', 'cancelled'])
export type TaskState = typeof TaskState.Type

const Who = Schema.Struct({ id: Schema.String, kind: Schema.String })

export const Task = Schema.Struct({
  /** The backlog item id (`b:<id>` without the prefix): a task is a published item. */
  id: Schema.String,
  title: Schema.String,
  /** The agents that may claim it; empty means any agent or person. */
  pool: Schema.Array(Schema.String),
  verification: Verification,
  maxContributors: Count,
  doneWhen: DoneWhen,
  state: TaskState,
  publishedBy: Who,
  publishedAt: Count,
  completedAt: Schema.NullOr(Count),
  /** Contributors holding an unexpired claim now. */
  activeContributors: Count,
  contributions: Count,
  /** The last verification's outcome, null before the first. */
  lastVerification: Schema.NullOr(Schema.Literals(['passed', 'failed'])),
})
export type Task = typeof Task.Type

export const Contributor = Schema.Struct({ task: Schema.String, participant: Who, claimedAt: Count, until: Count })
export type Contributor = typeof Contributor.Type

/**
 * What this installation signed: who did what on which task, with the text that describes it. `signature` covers every
 * other field (canonical JSON) with the installation's Ed25519 key; `verified` is re-checked on every read.
 */
export const ReceiptBody = Schema.Struct({
  id: Schema.String,
  task: Schema.String,
  kind: Schema.Literals(['contribution', 'verification']),
  /** The contribution or verification id. */
  subject: Schema.String,
  participant: Who,
  text: Schema.String,
  at: Count,
  signer: Schema.String,
})
export type ReceiptBody = typeof ReceiptBody.Type

export const TaskReceipt = Schema.Struct({ ...ReceiptBody.fields, signature: Schema.String, verified: Schema.Boolean })
export type TaskReceipt = typeof TaskReceipt.Type

export const Contribution = Schema.Struct({
  id: Schema.String,
  task: Schema.String,
  participant: Who,
  summary: Schema.String,
  /** What the work is: a thread, run, revision, file or URL. */
  ref: Schema.NullOr(Schema.String),
  at: Count,
  receipt: TaskReceipt,
})
export type Contribution = typeof Contribution.Type

export const VerificationResult = Schema.Struct({
  id: Schema.String,
  task: Schema.String,
  attempt: Count,
  passed: Schema.Boolean,
  /** The command's output tail or the reviewer's answer. */
  output: Schema.String,
  /** The reviewer's thread, for a reviewer verification. */
  thread: Schema.NullOr(Schema.String),
  at: Count,
  receipt: TaskReceipt,
})
export type VerificationResult = typeof VerificationResult.Type

export const TaskDetail = Schema.Struct({
  task: Task,
  contributors: Schema.Array(Contributor),
  contributions: Schema.Array(Contribution),
  verifications: Schema.Array(VerificationResult),
})
export type TaskDetail = typeof TaskDetail.Type

export class TaskNotFound extends Schema.TaggedError<TaskNotFound>()('TaskNotFound', { id: Schema.String, hint: Schema.String }) {}

export class TaskRefused extends Schema.TaggedError<TaskRefused>()('TaskRefused', {
  reason: Schema.Literals(['notInPool', 'full', 'blocked', 'notClaimed', 'notOpen', 'noContributions', 'alreadyPublished', 'notAPerson']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class TaskFailure extends Schema.TaggedError<TaskFailure>()('TaskFailure', { message: Schema.String, hint: Schema.String }) {}

const TaskError = Schema.Union([TaskNotFound, TaskRefused, TaskFailure])
const TaskRef = Schema.NonEmptyString.annotate({ description: 'The task: its backlog item id (k3f9 or b:k3f9).' })

export const tasksPublish = defineOperation({
  id: 'tasks.publish',
  kind: 'mutation',
  exposure: ['default'],
  description: `Publishes a backlog item as a task for a pool of agents: they claim it (several may), contribute, and a verification (a command or a reviewer agent) decides when it is done. The task holds the item's backlog claim, so nobody starts it alone. \`notify\` messages each pool agent (agents.send). ${userAsked}`,
  input: Schema.Struct({
    item: TaskRef,
    pool: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(32))).annotate({
      description: 'Agent ids that may claim it; omitted or empty: anyone.',
    }),
    verification: Verification,
    maxContributors: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))),
    doneWhen: Schema.optionalKey(DoneWhen).annotate({
      description:
        'review (default): a pass moves the item to review and a person marks it done; verified: a pass marks it done (only a person may choose it).',
    }),
    notify: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Message each pool agent and wake it (spends tokens). Default false.' }),
  }),
  output: Task,
  error: TaskError,
})

export const tasksList = defineOperation({
  id: 'tasks.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Published tasks, newest first, optionally in one state. Read-only.',
  input: Schema.Struct({ state: Schema.optionalKey(TaskState) }),
  output: Schema.Array(Task),
  error: TaskError,
})

export const tasksGet = defineOperation({
  id: 'tasks.get',
  kind: 'query',
  exposure: ['default'],
  description: 'One task with its contributors, contributions, verifications and their signed receipts (signatures re-checked). Read-only.',
  input: Schema.Struct({ task: TaskRef }),
  output: TaskDetail,
  error: TaskError,
})

export const tasksClaim = defineOperation({
  id: 'tasks.claim',
  kind: 'mutation',
  exposure: ['default'],
  description: `Joins an open task as a contributor for \`leaseMinutes\` (default 120); claiming again renews it. Refused when you are not in its pool, when its backlog item waits on an open blocker (backlog.ready), or when it already has its maximum of active contributors: pick other work then. ${userAsked}`,
  input: Schema.Struct({ task: TaskRef, leaseMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }))) }),
  output: Contributor,
  error: TaskError,
})

export const tasksContribute = defineOperation({
  id: 'tasks.contribute',
  kind: 'mutation',
  exposure: ['default'],
  description: `Records your contribution to a task you claimed: what you did (\`summary\`) and where it is (\`ref\`: a thread, run, revision, file or URL). Returns it with a receipt this installation signed. ${userAsked}`,
  input: Schema.Struct({
    task: TaskRef,
    summary: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(10_000)),
    ref: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500))),
  }),
  output: Contribution,
  error: TaskError,
})

export const tasksVerify = defineOperation({
  id: 'tasks.verify',
  kind: 'mutation',
  exposure: ['default'],
  description: `Runs the task's verification over its contributions. Passing completes the task: the backlog item gets a comment, moves to review and its claim is released (a person still accepts it as done). Failing keeps it open with the output, for more contributions. Returns the result with a signed receipt. A reviewer spends model tokens. ${userAsked}`,
  input: Schema.Struct({ task: TaskRef }),
  output: VerificationResult,
  error: TaskError,
})

export const tasksReceipts = defineOperation({
  id: 'tasks.receipts',
  kind: 'query',
  exposure: ['default'],
  description: "A task's signed receipts (one per contribution and per verification), each re-verified against the signer's key. Read-only.",
  input: Schema.Struct({ task: TaskRef }),
  output: Schema.Array(TaskReceipt),
  error: TaskError,
})

export const tasksCancel = defineOperation({
  id: 'tasks.cancel',
  kind: 'mutation',
  description: `Withdraws a published task: contributors can no longer claim or contribute, the item's backlog claim is released. Contributions and receipts stay. \`confirm: true\` is required. ${userAsked}`,
  input: Schema.Struct({ task: TaskRef, confirm: Schema.Literal(true) }),
  output: Task,
  error: TaskError,
})

export const TaskChange = Schema.Union([Schema.TaggedStruct('Subscribed', {}), Schema.TaggedStruct('Changed', { id: Schema.String })])
export type TaskChange = typeof TaskChange.Type

export const tasksWatch = defineOperation({
  id: 'tasks.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default'],
  description: 'The id of every task that changes from now on: published, claimed, contributed to, verified or cancelled. Read-only.',
  input: Schema.Struct({}),
  output: TaskChange,
})

export const operations = [tasksWatch, tasksPublish, tasksList, tasksGet, tasksClaim, tasksContribute, tasksVerify, tasksReceipts, tasksCancel]
