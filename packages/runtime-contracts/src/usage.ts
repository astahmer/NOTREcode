import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/**
 * The usage contract: what a producer reports after a model call, and the two operations a recorder implements
 * (plans/31-deferred.md D). It lives here, not in the observability plugin, because the recorder is a
 * contribution a profile supplies: a hosted profile records usage with one recorder and no observability plugin.
 * Observability's `store` implementation stays the default, and it re-exports this entry so existing imports keep
 * compiling — one operation id, one Schema, whichever path they arrive by.
 */

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

import { UsagePurpose } from './usage-purpose.ts'

export { UsagePurpose } from './usage-purpose.ts'

/** How a call ended: it answered, it failed (the provider refused or broke), or the caller stopped it. */
export const UsageOutcome = Schema.Literals(['succeeded', 'failed', 'aborted'])
export type UsageOutcome = typeof UsageOutcome.Type

/**
 * The part of a prompt the provider's cache did not serve, by what caused it; the causes add up to `inputTokens` less
 * `cachedTokens`.
 */
export const CacheMisses = Schema.Struct({
  /** Text the prompt gained since the previous call: messages, tool results, files read. It is always written once. */
  newText: Count,
  /** The whole prompt after a compaction shortened it. */
  compaction: Count,
  /** The previous prompt, sent again after its cache lifetime ended. */
  expired: Count,
  /** The previous prompt, sent again within its cache lifetime: its first bytes changed (tools, instructions). */
  rewritten: Count,
  /** The first prompt of a session. */
  firstCall: Count,
  /** The previous prompt, sent again under another account or model, whose cache is its own. */
  switched: Count,
  /** Missed for a cause the recorder could not tell. */
  unclassified: Count,
})
export type CacheMisses = typeof CacheMisses.Type

export const UsageRecordInput = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  /** Defaults to the calling participant. */
  participant: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls made by this participant id.' })),
  /** Defaults to the caller's thread scope, when it has one. */
  thread: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls made in this thread (`notre threads list`).' })),
  /**
   * The configured account that paid, as `models.account` answered it; omitted groups under `null` (a provider billed
   * directly, or a recorder that never knew).
   */
  account: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls this account paid for (`notre accounts list`).' })),
  /**
   * The project the work belongs to; omitted reads the caller's project scope, then the thread's own project. A thread
   * started without one groups under `null`.
   */
  project: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls made from this project path.' })),
  /** The whole prompt, cache reads and cache writes included: a hit rate is `cachedTokens` over this. */
  inputTokens: Count,
  outputTokens: Count,
  /** The part of `inputTokens` the provider served from its prompt cache. */
  cachedTokens: Count,
  /**
   * The part of `inputTokens` the provider wrote into its prompt cache on this call. Optional and 0 when omitted: a
   * provider without a prompt cache (or a recorder that never reported one) writes nothing, and every caller that
   * predates the field meant exactly that.
   */
  cacheWriteTokens: Schema.optionalKey(Count),
  /** What caused the misses, when the recorder saw each call; omitted is not known, never zero. */
  cacheMisses: Schema.optionalKey(CacheMisses),
  /**
   * The share of `outputTokens` the model spent reasoning before it answered, when the provider reports it (DeepSeek's
   * `completion_tokens_details.reasoning_tokens`, Anthropic's thinking tokens). Optional and 0 when omitted: a provider
   * or recorder that predates the field reported nothing, and the output count already includes whatever it reasoned.
   */
  reasoningTokens: Schema.optionalKey(Count),
  /**
   * The model requests this row totals, when one row stands for several: a CLI agent's turn (Claude Code's `num_turns`).
   * Omitted records 1, what every recorder that writes one row per request meant.
   */
  modelCalls: Schema.optionalKey(Count),
  costMicros: Count,
  /** False when tokens or cost were estimated instead of reported by the provider. */
  measured: Schema.Boolean,
  /** Why the call was made; omitted records `other`. */
  purpose: Schema.optionalKey(UsagePurpose),
  /** Omitted records `succeeded`: every recorder before this field recorded only answered calls. */
  outcome: Schema.optionalKey(UsageOutcome),
  /** Milliseconds from the request to its last part; omitted when the recorder did not time it. */
  durationMs: Schema.optionalKey(Count),
  /** Milliseconds from the request to the first streamed part (time to first token); omitted when nothing streamed. */
  ttftMs: Schema.optionalKey(Count),
  /**
   * Milliseconds the model worked for `outputTokens`, from the request to its last word, the time tools ran left out:
   * what a speed divides by. Omitted when the recorder could not tell the two apart, so a wrong speed is never shown.
   */
  outputMs: Schema.optionalKey(Count),
  /** The finish reason (`stop`, `tool-calls`, `length`) or the failure's reason (`rate-limited`). */
  reason: Schema.optionalKey(Schema.String),
  /** Names the spend itself, for a recorder that may read one report twice (two readers of a session): a name already recorded adds nothing. */
  once: Schema.optionalKey(Schema.String.annotate({ description: 'Names this spend: a second record with the same name adds nothing.' })),
})
export type UsageRecordInput = typeof UsageRecordInput.Type

