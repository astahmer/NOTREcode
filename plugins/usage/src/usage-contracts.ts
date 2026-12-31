import { defineOperation } from '@notrecode/kernel/operation'
import { CacheMisses, UsageEntry, UsageOutcome, UsagePurpose, usageRecord, usageReport, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { usageQuotaForecast } from './usage-forecast-contracts.ts'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** What one thread cost so far: the figures a thread's meter line, `notre usage thread` and an agent read alike. */
export const ThreadUsage = Schema.Struct({
  /** Agent turns run in the thread (`runs.list`); `null` when no runs plugin answered. */
  turns: Schema.NullOr(Count),
  /** Model requests made in the thread: a CLI agent's turn counts each request it made. */
  steps: Count,
  /** Input and output tokens together. */
  tokens: Count,
  /** The share of input tokens read from the provider's cache, in percent to two decimals; `null` when no input token, or fewer than the cached ones, is stored. */
  cacheHit: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  costMicros: Count,
  /** Input tokens the cache did not serve and that were not written into it: billed at the full input price. */
  uncachedInputTokens: Count,
  /** Input tokens read from the provider's cache. */
  cachedInputTokens: Count,
  /** Input tokens written into the provider's cache. */
  cacheWriteTokens: Count,
  outputTokens: Count,
  /** The latest agent turn's output tokens per second while the model worked, tools left out; `null` when nothing measured it. */
  tokensPerSecond: Schema.NullOr(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type ThreadUsage = typeof ThreadUsage.Type

const ThreadInput = Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }) })

export const usageThread = defineOperation({
  id: 'usage.thread',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What one thread consumed so far: agent turns, model calls (steps), tokens, the cache hit rate and the cost, the tokens split into uncached input, cached input, cache writes and output, and the last turn’s output tokens per second (null when not measured). The figures the thread meter line and its Token usage popover show. Read-only.',
  input: ThreadInput,
  output: ThreadUsage,
  error: UsageStoreError,
})

/**
 * `usage.thread`, then the same figures again each time a call of that thread is recorded: a view that shows them is told
 * and never asks. Every element is the whole answer, so a reader that joins or reconnects needs only the last one.
 */
export const usageWatchThread = defineOperation({
  id: 'usage.watchThread',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'What one thread consumed so far (`usage.thread`), sent at once and again after each model call recorded in it, at most once every two seconds. Read-only.',
  input: ThreadInput,
  output: ThreadUsage,
  onGenerationChange: 'restart',
})

