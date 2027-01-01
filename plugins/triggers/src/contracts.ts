import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { defineOperation } from '@notrecode/kernel/operation'
import {
  TriggerSource,
  WhereClause,
  type StepAction,
  TriggerAction,
  RateLimit,
  MissedPolicy,
  TriggerSpec,
  TriggerName,
} from '@notrecode/runtime-contracts/trigger-spec'
import { Schema } from 'effect'
import { ArmedCalls } from './armed.ts'

/**
 * A trigger is the one wake primitive: a **source** (what can happen), an optional **where** filter on the event, and an
 * **action** (what to do). Sources are contributions (`triggerSource`), so a plugin adds a new kind of "something
 * happened" without touching this plugin.
 */

/** An operation input with writable members, so a builder adds a key only when its flag was given. */
export type Writable<T> = { -readonly [K in keyof T]: T[K] }

/** The wake a fire runs: the action itself, or the first Wake step of a `Steps`. */
export const wakeOf = (action: TriggerAction): Extract<StepAction, { readonly _tag: 'Wake' }> | undefined => {
  if (action._tag === 'Wake') return action
  return action._tag === 'Steps' ? action.steps.find(step => step._tag === 'Wake') : undefined
}

/** The thread a fire acts in: a Wake's thread, the first Wake step of a `Steps`, else none. */
export const wakeThreadOf = (action: TriggerAction): string | null => wakeOf(action)?.threadId ?? null

export const TriggerOrigin = Schema.Literals(['api', 'file'])

export const Trigger = Schema.Struct({
  id: Schema.String,
  name: TriggerName,
  source: TriggerSource,
  where: Schema.Array(WhereClause),
  action: TriggerAction,
  dedupKey: Schema.NullOr(Schema.String),
  rateLimit: RateLimit,
  onMissed: MissedPolicy,
  once: Schema.Boolean,
  enabled: Schema.Boolean,
  /** Archiving the thread it wakes turned it off: restoring the thread offers it back, enabling or disabling it clears the mark. */
  offBy: Schema.optionalKey(Schema.Literal('archive')),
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
  nextAt: Schema.NullOr(Schema.Number).annotate({ description: 'When a time source next runs, epoch milliseconds; null when there is no upcoming run.' }),
  /** That next fire in the fewest words (`in 30m`, `in 2h`), null when there is none. */
  nextText: Schema.NullOr(Schema.String),
  /** Why it cannot fire though it is on, and what to change: a pattern in its `where` that cannot run. */
  problem: Schema.NullOr(Schema.String).annotate({
    description: 'Why this trigger cannot run as it is saved, and what to change; null when nothing is wrong.',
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
    'Creates a trigger: when the source emits an event matching `where` (`any` for OR, `not` to invert, every entry ANDed), run the action (wake a thread’s agent, start a run, invoke an operation, signal a waiting run, or `Steps` to run several in order). Deduplicated, rate limited and loop protected; see triggers.history for why it ran. Runs only when the person asked.',
  input: Schema.Struct({ ...TriggerSpec.fields, id: Schema.optionalKey(Schema.NonEmptyString) }),
  carries: ArmedCalls.ofTrigger,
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
    'Triggers, newest first: every one that is on, repeats or was disabled by archiving its thread, and the newest other one-shots that are off (100 unless `spentLimit` says otherwise). Filter by enabled state or by the thread a wake action targets.',
  input: Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    threadId: Schema.optionalKey(Schema.String),
    spentLimit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))).annotate({
      description: 'How many one-shot triggers that are off (they ran, or were stopped) to return, newest first; default 100.',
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
    'How many triggers `triggers.list` finds with the same filter, then again each time one of them is armed, changed, run or disabled, so a view reads the list again at once. Read-only.',
  input: triggersList.input,
  output: Schema.Struct({ count: Schema.Number }),
  error: TriggerError,
  // It opens with the count, so a watch started over on the new plugins tells the view where things stand.
  onGenerationChange: 'restart',
})

export const triggersGet = defineOperation({
  id: 'triggers.get',
  kind: 'query',
  exposure: ['ui'],
  description: 'One trigger with its run count and last run.',
  input: Id,
  output: ListedTrigger,
  error: TriggerError,
})

export const triggersUpdate = defineOperation({
  id: 'triggers.update',
  kind: 'mutation',
  exposure: ['admin'],
  description: 'Changes a trigger (any field of triggers.create); the source restarts with the new settings. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.optionalKey(TriggerName),
    source: Schema.optionalKey(TriggerSource),
    where: Schema.optionalKey(Schema.Array(WhereClause)),
    action: Schema.optionalKey(TriggerAction),
    dedupKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
    rateLimit: Schema.optionalKey(RateLimit),
    onMissed: Schema.optionalKey(MissedPolicy).annotate({
      description:
        'What a repeating time source (`timer` with `every`, `cron`) does with instants it missed while nothing ran: `latest` (default) runs once for the newest, `skip` moves on to now.',
    }),
    once: Schema.optionalKey(Schema.Boolean),
  }),
  carries: ArmedCalls.ofTrigger,
  output: Trigger,
  error: TriggerError,
})