export const UsageEntry = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  participant: Schema.String,
  thread: Schema.optionalKey(Schema.String),
  /** The configured account that paid, or `null` when the provider billed directly. */
  account: Schema.NullOr(Schema.String),
  /** The project the call belongs to, or `null` for a thread started without one. */
  project: Schema.NullOr(Schema.String),
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  cacheWriteTokens: Count,
  /** What caused the row's cache misses; absent when its recorder did not say. */
  cacheMisses: Schema.optionalKey(CacheMisses),
  /** The part of `outputTokens` spent reasoning: the part an effort setting moves first. */
  reasoningTokens: Count,
  /** The model requests the row totals; absent reads 1. */
  modelCalls: Schema.optionalKey(Count),
  costMicros: Count,
  measured: Schema.Boolean,
  /** `null` for calls recorded before the purpose was: they read as `other`. */
  purpose: Schema.NullOr(UsagePurpose),
  outcome: UsageOutcome,
  durationMs: Schema.NullOr(Count),
  ttftMs: Schema.NullOr(Count),
  /** The time the model worked for `outputTokens`, tools left out; absent when its recorder could not tell. */
  outputMs: Schema.optionalKey(Count),
  reason: Schema.NullOr(Schema.String),
  /** Epoch milliseconds, from the Effect `Clock`. */
  at: Count,
  /**
   * The correlation the call was made under. An agent turn invokes under its run id, so a turn's calls share it and a
   * plan reads a round's tokens by its turn run; a call outside a run carries its caller's correlation.
   */
  run: Schema.optionalKey(Schema.String),
  /** The spend was recorded before under the same `once`: nothing was added now, and whoever totals `usage.record` leaves it out. */
  repeated: Schema.optionalKey(Schema.Literal(true)),
})
export type UsageEntry = typeof UsageEntry.Type

export const UsageGroupBy = Schema.Literals(['participant', 'thread', 'model', 'provider', 'account', 'project', 'hour', 'run'])
export type UsageGroupBy = typeof UsageGroupBy.Type

export const UsageQuery = Schema.Struct({
  groupBy: UsageGroupBy.annotate({
    description:
      "What one row totals: participant, thread, model, provider, account, project, hour (the key is the hour's start in epoch milliseconds, UTC), or run (the turn run a call was made in).",
  }),
  /** Inclusive lower bound, epoch milliseconds. */
  from: Schema.optionalKey(Count),
  /** Exclusive upper bound, epoch milliseconds. */
  to: Schema.optionalKey(Count),
  participant: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
  /** Only calls made in the turn run `run` (the correlation id an agent turn records). */
  run: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls to this model, as a report grouped by model names it or as provider/model.' })),
  provider: Schema.optionalKey(Schema.String.annotate({ description: 'Only calls served by this provider.' })),
  account: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
})
export type UsageQuery = typeof UsageQuery.Type