/** Where one thread's time went: the meter line's Thread statistics popover. Each figure is `null` when nothing measured it. */
export const ThreadTiming = Schema.Struct({
  /** The model's own time, tools left out, over the calls that could tell the two apart: what `tokensPerSecond` divides by. */
  llmMs: Schema.NullOr(Count),
  /** Wall time of the tool calls of the thread's agent turns, summed from the run journal; `null` when no runs plugin answered. */
  toolMs: Schema.NullOr(Count),
  /** Total wall time of the thread's agent turns, waiting included; `null` when no runs plugin answered. */
  turnMs: Schema.NullOr(Count),
  /** That wall time minus the time spent waiting for a person or a timer (approvals, questions, pauses, timers); `null` when no runs plugin answered. */
  activeMs: Schema.NullOr(Count),
  /** The average time to the first token over the calls that reported one. */
  ttftMs: Schema.NullOr(Count),
  /** Output tokens per second while the model worked, tools left out, over the calls that could tell the two apart. */
  tokensPerSecond: Schema.NullOr(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type ThreadTiming = typeof ThreadTiming.Type

export const usageThreadTiming = defineOperation({
  id: 'usage.threadTiming',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Where one thread’s time went: the model’s own time without its tools, the tool calls’ wall time (from the run journal), the agent turns’ wall time and their active time excluding permission request, question and timer waits, the average time to first token and the output tokens per second. A figure nothing measured is null, never zero. Read-only.',
  input: ThreadInput,
  output: ThreadTiming,
  error: UsageStoreError,
})

/** One account, model and reasoning effort a thread ran on, over the span of its calls: the thread header's route list. */
export const ThreadRoute = Schema.Struct({
  /** The account the calls were billed to; `null` for calls recorded without one (a key, a local model). */
  account: Schema.NullOr(Schema.String),
  provider: Schema.String,
  /** The full model id, `<provider>/<name>`. */
  model: Schema.String,
  /** The reasoning effort the thread asked for then (`threads.model`); `null` when none was sent or the thread history is unknown. */
  effort: Schema.NullOr(Schema.String),
  /** The first and the last call on this route, epoch milliseconds. */
  firstAt: Count,
  lastAt: Count,
  /** Model calls on this route. */
  calls: Count,
  /** Agent turns that ended on this route (`runs.list`); `null` when no runs plugin answered. */
  turns: Schema.NullOr(Count),
  /**
   * Those turns as runs of consecutive turn numbers, 1 for the thread's first turn: "turns 1–12" on one model, "13–20"
   * on the next. Empty when no runs plugin answered or no turn ended on the route.
   */
  turnRanges: Schema.Array(Schema.Struct({ from: Count, to: Count })),
})
export type ThreadRoute = typeof ThreadRoute.Type

export const usageThreadRoutes = defineOperation({
  id: 'usage.threadRoutes',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every account, model and reasoning effort one thread ran on, the one in use now first: each with its first and last call, its model calls and its agent turns. What the thread header lists under its model chip. Read-only.',
  input: ThreadInput,
  output: Schema.Struct({ routes: Schema.Array(ThreadRoute) }),
  error: UsageStoreError,
})

export const UsageRequestsQuery = Schema.Struct({
  /** Inclusive lower bound, epoch milliseconds. */
  from: Schema.optionalKey(Count),
  /** Exclusive upper bound, epoch milliseconds. */
  to: Schema.optionalKey(Count),
  outcome: Schema.optionalKey(UsageOutcome.annotate({ description: 'Only calls that ended this way: succeeded, failed or aborted.' })),
  purpose: Schema.optionalKey(UsagePurpose.annotate({ description: 'Only calls made for this: agent, compaction, summary, cache-warm or other.' })),
  thread: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls made in this thread (`notre threads list`).' })),
  account: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls this account paid for (`notre accounts list`).' })),
  search: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(200)).annotate({ description: 'Only calls whose model, provider, account or project contains this text.' }),
  ),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({ description: 'Rows per page, 1 to 200. Default 50.' })),
  offset: Schema.optionalKey(Count.annotate({ description: 'Rows to skip, newest first: the next page starts at the rows already read.' })),
})
export type UsageRequestsQuery = typeof UsageRequestsQuery.Type

/** One page of the request log, and how many calls of each outcome the filters match (the status chips' counts). */
export const UsageRequests = Schema.Struct({
  requests: Schema.Array(UsageEntry),
  /** Calls the filters match, outcome aside: the sum of `outcomes`. */
  total: Count,
  outcomes: Schema.Struct({ succeeded: Count, failed: Count, aborted: Count }),
  /** Calls the filters match before this instant are archived: counted in the reports, no longer listed one by one. Absent when there are none. */
  uncountedBefore: Schema.optionalKey(Count),
})
export type UsageRequests = typeof UsageRequests.Type

export const usageRequests = defineOperation({
  id: 'usage.requests',
  kind: 'query',
  exposure: ['default'],
  description:
    'The model-call log, newest first: model, account, project, thread, purpose, tokens, cache reads and writes, cost, duration, time to first token and how each call ended, with the count per outcome. Filter by time range, outcome, purpose, thread, account or text. Read-only.',
  input: UsageRequestsQuery,
  output: UsageRequests,
  error: UsageStoreError,
})

/** How wide one bar of the charts is. A window with more than `maxBuckets` of them is drawn one grain coarser. */
export const UsageGrain = Schema.Literals(['hour', 'day', 'week', 'month'])
export type UsageGrain = typeof UsageGrain.Type

