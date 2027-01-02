import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { Hash, Schema } from 'effect'

const WorkspaceMode = Schema.Literals(['shared', 'isolated'])
const WakeMode = Schema.Literals(['all', 'each'])

/** Whole minutes, at most 30 days. */
const TimeLimitMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 43_200 }))

export const DelegateTask = Schema.Struct({
  task: Schema.NonEmptyString.annotate({ description: 'What the subagent should do; posted as the first message of its thread.' }),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  agent: Schema.optionalKey(Schema.String).annotate({
    description: 'Agent id (agents.list). Default: the delegating agent. The subagent runs as the account that agent is set to use.',
  }),
  model: Schema.optionalKey(Schema.String),
  account: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'Account id (accounts.list) this subagent runs as, and no other. Default: the account its agent is set to use, else any usable one.',
  }),
  timeLimitMinutes: Schema.optionalKey(TimeLimitMinutes).annotate({
    description:
      'Stops this subagent, and the ones it started, that many minutes after it was handed out; waiting counts. Its work is kept and you are told. Leave it out for work that may take long: there is no limit then. Set or change it later with agent.timeLimit.',
  }),
})
export type DelegateTask = typeof DelegateTask.Type

export const Child = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  agent: Schema.NullOr(Schema.String),
  title: Schema.String,
  depth: Schema.Int,
})
export type Child = typeof Child.Type

export const ChildStatus = Schema.Struct({
  ...Child.fields,
  parentThreadId: Schema.String,
  /** The task it was given, clipped. */
  task: Schema.String,
  state: Schema.String,
  reported: Schema.Boolean,
  /** The child's last agent message, clipped. */
  result: Schema.NullOr(Schema.String),
  triggerId: Schema.NullOr(Schema.String),
  /** The state of the child thread's most recently updated run: a steer or a resume runs after the delegated one. */
  runState: Schema.NullOr(Schema.String),
  /** The account and model the child's latest agent turn was routed to. */
  account: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  /** When the child's last agent message with text was posted. */
  lastMessageAt: Schema.NullOr(Schema.Number),
  /** What the child does now, whichever turn does it: `waiting` is live with nothing of it working. */
  current: Schema.Literals(['working', 'waiting', 'finished', 'failed']),
  /** What a `waiting` child waits for, in words: a person, a wake, its quota, its background jobs. */
  waitingOn: Schema.NullOr(Schema.String),
  /** When a run of the child last reported a new step: a `working` child with an old one may be stuck. */
  lastStepAt: Schema.NullOr(Schema.Number),
  /** Messages sent to the child that no turn of it has read; absent when agent mail is off. */
  unreadMail: Schema.optionalKey(Schema.Int),
  /** When its time limit stops it (agent.timeLimit); absent without one. */
  timeLimitAt: Schema.optionalKey(Schema.Number),
})
export type ChildStatus = typeof ChildStatus.Type

export class DelegationRefused extends Schema.TaggedError<DelegationRefused>()('DelegationRefused', { message: Schema.String, hint: Schema.String }) {}

export class DelegationFailure extends Schema.TaggedError<DelegationFailure>()('DelegationFailure', { message: Schema.String, hint: Schema.String }) {}

const DelegationError = Schema.Union([DelegationRefused, DelegationFailure])

/**
 * A delegate with no key of its own is keyed by what it asks for: an agent that called again after its call timed out
 * (the server stalled, the call ran) repeats the same tasks, and got a second set of children for them. The same tasks
 * for the same coordinator thread (named, or the caller's own) within the kernel's idempotency window are that retry.
 */
const delegationFingerprint = (input: {
  readonly threadId: string | undefined
  readonly tasks: ReadonlyArray<DelegateTask>
  readonly workspace?: string
  readonly wake?: string
}) => {
  const material = JSON.stringify([
    input.threadId ?? '',
    input.workspace ?? '',
    input.wake ?? '',
    input.tasks.map(task => [task.task, task.title ?? '', task.agent ?? '', task.model ?? '', task.account ?? '', task.timeLimitMinutes ?? 0]),
  ])

  return `tasks-${(Hash.string(material) >>> 0).toString(16)}${(Hash.string(`delegate:${material}`) >>> 0).toString(16)}-${material.length.toString(16)}`
}

