import { ProposedChange } from '@notrecode/kernel/errors'
import { Schema } from 'effect'
import { makePanelChannels } from './panel-channel.ts'

/**
 * The page's contract for a thread tab's run control: the facts the panel publishes, read by the card that draws the
 * approval (`runs`) and by the composer (`threads`) that shows the same parked call. Owned here, beside the other page
 * channels, because both plugins read it and neither may depend on the other (`runs → threads` is a documented edge).
 *
 * The shapes are the page's, decoded where a run's model crosses into a draw (`run-control-part.ts` publishes through
 * `Schema.decodeUnknownSync`), so the page carries no plugin type and no plugin module: `runs` keeps the authoritative
 * `PendingApproval`/`PendingWait` in its own contracts, and this module states the card's fields alone.
 */

/** The tool call an approval wait was asked for: what the card shows above the answers, and what an approve carries back. */
const RunApprovalRequest = Schema.Struct({
  tool: Schema.String,
  agent: Schema.NullOr(Schema.String),
  cwd: Schema.NullOr(Schema.String),
  /** The AI account the run spends, when known (`notre accounts list`). */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  digest: Schema.String,
  /** An approval covers this one call: the card offers no "Allow for this thread". */
  once: Schema.optionalKey(Schema.Literal(true)),
  /** What a yes would change: the card shows what holds now beside what would hold after. */
  change: Schema.optionalKey(ProposedChange),
  /** When the request ends by itself, in epoch ms. */
  until: Schema.optionalKey(Schema.Int),
})
type RunApprovalRequest = typeof RunApprovalRequest.Type

/** The approval a run waits on: its key and reason, how a rejection behaves, and the call it was asked for. */
const RunApproval = Schema.Struct({
  key: Schema.String,
  reason: Schema.String,
  /** `return` resumes the body on a rejection; absent fails the run. */
  onReject: Schema.optionalKey(Schema.Literals(['fail', 'return'])),
  request: Schema.optionalKey(RunApprovalRequest),
  /** The body waits inside its own drive, holding the process that asked: an answer is handed to that drive. */
  live: Schema.optionalKey(Schema.Literal(true)),
})
type RunApproval = typeof RunApproval.Type

/** Why a run waits, in a person's words: the line every surface draws, what happened, and the way out. */
const RunWaitReason = Schema.Struct({
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
  attempt: Schema.NullOr(Schema.Int),
  attempts: Schema.NullOr(Schema.Int),
  retryNow: Schema.NullOr(Schema.String),
})
type RunWaitReason = typeof RunWaitReason.Type

/** A durable wait that is not a human decision: a timer, a named event, or a child run. */
const RunWait = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(['timer', 'event', 'child']),
  until: Schema.NullOr(Schema.Number),
  event: Schema.NullOr(Schema.String),
  reason: Schema.optionalKey(RunWaitReason),
})
type RunWait = typeof RunWait.Type

/** A run held back because its project has other settings than the server: why, and the command that runs it with the project's. */
const RunHeld = Schema.Struct({
  /** It waits for a person to run the command; false while the check is made again by itself. */
  needsYou: Schema.Boolean,
  why: Schema.String,
  command: Schema.String,
  /** The project whose settings hold it. */
  project: Schema.NullOr(Schema.String),
  /** Nobody trusts that project yet: the card links to where a person can. */
  untrusted: Schema.Boolean,
})

/** Who answered the run's approval or question: its kind, the name resolved for it, and when the run heard it. */
export const Decided = Schema.NullOr(
  Schema.Struct({
    kind: Schema.Literals(['approve', 'reject', 'answer', 'skip']),
    name: Schema.String,
    /** This page pressed too and lost ("Already approved by"), not everyone's receipt. */
    race: Schema.Boolean,
    question: Schema.optionalKey(Schema.String),
    asker: Schema.optionalKey(Schema.String),
    answer: Schema.optionalKey(Schema.String),
    at: Schema.optionalKey(Schema.Number),
  }),
)
export type Decided = typeof Decided.Type

/** The call the run is parked on, read from the thread view. */
export const RunControlCall = Schema.Struct({
  tool: Schema.String,
  summary: Schema.String,
  target: Schema.optionalKey(Schema.String),
  /** The operation id and the arguments as the timeline holds them, for the card's preview (a redacted call holds the marker). */
  operation: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Json),
})
export type RunControlCall = typeof RunControlCall.Type