/** What the charts split by: the series of usage over time and the rows of the distribution table. */
export const UsageDimension = Schema.Literals(['model', 'provider', 'account', 'project', 'purpose'])
export type UsageDimension = typeof UsageDimension.Type

export const UsageDashboardQuery = Schema.Struct({
  from: Count.annotate({ description: 'Start of the window, epoch milliseconds, inclusive.' }),
  to: Count.annotate({ description: 'End of the window, epoch milliseconds, exclusive.' }),
  grain: Schema.optionalKey(UsageGrain.annotate({ description: 'Bar width: hour, day (the default), week or month.' })),
  group: Schema.optionalKey(
    UsageDimension.annotate({ description: 'What the series and table split by: model (the default), provider, account, project or purpose.' }),
  ),
  purpose: Schema.optionalKey(UsagePurpose.annotate({ description: 'Only calls made for this: agent, compaction, summary, cache-warm or other.' })),
  account: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls this account paid for (`notre accounts list`).' })),
  utcOffsetMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: -840, maximum: 840 })).annotate({
      description: 'Minutes the reader’s clock is ahead of UTC, so a day bar starts at their midnight. Default 0 (UTC).',
    }),
  ),
})
export type UsageDashboardQuery = typeof UsageDashboardQuery.Type

/** What a set of calls added up to. `tokens` everywhere below is input (cache reads and writes included) plus output. */
export const UsageTotals = Schema.Struct({
  requests: Count,
  failures: Count,
  /** Distinct threads the calls ran in. */
  threads: Count,
  inputTokens: Count,
  cachedTokens: Count,
  cacheWriteTokens: Count,
  outputTokens: Count,
  costMicros: Count,
  estimatedCalls: Count,
})
export type UsageTotals = typeof UsageTotals.Type

const UsageAmount = Schema.Struct({ requests: Count, tokens: Count, costMicros: Count })

/** One key's share of the window: a row of the "where it went" map. `null` is calls recorded without one. */
export const UsageShare = Schema.Struct({ key: Schema.NullOr(Schema.String), ...UsageAmount.fields })
export type UsageShare = typeof UsageShare.Type

/** One bar of the charts. Percentiles are milliseconds over the bar's answered calls; `null` when none was timed. */
export const UsageBucket = Schema.Struct({
  start: Count,
  /** One amount per `series` key, in that order, then the `Other` amount when `other` is true. */
  series: Schema.Array(UsageAmount),
  uncachedTokens: Count,
  cachedTokens: Count,
  cacheWriteTokens: Count,
  outputTokens: Count,
  requests: Count,
  failures: Count,
  ttftP50: Schema.NullOr(Count),
  ttftP90: Schema.NullOr(Count),
  durationP50: Schema.NullOr(Count),
  durationP90: Schema.NullOr(Count),
})
export type UsageBucket = typeof UsageBucket.Type