export const agentDelegate = defineOperation({
  id: 'agent.delegate',
  kind: 'mutation',
  description:
    'Starts subagents: one thread and agent turn per task, in the background. A task carries the whole brief and may name its `agent`, `model` and `account`, so a start needs no trial turn, no accounts.useForThread and no mail after it. Returns at once; END YOUR TURN after calling it. You are woken with a message holding every subagent’s result (`wake: "all"`, default) or one message per subagent (`wake: "each"`). A batch reports when its last subagent ends: one you must react to sooner goes in a call of its own. `timeLimitMinutes` stops a subagent after that long; leave it out unless the work must not take longer. Check progress with agent.children. Runs only when the person or an agent asked.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String).annotate({ description: 'The coordinator thread; defaults to the calling thread.' }),
    tasks: Schema.NonEmptyArray(DelegateTask)
      .check(Schema.isMaxLength(64))
      .annotate({ description: "One subagent per task; at most the delegation plugin's maxTasksPerCall setting (default 8)." }),
    workspace: Schema.optionalKey(WorkspaceMode).annotate({
      description:
        'shared (default): subagents work in the coordinator’s folder and get none of their own; isolated: a JJ workspace per subagent (workspaces.create).',
    }),
    wake: Schema.optionalKey(WakeMode),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({ children: Schema.Array(Child), triggerId: Schema.String, note: Schema.String }),
  error: DelegationError,
  idempotencyKey: (input, scope) => input.idempotencyKey ?? delegationFingerprint({ ...input, threadId: input.threadId ?? scope.thread }),
})

export const agentChildren = defineOperation({
  id: 'agent.children',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The subagents a thread delegated to, and what each does now: working, waiting (`waitingOn` says for what), finished or failed; when it last made a step, how many messages it has not read, its account and model, its task and latest result, clipped. The newest `limit` (default 20), oldest first. `live: true` gives only those working or waiting, out of all of them, the longest without a step first: the check for a stuck one. Read-only.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
      description: 'How many of the newest subagents to return. Default 20.',
    }),
    live: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Only the subagents working or waiting now, the longest without a step first.',
    }),
  }),
  output: Schema.Array(ChildStatus),
  error: DelegationError,
})

/** How many subagents each of these threads delegated to: one grouped read for a whole page of thread rows. */
export const delegationChildCounts = defineOperation({
  id: 'delegation.childCounts',
  kind: 'query',
  description: 'Internal to `threads.facts`: how many subagents each of these threads delegated to, in one grouped read. Not exposed. Read-only.',
  input: Schema.Struct({ threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)) }),
  output: Schema.Struct({ counts: Schema.Array(Schema.Struct({ thread: Schema.String, count: Schema.Number })) }),
  error: DelegationError,
})

/** The threads a thread delegated to, by id alone: `agent.children` describes each child, which reads its runs and its last answer. */
export const delegationChildThreads = defineOperation({
  id: 'delegation.childThreads',
  kind: 'query',
  description:
    'Internal to `goals.brief`: the threads this thread delegated to, the newest `limit` oldest first, in one read of the delegations. Not exposed. Read-only.',
  input: Schema.Struct({ threadId: Schema.String, limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })) }),
  output: Schema.Struct({ threads: Schema.Array(Schema.String) }),
  error: DelegationError,
})

/**
 * Whose subagents these runs are (M38): each delegated run's coordinator turn, the run that called `agent.delegate`, so
 * presence draws a subagent as its coordinator's agent ("Scout via Didi") the way it does a child run (`parentRunId`).
 */
export const delegationLineage = defineOperation({
  id: 'delegation.lineage',
  kind: 'query',
  description:
    'Internal: the coordinator turn (`parentRunId`) that delegated each of these runs, for the runs a delegation started within a turn, and the thread each delegated run was given (`children`), also before it starts. Not exposed. Read-only.',
  input: Schema.Struct({ runIds: Schema.Array(Schema.String).check(Schema.isMaxLength(100)) }),
  output: Schema.Struct({
    lineage: Schema.Array(Schema.Struct({ runId: Schema.String, parentRunId: Schema.String })),
    /** The thread each of these runs was given, also before the run starts. */
    children: Schema.Array(Schema.Struct({ runId: Schema.String, threadId: Schema.String })),
  }),
  error: DelegationError,
})

/**
 * Starts ready backlog items made on this board up to a target of active agent turns, never imported or tracker-synced
 * ones, and never past the host load gate or `max`: reads active turns, host load, the ready queue and the open asks its
 * threads work on, then claims each item with `backlog.start`. Refuses (starting nothing) at the band, on load at or past
 * `loadBelow`, on unknown load or an empty queue, with the arithmetic and the words `runs.pool` answers.
 */
