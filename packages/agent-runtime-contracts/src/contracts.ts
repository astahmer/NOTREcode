import { defineOperation, ParticipantSchema } from '@maocode/kernel'
import { Option, Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The prefix of the run kinds external CLI turns run as. */
const externalTurnKind = 'agent.external'

/**
 * The run kind of one agent's CLI turns (`agent.external.claude-code`). One kind per agent, so several external runtimes
 * load side by side (each registers its own `runs.body` impl) and each recognizes only the runs it can interrupt.
 */
export const externalTurnKindOf = (agentId: string) => `${externalTurnKind}.${agentId}`

/** The agent ids the built-in runtimes serve. `agent.run`'s match key is the agent id, so each one is its own impl. */
export const claudeCodeAgentId = 'claude-code'
export const codexAgentId = 'codex'
export const opencodeAgentId = 'opencode'
export const copilotAgentId = 'copilot'
export const vibeAgentId = 'vibe'
export const piAgentId = 'pi'

/** The `Extension` part kind that stores a CLI's own session id in the thread, so the next turn can `--resume` it. */
export const sessionMarkerKind = 'agent.external.session'

export const claudeCodeProtocolId = 'claude-code'
export const codexProtocolId = 'codex'
export const opencodeProtocolId = 'opencode'
export const copilotProtocolId = 'copilot'
export const vibeProtocolId = 'vibe'
export const piProtocolId = 'pi'
/**
 * The id a protocol is registered under: the six built-ins above, or a third party's own (`amp`, `my-cli`). A protocol
 * id is a plugin setting (`protocol`), so it stays a plain string the registry resolves; `UnknownProtocol` names the ids
 * a boot actually loaded when it does not.
 */
const ExternalProtocolId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))
type ExternalProtocolId = typeof ExternalProtocolId.Type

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
    description: 'Vibe authentication: cli (default) uses the CLI login; oidc bills the subscription OIDC login.',
  }),
  remoteSetup: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'A program and its arguments run once on the worker, in the run directory, before a turn whose account lives there: a snapshot carries no node_modules, so a dependency install belongs here (pnpm install --frozen-lockfile --prefer-offline). Off by default. Its output arrives as the turn stderr, and a non-zero exit fails the turn before the CLI starts.',
  }),
  /**
   * How long a turn on a fleet worker may run before its process group is killed. Default 4 h. A local turn has no
   * limit of its own: this is the remote one, where a lost worker leaves nothing to interrupt.
   */
  remoteTurnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * Whether the CLI loads the person's own global instructions (`~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`).
   * Defaults to true; false runs a local turn with only the thread's instructions, where the CLI has a switch for it.
   */
  globalInstructions: Schema.optionalKey(Schema.Boolean),
})
export type ExternalRuntimeOptions = typeof ExternalRuntimeOptions.Type

/** The full definition the generic runtime takes; the two built-ins fill in the protocol-specific parts. */
export const ExternalAgentDefinition = Schema.Struct({
  ...ExternalRuntimeOptions.fields,
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  description: Schema.String,
  protocol: ExternalProtocolId,
})
export type ExternalAgentDefinition = typeof ExternalAgentDefinition.Type

/**
 * One rate-limit window a CLI reported during a turn, in the provider's own terms: `id` is its window name (`five_hour`,
 * `seven_day`, …), `usedPercent` 0–100 when it said, `resetsAt` epoch milliseconds, `status` whether it still admits work.
 */
export const ExternalRateLimitWindow = Schema.Struct({
  id: Schema.String,
  usedPercent: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  resetsAt: Schema.NullOr(Count),
  status: Schema.Literals(['allowed', 'warning', 'rejected']),
})
export type ExternalRateLimitWindow = typeof ExternalRateLimitWindow.Type

const UsageFields = {
  provider: Schema.String,
  model: Schema.NullOr(Schema.String),
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  costMicros: Count,
}

/**
 * One thing a CLI's JSON event stream said, normalized across CLIs. A line can carry several: an assistant line has
 * text and tool calls, a tool-result line has results, a result line has usage.
 */
