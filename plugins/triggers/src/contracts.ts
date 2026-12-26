import { Clauses } from '@notrecode/kernel/clause'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * A trigger is the one wake primitive: a **source** (what can happen), an optional **where** filter on the event, and an
 * **action** (what to do). Sources are contributions (`triggerSource`), so a plugin adds a new kind of "something
 * happened" without touching this plugin.
 */

/** An operation input with writable members, so a builder adds a key only when its flag was given. */
export type Writable<T> = { -readonly [K in keyof T]: T[K] }

const SourceType = Schema.String.check(Schema.isPattern(/^[a-z][\w.-]*$/)).annotate({
  description: 'A registered source type (triggers.sources): timer, cron, event, run, thread, process, operation, tests, webhook, poll, script, github.pr, …',
})

export const TriggerSource = Schema.Struct({
  type: SourceType,
  /** The source's own settings, decoded by the source when the trigger is created. */
  config: Schema.Json,
})
export type TriggerSource = typeof TriggerSource.Type

/**
 * One test on the event; `path` reads a dotted path of `{ key, subject, summary, data }` (`data.state`, `summary`). The
 * clause language is the kernel's, shared with plan steps and guards.
 */
const Condition = Clauses.Condition
type Condition = typeof Condition.Type

const AnyOf = Clauses.AnyOf
type AnyOf = typeof AnyOf.Type

/** One entry of `where`: a condition, an `any` group, or an `each`/`count` over a list. Every entry must hold. */
export const WhereClause = Clauses.Clause
export type WhereClause = typeof WhereClause.Type

/**
 * What a fire does. Strings in `message`, `input` and `data` are templates: `{{event.summary}}`, `{{event.data.url}}`,
 * `{{trigger.name}}`; a string that is exactly one `{{path}}` takes the value with its JSON type.
 */
const WakeAction = Schema.TaggedStruct('Wake', {
  threadId: Schema.NonEmptyString,
  /** Queue behind any live turn on this thread instead of joining it. Uses the thread’s current agent and model. */
  queue: Schema.optionalKey(Schema.Boolean),
  /** The message posted before the agent runs. Default: `Woken by <trigger>: <event summary>`. */
  message: Schema.optionalKey(Schema.String),
  /** Default: the thread's route (`agent.threadRoute`); creating a wake on a thread with none fills it from its creator, or is refused. */
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  /** `continue` (default) re-enters the thread; `fresh` starts the run in a new thread that names the old one as its previous run. */
  context: Schema.optionalKey(Schema.Literals(['continue', 'fresh'])),
})
const StartRunAction = Schema.TaggedStruct('StartRun', { kind: Schema.NonEmptyString, input: Schema.Json, threadId: Schema.optionalKey(Schema.String) })
const InvokeAction = Schema.TaggedStruct('Invoke', { operation: Schema.NonEmptyString, input: Schema.Json })
const SignalAction = Schema.TaggedStruct('Signal', {
  event: Schema.NonEmptyString,
  runId: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Json),
})

/** One step of a `Steps` action: any action but another `Steps`. */
export const StepAction = Schema.Union([WakeAction, StartRunAction, InvokeAction, SignalAction])
export type StepAction = typeof StepAction.Type

/** Several actions in one fire, in order; later steps read earlier outputs as `{{steps.<n>.<field>}}` (0-based). */
export const StepsAction = Schema.TaggedStruct('Steps', { steps: Schema.NonEmptyArray(StepAction) })
export type StepsAction = typeof StepsAction.Type

export const TriggerAction = Schema.Union([WakeAction, StartRunAction, InvokeAction, SignalAction, StepsAction])
export type TriggerAction = typeof TriggerAction.Type

/** The wake a fire runs: the action itself, or the first Wake step of a `Steps`. */
export const wakeOf = (action: TriggerAction): Extract<StepAction, { readonly _tag: 'Wake' }> | undefined => {
  if (action._tag === 'Wake') return action
  return action._tag === 'Steps' ? action.steps.find(step => step._tag === 'Wake') : undefined
}

/** The thread a fire acts in: a Wake's thread, the first Wake step of a `Steps`, else none. */
export const wakeThreadOf = (action: TriggerAction): string | null => wakeOf(action)?.threadId ?? null

export const RateLimit = Schema.Struct({
  max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  perSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31 * 24 * 3600 })),
})
export type RateLimit = typeof RateLimit.Type