export const delegationFill = defineOperation({
  id: 'delegation.fill',
  kind: 'mutation',
  description:
    'Starts ready backlog items made on this board up to a target of active agent turns, never imported or tracker-synced ones, and never past the machine load limit or `max`: reads active turns, machine load, the ready queue and the open asks its threads work on, then claims each item with `backlog.start`. Refuses (starting nothing) at the band, on load at or past `loadBelow`, on unknown load or an empty queue. An item an agent made starts on its own only while a thread it links works on an ask that is still open and that no agent owes; with the workstream plugin off or that read failed, only the items a person made start and the answer says why. Runs only when the person or a trigger asked.',
  input: Schema.Struct({
    target: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
      description:
        'How many active agent turns this call keeps working; fill starts the gap up to it. Left out, the installation’s `runs.minRunningTurns` decides, so a trigger keeps the band a person set.',
    }),
    loadBelow: Schema.Number.annotate({ description: 'Machine 1-minute load at or above which fill starts nothing.' }),
    max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })).annotate({ description: 'The most items one fill starts.' }),
    agent: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'Agent each started item runs as. Left out, `runs.pool.agent` names it, and failing that the agent a new thread gets by default, read when the start runs; no model is ever written in the code.',
    }),
    project: Schema.optionalKey(Schema.String).annotate({ description: 'Absolute project path passed to `backlog.start`.' }),
    tag: Schema.optionalKey(Schema.String).annotate({ description: 'Only ready items with this tag.' }),
    exclude: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Thread ids not counted as active (for example the orchestrator).',
    }),
  }),
  output: Schema.Struct({
    active: Schema.Int,
    load: Schema.NullOr(Schema.Number),
    ready: Schema.Int,
    started: Schema.Array(Schema.Struct({ itemId: Schema.String, threadId: Schema.String })),
    refused: Schema.Literals(['none', 'off', 'paused', 'disk', 'atMinimum', 'atMaximum', 'load', 'loadUnknown', 'emptyQueue', 'blocked']),
    /** The pool's reason line, plus why nothing an agent made could start when the open asks could not be read. */
    words: Schema.String,
    failed: Schema.Array(Schema.Struct({ itemId: Schema.String, message: Schema.String })),
  }),
  error: DelegationFailure,
})

/** What one subagent still working is doing now: the composer stack's subagent row (owner round 6, r6-img4/5). */
export const ChildActivity = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  /** The coordinator's turn that delegated it, whose subagent list holds it; null for a delegation made outside a turn. */
  parentRunId: Schema.NullOr(Schema.String),
  title: Schema.String,
  task: Schema.String,
  agent: Schema.NullOr(Schema.String),
  /** The model its run uses, as the agent loop resolved it; null when the run does not name one. */
  model: Schema.NullOr(Schema.String),
  state: Schema.String,
  /** When its run was created, in epoch milliseconds: how long it has worked is measured from it. */
  startedAt: Schema.Number,
  /** Tool calls its thread holds so far. */
  toolCalls: Schema.Int,
  /** Its latest message with text, clipped. */
  lastMessage: Schema.NullOr(Schema.String),
})
export type ChildActivity = typeof ChildActivity.Type

export const delegationActivity = defineOperation({
  id: 'delegation.activity',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What each subagent a thread delegated to and that still works is doing now: its title, model, when its run started, how many tool calls it made so far and its latest message. Finished subagents are left out (agent.children lists every subagent). Read-only.',
  input: Schema.Struct({ threadId: Schema.optionalKey(Schema.String).annotate({ description: 'The coordinator thread; defaults to the calling thread.' }) }),
  output: Schema.Array(ChildActivity),
  error: DelegationError,
})

/** One step of a CLI subagent's transcript: what it wrote, or a tool it called in words (`Bash sleep 20`) and that call's state. */
export const SubagentStep = Schema.Struct({
  kind: Schema.Literals(['text', 'tool']),
  text: Schema.String,
  state: Schema.Literals(['running', 'finished', 'failed']),
  at: Schema.Number,
})
export type SubagentStep = typeof SubagentStep.Type