export const ExternalEvent = Schema.Union([
  Schema.TaggedStruct('Session', { sessionId: Schema.String }),
  Schema.TaggedStruct('Model', { model: Schema.String }),
  Schema.TaggedStruct('Text', { text: Schema.String }),
  Schema.TaggedStruct('Reasoning', { text: Schema.String }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
  Schema.TaggedStruct('Usage', {
    ...UsageFields,
    /**
     * A running total rather than one segment's spend: the turn records only what it grew by. `process`: the CLI
     * process's total, from zero each process (Claude Code's `modelUsage` and `total_cost_usd`); `session`: the CLI
     * session's total across the turns that resumed it (`codex exec`'s `turn.completed`), whose previous value the thread
     * keeps (`sessionSpentKind`).
     */
    ledger: Schema.optionalKey(Schema.Literals(['process', 'session'])),
  }),
  Schema.TaggedStruct('Failure', { message: Schema.String }),
  Schema.TaggedStruct('RateLimits', { windows: Schema.Array(ExternalRateLimitWindow) }),
])
export type ExternalEvent = typeof ExternalEvent.Type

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

/** The reasoning efforts maocode names (`agent-loop.reasoningEffort`), which every effort-taking CLI accepts as they are. */
export const ExternalReasoningEffort = Schema.Literals(['low', 'medium', 'high'])
export type ExternalReasoningEffort = typeof ExternalReasoningEffort.Type

/** The `Extension` part kind that keeps a CLI session's running spend, so a turn resuming it records only its own. */
export const sessionSpentKind = 'agent.external.spent'

/** A running spend: what a CLI reported so far, in the units a usage row records. */
export const ExternalSpent = Schema.Struct({ inputTokens: Count, outputTokens: Count, cachedTokens: Count, costMicros: Count })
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
  /** The account that session was created under; a different account starts a fresh session (its profile lacks it). */
  sessionAccount: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
   * The reasoning effort this turn asks the CLI for, frozen when it was claimed: `agent.run { reasoningEffort }`, else
   * the thread's `agent-loop.reasoningEffort`, as for a native turn. Absent leaves the CLI's own default.
   */
  reasoningEffort: Schema.optionalKey(ExternalReasoningEffort),
  /**
   * Strict quota for this turn, frozen when it was claimed: the account lease may only be one whose own fresh, known
   * reading shows plan headroom, and a turn that cannot get one is refused instead of running the CLI's ambient login.
   */
  strictQuota: Schema.optionalKey(Schema.Boolean),
  /**
   * The account and worker this turn was bound to, frozen when it was claimed: the turn leases exactly that account on
   * exactly that worker, or refuses before the CLI starts.
   */
  execution: Schema.optionalKey(ExternalExecutionBinding),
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
  /** Strict admission accepted an authenticated CLI that cannot report quota. */
  quota: Schema.optionalKey(Schema.Literal('unreported')),
})
export type ExternalTurnOutput = typeof ExternalTurnOutput.Type