/** What a repeating time source does with the instants it missed while disabled: `latest` fires once for the newest one, `skip` moves its position to now. */
export const MissedPolicy = Schema.Literals(['latest', 'skip'])
export type MissedPolicy = typeof MissedPolicy.Type

const Name = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120))

export const TriggerSpec = Schema.Struct({
  name: Name,
  source: TriggerSource,
  where: Schema.optionalKey(Schema.Array(WhereClause)),
  action: TriggerAction,
  /** Template of the deduplication key; default `{{event.key}}` (the source's own key: delivery id, message id, run state). */
  dedupKey: Schema.optionalKey(Schema.String),
  /** Default: 30 fires per hour. A fire over the limit is recorded as `rateLimited`, not run. */
  rateLimit: Schema.optionalKey(RateLimit),
  onMissed: Schema.optionalKey(MissedPolicy).annotate({
    description:
      'What a repeating time source (`timer` with `every`, `cron`) does with instants it missed while nothing ran: `latest` (default) fires once for the newest, `skip` moves on to now.',
  }),
  /** Disable after the first fire. Default: true for one-shot sources (`timer` with `after`/`at`, `run` with `all`), else false. */
  once: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.optionalKey(Schema.Boolean),
})
export type TriggerSpec = typeof TriggerSpec.Type

export const TriggerOrigin = Schema.Literals(['api', 'file'])

export const Trigger = Schema.Struct({
  id: Schema.String,
  name: Name,
  source: TriggerSource,
  where: Schema.Array(WhereClause),
  action: TriggerAction,
  dedupKey: Schema.NullOr(Schema.String),
  rateLimit: RateLimit,
  onMissed: MissedPolicy,
  once: Schema.Boolean,
  enabled: Schema.Boolean,
  origin: TriggerOrigin,
  /** The file a config-as-data trigger came from (`origin: 'file'`). */
  file: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  /** Who created it, with the chain it acted for; absent on older rows and file triggers. */
  creator: Schema.optionalKey(ParticipantSchema),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  /** What the source said about itself when the trigger was created (`every 30 minutes`, `PR astahmer/notrecode#12`). */
  summary: Schema.String,
  fires: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.Number),
})
export type Trigger = typeof Trigger.Type

/**
 * A trigger as `triggers.list` reads it, with what a thread's automations row and card show: its own title and when it
 * next fires. Kept off `Trigger`, so `triggers.get` and the CLI's JSON stay as they were.
 */
export const ListedTrigger = Schema.Struct({
  ...Trigger.fields,
  /** What the row says will happen: its own prompt, else a human title (a wake without a message reads "Wake this thread"). */
  title: Schema.NonEmptyString,
  /** When a time source next fires (epoch ms); null once it has none (disabled, a one-shot that fired, or not a clock source). */
  nextAt: Schema.NullOr(Schema.Number).annotate({ description: 'When a time source next fires, epoch milliseconds; null when there is no upcoming fire.' }),
  /** That next fire in the fewest words (`in 30m`, `in 2h`), null when there is none. */
  nextText: Schema.NullOr(Schema.String),
  /** Why it cannot fire though it is on, and what to change: a pattern in its `where` that cannot run. */
  problem: Schema.NullOr(Schema.String).annotate({
    description: 'Why this trigger cannot fire as it is saved, and what to change; null when nothing is wrong.',
  }),
})
export type ListedTrigger = typeof ListedTrigger.Type

/** What a source emits. `key` is the dedup hint, `subject` what the event is about (loop protection). */
export const SourceEvent = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
  summary: Schema.String,
  data: Schema.Json,
  /** Where the source resumes after this event; persisted once the event is handled. */
  cursor: Schema.optionalKey(Schema.Json),
  /** Only moves the cursor (a first observation, a skipped past); never fires. */
  checkpoint: Schema.optionalKey(Schema.Boolean),
  /** The source has nothing more to say after this event: a one-shot whose `where` drops it ends here instead of waiting for good. */
  last: Schema.optionalKey(Schema.Boolean),
  /** What the source watches is finished or gone, so nothing can come any more: `summary` says why, and the trigger ends. */
  ended: Schema.optionalKey(Schema.Boolean),
})
export type SourceEvent = typeof SourceEvent.Type

/** `firing`: the action is running (it holds the dedup key until it settles). `skipped`: a guard on `triggers.admit` refused the fire (a budget). `ended`: nothing can fire it any more, so it switched itself off. */
const fireOutcomes = ['firing', 'fired', 'failed', 'deduped', 'rateLimited', 'loop', 'rejected', 'dryRun', 'skipped', 'ended'] as const
export const FireOutcome = Schema.Literals(fireOutcomes)
export type FireOutcome = typeof FireOutcome.Type