/**
 * One subagent a turn started, whoever ran it: a notrecode delegation (`agent.delegate`, its own thread) or the external
 * CLI's own `Agent` call (Claude Code's subagent, whose work stays inside the turn). DSH's per-turn subagent rows.
 */
export const TurnChild = Schema.Struct({
  source: Schema.Literals(['notrecode', 'cli']),
  /** The child's run id (notrecode) or the `Agent` call id (cli). */
  id: Schema.String,
  /** Its short label, the one every view of it uses: the delegation's title (`suite`), or the `Agent` call's description. */
  name: Schema.String,
  /** What it was asked, on one line. */
  task: Schema.String,
  state: Schema.Literals(['running', 'finished', 'failed']),
  /** Its outcome on one line, a failed one's in words ("Failed · the model rejected the request"); null while it runs or when it left none. */
  result: Schema.NullOr(Schema.String),
  /** What a row opens to: its full closing message, or for a failed one its error; null while it runs or when it left none. */
  detail: Schema.NullOr(Schema.String),
  /** What a running child does now, its latest tool call on one line (`Run sleep 30`); null otherwise. */
  current: Schema.NullOr(Schema.String),
  /** What a running child is parked on: its background work, a person's answer or an armed wake (`Wakes in 30m`); absent while its turn works. */
  waitingOn: Schema.optionalKey(Schema.String),
  /** The command that wait watches, for the details of its row; absent for any other wait. */
  waitDetail: Schema.optionalKey(Schema.String),
  /** A wake that is set, and whose time is known, ends that wait; absent for every other one (a background job, a place in line, a message). */
  resumesItself: Schema.optionalKey(Schema.Boolean),
  /** A CLI subagent's transcript, newest last (its 40 latest steps), followed live while it runs; empty for NOTREcode, whose thread is its transcript. */
  steps: Schema.Array(SubagentStep),
  /**
   * The model it runs on: a delegation's thread model (`<provider>/<name>`), or the model a CLI's `Agent` call asked for
   * (`haiku`); null when unknown, as a CLI subagent that inherits its turn's model.
   */
  model: Schema.NullOr(Schema.String),
  /**
   * The account the CLI's turn ran as, by its display name (`Claude Ben`), else its id: a CLI subagent runs on its turn's
   * login. Absent for a notrecode delegation and when the turn named none.
   */
  account: Schema.optionalKey(Schema.String),
  /** When it was first started: its whole age, however many turns it has run since. */
  startedAt: Schema.Number,
  /**
   * Since when a live child works, or waits (its present turn's start, or the end of the turn before the wait). Absent on a
   * notrecode child when nothing says it: its row then gives no time. A CLI subagent works from its start, so it has none.
   */
  stateSince: Schema.optionalKey(Schema.Number),
  /** When a live notrecode child took its newest step. Absent when its newest messages name none; mail it received is no step. */
  lastStepAt: Schema.optionalKey(Schema.Number),
  finishedAt: Schema.NullOr(Schema.Number),
  /** When its time limit stops a running notrecode child; absent without one. */
  timeLimitAt: Schema.optionalKey(Schema.Number),
  /** The child's own thread (notrecode); null for a CLI subagent. */
  threadId: Schema.NullOr(Schema.String),
  /** The `Agent` call (cli), so a reader can reveal its row in the thread; null for notrecode. */
  callId: Schema.NullOr(Schema.String),
  /** Why a failed child cannot be retried (`runs.retry`), in words with the next step; null when it can, or did not fail. */
  retryBlockedBy: Schema.NullOr(Schema.String),
  /** The `id` of the row that started it; null when the turn itself did. Rows come parents first. */
  parent: Schema.NullOr(Schema.String),
  /** How deep it is: 0 for the turn's own, 1 for a subagent's subagent; drawn at most 3 deep. */
  depth: Schema.Int,
  /**
   * The turn that started it (`agent.run` run id), so a view that lists subagents of several turns (the thread list, the
   * context column) can name it. Absent on rows read before it existed.
   */
  turnRunId: Schema.optionalKey(Schema.String),
  /**
   * A failed delegation its coordinator delegated again under the same title: the newest later one (its run id and
   * thread), so a view links the redo and stops counting this one as failed. Absent otherwise.
   */
  redoneBy: Schema.optionalKey(Schema.Struct({ id: Schema.String, threadId: Schema.String })),
})
export type TurnChild = typeof TurnChild.Type