/** An external turn failed: the run carries this message, so `runs.get` shows the CLI's own error and the way out. */
export class ExternalAgentFailure extends Schema.TaggedError<ExternalAgentFailure>()('ExternalAgentFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The MCP server a wrapped CLI is handed for one turn: maocode itself, as `mao mcp serve` on stdio, so a turn on a
 * subscription route sees the same operations and configured MCP servers a native agent does (t3code's MCP gateway).
 * Each protocol writes it in its CLI's own config form.
 */
export const McpGatewayServer = Schema.Struct({
  /** The server name the CLI shows tools under (`mcp__maocode__…` in Claude Code). */
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  /** Variables the server process needs on top of the CLI's own environment (`MAOCODE_HOME`). */
  env: Schema.Record(Schema.String, Schema.String),
})
export type McpGatewayServer = typeof McpGatewayServer.Type

/**
 * A picture the person attached, written into the thread workspace for one attempt: `path` for a CLI that takes an image
 * file, `base64` for one that takes the bytes on its input.
 */
export interface ExternalImage {
  readonly path: string
  readonly mediaType: string
  readonly base64: string
}

/** What one turn tells a protocol when it builds the CLI's arguments. */
export interface ExternalProtocolArgs {
  readonly prompt: string
  readonly sessionId: string | null
  /**
   * The thread's approval mode lets tools run unasked (`full-access`, alias `full-auto`). Only then may a protocol pass
   * its own auto-approve flag: a headless CLI refuses a tool it would have to ask about, which is the default.
   */
  readonly fullAccess: boolean
  /** The model the runtime asks for (`ExternalRuntimeOptions.model`); the CLI's own default when null or absent. */
  readonly model?: string | null
  /** Where the CLI must write `ExternalProtocol.report.file`; null or absent when it reports nothing or cannot (a remote worker). */
  readonly exportDir?: string | null
  /**
   * The CLI runs in a directory its own trust list cannot know (a worker run directory); a CLI that ignores project
   * instructions in an untrusted folder trusts it for this run.
   */
  readonly trustWorkspace?: boolean
  /**
   * Folders a person added to maocode (`projects.list`) that the CLI may reach beside the thread's own: a CLI's
   * permission scope starts at its working directory, so without these a restricted thread could not even read a sibling
   * project the person added, and an agent had to be handed every file by hand. Absent or empty on a turn that runs on
   * another machine, where these paths do not exist; a protocol whose CLI has no such flag ignores them.
   */
  readonly directories?: ReadonlyArray<string> | undefined
  /**
   * maocode's own MCP server for this turn; absent or null when the gateway is off or the turn runs on a worker, where
   * `mao mcp serve` would reach another installation. A protocol whose CLI takes no MCP config ignores it.
   */
  readonly mcpGateway?: McpGatewayServer | null
  /** The pictures the pending messages carry, for a protocol that sets `images`; absent or empty otherwise. */
  readonly images?: ReadonlyArray<ExternalImage>
  /** The reasoning effort the turn asks for; absent or null leaves the CLI's own default. */
  readonly effort?: ExternalReasoningEffort | null
  /**
   * The person answers each call the CLI asks about mid-turn (`ExternalProtocol.permissionPrompt`), so the CLI runs in its
   * mode that asks: `all` asks before every change, `commands` lets file edits run unasked (`auto-edit`). Absent or null
   * when nobody can answer, and on a full-access thread.
   */
  readonly asks?: 'all' | 'commands' | null
}

/** One call a CLI asks permission for on its own stdin protocol: the request to answer, and the row's call. */
interface ExternalPermissionAsk {
  readonly id: string
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
}

/**
 * A CLI that asks permission for a call mid-turn over its stdin and stdout (Claude Code's `--permission-prompt-tool
 * stdio`): its stdin stays open while the turn runs, each ask is answered on it, and it closes once the turn ended.
 */
export interface ExternalPermissionPrompt {
  /** The ask a stdout line carries, if it is one. */
  readonly request: (line: string) => Option.Option<ExternalPermissionAsk>
  /** The stdin line that answers it. */
  readonly answer: (ask: ExternalPermissionAsk, allowed: boolean) => string
  /** A fresh reader for one process: true on the line after which the turn has ended and stdin may close. */
  readonly turnEnds: () => (line: string) => boolean
}

/**
 * A JSON report the CLI writes to a directory instead of its output lines, because its stream does not name the session
 * or the tokens it spent (Vibe's `export.json`). The runtime reads it after the CLI exits.
 */
export interface ExternalProtocolReport {
  /** The flag whose value is that directory. */
  readonly flag: string
  /** The report's file name inside it. */
  readonly file: string
  /** The events the report carries; a report this protocol does not use returns none. */
  readonly read: (json: Schema.Json) => ReadonlyArray<ExternalEvent>
}

/**
 * One CLI adapter: how to build its argument list, what to write to its stdin, and how to decode its output lines. The
 * runtime ships six; a team with its own CLI fills the same shape and registers it, without touching this package.
 */
export interface ExternalProtocol {
  readonly id: ExternalProtocolId
  /** The CLI to run, resolved on `PATH`; a runtime setting overrides it. */
  readonly binary: string
  /** The complete argument list for one turn, including the prompt when the CLI takes it as an argument. */
  readonly args: (input: ExternalProtocolArgs) => ReadonlyArray<string>
  /** The line to write to stdin and then close, or null when the prompt goes in the arguments. */
  readonly stdin: (prompt: string, images?: ReadonlyArray<ExternalImage>) => string | null
  /**
   * The CLI receives the person's pictures (`ExternalProtocolArgs.images`, or the `images` its `stdin` gets). Absent means
   * it reads text only: the prompt names each picture and the `vision.look` tool instead.
   */
  readonly images?: true
  /**
   * The CLI is a long-lived server that takes each turn as a request on its input (Codex's app-server), so the prompt is
   * in neither `args` nor `stdin` and the runtime drives the turn through that protocol's own session runner.
   */
  readonly promptOnSession?: true
  /** A model label for usage when the CLI reports none. */
  readonly defaultModel: string
  /**
   * Whether this protocol's invocation has a place for `ExternalProtocolArgs.model`. Absent means it does (every built-in
   * does); `false` names a CLI with no switch for one, so a turn that selects a model fails instead of silently running
   * another.
   */
  readonly takesModel?: boolean
  /** Decodes one stdout line. None for non-JSON and shapes this protocol does not know. */
  readonly parseLine: (line: string) => Option.Option<ReadonlyArray<ExternalEvent>>
  /** A report the CLI writes to a directory, read after it exits; absent when every event fits on its stream. */
  readonly report?: ExternalProtocolReport
  /**
   * The way out of a failure this protocol's own flags can cause, appended to the run's hint (a model alias the CLI's
   * catalog does not know, when the runtime asks for a model by default).
   */
  readonly failureHint?: string
  /**
   * The environment that keeps the CLI from loading the person's own global instruction files, for a turn whose runtime
   * sets `globalInstructions: false`. `scratch` is an empty directory the attempt owns, for a CLI whose only switch is
   * another config directory. Absent when the CLI has no such switch (Codex always reads `$CODEX_HOME/AGENTS.md`).
   */
  readonly withoutGlobalInstructions?: (scratch: string) => Readonly<Record<string, string>>
  /**
   * The environment that hands the CLI maocode's MCP gateway, for a CLI that takes an MCP server only from its
   * environment (OpenCode's inline config). Absent when `args` carries the gateway or the CLI takes no MCP config.
   */
  readonly gatewayEnvironment?: (gateway: McpGatewayServer) => Readonly<Record<string, string>>
  /** How the CLI asks permission mid-turn on its stdin; absent when it cannot (`asks` is then never set). */
  readonly permissionPrompt?: ExternalPermissionPrompt
  /** How the timeline reads the CLI's own tools (its tool names), like maocode's tools read; undeclared ones read generically. */
  readonly toolViews?: ReadonlyArray<ExternalToolView>
}

/**
 * One CLI tool's row, as data (`ToolView` without its plugin and id): the label, the templates that sum up the call and
 * its answer (`{input.file_path}`), and the group a run of calls counts in (`Ran` 2 `commands`).
 */
export interface ExternalToolView {
  readonly tool: string
  readonly label: string
  readonly summary?: ReadonlyArray<string>
  readonly result?: ReadonlyArray<string>
  readonly activity?: { readonly verb: string; readonly one: string; readonly many: string }
}

/**
 * One model an external agent's CLI offers one of its profiles: the CLI's own exact id, so a picker offers a pair the CLI
 * can really run. `discovered` means the CLI listed it itself; `configured` means the installation listed it because the
 * CLI documents no safe machine read, and nothing calls that verified.
 */
const ExternalModelChoice = Schema.Struct({
  id: Schema.String,
  source: Schema.Literals(['discovered', 'configured']),
  /** The account ids whose catalog lists it. Never a profile path, a credential or a token. */
  accounts: Schema.Array(Schema.String),
  /** False when no enabled account can serve it right now. */
  available: Schema.Boolean,
})

/** An external agent's catalog: its choices and how far the bounded read got. */
export const ExternalModelCatalog = Schema.Struct({
  choices: Schema.Array(ExternalModelChoice),
  state: Schema.Literals(['discovered', 'configured', 'unavailable']),
  detail: Schema.String,
})
export type ExternalModelCatalog = typeof ExternalModelCatalog.Type

/**
 * The seam an account plugin fills: which exact model ids an external agent's CLI offers, per account profile, so a
 * picker can offer a (agent, model) pair instead of a name the CLI may refuse. Listing never starts a CLI (owner round
 * 37): a plain ask answers what an earlier read recorded; only `read: true` (`agents.list { readModels: true }`, the AI
 * accounts panel) starts the CLI once per stale profile, sends no prompt and spends no tokens.
 */
export const agentExternalModels = defineOperation({
  id: 'agent.external.models',
  kind: 'query',
  description:
    "The exact model ids an external agent's CLI offers for its enabled accounts: discovered when that CLI documents a machine read (Codex, OpenCode), else configured (cli.<kind>.models or the kept list). Answers the recorded readings; `read: true` starts each stale profile's CLI for one page, spending no tokens. Never returns a path or a credential.",
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    read: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Start each stale profile's CLI to read its catalog (process time, no tokens); without it only what an earlier read recorded.",
    }),
  }),
  output: ExternalModelCatalog,
  matchKey: input => input.agent,
})

