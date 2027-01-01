import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * One line under each agent turn (commands run and failed, files edited and read) and the start time and duration of
 * every tool call, read back from the thread's messages and the turn's run journal. Ported from `@dshfiles/turn-summary`
 * 0.1.0 (the per-turn fold over tool calls) and `@dshfiles/tool-meta` 0.1.0 (start time and duration per call), MIT,
 * astahmer/dshfiles. A cheap model can write the line instead; off until one is configured.
 */

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const ToolTiming = Schema.Struct({
  callId: Schema.String,
  runId: Schema.String,
  /** The tool name the model called (`shell_run`). */
  tool: Schema.String,
  step: Count,
  startedAt: Schema.NullOr(Schema.Number),
  /** Null while the call runs. */
  endedAt: Schema.NullOr(Schema.Number),
  durationMs: Schema.NullOr(Count),
  isError: Schema.NullOr(Schema.Boolean),
})
export type ToolTiming = typeof ToolTiming.Type

export const TurnCounts = Schema.Struct({
  commands: Count,
  failedCommands: Count,
  edited: Schema.Array(Schema.String),
  read: Schema.Array(Schema.String),
  searches: Count,
  otherCalls: Count,
  failedCalls: Count,
})
export type TurnCounts = typeof TurnCounts.Type

export const TurnSummary = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  state: Schema.String,
  startedAt: Schema.Number,
  /** Total wall time of the turn, waiting included. Null while the turn runs. */
  durationMs: Schema.NullOr(Count),
  /** The part of the turn not spent waiting for a person or a timer (approvals, questions, pauses). Null while the turn runs. */
  activeMs: Schema.NullOr(Count),
  /** The part of the turn spent waiting for a person or a timer. Null while the turn runs. */
  waitingMs: Schema.NullOr(Count),
  /** "ran 3 commands (1 failed) · edited 2 files · read 4 files · 41s". */
  line: Schema.String,
  /** `model` when the configured summary model wrote `line`, `counts` for the deterministic one. */
  source: Schema.Literals(['model', 'counts']),
  counts: TurnCounts,
})
export type TurnSummary = typeof TurnSummary.Type

export class TurnsUnavailable extends Schema.TaggedError<TurnsUnavailable>()('TurnsUnavailable', { message: Schema.String, hint: Schema.String }) {}

const ThreadInput = {
  threadId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  runId: Schema.optionalKey(Schema.String.annotate({ description: 'One turn (its run id); default the newest turns.' })),
  runIds: Schema.optionalKey(
    Schema.Array(Schema.String)
      .check(Schema.isMaxLength(50))
      .annotate({ description: 'These turns (their run ids), as one read for a page of them; default the newest turns.' }),
  ),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
}

export const turnsTiming = defineOperation({
  id: 'turns.timing',
  kind: 'query',
  exposure: ['ui'],
  description: "When each tool call of a thread's agent turns started and how long it took (from the run journal), by call id. Read-only.",
  input: Schema.Struct(ThreadInput),
  output: Schema.Struct({ calls: Schema.Array(ToolTiming) }),
  error: TurnsUnavailable,
})

export const turnsSummary = defineOperation({
  id: 'turns.summary',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One line per agent turn of a thread, newest first: commands run (and failed), files edited and read, searches, other tool calls, and how long the turn took. Read-only (a configured summary model's line is cached).",
  input: Schema.Struct(ThreadInput),
  output: Schema.Struct({ turns: Schema.Array(TurnSummary) }),
  error: TurnsUnavailable,
})

export const turnOperations = [turnsTiming, turnsSummary] as const

/** `plugins.builtin.agent-loop.config.turnSummary`. */
export const TurnSummaryOptions = Schema.Struct({
  /**
   * A cheap model (`provider/model`) that writes each finished turn's line from its tool calls and last answer. Unset
   * (default): the deterministic line, which costs nothing.
   */
  model: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.:@-]+$/)).annotate({ [settingKindKey]: 'model' })),
  /** The line under each turn in the web timeline. Default on. */
  footer: Schema.optionalKey(Schema.Boolean),
  /** Start time and duration beside each tool row in the web timeline. Default on. */
  toolTiming: Schema.optionalKey(Schema.Boolean),
  /**
   * What the line says: what the turn did and how long it ran (`counts`, default), or only how long it ran (`time`),
   * after `footerMark` when one is set, with the tokens the model wrote when a usage plugin recorded them. A summary model
   * writes no `time` line.
   */
  footerLine: Schema.optionalKey(Schema.Literals(['counts', 'time'])),
  /** A short mark before a `time` line (`✻`). Default none. */
  footerMark: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4))),
})
export type TurnSummaryOptions = typeof TurnSummaryOptions.Type