export const delegationTurnChildren = defineOperation({
  id: 'delegation.turnChildren',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The subagents one agent turn started, running and finished: notrecode delegations it made and the external CLI's own Agent calls, each with its task, state and one-line outcome. Read-only.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The thread the turn ran in.' }),
    runId: Schema.String.annotate({ description: 'The turn (agent.turn run id).' }),
    expand: Schema.optionalKey(
      Schema.Array(Schema.String).check(Schema.isMaxLength(50)).annotate({
        description:
          'The rows a panel opened (their `id`): each one’s own delegations come back under it, one level deeper, recursively. Omit to read only the turn’s own rows, one read per opened row instead of one per poll.',
      }),
    ),
  }),
  output: Schema.Array(TurnChild),
  error: DelegationError,
})

export const delegationPageTurnChildren = defineOperation({
  id: 'delegation.pageTurnChildren',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The subagents several turns of one thread started, as `delegation.turnChildren` reads each turn's own rows, in one read for a page of turns: each row names its turn (`turnRunId`). Read-only.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The thread the turns ran in.' }),
    runIds: Schema.Array(Schema.String).check(Schema.isMaxLength(50)).annotate({ description: 'The turns (agent.turn run ids) a page draws.' }),
  }),
  output: Schema.Array(TurnChild),
  error: DelegationError,
})

/**
 * A tool call that started a subagent or wrote to one, as its timeline row reads it (dshfiles' subagent rows): a
 * `Launch` names its subagent, the model it runs on and where it stands; a `Message` names whom it went to (the
 * subagent's name, never the CLI's raw agent id) and whether it arrived.
 */
export const CallSubagent = Schema.Union([
  Schema.TaggedStruct('Launch', {
    callId: Schema.String,
    name: Schema.String,
    /** Its own thread, the one a CLI subagent is mirrored into; null before it reported anything. */
    threadId: Schema.NullOr(Schema.String),
    /** `<runtime>/<model>`, or the short name the call asked for (`haiku`); null when unknown. */
    model: Schema.NullOr(Schema.String),
    state: Schema.Literals(['running', 'finished', 'failed']),
    startedAt: Schema.Number,
    finishedAt: Schema.NullOr(Schema.Number),
  }),
  Schema.TaggedStruct('Message', {
    callId: Schema.String,
    /** The subagent's name; null when nothing in reach names the agent it went to. */
    recipient: Schema.NullOr(Schema.String),
    threadId: Schema.NullOr(Schema.String),
    /** `queued`: the CLI holds it for the subagent's next tool round; `delivered`: it resumed the subagent with it. */
    delivery: Schema.Literals(['sending', 'queued', 'delivered', 'failed']),
  }),
])
export type CallSubagent = typeof CallSubagent.Type

export const delegationCallSubagents = defineOperation({
  id: 'delegation.callSubagents',
  kind: 'query',
  exposure: ['ui'],
  description:
    "A thread's calls that started or messaged an external CLI's subagents, as their timeline rows read them: each launch with its subagent's name, model, state, start and end, each message with the subagent it went to and whether it arrived. Read-only.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'The thread whose timeline draws the calls.' }) }),
  output: Schema.Struct({ calls: Schema.Array(CallSubagent) }),
  error: DelegationError,
})

/** One thread's latest turn while it runs, with every subagent it started so far: a row of `delegation.running`. */
const RunningSubagents = Schema.Struct({
  threadId: Schema.String,
  /** The running turn (an `agent.run` run of any runtime). */
  runId: Schema.String,
  children: Schema.Array(TurnChild),
})
type RunningSubagents = typeof RunningSubagents.Type

export const delegationRunning = defineOperation({
  id: 'delegation.running',
  kind: 'query',
  description:
    "For each thread: its running turn's subagents so far, running and finished, plus the subagents its recent turns started that still run (a CLI's background subagent outlives its turn): notrecode delegations (each its own thread) and the external CLI's own Agent calls (rows of the parent thread, never threads), with their state, model and start time. A thread with none of these is left out. One read for a whole thread list. Read-only.",
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)).annotate({ description: 'The threads to read, up to 100.' }),
  }),
  output: Schema.Array(RunningSubagents),
  error: DelegationError,
})

