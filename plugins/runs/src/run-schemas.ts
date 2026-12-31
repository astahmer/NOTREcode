import { ProposedChange } from '@notrecode/kernel/errors'
import { channels } from '@notrecode/kernel/vocabulary'
import { RunState } from '@notrecode/runtime-contracts/run-state'
import { Schema } from 'effect'
import { ApprovalMode } from './approval.ts'

/**
 * The run lifecycle's data, without the XState machine: `contracts.ts` (and every browser bundle that imports it) needs
 * the Schemas, only the runs plugin needs the machine.
 */
export { RunState }

/**
 * A `runs.list` filter value: any state, plus `parked`, the word the CLI help and the approval prompts use for the two
 * states a run waits in (`waitingApproval` and `paused`). Not a state itself: the list expands it.
 */
export const RunStateFilter = Schema.Literals([...RunState.literals, 'parked'])
export type RunStateFilter = typeof RunStateFilter.Type

/** The states `parked` stands for; the list filters on them. */
export const parkedStates: ReadonlyArray<RunState> = ['waitingApproval', 'paused']

/**
 * The tool call an approval wait was asked for (multiplayer M6): what the card shows above the answers, and the digest of
 * tool, arguments and working directory an approve must carry back. The arguments themselves are never stored here, so
 * a reader of the run (`runs.get`, a viewer) learns no more than the card shows.
 */
export const ApprovalRequest = Schema.Struct({
  tool: Schema.String,
  /** The agent that asks; `null` for a body that is not an agent's turn. */
  agent: Schema.NullOr(Schema.String),
  /** The directory the call runs in; `null` when it has none (a plain chat). */
  cwd: Schema.NullOr(Schema.String),
  /** The AI account the run spends (an id `notre accounts list` shows); `null` when the provider bills directly or none is known. */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The call's id in the thread, when the body asked for one: a page that opens the thread late marks that call as waiting. */
  callId: Schema.optionalKey(Schema.String),
  /** The other calls of the step this answer decides too, by their ids in the thread; the digest covers them. */
  alike: Schema.optionalKey(Schema.Array(Schema.String)),
  digest: Schema.String,
  /** An approval covers this one call: the card offers no "Allow for this thread". */
  once: Schema.optionalKey(Schema.Literal(true)),
  /** What a yes would change, as the guard described it: the card draws it and the digest covers it. */
  change: Schema.optionalKey(ProposedChange),
  /** The file the call works on, by its last name (`theme.ts`), as the card's title shows it; absent when the call names no file. */
  subject: Schema.optionalKey(Schema.String),
  /** When the request ends by itself, in epoch ms: a change asked for yesterday is not made by a yes today. */
  until: Schema.optionalKey(Schema.Int),
})
export type ApprovalRequest = typeof ApprovalRequest.Type

/** `onReject: 'return'` marks a wait whose rejection resumes the body instead of failing the run; absent means fail. */
export const PendingApproval = Schema.Struct({
  key: Schema.String,
  reason: Schema.String,
  onReject: Schema.optionalKey(ApprovalMode),
  /** The tool call the wait is for, when its body named one (`awaitApproval`'s `request`). */
  request: Schema.optionalKey(ApprovalRequest),
  /**
   * The body waits for the answer inside its own drive, holding a process that asked (an agent CLI's permission
   * request, `awaitLiveApproval`): an answer is handed to that drive instead of driving the run again, and a wait whose
   * driver is gone fails instead of hanging.
   */
  live: Schema.optionalKey(Schema.Literal(true)),
})
export type PendingApproval = typeof PendingApproval.Type

/**
 * A durable wait that is not a human decision: a timer (`until`, epoch millis), a named event (`event`, delivered by
 * `runs.signal`), optionally bounded by `until` as a timeout, or a child run (`event` is `run.child:<childRunId>`; the
 * engine wakes the parent when the child settles). Nothing in memory has to survive for it to fire.
 */
/**
 * Why a run waits, in a person's words, for every surface to draw the same line (Claude Code's "Rate limited · retrying
 * in 42 s"): `label` leads, `detail` says what happened, `hint` the way out. `attempt` of `attempts` when the wait is a
 * retry. `retryNow` names the event that ends the wait at once (`runs.signal`), so a "Retry now" knows what to send.
 */
export const WaitReason = Schema.Struct({
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  hint: Schema.NullOr(Schema.String),
  attempt: Schema.NullOr(Schema.Int),
  attempts: Schema.NullOr(Schema.Int),
  retryNow: Schema.NullOr(Schema.String),
})
export type WaitReason = typeof WaitReason.Type