export const triggersEnable = defineOperation({
  id: 'triggers.enable',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Enables a trigger (triggers.disable reverses it). Refused while the thread it wakes is archived: restore the thread first. Runs only when the person asked.',
  input: Id,
  output: Trigger,
  error: TriggerError,
})

export const triggersDisable = defineOperation({
  id: 'triggers.disable',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Disables a trigger without deleting it or its history (triggers.enable reverses it). Runs only when the person asked.',
  input: Id,
  output: Trigger,
  error: TriggerError,
})

export const triggersRemove = defineOperation({
  id: 'triggers.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Deletes a trigger (`notre triggers remove <id> --yes`); its history stays, and creating it again undoes it. An unknown id refuses with the list command. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString, confirm: Schema.Literal(true) }),
  output: Trigger,
  error: TriggerError,
})

export const triggersRunNow = defineOperation({
  id: 'triggers.runNow',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Runs a trigger now with a test event (`data`, `summary`), through the same filter, dedup, rate limit and loop checks. `dryRun: true` reports what would happen without running the action. Runs only when the person asked.',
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
    'Runs, newest first, with the event, the outcome and why: ran, failed, deduped, rateLimited, loop, rejected (webhook signature), skipped (a guard such as a budget refused it), ended (nothing can run it any more) or dryRun. `threadId` keeps the runs of the triggers that wake that thread.',
  input: Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String.annotate({ description: 'Keep the runs of the triggers that wake this thread.' })),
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
    'Runs every enabled trigger while subscribed and streams each run (one supervisor per process: a second subscriber only follows). `notre serve` and `notre triggers run` keep it open. Runs only when the person asked.',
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
    'Internal: one HTTP delivery to a webhook trigger (`POST /hooks/<id>`). Verifies the HMAC signature with the trigger’s secret reference and rejects replays, then runs. Runs only when a webhook delivered.',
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
  description: 'Internal: whether a trigger may run its action now. Guards (budgets) refuse it; the run is then recorded as skipped with their reason.',
  input: Schema.Struct({ triggerId: Schema.String, action: Schema.String, threadId: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({}),
})

/**
 * Internal seam: asked by a wake whose words the trigger writes itself, because everyone who reads the thread reads them.
 * The default says the trigger's name and its event as they are; members leaves out what a command printed.
 */
export const triggersWakeWords = defineOperation({
  id: 'triggers.wakeWords',
  kind: 'query',
  description:
    'Internal: the name and the event a wake shows in its thread, where its author wrote no message. A contribution may say less than the trigger saw; triggers.history keeps the whole event.',
  input: Schema.Struct({ triggerId: Schema.String, name: Schema.String, event: Schema.Json }),
  output: Schema.Struct({ name: Schema.String, event: Schema.Json }),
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
    description:
      'Narrows the source: a run state, an event type, a pull request event (merged, closed, review, checks, comment), a GitHub/Linear event name. `checks` runs when the checks have finished, and stays quiet while the pull request has none.',
  }),
  match: Schema.optionalKey(Schema.String).annotate({
    description:
      'A regular expression the message text (thread) or the output (process, poll) must match; a poll with it wakes once. Refused on other sources.',
  }),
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
    'Schedules a wake-up of a thread’s agent: `on` timer (`target: "30m"`), cron, run (finished), thread (a new message; on your own thread the next one a person writes or an agent mails), process (exit/output), tests (finished), event, poll (output changed), script (stdout line), pr (`owner/repo#12`, `event: "merged"`), webhook, landing (`target`: fleet bookmark or commit id; queues its next push or refusal, follows the change into another line, and says so when no line has it). Creates a trigger whose action posts a message and runs the agent; end your turn after calling it. Runs only when the person or an agent asked.',
  input: WakeInput,
  carries: ArmedCalls.ofWake,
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
  triggersRunNow,
  triggersHistory,
  triggersSources,
  triggersSource,
  triggersCheck,
  triggersRun,
  triggersWebhook,
  triggersAdmit,
  triggersWakeWords,
  wakeMe,
]
