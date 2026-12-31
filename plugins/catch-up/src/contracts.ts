import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How the newest turn after the reader's place ended: `needs-you` waits on a person (an approval, a question). */
export const CatchUpStatus = Schema.Literals(['done', 'failed', 'needs-you', 'running', 'unknown'])
export type CatchUpStatus = typeof CatchUpStatus.Type

/** What happened in a thread after one reader's place, counted from its messages: no model writes any of it. */
export const Recap = Schema.Struct({
  threadId: Schema.String,
  /** The seq the recap starts after: the reader's place. */
  after: Count,
  /** Messages after the place that someone else posted. */
  messages: Count,
  /** Agent turns that posted after the place. */
  turns: Count,
  toolCalls: Count,
  /** Files those turns edited (`turns.summary`); empty when the agent loop is off. */
  changedFiles: Schema.Array(Schema.String),
  status: CatchUpStatus,
  /** The newest turn after the place (its `agent.turn` run id); null when no turn posted. */
  runId: Schema.NullOr(Schema.String),
  /** Subagents that newest turn started and that still run (`delegation.turnChildren`); 0 without the delegation plugin. */
  subagentsRunning: Count,
  /** The first line of the newest agent answer after the place (a turn's stamped message); empty when there is none. */
  lastAnswer: Schema.String,
  /** When the first new message was posted; null when nothing is new. */
  since: Schema.NullOr(Schema.Number),
  /** False past 10 000 new messages: the counts are a floor, the status and last answer still the newest. */
  complete: Schema.Boolean,
})
export type Recap = typeof Recap.Type

export class CatchUpUnavailable extends Schema.TaggedError<CatchUpUnavailable>()('CatchUpUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const catchUpRecap = defineOperation({
  id: 'catchUp.recap',
  kind: 'query',
  exposure: ['ui'],
  description:
    "What happened in a thread since the caller last read it: turns, tool calls, changed files, how the newest turn ended (done, failed, needs you), how many of its subagents still run and the first line of the last answer. Counted from the thread's messages, no model. `after` overrides the caller's place (`threads.seen`). Read-only.",
  input: Schema.Struct({
    threadId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    after: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: 'Start after this message seq; default the caller’s place (`threads.seen`).',
      }),
    ),
  }),
  output: Recap,
  error: CatchUpUnavailable,
})

/** How `notre catch-up recap`, the TUI's `/recap` and the palette print a recap: the counts, then the last answer's first line. */
export const recapRender = {
  _tag: 'Text',
  lines: [
    'since seq {after}: {turns} turns · {toolCalls} tool calls · {changedFiles|count} files · {status}[[ · {subagentsRunning|unless:0} subagents still running]]',
    '[[{lastAnswer}]]',
  ],
} as const

const Lines = Schema.Struct({ source: Schema.String, text: Schema.String })

export const InstallationCheck = Schema.Struct({
  /** `first` has nothing to compare with; `unchanged` only when every source answered, could be compared and none differs. */
  state: Schema.Literals(['first', 'changed', 'unchanged', 'incomplete']),
  /** When the caller last checked, in ms, or null when no previous check is available. */
  since: Schema.NullOr(Schema.Number),
  /** What differs from the last check, with what it said then. */
  changes: Schema.Array(Schema.Struct({ ...Lines.fields, before: Schema.NullOr(Schema.String) })),
  /** What could not be read now, and why: unknown, never unchanged. A source still being read says how old the answer shown is. */
  unknown: Schema.Array(Schema.Struct({ source: Schema.String, reason: Schema.String })),
  /** Everything as it stands on the first check and with `full`; else only the sources that answer this caller for the first time. */
  now: Schema.Array(Lines),
})
export type InstallationCheck = typeof InstallationCheck.Type

export const catchUpInstallation = defineOperation({
  id: 'catchUp.installation',
  kind: 'query',
  description:
    'The regular check in one call: what changed since the caller last asked, in the landing queue and its last landings, main (red or green), each machine’s load and free disk, account quota, the calling thread’s live subagents, and the owner’s asks nobody started or that wait for a decision. One line when nothing changed; what could not be read is listed as unknown. The first call, and `full: true`, list everything. Starts no check and no AI call. Read-only.',
  input: Schema.Struct({
    full: Schema.optionalKey(Schema.Boolean).annotate({ description: 'List everything as it stands, not only what changed.' }),
    threadId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).annotate({
      description: 'The thread whose subagents to include; default the calling thread. Without one, no subagent is listed.',
    }),
  }),
  output: InstallationCheck,
})

export const operations = [catchUpRecap, catchUpInstallation] as const