export const UsageGroup = Schema.Struct({
  /** The participant, thread, model, provider, account or project, or the hour's start in epoch milliseconds; `null` groups entries recorded without one. */
  key: Schema.NullOr(Schema.String),
  /** Rows recorded: one per model request, or one per turn for a CLI agent (`modelCalls` counts its requests). */
  calls: Count,
  /** Model requests: a CLI agent's row counts each request its turn made. */
  modelCalls: Count,
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  /** The part of `inputTokens` written into the cache: what a later call in the same cache lifetime can read. */
  cacheWriteTokens: Count,
  /** The part of `outputTokens` spent reasoning, when any call reported it. */
  reasoningTokens: Count,
  costMicros: Count,
  /** Calls whose numbers were estimated; their share of the totals is approximate. */
  estimatedCalls: Count,
})
export type UsageGroup = typeof UsageGroup.Type

export const UsageReport = Schema.Struct({
  groups: Schema.Array(UsageGroup),
  /**
   * Calls the query matches before this instant are left out: they were archived without the thread, participant or run it
   * asks for. Absent when every matching call is counted.
   */
  uncountedBefore: Schema.optionalKey(Count),
})
export type UsageReport = typeof UsageReport.Type

export class UsageStoreError extends Schema.TaggedError<UsageStoreError>()('UsageStoreError', {
  reason: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the SQLite database under NOTRECODE_HOME is writable and not locked by another process, then retry.'),
    ),
  ),
}) {}

export const usageRecord = defineOperation({
  id: 'usage.record',
  kind: 'mutation',
  description: 'Record the tokens and cost one model call consumed. Runs only when a model call finished or the person asked to record usage.',
  input: UsageRecordInput,
  output: UsageEntry,
  error: UsageStoreError,
})

export const usageReport = defineOperation({
  id: 'usage.report',
  kind: 'query',
  exposure: ['default'],
  description:
    'Tokens and cost consumed, grouped by participant, thread, run, model, provider, account, project or hour, over an optional time range and with optional filters.',
  input: UsageQuery,
  output: UsageReport,
  error: UsageStoreError,
})

const CopiedAmounts = Schema.Struct({ inputTokens: Count, outputTokens: Count, costMicros: Count })

/** A stored call whose amounts change, with what a plugin that keeps a copy of them needs to find it. */
export const UsageCorrection = Schema.Struct({
  /** The stored call's id. */
  id: Count,
  at: Count,
  run: Schema.NullOr(Schema.String),
  thread: Schema.String,
  participant: Schema.String,
  model: Schema.String,
  from: CopiedAmounts,
  to: CopiedAmounts,
})
export type UsageCorrection = typeof UsageCorrection.Type

/**
 * `usage.copyRows`: how many rows the plugins search through, without an index, to correct their copies of one call. Each adds
 * its own in a `finalize`; `usage.correct` refuses to start when they are too many to search for every call.
 */
export const usageCopyRows = defineOperation({
  id: 'usage.copyRows',
  kind: 'query',
  description: 'Count the rows other plugins search through to correct what they keep of one stored model call. Asked by `usage.correct` before it starts.',
  input: Schema.Struct({}),
  output: Schema.Struct({ rows: Count }),
  error: UsageStoreError,
})

/**
 * `usage.correctCopies`: the call and its copies change together or not at all. A plugin that keeps figures made from
 * `usage.record` corrects them in a `finalize` of this; `usage.correct` runs it inside its transaction, so a failure leaves
 * the call as it was too.
 */
export const usageCorrectCopies = defineOperation({
  id: 'usage.correctCopies',
  kind: 'mutation',
  description: 'Correct what other plugins keep of one stored model call whose amounts change. Runs only when `usage.correct` asks for it.',
  input: UsageCorrection,
  output: UsageCorrection,
  error: UsageStoreError,
})