/** No account can run this agent's turn; the message lists why each one was skipped. */
export class ExternalAccountUnavailable extends Schema.TaggedError<ExternalAccountUnavailable>()('ExternalAccountUnavailable', {
  agent: Schema.String,
  message: Schema.String,
  hint: Schema.String,
  /**
   * A strict lease whose every otherwise eligible account is spent names the earliest moment one is ready again. A
   * refusal with no confirmed finite quota hold (no account, a sign-out, a reading nobody could refresh) leaves it out:
   * the caller waits only on a reset the CLI actually reported.
   */
  resetAt: Schema.optionalKey(Schema.Number),
}) {}

/** The account a turn runs as and the environment that selects its CLI profile: a string sets a variable, null removes it. */
export const ExternalAccountLease = Schema.Struct({
  account: Schema.NullOr(Schema.String),
  environment: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  /**
   * `local` or absent: the CLI runs in this process, on the thread's workspace. A fleet worker id: the CLI runs on that
   * worker, inside its synced copy of the workspace, with `environment` selecting the profile that lives there.
   */
  host: Schema.optionalKey(Schema.String),
  /** A strict lease whose official CLI does not report quota, distinct from a failed read. */
  quota: Schema.optionalKey(Schema.Literal('unreported')),
})
export type ExternalAccountLease = typeof ExternalAccountLease.Type