/** One history row: why the trigger fired (or did not), with the event and what the action returned. */
export const Fire = Schema.Struct({
  id: Schema.String,
  triggerId: Schema.String,
  triggerName: Schema.String,
  at: Schema.Number,
  outcome: FireOutcome,
  /** Why: `source timer: 30 minutes elapsed`, `dedup key run:abc:completed already fired`, `rate limit 30/3600s reached`. */
  reason: Schema.String,
  dedupKey: Schema.NullOr(Schema.String),
  event: SourceEvent,
  result: Schema.NullOr(Schema.Json),
  /** Trigger hops that led here: 0 for an outside event, n+1 when the event came from another trigger's output. */
  depth: Schema.Number,
})
export type Fire = typeof Fire.Type

const SourceInfo = Schema.Struct({ type: Schema.String, description: Schema.String, config: Schema.Json })
type SourceInfo = typeof SourceInfo.Type

export class TriggerNotFound extends Schema.TaggedError<TriggerNotFound>()('TriggerNotFound', { id: Schema.String, hint: Schema.String }) {}

export class InvalidTrigger extends Schema.TaggedError<InvalidTrigger>()('InvalidTrigger', { message: Schema.String, hint: Schema.String }) {}

export class TriggersStorageFailure extends Schema.TaggedError<TriggersStorageFailure>()('TriggersStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A source could not start or broke while running; the supervisor retries it with backoff and records the failure. */
export class SourceFailed extends Schema.TaggedError<SourceFailed>()('SourceFailed', { type: Schema.String, message: Schema.String, hint: Schema.String }) {}

const TriggerError = Schema.Union([TriggerNotFound, InvalidTrigger, TriggersStorageFailure])

const Id = Schema.Struct({ id: Schema.NonEmptyString })

export const triggersCreate = defineOperation({
  id: 'triggers.create',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Creates a trigger: when the source emits an event matching `where` (`any` for OR, `not` to invert, every entry ANDed), run the action (wake a thread’s agent, start a run, invoke an operation, signal a waiting run, or `Steps` to run several in order). Deduplicated, rate limited and loop protected; see triggers.history for why it fired. Runs only when the user asked.',
  input: Schema.Struct({ ...TriggerSpec.fields, id: Schema.optionalKey(Schema.NonEmptyString) }),
  output: Trigger,
  error: TriggerError,
})

/** How many one-shot triggers that are off `triggers.list` returns unless `spentLimit` asks for another number. */
export const listedSpentTriggers = 100

export const triggersList = defineOperation({
  id: 'triggers.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Triggers, newest first: every one that is on or repeats, and the newest one-shots that are off (100 unless `spentLimit` says otherwise). Filter by enabled state or by the thread a wake action targets.',
  input: Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    threadId: Schema.optionalKey(Schema.String),
    spentLimit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))).annotate({
      description: 'How many one-shot triggers that are off (they fired, or were cancelled) to return, newest first; default 100.',
    }),
  }),
  output: Schema.Array(ListedTrigger),
  error: TriggerError,
})

export const triggersWatch = defineOperation({
  id: 'triggers.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'How many triggers `triggers.list` finds with the same filter, then again each time one of them is armed, changed, fired or disabled, so a view reads the list again at once. Read-only.',
  input: triggersList.input,
  output: Schema.Struct({ count: Schema.Number }),
  error: TriggerError,
})

export const triggersGet = defineOperation({
  id: 'triggers.get',
  kind: 'query',
  exposure: ['ui'],
  description: 'One trigger with its fire count and last fire.',
  input: Id,
  output: ListedTrigger,
  error: TriggerError,
})

export const triggersUpdate = defineOperation({
  id: 'triggers.update',
  kind: 'mutation',
  exposure: ['admin'],
  description: 'Changes a trigger (any field of triggers.create); the source restarts with the new settings. Runs only when the user asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.optionalKey(Name),
    source: Schema.optionalKey(TriggerSource),
    where: Schema.optionalKey(Schema.Array(WhereClause)),
    action: Schema.optionalKey(TriggerAction),
    dedupKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
    rateLimit: Schema.optionalKey(RateLimit),
    onMissed: Schema.optionalKey(MissedPolicy).annotate({
      description:
        'What a repeating time source (`timer` with `every`, `cron`) does with instants it missed while nothing ran: `latest` (default) fires once for the newest, `skip` moves on to now.',
    }),
    once: Schema.optionalKey(Schema.Boolean),
  }),
  output: Trigger,
  error: TriggerError,
})

