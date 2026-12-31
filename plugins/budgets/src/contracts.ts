import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Percent = Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))

const BudgetId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/, { message: 'a budget id is lowercase letters, digits, ".", "_" or "-", at most 64 characters' }),
)

/**
 * What a budget counts and guards. `run` is a run tree: a run, the runs it delegated and theirs. `agent` matches agent
 * participants only; `participant` any caller; `trigger` the calls a trigger made and every run it started.
 */
export const budgetScopes = ['installation', 'project', 'thread', 'agent', 'participant', 'trigger', 'run'] as const
export const BudgetScope = Schema.Literals(budgetScopes)
export type BudgetScope = typeof BudgetScope.Type

/**
 * `costMicros` (micro-dollars), `tokens` (input + output), `calls` (recorded model calls), `wallMillis` (elapsed time of
 * a run tree; window `run` only), `quotaPercent` (a subscription account's used percent, as ai-accounts last saw it) and
 * `quotaShare` (percent points of that window spent since the rule's `from`, carried across resets).
 */
export const budgetMetrics = ['costMicros', 'tokens', 'calls', 'wallMillis', 'quotaPercent', 'quotaShare'] as const
export const BudgetMetric = Schema.Literals(budgetMetrics)
export type BudgetMetric = typeof BudgetMetric.Type

/**
 * Who an installation- or project-scoped budget alerts: the person behind the call (`caller`), the installation's owner
 * (`owner`), or both. A budget scoped to one participant, agent, trigger, thread or run always alerts that person only.
 */
export const AlertRecipients = Schema.Literals(['caller', 'owner', 'both'])
export type AlertRecipients = typeof AlertRecipients.Type

/** Calendar windows are UTC (weeks start on Monday). `rolling` needs `rollingMinutes`; `run` counts per run tree. */
export const budgetWindows = ['run', 'day', 'week', 'month', 'rolling', 'total'] as const
export const BudgetWindow = Schema.Literals(budgetWindows)
export type BudgetWindow = typeof BudgetWindow.Type

const BudgetFields = Schema.Struct({
  id: BudgetId,
  scope: BudgetScope,
  /** The one project, thread, agent, participant, trigger or root run id this budget covers. Omitted: each gets its own limit. */
  subject: Schema.optionalKey(Schema.NonEmptyString),
  metric: BudgetMetric,
  window: BudgetWindow,
  rollingMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 525_600 }))),
  /** In the metric's unit: micro-dollars, tokens, calls, milliseconds or percent. */
  limit: Count,
  /** Percent of the limit at which the recipient gets one inbox notification per window. Default 80. */
  alertPercent: Schema.optionalKey(Percent),
  /** Percent of the limit at which running runs in scope pause at their next activity boundary. Default 100. */
  pausePercent: Schema.optionalKey(Percent),
  /** What a call that would go over the limit gets: refused (`deny`, default) or held for a person's approval (`ask`). */
  onExceed: Schema.optionalKey(Schema.Literals(['deny', 'ask'])),
  /** `quotaPercent` and `quotaShare`: the ai-accounts account whose windows count. */
  account: Schema.optionalKey(Schema.NonEmptyString),
  /** `quotaPercent` and `quotaShare`: one window id (`five_hour`) or kind (`session`, `weekly`). Omitted: the fullest plan window. */
  quotaWindow: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * `quotaPercent` and `quotaShare`: how many provider windows the rule covers, the one current at `from` included. The
   * rule stops once the last of them resets. Needs `from`.
   */
  windows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 52 }))),
  /** Who gets the alert and pause notifications. Omitted: the person behind the call, else `local`. */
  notify: Schema.optionalKey(Schema.NonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  /**
   * When the rule starts holding, in epoch milliseconds. Omitted: from now on. With `until`, dated rules combine into a
   * schedule (keep 10 % of the weekly window until Monday, then nothing), every rule in its period applying at once.
   */
  from: Schema.optionalKey(Count),
  /** When the rule stops holding, in epoch milliseconds (exclusive). Omitted: it never ends. */
  until: Schema.optionalKey(Count),
})

