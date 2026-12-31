import { Clauses } from '@notrecode/kernel/clause'
import { Schema } from 'effect'

/**
 * The shape of a trigger: a source, an optional filter on its events and an action. Data only, so a plugin that carries or
 * writes triggers (a pack, a plan) names their shape without depending on the plugin that runs them.
 */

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

export const RateLimit = Schema.Struct({
  max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
  perSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31 * 24 * 3600 })),
})
export type RateLimit = typeof RateLimit.Type

/** What a repeating time source does with the instants it missed while disabled: `latest` fires once for the newest one, `skip` moves its position to now. */
export const MissedPolicy = Schema.Literals(['latest', 'skip'])
export type MissedPolicy = typeof MissedPolicy.Type

/** A trigger's name, as a person reads it. */
export const TriggerName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120))

export const TriggerSpec = Schema.Struct({
  name: TriggerName,
  source: TriggerSource,
  where: Schema.optionalKey(Schema.Array(WhereClause)),
  action: TriggerAction,
  /** Template of the deduplication key; default `{{event.key}}` (the source's own key: delivery id, message id, run state). */
  dedupKey: Schema.optionalKey(Schema.String),
  /** Default: 30 fires per hour. A fire over the limit is recorded as `rateLimited`, not run. */
  rateLimit: Schema.optionalKey(RateLimit),
  onMissed: Schema.optionalKey(MissedPolicy).annotate({
    description:
      'What a repeating time source (`timer` with `every`, `cron`) does with instants it missed while nothing ran: `latest` (default) runs once for the newest, `skip` moves on to now.',
  }),
  /** Disable after the first fire. Default: true for one-shot sources (`timer` with `after`/`at`, `run` with `all`), else false. */
  once: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.optionalKey(Schema.Boolean),
})
export type TriggerSpec = typeof TriggerSpec.Type