/** The open question a run waits on, read with `questions.list` and answered in place with `questions.answer`. */
export const WaitingQuestion = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  /** The agent that asked; empty when the wait names none. */
  asker: Schema.String,
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.String, recommended: Schema.optionalKey(Schema.Boolean) })),
  multiSelect: Schema.Boolean,
  allowCustom: Schema.Boolean,
  /** The ask asked several questions in one form: its count, never a single question's choices. */
  batch: Schema.optionalKey(Schema.Struct({ total: Schema.Int })),
})
export type WaitingQuestion = typeof WaitingQuestion.Type

/** What the run control tells its card and the composer on every draw. */
export const RunControlFacts = Schema.Struct({
  /** The panel's id scope (`id-scope.ts`): empty for the focused thread tab, the panel id for every other. */
  scope: Schema.String,
  state: Schema.String,
  reason: Schema.String,
  pendingApproval: Schema.NullOr(RunApproval),
  /** The explained wait the run rests in: the card's countdown line with Retry now and Stop. */
  pendingWait: Schema.NullOr(RunWait),
  /** The run is held back for its project's settings: the card says why, with the command to copy. */
  held: Schema.NullOr(RunHeld),
  /** The held run's command was copied from the card. */
  copied: Schema.Boolean,
  decided: Decided,
  /** The call the run is parked on, read from the thread view; absent until its event arrives. */
  call: Schema.NullOr(RunControlCall),
  answering: Schema.Boolean,
  error: Schema.String,
  /** The person holds the thread's `approve` right (`thread-rights.ts`): false draws the parked call waiting, no answers. */
  mayDecide: Schema.Boolean,
  /** The run and its thread: what a declared answer's `$runId` and `$threadId` fill with. */
  runId: Schema.String,
  threadId: Schema.String,
  /** The run waits on a question it asked: the card says "Needs your answer". */
  asksQuestion: Schema.Boolean,
  /** That question once read: the card draws its choices; null until `questions.list` answers, or when none matched. */
  question: Schema.NullOr(WaitingQuestion),
  /** The moving notes of the change a yes would make, as they read now (`ProposedChange.notesNow`); null or absent until read. */
  changeNotes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  /** Why its answer waits (a file on its way, or one that failed), in words; `''` or absent when it can go. */
  answerWaits: Schema.optionalKey(Schema.String),
})
export type RunControlFacts = typeof RunControlFacts.Type

const emptyFacts: RunControlFacts = {
  scope: '',
  state: '',
  reason: '',
  pendingApproval: null,
  pendingWait: null,
  held: null,
  copied: false,
  decided: null,
  call: null,
  answering: false,
  error: '',
  mayDecide: true,
  runId: '',
  threadId: '',
  asksQuestion: false,
  question: null,
}

const sameCall = (left: RunControlFacts['call'], right: RunControlFacts['call']): boolean =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.tool === right.tool &&
    left.summary === right.summary &&
    left.target === right.target &&
    left.operation === right.operation &&
    left.input === right.input)

const sameFacts = (left: RunControlFacts, right: RunControlFacts): boolean =>
  left.scope === right.scope &&
  left.state === right.state &&
  left.reason === right.reason &&
  left.pendingApproval === right.pendingApproval &&
  left.pendingWait === right.pendingWait &&
  JSON.stringify(left.held) === JSON.stringify(right.held) &&
  left.copied === right.copied &&
  left.decided === right.decided &&
  sameCall(left.call, right.call) &&
  left.answering === right.answering &&
  left.error === right.error &&
  left.mayDecide === right.mayDecide &&
  left.runId === right.runId &&
  left.threadId === right.threadId &&
  left.asksQuestion === right.asksQuestion &&
  left.answerWaits === right.answerWaits &&
  JSON.stringify(left.changeNotes) === JSON.stringify(right.changeNotes) &&
  JSON.stringify(left.question) === JSON.stringify(right.question)

/** One channel per thread tab, by the layout's panel id. */
export const runControlChannels = makePanelChannels({ empty: emptyFacts, same: sameFacts })