/** Rejects the combinations that cannot mean anything, with what to change. */
const coherent = (budget: typeof BudgetFields.Type): true | string => {
  if (budget.window === 'rolling' && budget.rollingMinutes === undefined) return 'a rolling window needs rollingMinutes'
  if (budget.window !== 'rolling' && budget.rollingMinutes !== undefined) return 'rollingMinutes only applies to window "rolling"'
  if (budget.metric === 'wallMillis' && budget.window !== 'run') return 'wallMillis counts the elapsed time of a run tree: use window "run"'
  const quota = budget.metric === 'quotaPercent' || budget.metric === 'quotaShare'
  if (budget.window === 'run' && budget.scope !== 'run' && !quota)
    return 'window "run" counts per run tree: use scope "run" (or a day/week/month/rolling/total window)'
  if (quota && budget.account === undefined) return `${budget.metric} needs the account whose quota counts`
  if (!quota && (budget.account !== undefined || budget.quotaWindow !== undefined))
    return 'account and quotaWindow only apply to metric "quotaPercent" or "quotaShare"'
  if (budget.windows !== undefined && !quota) return 'windows only applies to metric "quotaPercent" or "quotaShare"'
  if (budget.metric === 'quotaShare' && budget.from === undefined) return 'quotaShare needs from: the moment its share is counted from'
  if (budget.windows !== undefined && budget.from === undefined) return 'windows needs from: the window current at from counts as the first one'
  if (budget.scope === 'installation' && budget.subject !== undefined) return 'an installation budget has no subject'
  if (budget.from !== undefined && budget.until !== undefined && budget.from >= budget.until) return 'from must come before until'
  return true
}

export const Budget = BudgetFields.check(Schema.makeFilter(coherent))
export type Budget = typeof Budget.Type

const BudgetSource = Schema.Literals(['config', 'stored'])
type BudgetSource = typeof BudgetSource.Type

export const BudgetEntry = Schema.Struct({
  budget: Budget,
  /** `config`: `plugins.builtin.budgets.config.budgets`; `stored`: set with budgets.set (shadows a config budget with the same id). */
  source: BudgetSource,
})
export type BudgetEntry = typeof BudgetEntry.Type

export const HeldRun = Schema.Struct({
  runId: Schema.String,
  /** `paused`: paused at a boundary, resumed with runs.resume. `refused`: a call was refused and the run failed, resumed with runs.retry. */
  mode: Schema.Literals(['paused', 'refused']),
  reason: Schema.String,
  at: Count,
})
export type HeldRun = typeof HeldRun.Type

/** `unknown`: the account reported no quota reading yet, so nothing can be said about its spend. */
const BudgetState = Schema.Literals(['ok', 'alert', 'exhausted', 'unknown'])
type BudgetState = typeof BudgetState.Type

export const BudgetStatus = Schema.Struct({
  id: BudgetId,
  scope: BudgetScope,
  metric: BudgetMetric,
  window: BudgetWindow,
  /** The project, thread, agent, participant, trigger or root run id; `null` for installation budgets. */
  subject: Schema.NullOr(Schema.String),
  spent: Count,
  limit: Count,
  remaining: Count,
  /** Spent as a percent of the limit, rounded down; 100+ means exhausted. */
  percent: Count,
  state: BudgetState,
  windowStart: Count,
  /** `null` for run, rolling and total windows. */
  windowEnd: Schema.NullOr(Count),
  /** Spend at `windowEnd` if the rate so far continues; `null` when the window has no end. */
  forecast: Schema.NullOr(Count),
  /** The rule's effective end (epoch ms): its own `until`, or the end its `windows` count computes; `null` while unknown. */
  until: Schema.NullOr(Count),
  /** A `windows` rule: how many windows passed since `from`, of how many it covers; `null` for every other rule. */
  windows: Schema.NullOr(Schema.Struct({ seen: Count, of: Count })),
  /** One-shot allowances granted with budgets.override and not used yet. */
  overrides: Count,
  held: Schema.Array(HeldRun),
})
export type BudgetStatus = typeof BudgetStatus.Type

export class BudgetNotFound extends Schema.TaggedError<BudgetNotFound>()('BudgetNotFound', { id: Schema.String, hint: Schema.String }) {}

export class BudgetsRefused extends Schema.TaggedError<BudgetsRefused>()('BudgetsRefused', { message: Schema.String, hint: Schema.String }) {}

