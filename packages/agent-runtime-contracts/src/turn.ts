import { AccountSet } from '@notrecode/runtime-contracts/account-choice'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { Schema } from 'effect'
import { Count } from './count.ts'
import { RouteMove } from '@notrecode/runtime-contracts/route-pick'
import { TurnIsolation } from '@notrecode/runtime-contracts/turn-isolation'

/** What one CLI process produced. Thread messages are the durable output; this is the process activity's journal entry. */
export const ExternalProcessResult = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Int),
  /** Set when the exit was a signal (an interrupt) instead of a code. */
  signal: Schema.NullOr(Schema.String),
  /** Lines that were not JSON in the protocol's shape; a diagnostic, never a failure by itself. */
  unhandledLines: Count,
  events: Count,
  /** Last lines of stderr, bounded: the recovery path names the CLI's own error. */
  stderr: Schema.String,
  /** The account the final attempt ran as, and the accounts that failed before it (quota or sign-in). */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  failedAccounts: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Set when the final attempt was itself refused before any output (quota or sign-in) and no account was left to try:
   * the turn ends on that refusal, and `quota` lets the runtime start a strict follow-up once a reset is due.
   */
  refusal: Schema.optionalKey(Schema.Literals(['quota', 'auth'])),
  /** Set when NOTREcode stopped the CLI because its account's plan was spent and extra usage is not allowed: why, for the run's reason. */
  planStop: Schema.optionalKey(Schema.String),
  /**
   * Set when the CLI answered on a model this installation does not allow its account (`agent.external.modelAllowed`):
   * why, for the run's reason. The turn fails on it instead of taking the switch for the thread's model.
   */
  modelStop: Schema.optionalKey(Schema.String),
  /** `local`, or the worker the CLI ran on when the lease named one (`ExternalAccountLease.host`). */
  ranOn: Schema.optionalKey(Schema.String),
  /** Set when a remote turn hit its limit and the worker killed it: the limit that killed it, in milliseconds. */
  timedOutAfterMs: Schema.optionalKey(Count),
  /**
   * What a remote turn changed here: the files it wrote back into the workspace, and the paths it left untouched because
   * this side changed them while it ran. Absent for a local turn, an older worker, or a turn that changed nothing.
   */
  edits: Schema.optionalKey(
    Schema.Struct({
      changed: Count,
      conflicts: Schema.Array(Schema.String),
      /** The patch was cut at its cap, so the files after it were not applied. */
      truncated: Schema.Boolean,
    }),
  ),
})
export type ExternalProcessResult = typeof ExternalProcessResult.Type

/**
 * The executor a turn was started for: the fleet worker that holds `account`, and that account. A bound turn proves that
 * account's headroom, leases exactly it on exactly that worker, and refuses instead of running another account, another
 * worker or the CLI's ambient login. Never a profile path or a credential.
 */
const ExternalExecutionBinding = Schema.Struct({
  workerId: Schema.NonEmptyString,
  account: Schema.NonEmptyString,
  model: Schema.optionalKey(Schema.NonEmptyString),
})

/** One request a CLI made: the prompt it sent, when, and whose cache it wrote. */
export const PromptCall = Schema.Struct({
  tokens: Count,
  /** How long the cache keeps what the request wrote. */
  lifetimeMs: Count,
  /** Null for a request read back after a restart, whose time is not known. */
  at: Schema.NullOr(Schema.Number),
  account: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
})
export type PromptCall = typeof PromptCall.Type

/** A CLI process's model requests so far: the time they took and the output tokens they wrote. */
export const ModelTimeTotal = Schema.Struct({ ms: Count, outputTokens: Count })
export type ModelTimeTotal = typeof ModelTimeTotal.Type

/** A running spend: what a CLI reported so far, in the units a usage row records. */
export const ExternalSpent = Schema.Struct({
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  /** Absent on markers written before cache writes were reported: they read as 0. */
  cacheWriteTokens: Schema.optionalKey(Count),
  costMicros: Count,
  /** The session's latest request, which the next one's cache misses are compared with; absent when the CLI names none. */
  lastCall: Schema.optionalKey(PromptCall),
  /** The process's model time so far, so the next turn on a warm process takes only its own; absent when it reports none. */
  modelTime: Schema.optionalKey(ModelTimeTotal),
})
export type ExternalSpent = typeof ExternalSpent.Type

