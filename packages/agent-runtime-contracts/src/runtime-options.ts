import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { ExternalProtocolId } from './ids.ts'

/** A comparison of compaction windows: each new session on `model` is given one of `windows` (tokens), each as likely. */
export const CompactWindowTrial = Schema.Struct({
  model: Schema.String.annotate({ [settingKindKey]: 'model' }),
  windows: Schema.NonEmptyArray(Schema.Int.check(Schema.isGreaterThanOrEqualTo(100_000))),
})
export type CompactWindowTrial = typeof CompactWindowTrial.Type

/** A Claude Code output cap in characters: 0 is off, else 4000 to 30000. */
export const OutputCap = Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isBetween({ minimum: 4_000, maximum: 30_000 }))])

/** How long a background task of Claude Code may run at most when the runtime names no `claudeBackgroundPinMs`: 4 h, as t3code pins. */
export const claudeBackgroundPinDefaultMs = 4 * 60 * 60 * 1000

/** How often a server looks for background work whose own server has ended, when the runtime names no `claudeWakeCheckMs`. */
export const claudeWakeCheckDefaultMs = 30_000

const mebibyte = 1024 * 1024

/** When a background command's output file is large enough to tell its thread, where the runtime names no limit of its own. */
export class OutputNotice {
  static readonly checkDefaultMs = 5_000

  /** In bytes, from settings in MB. */
  static readonly limitsOf = (options: {
    readonly backgroundOutputLimitMb?: number
    readonly backgroundOutputLowDiskMb?: number
    readonly backgroundOutputLowDiskFileMb?: number
  }) => ({
    size: (options.backgroundOutputLimitMb ?? 1024) * mebibyte,
    free: (options.backgroundOutputLowDiskMb ?? 3072) * mebibyte,
    suspect: (options.backgroundOutputLowDiskFileMb ?? 200) * mebibyte,
  })
}