/**
 * The seam an account plugin (`@maocode/ai-accounts`) fills: which account (CLI profile) an external turn runs as.
 * This package only defines the contract; the account plugin registers it. While nobody registers it, the CLI runs with
 * its own default login, as before.
 */
export const agentExternalAccount = defineOperation({
  id: 'agent.external.account',
  kind: 'query',
  description: "Chooses the account an external agent CLI turn runs as and the environment selecting that account's CLI profile. Never returns credentials.",
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    exclude: Schema.Array(Schema.String),
    /**
     * The model this turn will ask its CLI for, when one is known: an account plugin keeps only the profiles whose own
     * catalog lists it, so a chosen model never lands on a login that cannot serve it. Absent: every eligible account.
     */
    model: Schema.optionalKey(Schema.String),
    /**
     * Strict quota: require known, fresh plan headroom or a signed-in CLI whose quota is explicitly unreported.
     * Refuse failed reads and exhausted accounts (with the reset if known), never using ambient login.
     */
    strictQuota: Schema.optionalKey(Schema.Boolean),
    /**
     * The exact account this turn must run as (its own plan, a replay): it is leased as itself or the turn is refused,
     * never swapped for another account. A wrong kind, an unknown id or a spent account is a refusal.
     */
    requiredAccount: Schema.optionalKey(Schema.String),
    /**
     * The Vibe login this turn runs, from the runtime's own `auth`: `oidc` admits only a profile whose own status names
     * its browser sign-in, `cli` keeps a profile key. A strict or bound Vibe turn carries it, so a lease is never
     * certified for a sign-in that turn would not run; absent leaves every kind's own rules and never reads as either.
     */
    vibeAuth: Schema.optionalKey(Schema.Literals(['oidc', 'cli'])),
  }),
  output: ExternalAccountLease,
  error: ExternalAccountUnavailable,
  matchKey: input => input.agent,
})

/**
 * The rate-limit windows a turn's CLI reported on its own stream (Claude Code's `rate_limit_event`), for the account it
 * ran as. An account plugin records them as a fresh quota reading, so routing stays current without a probe process.
 * Optional: while nobody registers it for the agent, the runtime drops the report.
 */
export const agentExternalRateLimits = defineOperation({
  id: 'agent.external.rateLimits',
  kind: 'mutation',
  description:
    'Records the rate-limit windows an external agent CLI reported during a turn, for the account it ran as. Starts no process and spends no tokens. Runs only when the runtime reports the windows of a turn or the user asked.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    account: Schema.String,
    windows: Schema.Array(ExternalRateLimitWindow),
  }),
  output: Schema.Struct({}),
  matchKey: input => input.agent,
})

/** Reported when a turn's CLI refused the account for quota or sign-in before producing anything; `retry` asks for another account. */
export const agentExternalAccountFailed = defineOperation({
  id: 'agent.external.accountFailed',
  kind: 'mutation',
  description:
    'Records that an external agent CLI refused its account (quota exhausted, signed out) so routing skips it. Runs only when the runtime reports a refusal or the user asked.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    account: Schema.String,
    reason: Schema.Literals(['quota', 'auth']),
    message: Schema.String,
  }),
  output: Schema.Struct({ retry: Schema.Boolean }),
  matchKey: input => input.agent,
})

/** No protocol with this id was loaded, so an `agent.external` runtime cannot build its command line. */
export class UnknownProtocol extends Schema.TaggedError<UnknownProtocol>()('UnknownProtocol', {
  protocol: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}