export const UsageDashboard = Schema.Struct({
  from: Count,
  to: Count,
  /** The previous window of the same length, which the deltas compare against: `[previousFrom, from)`. */
  previousFrom: Count,
  /** The grain drawn: the one asked for, or a coarser one when it would have drawn more than `maxBuckets` bars. */
  grain: UsageGrain,
  group: UsageDimension,
  totals: UsageTotals,
  previous: UsageTotals,
  /**
   * The prompt tokens the cache did not serve, by what caused it, in the window and the one before it. Each adds up to its
   * input tokens less its cached ones; a call whose recorder named no cause is under `unclassified`.
   */
  cacheMisses: Schema.Struct({ current: CacheMisses, previous: CacheMisses }),
  /** The keys the charts draw a series for, costliest first; the rest add up under `Other`. */
  series: Schema.Array(Schema.NullOr(Schema.String)),
  other: Schema.Boolean,
  buckets: Schema.Array(UsageBucket),
  /**
   * The cache hit of each of the costliest models, one point per bar of `buckets` (its input and cached tokens and its
   * requests there). Empty unless `group` is model.
   */
  cacheByModel: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      points: Schema.Array(Schema.Struct({ start: Count, requests: Count, inputTokens: Count, cachedTokens: Count })),
    }),
  ),
  /** The distribution table: every key of `group`, costliest first. */
  rows: Schema.Array(Schema.Struct({ key: Schema.NullOr(Schema.String), ...UsageTotals.fields })),
  /** The "where it went" map, for each of the four ways it can split the window. */
  shares: Schema.Struct({
    model: Schema.Array(UsageShare),
    account: Schema.Array(UsageShare),
    project: Schema.Array(UsageShare),
    purpose: Schema.Array(UsageShare),
  }),
  /** One cell per day of the window (the last 366 at most), for the calendar. */
  days: Schema.Array(Schema.Struct({ start: Count, ...UsageAmount.fields })),
  /** The ten costliest threads of the window, with the project of their latest call. */
  topThreads: Schema.Array(Schema.Struct({ thread: Schema.String, project: Schema.NullOr(Schema.String), ...UsageAmount.fields })),
  /** The window's calls before this instant are archived without their thread: `threads` and `topThreads` leave them out. Absent when none are. */
  threadsUncountedBefore: Schema.optionalKey(Count),
  /** The window's calls before this instant are archived without their own times: the percentiles leave them out. Absent when none are. */
  latenciesUncountedBefore: Schema.optionalKey(Count),
})
export type UsageDashboard = typeof UsageDashboard.Type

export const usageDashboard = defineOperation({
  id: 'usage.dashboard',
  kind: 'query',
  exposure: ['default'],
  description:
    'Everything the Usage overview draws for one window, in one read: totals against the previous window of the same length, usage over time split by model, provider, account, project or purpose, the distribution table, where the cost went, a daily calendar, the token split with cache reads and writes, what caused the cache misses, requests and failures, time-to-first-token and duration percentiles, and the costliest threads. Read-only.',
  input: UsageDashboardQuery,
  output: UsageDashboard,
  error: UsageStoreError,
})

/** One model's cache hit on one day, judged: the calls and tokens it read, and the state the alert reads from. */
const UsageCacheFallModel = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  state: Schema.Literals(['fallen', 'steady', 'between', 'unknown']),
  calls: Count,
  hit: Schema.NullOr(Schema.Number),
  usual: Schema.NullOr(Schema.Number),
  comparedWith: Schema.NullOr(Schema.String),
  cause: Schema.NullOr(Schema.Literals(['newText', 'compaction', 'expired', 'rewritten', 'firstCall', 'switched'])),
  threads: Schema.Array(Schema.Struct({ thread: Schema.String, missedTokens: Count })),
  countedDay: Schema.NullOr(Count),
  expired: Schema.Struct({
    state: Schema.Literals(['risen', 'usual', 'unknown']),
    tokens: Count,
    usualTokens: Schema.NullOr(Count),
    roseDayBefore: Schema.Boolean,
    threads: Schema.Array(Schema.Struct({ thread: Schema.String, missedTokens: Count })),
  }),
})
export const UsageCacheFalls = Schema.Struct({
  day: Count,
  dropPoints: Schema.Number,
  minCalls: Count,
  expiredFactor: Schema.Number,
  expiredTokens: Count,
  models: Schema.Array(UsageCacheFallModel),
})
export type UsageCacheFalls = typeof UsageCacheFalls.Type

export const usageCacheFalls = defineOperation({
  id: 'usage.cacheFalls',
  kind: 'query',
  exposure: ['default'],
  description:
    'Judges the cache hit of each model for the UTC day `at` falls in (default: now): whether it fell against its usual hit, by how much, the cause that rose most, and the three threads that missed the most tokens. Also judges the expired text of each model in tokens: whether the day rose against the usual day (a factor and a fixed amount), the usual tokens, and the three threads that expired the most. Read-only; the thresholds come from the usage.cacheAlert setting.',
  input: Schema.Struct({ at: Schema.optionalKey(Count) }),
  output: UsageCacheFalls,
  error: UsageStoreError,
})

/** One quota window as a recorded reading names it. */
const QuotaWindowRead = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(Count),
})