/** Plugin options shared by both runtimes. `args` come before the protocol's own flags. */
export const ExternalRuntimeOptions = Schema.Struct({
  /** The CLI to run. Defaults to the protocol's own CLI name (`claude`, `codex`, …). */
  binary: Schema.optionalKey(Schema.String),
  /** Extra arguments, before the protocol flags. Do not add `--resume`, `--output-format` or `--input-format`. */
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Usage label for the model when the CLI does not report one; also what `agents.list` shows. */
  model: Schema.optionalKey(Schema.String),
  /** Resume the CLI session stored in the thread. Defaults to true; false always starts a fresh CLI session. */
  resume: Schema.optionalKey(Schema.Boolean),
  /**
   * With an account plugin loaded: accounts tried per turn when the CLI refuses one for quota or sign-in before it
   * produced anything. Defaults to 3.
   */
  accountAttempts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  auth: Schema.optionalKey(Schema.Literals(['cli', 'oidc'])).annotate({
    description: 'Vibe authentication: cli (default) uses the CLI sign-in; oidc bills the subscription OIDC sign-in.',
  }),
  remoteSetup: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'A program and its arguments run once on the worker, in the run folder, before a turn whose account lives there: a snapshot carries no node_modules, so a dependency install belongs here (pnpm install --frozen-lockfile --prefer-offline). Off by default. Its output arrives as the turn stderr, and a non-zero exit fails the turn before the CLI starts.',
  }),
  /**
   * How long a turn on a fleet worker may run before its process group is killed. Default 4 h. A local turn has no
   * limit of its own: this is the remote one, where a lost worker leaves nothing to interrupt.
   */
  remoteTurnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** How long a turn on a fleet worker may stream nothing before the thread says so (a stall line). Default 1 min. */
  remoteStallMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * How long a server waits for a local turn's keeper to listen, and the keeper for a server to attach before it exits
   * (without starting its CLI when nobody ever attached). Default 2 min.
   */
  keeperAttachTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** The longest a running turn takes to notice that its keeper process died, and then settle. Default 5 s. */
  keeperLostMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** The native keeper (`plugins/agent-runtimes/native`) to start for local turns; when it does not start, the built-in one does. */
  keeperProgram: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The niceness this runtime's CLI runs at, and every command it starts with it (`packages/host/src/launch-priority.ts`):
   * on a laptop the owner works on, a test run or a web build an agent started then yields to their editor. Off leaves
   * the CLI at the server's own priority. The built-in `agent-runtimes` entry sets it from `processPriority`.
   */
  launchPriority: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 19 })))),
  /**
   * Claude Code only: answer a thread's turns on one warm `claude -p --input-format stream-json` under its keeper instead
   * of a CLI per turn. Absent leaves a CLI per turn for a runtime built directly; the built-in agent-runtimes entry
   * defaults it to true. False runs a CLI per turn.
   */
  claudeSessions: Schema.optionalKey(Schema.Boolean),
  /**
   * Claude Code only: let the CLI's own Agent/Task subagents run inside a turn. Off by default because those subagents
   * use a 5-minute prompt cache; delegation goes through notrecode's agent.delegate instead.
   */
  claudeBuiltinSubagents: Schema.optionalKey(Schema.Boolean),
  /**
   * Claude Code only: disable the CLI's tools that cannot work in a headless turn (ScheduleWakeup, CronCreate, CronDelete,
   * CronList, ReportFindings), about 1,900 prompt tokens saved per request. Default true.
   */
  claudePruneTools: Schema.optionalKey(Schema.Boolean),
  /**
   * Claude Code only: let the CLI send nonessential network traffic (auto-update checks, telemetry, error reporting).
   * Off by default (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1, DISABLE_AUTOUPDATER=1).
   */
  claudeNonessentialTraffic: Schema.optionalKey(Schema.Boolean),
  /**
   * Claude Code only: a pattern that matches no file reaches the command as written, as in bash, instead of zsh refusing
   * the command (`ClaudeShellEnvironment`). Local turns only. Default true.
   */
  claudePassUnmatchedGlobs: Schema.optionalKey(Schema.Boolean),
  /**
   * Claude Code only: the claude.ai skills (`anthropic-skills:*`) are listed to it by name, without their descriptions, so every
   * prompt is shorter; naming a skill still loads it. On by default; a thread may set its own (`agent-runtimes.claudeAiSkillsByName`). Default true.
   */
  claudeAiSkillsByName: Schema.optionalKey(Schema.Boolean),
  /**
   * Claude Code only: the window the CLI auto-compacts against (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, at least 100k), or
   * `auto` for the CLI's own (400k on Opus). Default 200k.
   */
  claudeCompactWindow: Schema.optionalKey(Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(100_000)), Schema.Literal('auto')])),
  /**
   * Claude Code only: compare compaction windows. Each new session on `model` is given one of `windows` at random, keeps it
   * for its whole life and records it in its session marker; every other session follows `claudeCompactWindow`. Removing
   * it gives no more sessions a window; the ones that have one keep it. Off by default.
   */
  claudeCompactWindowTrial: Schema.optionalKey(CompactWindowTrial),
  claudeOutputCap: Schema.optionalKey(OutputCap),
  claudeOutputCapTrial: Schema.optionalKey(Schema.NonEmptyArray(OutputCap)),
  /** The trial stops after this many cut results (`claudeOutputCapTrial`); default 50. */
  claudeOutputCapTrialMinCuts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** The trial stops once more than this share of its cut results were read again, in percent; default 35. */
  claudeOutputCapTrialReadShare: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  /** How long a warm session stays with nobody using it before it stops. Default 10 min. */
  /** How long after a Claude Code turn its idle session's prompt cache is kept warm; 0 turns it off. Default 1 h (one ping). */
  claudeCacheWarmMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The smallest prompt, in tokens, worth a keep-warm ping. Default 50k. */
  claudeCacheWarmMinTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  claudeIdleMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * Claude Code only: how long a foreground command holds the turn before the CLI moves it to the background, in
   * milliseconds (at least 2000); 0 leaves it to the command's own timeout. Default 30 s.
   */
  claudeDetachAfterMs: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(2_000))])),
  /** Codex only: the bytes of the project AGENTS.md a turn reads (`codexDefaultProjectDocBytes` when unset). */
  codexProjectDocBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_024))),
  /**
   * Claude Code only: the word count its compaction summary is held to, through a `PreCompact` hook that adds the limit to
   * the summary's instructions; 0 (or unset) leaves the summary to the CLI. 300 to 10000.
   */
  claudeSummaryWords: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isBetween({ minimum: 300, maximum: 10_000 }))])),
  /**
   * Pi only: how long a command may run when the agent named no timeout, in milliseconds; it is then stopped. 0 leaves it
   * without an end, as Pi does. Local turns only. Default 30 min.
   */
  piCommandLimitMs: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000))])),
  /**
   * Antigravity only: how long a turn whose agent answered waits for a command it left running, in milliseconds; the
   * command is then stopped, so the answer comes out. 0 waits for as long as it runs. Local turns only. Default 30 min.
   */
  antigravityWaitMs: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000))])),
  /** How long a background task keeps an idle warm session alive at most. Default 4 h. */
  claudeBackgroundPinMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** How often a server looks for background work left to another server that has ended since. Default 30 s. */
  claudeWakeCheckMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** How long a warm session that waits for an answer is kept with no server connected. Default 15 min. */
  claudeUnansweredMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** How long the run of a background task's report waits for a Claude Code that starts no turn for it. Default 10 min. */
  claudeWakeIdleMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Tells a thread, and those that delegated to it, once when a background command's output file grows too large. Default true. */
  backgroundOutputNotice: Schema.optionalKey(Schema.Boolean),
  /** From which size, in MB. Default 1024. */
  backgroundOutputLimitMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** With less than this free, in MB, a file past `backgroundOutputLowDiskFileMb` is told too. 0 is off. Default 3072. */
  backgroundOutputLowDiskMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Default 200. */
  backgroundOutputLowDiskFileMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** How often the sizes are read while a background command runs. Default 5 s. */
  backgroundOutputCheckMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Idle warm sessions kept at most; a running turn is never refused by it. Default one per 2 GB of this machine's memory, at most 16. */
  maxWarmIdleSessions: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * Whether the CLI loads the person's own global instructions (`~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`).
   * Defaults to true; false runs a local turn with only the thread's instructions, where the CLI has a switch for it.
   */
  globalInstructions: Schema.optionalKey(Schema.Boolean),
  /**
   * With an account plugin loaded: park a turn that has no usable account as a durable wait for sign-in instead of
   * failing, and resume the same turn once an account is signed in. Off by default.
   */
  waitForSignIn: Schema.optionalKey(Schema.Boolean),
  /**
   * With an account plugin loaded: after a turn fails because every account refused it for quota before any output, start
   * one follow-up turn in strict quota mode that parks until the earliest reset, then runs the same input. Off by default.
   */
  quotaResume: Schema.optionalKey(Schema.Boolean),
  /**
   * What happens to a turn that failed as `delivery uncertain` (a serve handover or drain stopped its CLI, its keeper died):
   * `manual` leaves it failed until Retry resumes it; `auto` resumes it once in its session on its own. Default manual.
   */
  handoverRetry: Schema.optionalKey(Schema.Literals(['manual', 'auto'])),
  /**
   * How long input no turn could be started for (its thread's model, account or a guard refused it) waits before the next
   * try, so a fixed cause is picked up without a restart. Each refusal for the same reason doubles the wait, up to 15 times
   * this. Default 2 min.
   */
  unreadRetryMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** How old other agents' unread mail may be to start a turn by itself when the server starts. Default 6 h. */
  unreadMailMaxAgeMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** The runtimes other agents' unread mail alone never starts a turn on. Default `vibe`. */
  unreadMailSkips: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ExternalRuntimeOptions = typeof ExternalRuntimeOptions.Type

/** The full definition the generic runtime takes; the two built-ins fill in the protocol-specific parts. */
export const ExternalAgentDefinition = Schema.Struct({
  ...ExternalRuntimeOptions.fields,
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  description: Schema.String,
  protocol: ExternalProtocolId,
  /**
   * The CLI can run only on a leased account: without an account plugin that answers `accounts.list`, a turn refuses
   * rather than fall back to the CLI's own login or ambient key. Off by default: most CLIs run on their own login.
   */
  requiresAccountPlugin: Schema.optionalKey(Schema.Boolean),
})
export type ExternalAgentDefinition = typeof ExternalAgentDefinition.Type