export class BudgetsStorageFailure extends Schema.TaggedError<BudgetsStorageFailure>()('BudgetsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const BudgetsError = Schema.Union([BudgetNotFound, BudgetsRefused, BudgetsStorageFailure])

const wait = Schema.optionalKey(Schema.Boolean).annotate({
  description:
    'Drive the resumed runs before answering (until they finish or park) and report the ones that could not resume. Default: resume in the background.',
})
const ResumeFailure = Schema.Struct({ runId: Schema.String, error: Schema.String })

export const budgetsList = defineOperation({
  id: 'budgets.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Every budget definition (config and stored), with its scope, metric, window, limit and thresholds.',
  input: Schema.Struct({}),
  output: Schema.Array(BudgetEntry),
  error: BudgetsError,
})

export const budgetsGet = defineOperation({
  id: 'budgets.get',
  kind: 'query',
  exposure: ['default'],
  description: 'One budget with its current status per subject: spent, remaining, forecast, held runs and unused overrides.',
  input: Schema.Struct({ id: BudgetId }),
  output: Schema.Struct({ entry: BudgetEntry, statuses: Schema.Array(BudgetStatus) }),
  error: BudgetsError,
})

export const budgetsStatus = defineOperation({
  id: 'budgets.status',
  kind: 'query',
  exposure: ['default'],
  description:
    'Spent, remaining and forecast for every enabled budget and subject, fullest first. `thread` keeps the budgets a call on that thread counts against (installation, its project, the thread, its runs).',
  input: Schema.Struct({ id: Schema.optionalKey(BudgetId), thread: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(BudgetStatus),
  error: BudgetsError,
})

export const budgetsSet = defineOperation({
  id: 'budgets.set',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Creates or replaces a stored budget (it shadows a config budget with the same id). Raising a limit resumes the runs the budget held unless `resume: false`. Only a person can change a budget; an agent can ask for a higher limit of an existing one, everything else unchanged and `resume` left out, up to the `budgets.askUpTo` setting: a person then answers a card. Runs only when the person asked.',
  input: Schema.Struct({ budget: Budget, resume: Schema.optionalKey(Schema.Boolean), wait }),
  output: Schema.Struct({
    entry: BudgetEntry,
    previous: Schema.NullOr(BudgetEntry),
    resumed: Schema.Array(Schema.String),
    failed: Schema.Array(ResumeFailure),
  }),
  error: BudgetsError,
})

export const budgetsRemove = defineOperation({
  id: 'budgets.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Deletes a stored budget (config budgets are removed from config). Its spend history stays. The runs it held resume, unless `resume: false` (then `budgets.resume` still resumes them). Needs `confirm: true`. Only a person can remove a budget. Runs only when the person asked.',
  input: Schema.Struct({ id: BudgetId, confirm: Schema.Literal(true), resume: Schema.optionalKey(Schema.Boolean), wait }),
  output: Schema.Struct({ removed: BudgetEntry, resumed: Schema.Array(Schema.String), failed: Schema.Array(ResumeFailure) }),
  error: BudgetsError,
})

export const budgetsOverride = defineOperation({
  id: 'budgets.override',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Lets more calls through a budget that would refuse them, then resumes the runs it held. `scope: 'call'` (default) lets `calls` (default 1) calls through for one subject (default: every subject); `scope: 'run'` lets every call of a run tree through until it ends: `runId`, or each run the budget holds. A one-off permission, not a limit change. Only a person can grant it. Runs only when the person asked.",
  input: Schema.Struct({
    id: BudgetId,
    scope: Schema.optionalKey(Schema.Literals(['call', 'run'])),
    subject: Schema.optionalKey(Schema.String),
    calls: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
    runId: Schema.optionalKey(Schema.String),
    resume: Schema.optionalKey(Schema.Boolean),
    wait,
  }),
  /** `granted`: calls for `scope: 'call'`, run trees for `scope: 'run'` (their roots in `runs`). */
  output: Schema.Struct({
    scope: Schema.Literals(['call', 'run']),
    granted: Count,
    runs: Schema.Array(Schema.String),
    resumed: Schema.Array(Schema.String),
    failed: Schema.Array(ResumeFailure),
  }),
  error: BudgetsError,
})

export const budgetsResume = defineOperation({
  id: 'budgets.resume',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Resumes the runs a budget held: paused ones with runs.resume, refused (failed) ones with runs.retry. Their next call is checked again, so raise the limit or override first. Only a person can resume. Runs only when the person asked.',
  input: Schema.Struct({ id: BudgetId, subject: Schema.optionalKey(Schema.String), wait }),
  output: Schema.Struct({ resumed: Schema.Array(Schema.String), released: Schema.Array(Schema.String), failed: Schema.Array(ResumeFailure) }),
  error: BudgetsError,
})

export const budgetsWatch = defineOperation({
  id: 'budgets.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default'],
  description:
    'Once on subscribing, then each time a budget is set, removed, overridden or resumed, each time a counted model call or a quota reading moves what `budgets.status` draws (a percent, a state, a held run or an override), and every 5 min for a window that rolls over, with when it was seen: what an open panel follows to read `budgets.status` again. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ at: Schema.Number }),
  error: BudgetsError,
})

export const budgetsThreadOf = defineOperation({
  id: 'budgets.threadOf',
  kind: 'query',
  description:
    'The one thread everything a trigger or a run spends belongs to, or `null` when nobody vouches for one. A plugin that starts a trigger or a run for one thread finalizes it, and answers before the trigger or the run exists too: its budget is set first.',
  input: Schema.Struct({ scope: Schema.Literals(['trigger', 'run']), subject: Schema.String }),
  output: Schema.Struct({ threadId: Schema.NullOr(Schema.String) }),
  error: BudgetsError,
})

export const operations = [
  budgetsList,
  budgetsGet,
  budgetsStatus,
  budgetsWatch,
  budgetsSet,
  budgetsRemove,
  budgetsOverride,
  budgetsResume,
  budgetsThreadOf,
] as const