/** One recorded reading, held from `firstAt` to `lastAt` (ai-accounts' `accounts.quotaHistory`). */
export const QuotaReading = Schema.Struct({ firstAt: Count, lastAt: Count, windows: Schema.Array(QuotaWindowRead) })
export type QuotaReading = typeof QuotaReading.Type

/** A quota window that rose between two readings, and what this account's recorded calls in between added up to. */
export const QuotaRise = Schema.Struct({
  window: Schema.String,
  label: Schema.String,
  /** The last time the lower reading was read, or the reset when the window reset in between. */
  from: Count,
  /** The first time the higher reading was read. */
  to: Count,
  fromPercent: Schema.Number,
  toPercent: Schema.Number,
  /** Calls recorded on the account in `[from, to)`: none means the quota was spent outside NOTREcode. */
  requests: Count,
  tokens: Count,
})
export type QuotaRise = typeof QuotaRise.Type

export const usageQuotaRises = defineOperation({
  id: 'usage.quotaRises',
  kind: 'query',
  exposure: ['default'],
  description:
    "One account's quota readings over a window, and each rise of a quota window between two readings with the calls NOTREcode recorded on that account meanwhile: a rise with no recorded call was spent outside NOTREcode (the same sign-in used by another program). `readings` is null when no accounts plugin answers. Read-only.",
  input: Schema.Struct({
    account: Schema.String.annotate({ description: 'The account id, as `notre accounts list` prints it.' }),
    from: Count.annotate({ description: 'Start of the window, epoch milliseconds, inclusive.' }),
    to: Count.annotate({ description: 'End of the window, epoch milliseconds, exclusive.' }),
  }),
  output: Schema.Struct({ readings: Schema.NullOr(Schema.Array(QuotaReading)), rises: Schema.Array(QuotaRise) }),
  error: UsageStoreError,
})

/** A usage import could not run: the source database is missing, unreadable or not a usage database. */
export class UsageImportFailure extends Schema.TaggedError<UsageImportFailure>()('UsageImportFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One import against another agent CLI’s usage database: what it read, what it stored, and the totals of what it read. */
export const usageImport = defineOperation({
  id: 'usage.import',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Import model-call history from another agent CLI’s usage database. `dsh` reads the DSH usage database (default <DSH_HOME>/plugins/usage/usage.db, read only) and stores each request with its route, project, purpose, tokens and list-price cost; a rerun only adds requests never imported, and `dryRun` reports what it would add without writing. Runs only when the person asked.',
  input: Schema.Struct({
    source: Schema.Literals(['dsh']),
    path: Schema.optionalKey(Schema.String.annotate({ description: 'The usage database to read; default <DSH_HOME>/plugins/usage/usage.db.' })),
    dryRun: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Report what would be imported without writing anything.' })),
  }),
  output: Schema.Struct({
    source: Schema.String,
    path: Schema.String,
    dryRun: Schema.Boolean,
    /** Requests the source database holds with tokens recorded. */
    total: Count,
    /** Requests stored now (or that would be stored, on a dry run). */
    imported: Count,
    /** Requests already stored by an earlier import. */
    skipped: Count,
    /** Requests the source database holds without any usage, left out. */
    excluded: Count,
    /** The earliest and latest call of the source database, epoch milliseconds; `null` when it holds none. */
    from: Schema.NullOr(Count),
    to: Schema.NullOr(Count),
    inputTokens: Count,
    cachedTokens: Count,
    cacheWriteTokens: Count,
    outputTokens: Count,
    reasoningTokens: Count,
    costMicros: Count,
  }),
  error: Schema.Union([UsageImportFailure, UsageStoreError]),
})

/** An archive or restore could not run: no window is set, the store is not SQLite, or a segment did not verify. */
export class UsageArchiveFailure extends Schema.TaggedError<UsageArchiveFailure>()('UsageArchiveFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const ArchiveWindow = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))

/** `usage.archive`: old calls copied to verified zstd segments and deleted, their sums per hour kept; a dry run unless `apply`. */
export const usageArchive = defineOperation({
  id: 'usage.archive',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Archive model calls older than `olderThanDays` (whole UTC days; default `plugins.builtin.usage.config.archive.olderThanDays`, else 30): copies them to verified zstd segments in archive/usage/<month>/ beside the database. A dry run unless `apply` is true, which then deletes the archived calls once their segment verifies; reports keep their totals from the sums of each hour, by thread and participant too, while the request log, latency percentiles and reports by run cover only the calls still stored. `usage.restore` restores an archived month. Runs only when the person asked.',
  input: Schema.Struct({
    olderThanDays: Schema.optionalKey(ArchiveWindow.annotate({ description: 'Calls from UTC days older than this many days are archived.' })),
    apply: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: 'Write the segments, then delete the archived calls; without it, only report what would be archived.',
      }),
    ),
  }),
  output: Schema.Struct({
    dryRun: Schema.Boolean,
    olderThanDays: Count,
    /** Calls before this instant (epoch milliseconds, a UTC midnight) are old. */
    cutoff: Count,
    days: Schema.Array(Schema.Struct({ day: Schema.String, rows: Count })),
    rows: Count,
    /** Archived calls deleted from the usage table: 0 on a dry run. */
    deleted: Count,
    directory: Schema.String,
  }),
  error: UsageArchiveFailure,
})