/** One subagent as the context column's Subagents card and the composer's expanded list read it: the row, plus what a press opens and what it reads as. */
export const ThreadSubagent = Schema.Struct({
  ...TurnChild.fields,
  /** The panel a press opens: its own thread (a delegation's, or the one a CLI subagent is mirrored into), as any thread. */
  openKind: Schema.Literal('thread'),
  openThreadId: Schema.String,
  /** Its state as the column's marks name them (`running`, `passed`, `failed`). */
  mark: Schema.Literals(['running', 'passed', 'failed']),
  /** The model without its runtime prefix (`claude-opus-5-5`); null when unknown. */
  modelName: Schema.NullOr(Schema.String),
  /** Since when a live one works, or waits (a live timer); null once settled, and when nothing says it. */
  since: Schema.NullOr(Schema.Number),
})
export type ThreadSubagent = typeof ThreadSubagent.Type

export const delegationThreadSubagents = defineOperation({
  id: 'delegation.threadSubagents',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One thread's subagents for its context card: the ones still working first, then the recent finished ones (its recent turns' subagents and its delegations made outside a turn), each with the panel a press opens and its state as a mark, and how many are running, waiting and finished. Read-only.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'The thread the card shows.' }) }),
  output: Schema.Struct({
    rows: Schema.Array(ThreadSubagent),
    count: Schema.Int,
    /** The ones that work now: what the thread list's Running filter counts too. */
    running: Schema.Int,
    /** The live ones where nothing works: parked on a wake, a person or their background jobs (`waitingOn`). */
    waiting: Schema.Int,
    finished: Schema.Int,
    /** `2 running · 1 waiting`, or `''` when none is live, so the card's summary says it only then. */
    runningText: Schema.String,
    /** `3 finished`, or `''` when none settled recently. */
    finishedText: Schema.String,
  }),
  error: DelegationError,
})

export const delegationSubagentsWatch = defineOperation({
  id: 'delegation.subagentsWatch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    "Several threads' subagents, live: each thread's answer as `delegation.threadSubagents` gives it, then that thread's answer again whenever it changes. One subscription for a whole thread list, so a page never reads or watches thread by thread. Read-only.",
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)).annotate({ description: 'The threads to follow, up to 100.' }),
  }),
  output: Schema.Struct({ threadId: Schema.String, answer: delegationThreadSubagents.output }),
  error: DelegationError,
})

/** One background command as the context column's Background commands card lists it (`BackgroundJobs`). */
const ThreadBackgroundJob = Schema.Struct({
  /** What `agent.stopBackgroundCommand` takes. */
  id: Schema.String,
  /** The call that started it, to go to in the thread; null for a job of NOTREcode's own agent. */
  callId: Schema.NullOr(Schema.String),
  name: Schema.String,
  command: Schema.String,
  mark: Schema.Literals(['running', 'passed', 'failed', 'stopped', 'unknown']),
  startedAt: Schema.Number,
  since: Schema.NullOr(Schema.Number),
  result: Schema.String,
  outcome: Schema.String,
})

export const delegationThreadBackgroundJobs = defineOperation({
  id: 'delegation.threadBackgroundJobs',
  kind: 'query',
  description:
    "One thread's background commands for its context column: each `Bash` call its agent ran in the background, each `Monitor` and each background job of NOTREcode's own agent, running first, with its live time while it runs and how it ended for ten minutes after. `id` is what agent.stopBackgroundCommand takes. Starts nothing. Read-only.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'The thread the column shows.' }) }),
  output: Schema.Struct({
    rows: Schema.Array(ThreadBackgroundJob),
    count: Schema.Int,
    running: Schema.Int,
    /** What the card's heading says: `2 running`, `1 of 2 running` once one is over, `2 ended`; `''` with no row. */
    countText: Schema.String,
  }),
  error: DelegationError,
})

export const delegationReport = defineOperation({
  id: 'delegation.report',
  kind: 'mutation',
  description:
    'Internal: posts the finished subagents’ results to their coordinator thread and wakes the coordinator agent. The trigger agent.delegate creates calls it. Runs only when a delegation trigger ran.',
  input: Schema.Struct({ parentThreadId: Schema.String, runIds: Schema.Array(Schema.String) }),
  output: Schema.Struct({ messageId: Schema.String, runId: Schema.NullOr(Schema.String), reported: Schema.Array(Schema.String) }),
  error: DelegationError,
})

/** A child whose latest turn failed or was cancelled, and that nobody retried, superseded or resolved since. */
export const OpenFailure = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  title: Schema.String,
  state: Schema.Literals(['failed', 'cancelled']),
  reason: Schema.NullOr(Schema.String),
  endedAt: Schema.Number,
})
export type OpenFailure = typeof OpenFailure.Type