export const triggersEnable = defineOperation({
  id: 'triggers.enable',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Enables a trigger (triggers.disable reverses it). Runs only when the user asked.',
  input: Id,
  output: Trigger,
  error: TriggerError,
})

export const triggersDisable = defineOperation({
  id: 'triggers.disable',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Disables a trigger without deleting it or its history (triggers.enable reverses it). Runs only when the user asked.',
  input: Id,
  output: Trigger,
  error: TriggerError,
})

export const triggersRemove = defineOperation({
  id: 'triggers.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Deletes a trigger (`notre triggers remove <id> --yes`); its history stays, and creating it again undoes it. An unknown id refuses with the list command. Runs only when the user asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString, confirm: Schema.Literal(true) }),
  output: Trigger,
  error: TriggerError,
})

export const triggersFire = defineOperation({
  id: 'triggers.fire',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Fires a trigger now with a test event (`data`, `summary`), through the same filter, dedup, rate limit and loop checks. `dryRun: true` reports what would happen without running the action. Runs only when the user asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString,
    summary: Schema.optionalKey(Schema.String),
    data: Schema.optionalKey(Schema.Json),
    key: Schema.optionalKey(Schema.String),
    dryRun: Schema.optionalKey(Schema.Boolean),
  }),
  output: Fire,
  error: TriggerError,
})

export const triggersHistory = defineOperation({
  id: 'triggers.history',
  kind: 'query',
  exposure: ['default'],
  description:
    'Fires, newest first, with the event, the outcome and why: fired, failed, deduped, rateLimited, loop, rejected (webhook signature), skipped (a guard such as a budget refused it), ended (nothing can fire it any more) or dryRun. `threadId` keeps the fires of the triggers that wake that thread.',
  input: Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String.annotate({ description: 'Keep the fires of the triggers that wake this thread.' })),
    outcomes: Schema.optionalKey(Schema.Array(FireOutcome)),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Array(Fire),
  error: TriggerError,
})

export const triggersSources = defineOperation({
  id: 'triggers.sources',
  kind: 'query',
  exposure: ['ui'],
  description: 'The registered source types a trigger can watch, with their config JSON Schema.',
  input: Schema.Struct({}),
  output: Schema.Array(SourceInfo),
})

/** Internal registry: each source type is an `impl` matched on its type. Contribute with `triggerSource`. */
export const triggersSource = defineOperation({
  id: 'triggers.source',
  kind: 'subscription',
  description: 'Internal to the triggers plugin: the events of one source, from its persisted cursor.',
  seam: true,
  input: Schema.Struct({
    triggerId: Schema.String,
    type: Schema.String,
    config: Schema.Json,
    cursor: Schema.NullOr(Schema.Json),
    createdAt: Schema.Number,
    onMissed: Schema.optionalKey(MissedPolicy),
    once: Schema.optionalKey(Schema.Boolean),
    quietMillis: Schema.optionalKey(Schema.Number),
  }),
  output: SourceEvent,
  error: Schema.Union([SourceFailed, InvalidTrigger]),
  matchKey: input => input.type,
})

/** Internal: validates a source config when a trigger is created and describes it. Contribute with `triggerSource`. */
export const triggersCheck = defineOperation({
  id: 'triggers.check',
  kind: 'query',
  description: 'Internal to the triggers plugin: decodes a source config and says what it watches.',
  seam: true,
  input: Schema.Struct({ type: Schema.String, config: Schema.Json }),
  output: Schema.Struct({
    summary: Schema.String,
    once: Schema.Boolean,
    operations: Schema.Array(Schema.String),
    /** The JSON Schema document of the `data` field the source's events carry, or null when it declares none. */
    eventData: Schema.NullOr(Schema.Json),
  }),
  error: InvalidTrigger,
  matchKey: input => input.type,
})

export const triggersRun = defineOperation({
  id: 'triggers.run',
  kind: 'subscription',
  description:
    'Runs every enabled trigger while subscribed and streams each fire (one supervisor per process: a second subscriber only follows). `notre serve` and `notre triggers run` keep it open. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Fire,
  error: TriggerError,
})

export const WebhookResult = Schema.Struct({
  status: Schema.Int,
  message: Schema.String,
  fire: Schema.NullOr(Fire),
})
export type WebhookResult = typeof WebhookResult.Type