/** `usage.restore`: one archived month's calls back into the usage table under their own ids. */
export const usageRestore = defineOperation({
  id: 'usage.restore',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Restore one archived month of model calls from its zstd segments, under their own ids; calls still present are left as they are, and a segment that does not verify stops the restore. Runs only when the person asked.',
  input: Schema.Struct({
    month: Schema.String.check(Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'expected a month such as "2026-10"' })).annotate({
      description: 'The archived UTC month to restore, as "2026-10": a folder under archive/usage/.',
    }),
  }),
  output: Schema.Struct({ month: Schema.String, segments: Count, rows: Count, restored: Count }),
  error: UsageArchiveFailure,
})

/** `usage.putBack`: the old sums of days that the setting `archive.refill` replaced. */
export const usagePutBack = defineOperation({
  id: 'usage.putBack',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Restore the old sums of a day or month, exactly as they were before the setting `archive.refill` of `usage` replaced them. Those days lose their threads and participants again, and are not filled a second time; `usage.restore` still counts them from their calls. A day that counts other calls by now stays as it is, and `left` says why. Runs only when the person asked.',
  input: Schema.Struct({
    days: Schema.String.check(
      Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/, { message: 'expected a day such as "2026-10-05" or a month such as "2026-10"' }),
    ).annotate({ description: 'The UTC day to restore, as "2026-10-05", or a whole month, as "2026-10".' }),
  }),
  output: Schema.Struct({
    /** The days that have their old sums again. */
    days: Schema.Array(Schema.String),
    /** The days that stayed as they are. */
    left: Schema.Array(Schema.Struct({ day: Schema.String, reason: Schema.String })),
  }),
  error: UsageArchiveFailure,
})

/** The amounts of one stored call. */
export const CallAmounts = Schema.Struct({
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  cacheWriteTokens: Count,
  costMicros: Count,
})
export type CallAmounts = typeof CallAmounts.Type

/** A stored call that counts, or may count, spending a second time. */
export const WrongCall = Schema.Struct({
  id: Count,
  at: Count,
  thread: Schema.String,
  /** The run it was made in; null for a call stored before runs were. */
  run: Schema.NullOr(Schema.String),
  /** What stored it wrong: a resumed session's total, a warm process's total at each turn, or the session's total in a keep-warm call. */
  fault: Schema.Literals(['resumed-total', 'running-total', 'keep-warm']),
  certainty: Schema.Literals(['proven', 'likely', 'unclear']),
  proof: Schema.String,
  recorded: CallAmounts,
  /** What the call really spent, all 0 when it spent nothing; null when nothing tells. */
  should: Schema.NullOr(CallAmounts),
})
export type WrongCall = typeof WrongCall.Type