export const delegationUnresolved = defineOperation({
  id: 'delegation.unresolved',
  kind: 'query',
  description:
    'The subagents of a thread whose latest turn failed or was stopped and that are still open: not retried to completion, not resolved with delegation.resolve. Every later report repeats them until they close. Read-only.',
  input: Schema.Struct({ threadId: Schema.optionalKey(Schema.String).annotate({ description: 'The coordinator thread; defaults to the calling thread.' }) }),
  output: Schema.Array(OpenFailure),
  error: DelegationError,
})

export const delegationResolve = defineOperation({
  id: 'delegation.resolve',
  kind: 'mutation',
  description:
    'Closes a failed or stopped subagent without retrying it: say why (superseded by another thread, landed elsewhere, dropped by the owner). Retrying it with a new message that completes closes it on its own. Runs only when the lead or the person decided to drop that work.',
  input: Schema.Struct({
    childThreadId: Schema.String,
    note: Schema.NonEmptyString.annotate({ description: 'Why it needs nothing more, e.g. "superseded by thread <id>" or "owner dropped it".' }),
  }),
  output: Schema.Struct({ childThreadId: Schema.String, resolvedAt: Schema.Number }),
  error: DelegationError,
})

export const agentTimeLimit = defineOperation({
  id: 'agent.timeLimit',
  kind: 'mutation',
  description:
    'Sets, changes or takes away (`minutes: null`) the time limit of one running subagent. The minutes count from now, waiting included; at the end its turn stops, with the subagents it started, its work is kept and its coordinator is told. Only a person or a coordinator above it may, never the subagent itself. Runs only when the person asked or the coordinator needs it.',
  input: Schema.Struct({
    childThreadId: Schema.String.annotate({ description: 'The thread of the subagent (agent.children).' }),
    minutes: Schema.NullOr(TimeLimitMinutes).annotate({ description: 'Minutes from now; null takes the limit away.' }),
  }),
  output: Schema.Struct({ childThreadId: Schema.String, endsAt: Schema.NullOr(Schema.Number) }),
  error: DelegationError,
})

/** The kind of the Extension part a suggested task card stands for. */
export const suggestedTasksPartKind = 'delegation.suggestedTasks'

/** One task an agent suggests to a person: a title, the whole prompt and where it works when it names a folder. */
export const SuggestedTaskInput = Schema.Struct({
  title: Schema.NonEmptyString.check(Schema.isMaxLength(120)).annotate({ description: 'The task title, at most 120 characters.' }),
  prompt: Schema.NonEmptyString.check(Schema.isMaxLength(8000)).annotate({
    description: 'The prompt sent when a person starts the task, at most 8000 characters.',
  }),
  folder: Schema.optionalKey(Schema.String.check(Schema.isStartingWith('/'))).annotate({
    description: 'Absolute path of the folder the task works in; omitted uses the thread’s folder.',
  }),
})
export type SuggestedTaskInput = typeof SuggestedTaskInput.Type

/** One suggested task as the card stores and draws it, with the id a person’s press names it by. */
export const SuggestedTask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  folder: Schema.optionalKey(Schema.String),
})
export type SuggestedTask = typeof SuggestedTask.Type

/** The `delegation.suggestedTasks` part of the card message (`timeline.part:delegation.suggestedTasks`). */
export const SuggestedTasks = Schema.Struct({ tasks: Schema.Array(SuggestedTask) })
export type SuggestedTasks = typeof SuggestedTasks.Type

/** What started from one suggested task card: each started task id maps to the thread it started in. */
export const SuggestedStarted = Schema.Struct({ started: Schema.Record(Schema.String, Schema.String) })
export type SuggestedStarted = typeof SuggestedStarted.Type

export const delegationSuggestTasks = defineOperation({
  id: 'delegation.suggestTasks',
  kind: 'mutation',
  description:
    'Posts a card of up to 8 follow-up tasks in a thread for a person to start: one message holding a `delegation.suggestedTasks` part with one id per task, each a title, prompt and optional absolute folder. A person starts one from the card, in its own workspace or in this thread. Starts nothing; a person starts a task from the card.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread the card is posted in.' }),
    tasks: Schema.NonEmptyArray(SuggestedTaskInput).check(Schema.isMaxLength(8)).annotate({ description: 'One suggested task per entry; 1 to 8.' }),
  }),
  output: Schema.Struct({ messageId: Schema.String, tasks: Schema.Array(SuggestedTask) }),
  error: DelegationError,
})