/** The turn run's input. The body re-reads the thread between `after` and `through`, so no prompt text is journaled. */
export const ExternalTurnInput = Schema.Struct({
  threadId: Schema.String,
  agent: Schema.String,
  /** The participant the CLI acts for. */
  user: ParticipantSchema,
  /** The thread's project, so the usage this turn records is grouped under it. */
  project: Schema.optionalKey(Schema.String),
  /** Highest thread seq the previous turn answered; only messages after it are the new prompt. */
  after: Count,
  /** Highest thread seq this turn reads. Messages posted while it runs are the next turn's input. */
  through: Count,
  /** The CLI session to resume, or null for a fresh one. */
  sessionId: Schema.NullOr(Schema.String),
  /**
   * Why `sessionId` is null although the thread recorded a session: `asked` (agent.run with `freshSession`),
   * `model-changed` (a CLI that keeps a session's model was asked for another), `never-resumes` (the runtime opens a new
   * session every turn, so it gets no continuation brief), `copied-thread` (the session is the one of the thread this one
   * was copied from, and cannot be copied where the copy starts). Absent: no session was recorded, or it is resumed.
   */
  freshCause: Schema.optionalKey(Schema.Literals(['asked', 'model-changed', 'never-resumes', 'copied-thread'])),
  /**
   * `sessionId` belongs to the thread this one was copied from: the turn continues in a copy of that session, cut after
   * the CLI's message named here, and never writes into the session itself.
   */
  forkAt: Schema.optionalKey(Schema.String),
  /**
   * A wake turn (plans/work/claude-runtime.md S10): no message of its own, it reads what a warm Claude Code session printed
   * after its keeper's line `after` (a background task finished after the turn that started it) up to the session's next
   * result, and posts it on the thread.
   */
  wake: Schema.optionalKey(
    Schema.Struct({
      keeperId: Schema.String,
      after: Count,
      /** The run of the turn that armed the watcher: the wake folds only into another live turn, not that one. */
      armedBy: Schema.optionalKey(Schema.String),
      /**
       * The thread's newest message when the wake was claimed: what is steered into it, and what it posts, comes later, so it
       * reads the thread from here. `after` stays the prompt its turn answered. Absent on a wake an earlier build started.
       */
      from: Schema.optionalKey(Count),
    }),
  ),
  /** The account that session was created under; a different account starts a fresh session (its profile lacks it). */
  sessionAccount: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The compaction window the stored session was given when it opened (`claudeCompactWindowTrial`); it keeps it for life. */
  sessionCompactWindow: Schema.optionalKey(Count),
  /** The compaction window drawn for a session this turn opens; a turn that only resumes `sessionId` never uses it. */
  newCompactWindow: Schema.optionalKey(Count),
  /** The words the Claude Code compaction summary is held to this turn (`agent-runtimes.claudeSummaryWords`, the thread's or the installation's); 0 or absent holds nothing. */
  summaryWords: Schema.optionalKey(Count),
  /** Whether the claude.ai skills are listed by name for a session this turn opens (`agent-runtimes.claudeAiSkillsByName`, the thread's or the installation's). */
  skillNamesOnly: Schema.optionalKey(Schema.Boolean),
  /** Whether the stored session was opened with the skills listed by name (its marker's `skillNamesOnly`); it keeps that for life. */
  sessionSkillNamesOnly: Schema.optionalKey(Schema.Boolean),
  /** The thread's own output cap (`agent-runtimes.claudeOutputCap`); when absent the turn decides per session, see `turn.ts`. */
  outputCap: Schema.optionalKey(Count),
  /** The output cap the stored session was opened with (the marker's `outputCap`); it keeps it for life. */
  sessionOutputCap: Schema.optionalKey(Count),
  /** The caps one is drawn from for a session this turn opens (`claudeOutputCapTrial`); a turn that only resumes never draws. */
  outputCapTrial: Schema.optionalKey(Schema.NonEmptyArray(Count)),
  /** The installation's output cap (`claudeOutputCap`), the last fallback of a session; 0 when off. */
  installationOutputCap: Schema.optionalKey(Count),
  /** Local context budget. It never raises a provider limit. */
  contextCap: Schema.optionalKey(Count),
  /**
   * The model alias the stored session was opened with, when the marker recorded one: a CLI that refuses `--model` on a
   * resume (Vibe) keeps running that alias, so a turn that selects none reports and stores this one instead of claiming
   * the runtime's default.
   */
  sessionModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What the stored session had spent so far (`sessionSpentKind`), so this turn records only its own spend. */
  sessionSpent: Schema.optionalKey(ExternalSpent),
  /**
   * The model `agent.run { model }` asked this turn to run, frozen when the turn was claimed: the CLI's own flag carries
   * it, and a steering follow-up stays on the same model instead of resolving the thread again.
   */
  model: Schema.optionalKey(Schema.String),
  /**
   * The thread's own `agent-loop.defaultModel` as it read at the turn boundary, so the turn's model is the thread's and
   * not the next turn's: it stands in when the caller selected none.
   */
  selectedModel: Schema.optionalKey(Schema.String),
  /**
   * The reasoning effort this turn asks the CLI for, frozen when it was claimed. The first one set wins:
   * `agent.run { reasoningEffort }`, then the route's `effort`; the thread's own `agent-loop.reasoningEffort`; the saved
   * agent's `reasoningEffort`; then the project's and the installation's setting only when the turn has no route at all. A
   * route with `effort: null` names none. Absent leaves the CLI's own default.
   */
  reasoningEffort: Schema.optionalKey(ReasoningEffort),
  /**
   * The effort the caller named for this turn (`agent.run { reasoningEffort }`, else the `effort` of a route this call
   * stated that is not the thread's stored route), frozen when the turn was claimed; absent when the caller named none, so
   * a follow-up after a spent plan repeats only the caller's choice and resolves the rest again. A null effort names none.
   */
  callerReasoningEffort: Schema.optionalKey(ReasoningEffort),
  /** The exact subscription chosen for this turn, even if its hosting worker changes. */
  account: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * Whose choice `account` is, when the turn must stay on it: a `person` picked it for the thread, or the `agent` may use
   * no other. Its limit makes the turn wait. Absent, a call or a delegation named it to start on, and a turn its limit
   * stopped may go on with another account.
   */
  accountPickedBy: Schema.optionalKey(Schema.Literals(['person', 'agent'])),
  /**
   * The accounts the turn's agent profile may run as when it names several, or one and then any other: the turn leases
   * from them in that order, and never outside them unless the set goes on with the rest. `account` wins over it.
   */
  accounts: Schema.optionalKey(AccountSet),
  /** The agent profile (role) this turn carries, so the turn that follows it runs as the same one: its brief and its accounts. */
  profile: Schema.optionalKey(Schema.NonEmptyString),
  /** The routes its agent's turn moved past to run here, for the thread's model line. */
  movedFrom: Schema.optionalKey(RouteMove),
  /**
   * Strict quota for this turn, frozen when it was claimed: the account lease may only be one whose own fresh, known
   * reading shows plan headroom, and a turn that cannot get one is refused instead of running the CLI's ambient login.
   */
  strictQuota: Schema.optionalKey(Schema.Boolean),
  /**
   * This turn sends the input of an earlier one again (`agent.run { retry }`, the follow-up of a spent plan). Its session
   * may hold that message already, and a CLI drops a message it holds: the turn then asks the session to go on instead.
   */
  asksAgain: Schema.optionalKey(Schema.Boolean),
  /**
   * The account and worker this turn was bound to, frozen when it was claimed: the turn leases exactly that account on
   * exactly that worker, or refuses before the CLI starts.
   */
  execution: Schema.optionalKey(ExternalExecutionBinding),
  /**
   * The standing brief of the agent profile (role) the turn carries (`agent.run { profile }`), frozen when it was claimed:
   * the CLI appends it to its own system prompt. Absent when the turn names no profile or the profile has none.
   */
  instructions: Schema.optionalKey(Schema.String),
  /** What this turn is kept away from (`agent.run { isolation }`), frozen when it was claimed so a replay keeps it. */
  isolation: Schema.optionalKey(TurnIsolation),
  /**
   * The preset the agent profile of this turn names (`profile.preset`), frozen when it was claimed: the runtime resolves
   * the thread's preset as that profile names it, so a turn of another thread or agent takes its own limits.
   */
  agentPreset: Schema.optionalKey(Schema.String),
})
export type ExternalTurnInput = typeof ExternalTurnInput.Type

export const ExternalTurnOutput = Schema.Struct({
  sessionId: Schema.NullOr(Schema.String),
  /** The account the turn ran as, null without an account plugin. */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  exitCode: Schema.NullOr(Schema.Int),
  toolCalls: Count,
  /** `local`, or the idle worker that ran the CLI when the account's profile lives there. */
  ranOn: Schema.optionalKey(Schema.String),
  /** Strict admission accepted an authenticated CLI that cannot report quota (`unreported`) or whose quota nobody could read (`unknown`). */
  quota: Schema.optionalKey(Schema.Literals(['unreported', 'unknown'])),
  /** Lines the CLI printed that this protocol could not read, whole or in part (a newer CLI's shape); absent when none. */
  unhandledLines: Schema.optionalKey(Count),
})
export type ExternalTurnOutput = typeof ExternalTurnOutput.Type

/** An external turn failed: the run carries this message, so `runs.get` shows the CLI's own error and the way out. */
export class ExternalAgentFailure extends Schema.TaggedError<ExternalAgentFailure>()('ExternalAgentFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}