/** `usage.check`: stored calls that count spending a second time. It changes nothing. */
export const usageCheck = defineOperation({
  id: 'usage.check',
  kind: 'query',
  exposure: ['admin'],
  description:
    'List the stored Claude Code calls of a day or month that count spending a second time, each with the fault, how certain that is (`proven`, `likely` or `unclear`), the proof, and what it should say. Changes nothing. It reads in short steps while the server has nothing else to do, so a month can take minutes.',
  input: Schema.Struct({
    days: Schema.String.check(
      Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/, { message: 'expected a day such as "2026-12-24" or a month such as "2026-12"' }),
    ).annotate({ description: 'The UTC day to check, as "2026-12-24", or a whole month, as "2026-12".' }),
  }),
  output: Schema.Struct({
    days: Schema.String,
    /** Claude Code calls looked at. */
    checked: Count,
    wrong: Schema.Array(WrongCall),
    /** Threads whose messages, and so the proof for their calls, were moved to a file: opening one brings them back. */
    unread: Schema.Array(Schema.String),
    /** The longest one step kept the server from everything else. */
    longestHoldMs: Count,
  }),
  error: UsageArchiveFailure,
})

/** `usage.correct`: gives proven wrong calls the amounts they should have, and gives them their old ones back. */
export const usageCorrect = defineOperation({
  id: 'usage.correct',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Correct the stored Claude Code calls of a day or month that provably count spending a second time (the `proven` ones of `usage.check`), with the sums, budgets and backlog receipts made from them. Without `apply` it only lists them. The old amounts are kept: `putBack` restores them. It changes one call at a time while the server has nothing else to do, and stops when one step takes longer than 200 ms; stopped, the next run goes on. A call that cannot be corrected whole stays as it is, and `left` says why. Runs only when the person asked.',
  input: Schema.Struct({
    days: Schema.String.check(
      Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/, { message: 'expected a day such as "2026-12-24" or a month such as "2026-12"' }),
    ).annotate({ description: 'The UTC day to correct, as "2026-12-24", or a whole month, as "2026-12".' }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Change the calls. Without it nothing changes and the list says what would.' })),
    putBack: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Give corrected calls their old amounts back instead; it needs `apply` too.' })),
  }),
  output: Schema.Struct({
    days: Schema.String,
    dryRun: Schema.Boolean,
    putBack: Schema.Boolean,
    /** Every call to change, the oldest first. */
    calls: Schema.Array(
      Schema.Struct({
        id: Count,
        at: Count,
        thread: Schema.String,
        fault: WrongCall.fields.fault,
        proof: Schema.String,
        from: CallAmounts,
        to: CallAmounts,
      }),
    ),
    /** How many of them were changed: 0 on a dry run. */
    changed: Count,
    /** The calls that stayed as they are. */
    left: Schema.Array(Schema.Struct({ id: Count, reason: Schema.String })),
    /** Whether it ended early, because a step held the server too long: the next run goes on. */
    stopped: Schema.Boolean,
    /** The rows other plugins search through for every call that changes; above 10,000 nothing starts. */
    copyRows: Count,
    /** Calls that may be wrong without proof: never changed, `usage.check` lists them. */
    unsure: Count,
    /** Threads whose messages, and so the proof for their calls, were moved to a file. */
    unread: Schema.Array(Schema.String),
    /** What the changed calls (all of them on a dry run) added up to, and what they add up to now. */
    before: CallAmounts,
    after: CallAmounts,
    /** The longest one step kept the server from everything else. */
    longestHoldMs: Count,
  }),
  error: UsageArchiveFailure,
})

/** The usage operations a CLI may call, `usage.record` and `usage.report` included: what `notre ops list` shows for it. */
export const usageOperations = [
  usageRecord,
  usageReport,
  usageDashboard,
  usageCacheFalls,
  usageRequests,
  usageThread,
  usageWatchThread,
  usageThreadTiming,
  usageThreadRoutes,
  usageQuotaRises,
  usageQuotaForecast,
  usageImport,
  usageArchive,
  usageRestore,
  usagePutBack,
  usageCheck,
  usageCorrect,
] as const