/**
 * The `delegation.results` part of the message `delegation.report` posts to the coordinator: each child that reported
 * (its closing message, cut to 2 000 characters) and each one resumed because it handed its task back. The timeline
 * draws it as DSH's “Subagent run completed” notices (`timeline.part:delegation.results`).
 */
export const DelegationResults = Schema.Struct({
  children: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      runId: Schema.String,
      title: Schema.String,
      state: Schema.String,
      text: Schema.String,
      /** Why its run ended as it did (a failure's error), when the run reported one; absent on older reports. */
      reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  resumed: Schema.Array(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
  /** The coordinator's turn that delegated them, whose subagent list the notice links to; absent outside a turn. */
  turnRunId: Schema.optionalKey(Schema.String),
})
export type DelegationResults = typeof DelegationResults.Type

/**
 * One step of `delegation.settled`: `Delegated` first, when the thread has subagents (a one-shot process then keeps the
 * trigger supervisor up so their reports can fire), then one `Woken` per coordinator turn a report starts, oldest first.
 */
export const SettledStep = Schema.Union([Schema.TaggedStruct('Delegated', { children: Schema.Int }), Schema.TaggedStruct('Woken', { runId: Schema.String })])
export type SettledStep = typeof SettledStep.Type

export const delegationSettled = defineOperation({
  id: 'delegation.settled',
  kind: 'stream',
  description:
    'Follows the subagent tree under a thread until it is quiet: `Delegated` when the thread has subagents, then each coordinator turn their reports wake (`Woken`, oldest first; the next one is looked for only after the reader asked again, so it can follow one turn at a time), and the stream ends once no run of the tree works and every subagent that ended has reported (or its report is overdue). Ends at once when the thread delegated nothing. Read-only.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The coordinator thread.' }),
    after: Schema.String.annotate({ description: 'The turn that delegated: a wake is any later turn of the thread.' }),
  }),
  output: SettledStep,
  error: DelegationError,
})

export const delegationStartSuggested = defineOperation({
  id: 'delegation.startSuggested',
  kind: 'mutation',
  exposure: ['ui'],
  personOnly: {
    step: 'press Start thread or Do it here on the suggested task card',
    undo: 'archive the thread the task started; a prompt sent in this thread stays there',
  },
  description:
    'Starts tasks from a suggested task card: `workspace` starts each in its own workspace under the parent thread and sends its prompt there; `here` sends the prompt into the thread as the person’s message. A task already started is skipped, so a second press does nothing. Runs only when the person pressed a button on the card.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread the suggested task card was posted in.' }),
    message: Schema.String.annotate({ description: 'The message that holds the suggested task card.' }),
    taskIds: Schema.NonEmptyArray(Schema.NonEmptyString).annotate({ description: 'The suggested task ids to start.' }),
    where: Schema.Literals(['workspace', 'here']).annotate({
      description: '`workspace` starts each task in its own workspace; `here` posts its prompt in this thread.',
    }),
    base: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The bookmark or branch a task’s own workspace starts from; omitted uses the workspace plugin’s base.',
    }),
  }),
  output: SuggestedStarted,
  error: DelegationError,
})

export const delegationSuggestedState = defineOperation({
  id: 'delegation.suggestedState',
  kind: 'query',
  exposure: ['ui'],
  description: 'What started from one suggested task card: each started task id mapped to the thread it started in, keyed by the card’s message. Read-only.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread the suggested task card was posted in.' }),
    message: Schema.String.annotate({ description: 'The message that holds the suggested task card.' }),
  }),
  output: SuggestedStarted,
  error: DelegationError,
})

export const operations = [
  agentDelegate,
  delegationSuggestTasks,
  delegationStartSuggested,
  delegationSuggestedState,
  agentChildren,
  delegationChildCounts,
  delegationChildThreads,
  delegationLineage,
  delegationFill,
  delegationActivity,
  delegationTurnChildren,
  delegationPageTurnChildren,
  delegationRunning,
  delegationThreadSubagents,
  delegationSubagentsWatch,
  delegationThreadBackgroundJobs,
  delegationCallSubagents,
  delegationReport,
  delegationUnresolved,
  delegationResolve,
  agentTimeLimit,
  delegationSettled,
]