export const triggersWebhook = defineOperation({
  id: 'triggers.webhook',
  kind: 'mutation',
  description:
    'Internal: one HTTP delivery to a webhook trigger (`POST /hooks/<id>`). Verifies the HMAC signature with the trigger’s secret reference and rejects replays, then fires. Runs only when a webhook delivered.',
  input: Schema.Struct({ id: Schema.NonEmptyString, headers: Schema.Record(Schema.String, Schema.String), body: Schema.String }),
  output: WebhookResult,
  error: TriggerError,
})

/**
 * Internal seam: asked once per live fire, as the trigger's participant, before the action runs. The default admits
 * every fire; a guard on it (a budget) refuses, and the fire is recorded as `skipped` with the guard's reason.
 */
export const triggersAdmit = defineOperation({
  id: 'triggers.admit',
  kind: 'query',
  description: 'Internal: whether a trigger may run its action now. Guards (budgets) refuse it; the fire is then recorded as skipped with their reason.',
  input: Schema.Struct({ triggerId: Schema.String, action: Schema.String, threadId: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({}),
})

const wakeSources = ['timer', 'cron', 'run', 'thread', 'process', 'tests', 'event', 'poll', 'script', 'pr', 'webhook', 'landing'] as const
export const WakeSource = Schema.Literals(wakeSources)
export type WakeSource = typeof WakeSource.Type

export const WakeInput = Schema.Struct({
  threadId: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'Defaults to the calling thread. May be shortened to 8 or more characters that name exactly one thread.',
  }),
  on: WakeSource,
  target: Schema.optionalKey(Schema.String).annotate({
    description:
      'What to watch: `30m` / an ISO time (timer), a cron expression, a run id, a thread id, a process name, an event source, a command (poll, script), `owner/repo#12` (pr), a preset (webhook: github, linear, generic), a fleet bookmark or a commit id (landing).',
  }),
  event: Schema.optionalKey(Schema.String).annotate({
    description: 'Narrows the source: a run state, an event type, a PR event (merged, closed, review, checks, comment), a GitHub/Linear event name.',
  }),
  match: Schema.optionalKey(Schema.String).annotate({ description: 'A regular expression the message text or process output must match.' }),
  every: Schema.optionalKey(Schema.String).annotate({ description: 'Repeat (timer) or poll interval, e.g. `30s`, `5m`.' }),
  secret: Schema.optionalKey(Schema.String).annotate({ description: 'Webhook HMAC secret as `secret:ALIAS`.' }),
  message: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      "The model the woken turn runs on (`provider/model`); default: the thread's route. Refused on `landing`, whose verdict queues on the thread's own route.",
  }),
  once: Schema.optionalKey(Schema.Boolean),
  onMissed: Schema.optionalKey(MissedPolicy).annotate({
    description:
      'What a repeating wake (`every`, `cron`) does with instants it missed while nothing ran: `latest` (default) wakes once for the newest, `skip` moves on to now.',
  }),
  context: Schema.optionalKey(Schema.Literals(['continue', 'fresh'])).annotate({
    description: '`continue` (default) re-enters the thread on each wake; `fresh` starts each wake in a new thread below this one, naming the previous one.',
  }),
})
export type WakeInput = typeof WakeInput.Type

export const wakeMe = defineOperation({
  id: 'wake.me',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Schedules a wake-up of a thread’s agent: `on` timer (`target: "30m"`), cron, run (finished), thread (a new message; on your own thread the next one a person writes or an agent mails), process (exit/output), tests (finished), event, poll (output changed), script (stdout line), pr (`owner/repo#12`, `event: "merged"`), webhook, landing (`target`: fleet bookmark or commit id; queues its next push or refusal, follows the change into another line, and says so when no line has it). Creates a trigger whose action posts a message and runs the agent; end your turn after calling it. Runs only when the user or agent asked.',
  input: WakeInput,
  output: Schema.Struct({ trigger: Trigger, summary: Schema.String }),
  error: TriggerError,
})

export const operations = [
  triggersCreate,
  triggersList,
  triggersWatch,
  triggersGet,
  triggersUpdate,
  triggersEnable,
  triggersDisable,
  triggersRemove,
  triggersFire,
  triggersHistory,
  triggersSources,
  triggersSource,
  triggersCheck,
  triggersRun,
  triggersWebhook,
  triggersAdmit,
  wakeMe,
]