/**
 * The one next step a failed run offers beside Retry: `label` is its button, `operation` the operation a press calls
 * with `{ runId }`. Declared by the plugin that fails the run, next to that operation, so every surface draws the same
 * button (golden rule 16).
 */
export const RunFailureAction = Schema.Struct({ label: Schema.String, operation: Schema.String })
export type RunFailureAction = typeof RunFailureAction.Type

/** "42 s", "3 min 05 s", "1 h 12 min": how long until a wait ends, to the second while it is short. */
const countdown = (millis: number): string => {
  const seconds = Math.max(0, Math.ceil(millis / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ${String(seconds % 60).padStart(2, '0')} s`
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`
}

/** The local time a wait ends: the clock today, the day too when it is another one. */
const clock = (input: { readonly at: number; readonly now: number }): string => {
  const end = new Date(input.at)
  const time = end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (end.toDateString() === new Date(input.now).toDateString()) return time
  return `${end.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`
}

/** From an hour on, a person plans around the time itself, so the line names it beside the countdown. */
const namesClock = 60 * 60 * 1000

/**
 * The one line every surface draws for an explained wait (Claude Code's "Rate limited · retrying in 42 s"): the web
 * card ticks it, the TUI status line and the CLI print it, the runs panels lead their row with it. A wait with no
 * deadline is parked: only a person (Retry now) or a signal ends it.
 */
const waitLine = (input: { readonly reason: WaitReason; readonly until: number | null; readonly now: number }): string =>
  input.until === null
    ? `${input.reason.label} · paused${input.reason.attempt === null ? '' : ` after ${input.reason.attempt} ${input.reason.attempt === 1 ? 'attempt' : 'attempts'}`}`
    : `${input.reason.label} · retrying in ${countdown(input.until - input.now)}${input.until - input.now < namesClock ? '' : `, at ${clock({ at: input.until, now: input.now })}`}${input.reason.attempt === null || input.reason.attempts === null ? '' : ` · attempt ${input.reason.attempt} of ${input.reason.attempts}`}`

export class RunWaits {
  static readonly duration = countdown
  static readonly line = waitLine
  static readonly clock = clock
}

export const PendingWait = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(['timer', 'event', 'child']),
  until: Schema.NullOr(Schema.Number),
  event: Schema.NullOr(Schema.String),
  /** Optional: a wait nobody explained (and every wait journaled before reasons existed) has none. */
  reason: Schema.optionalKey(WaitReason),
})
export type PendingWait = typeof PendingWait.Type

/**
 * Who stopped (cancelled or paused) a run: the participant id, and what it was — a person, an agent, the run's own
 * deadline (`timeout`), its parent's cancel (`parent`), or another service (a budget guard, an automation) named by `id`.
 * `via` is the surface the caller came in through, when the entry point knew it, so a reader on a page is never told it
 * stopped something a terminal did.
 */
export const StoppedBy = Schema.Struct({
  id: Schema.String,
  as: Schema.Literals(['person', 'agent', 'timeout', 'parent', 'service']),
  via: Schema.optionalKey(Schema.Literals(channels)),
  /** The thread the caller acted in, when it had one: a coordinator that stopped its own subagent is not told it stopped. */
  thread: Schema.optionalKey(Schema.String),
})
export type StoppedBy = typeof StoppedBy.Type

/**
 * Where a run's saga compensation stands: `pending` (decided, not started), `running`, `done` (every committed
 * compensable activity was undone, newest first) or `failed` (a compensation failed; `runs.compensate` continues).
 */
export const CompensationState = Schema.Literals(['pending', 'running', 'done', 'failed'])
export type CompensationState = typeof CompensationState.Type

/** The machine's `id` and `version`; `runs.drive` names them, so a machine change is plan drift. */
export const runMachineId = 'durable-run'
export const runMachineVersion = '4'

/** Where a turn that waits for a free slot (`runs.maxRunningTurns`) stands in the installation's line, and why it waits. */
export const SlotPlace = Schema.Struct({
  /** 1 is the next to start. */
  at: Schema.Number,
  of: Schema.Number,
  /** The slots taken now, on every server of this home, a person's own turns included: a turn that waits for an approval keeps its slot. */
  working: Schema.Number,
  /** How many slots there are; absent when the server that answers sets no limit itself. */
  limit: Schema.optionalKey(Schema.Number),
  /** Its thread is marked to go first (`runs.goesFirst`). */
  first: Schema.Boolean,
})
export type SlotPlace = typeof SlotPlace.Type
