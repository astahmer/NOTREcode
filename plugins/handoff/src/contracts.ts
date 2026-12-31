import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const BriefBytes = Schema.Int.check(Schema.isBetween({ minimum: 1_024, maximum: 64_000 }))

/**
 * `continue`: the same thread, its whole history, another agent (native or an external runtime) from now on.
 * `summarize`: a new thread, linked to the source, whose first message is a compact brief of the source.
 */
export const HandoffMode = Schema.Literals(['continue', 'summarize'])
export type HandoffMode = typeof HandoffMode.Type

/** An account id, as `notre accounts list` prints it. */
const AccountId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/)).annotate({
  description: 'The account id, as `notre accounts list` prints it.',
})

/**
 * Who takes over: an agent id (`agents.list`: a native agent, `claude-code`, `codex`, …), a model id, an account id
 * (the thread's current agent goes on as that account), or a combination.
 */
export const HandoffTarget = Schema.Struct({
  agent: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.optionalKey(Schema.NonEmptyString),
  account: Schema.optionalKey(AccountId),
}).check(
  Schema.makeFilter(
    target => target.agent !== undefined || target.model !== undefined || target.account !== undefined || 'name an agent, a model or an account',
  ),
)
export type HandoffTarget = typeof HandoffTarget.Type

/** An agent and model as a handoff records them; null where it was not named or not known. */
export const AgentRef = Schema.Struct({ agent: Schema.NullOr(Schema.String), model: Schema.NullOr(Schema.String) })
export type AgentRef = typeof AgentRef.Type

export const Handoff = Schema.Struct({
  id: Schema.String,
  mode: HandoffMode,
  sourceThreadId: Schema.String,
  /** The thread the target agent works in: the source itself for `continue`, the new linked thread for `summarize`. */
  threadId: Schema.String,
  /** The thread's owner before the handoff (its last handoff target, else its last agent author); null when none. */
  from: Schema.NullOr(AgentRef),
  to: AgentRef,
  /** The source's last seq when the handoff was made. */
  throughSeq: Seq,
  /** The participant who asked for the handoff. */
  by: Schema.String,
  at: Schema.Int,
})
export type Handoff = typeof Handoff.Type

export class HandoffRefused extends Schema.TaggedError<HandoffRefused>()('HandoffRefused', { message: Schema.String, hint: Schema.String }) {}

export class HandoffFailure extends Schema.TaggedError<HandoffFailure>()('HandoffFailure', { message: Schema.String, hint: Schema.String }) {}

const HandoffError = Schema.Union([HandoffRefused, HandoffFailure])

export const threadsHandoff = defineOperation({
  id: 'threads.handoff',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Hand a thread to another agent, agent CLI (claude-code, codex, …) or model. `continue`: the same thread and its history, the target answers from now on (later agent.run calls without an agent go to it); an agent hands over its own thread or one below it, and sends any other a message. `summarize`: a new linked thread whose first message is a compact brief of this one (deterministic digest; `modelSummary: true` adds a model-written summary). `run` (default true) starts the target agent at once. Reversible: hand off again; a summarize thread can be archived. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.String,
    to: HandoffTarget,
    mode: HandoffMode,
    /** Shown to the target as the reason or next instruction. */
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
    run: Schema.optionalKey(Schema.Boolean),
    modelSummary: Schema.optionalKey(Schema.Boolean),
    maxBriefBytes: Schema.optionalKey(BriefBytes),
  }),
  output: Schema.Struct({
    handoff: Handoff,
    /** Seq of the message the handoff posted: the brief (summarize) or the note (continue). */
    messageSeq: Seq,
    runId: Schema.NullOr(Schema.String),
    started: Schema.Boolean,
    /** What happened and what to do next, for a person reading it. */
    next: Schema.String,
  }),
  error: HandoffError,
})

export const HandoffBrief = Schema.Struct({
  /**
   * Markdown, at most `maxBriefBytes` UTF-8 bytes. The note is kept whole whenever the frame leaves room for it; the
   * request, the model summary, the file and tool lines and the recent conversation share what remains.
   */
  brief: Schema.String,
  bytes: Schema.Int,
  throughSeq: Seq,
  /** Messages quoted in the recent-conversation section. */
  recent: Schema.Int,
  /** Messages left out for the budget; the brief says how to read them. */
  omitted: Schema.Int,
})
export type HandoffBrief = typeof HandoffBrief.Type

export const handoffBrief = defineOperation({
  id: 'handoff.brief',
  kind: 'query',
  description:
    'Preview the brief `threads.handoff` with mode summarize would post: the original request, files touched, tool activity, the most recent messages within the byte budget and how to read the rest. No model call.',
  input: Schema.Struct({
    threadId: Schema.String,
    to: Schema.optionalKey(HandoffTarget),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
    maxBriefBytes: Schema.optionalKey(BriefBytes),
  }),
  output: HandoffBrief,
  error: HandoffError,
})

export const handoffList = defineOperation({
  id: 'handoff.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    "A thread's handoffs (made from it or into it), newest first, and its current owner: the agent and model later agent.run calls without an agent go to.",
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({ owner: Schema.NullOr(AgentRef), handoffs: Schema.Array(Handoff) }),
  error: HandoffError,
})

export const operations = [threadsHandoff, handoffBrief, handoffList] as const
