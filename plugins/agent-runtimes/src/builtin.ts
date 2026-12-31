import { CompactWindowTrial, OutputCap } from '@notrecode/agent-runtime-contracts/runtime-options'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { LaunchPriority } from '@notrecode/host'
import { Effect, Schema } from 'effect'

import { transcriptSettings } from './transcript-settings.ts'

export const AgentRuntimesConfig = Schema.Struct({
  ...transcriptSettings,
  auth: Schema.Literals(['cli', 'oidc'])
    // Annotated before the decoding default: annotating after it leaves both on the decoded side, where the settings
    // registry's JSON Schema read drops them (`notre config search` then shows `agent-runtimes auth.`).
    .annotate({
      description:
        "Vibe authentication: oidc (default) bills the subscription's browser sign-in and drops MISTRAL_API_KEY from the turn, and only a spent subscription moves to a Mistral API-key account, and only when that account's `spendCredit` switch is on (off by default); cli keeps the CLI's environment, so an API-key sign-in (and its API credit) is used.",
      default: 'oidc',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed<'cli' | 'oidc'>('oidc'))),
  remoteSetup: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'Install a project\'s dependencies on a worker before a turn whose account lives there: e.g. ["pnpm","install","--frozen-lockfile","--prefer-offline"]. A snapshot carries no node_modules, so without it a remote turn starts with none. Off by default.',
  }),
  remoteTurnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'How long a turn on a fleet worker may run before its process group is stopped. Default 4 h.',
  }),
  remoteStallMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'How long a turn on a fleet worker may stream nothing before its thread shows a stall line with the next step. Default 1 min.',
  }),
  claudeSessions: Schema.Boolean.annotate({
    description:
      'Answer each thread’s Claude Code turns on one warm CLI kept between turns instead of starting one per turn (faster follow-ups, background agents outlive the turn; the person’s own Claude settings, including its 1 h prompt cache, stay in effect). Set false to start one CLI per turn. Default true.',
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  claudeBuiltinSubagents: Schema.Boolean.annotate({
    description:
      "Let Claude Code's built-in Agent/Task subagents run inside a claude-code turn. Off by default: they use a 5-minute prompt cache, so an idle gap rewrites a 300–500k-token prompt, while delegation through notrecode's agent.delegate runs a subagent thread and reports cache use per step. Set true to keep Claude Code's subagents. Default false.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  claudePruneTools: Schema.Boolean.annotate({
    description:
      "Remove Claude Code's tools that cannot work in a headless notrecode turn (ScheduleWakeup, CronCreate, CronDelete, CronList, ReportFindings), about 1,900 prompt tokens saved per request. Set false to keep them. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  claudeNonessentialTraffic: Schema.Boolean.annotate({
    description:
      'Let Claude Code send nonessential network traffic (auto-update checks, telemetry, error reporting). Off by default: the CLI starts with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 and DISABLE_AUTOUPDATER=1. Set true to restore the CLI’s own traffic. Default false.',
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  claudePassUnmatchedGlobs: Schema.Boolean.annotate({
    description:
      "Let a pattern that matches no file reach the command as written in Claude Code's shell, as bash does. zsh otherwise refuses the command (`no matches found`), so an unquoted `grep --include=*.ts` never runs and the rest of the line answers without it. Applies to turns on this machine; a CLAUDE_ENV_FILE you set yourself is kept instead. Set false for zsh's own behaviour. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  claudeAiSkillsByName: Schema.Boolean.annotate({
    description:
      'Claude Code only: list the skills that come from claude.ai (`anthropic-skills:*`) by name, without their descriptions, so every prompt is shorter. Claude Code may then pick one less often by itself; naming a skill still loads it. Our own skills are not changed. A session that is already open keeps the setting it started with. Default true.',
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  claudeCompactWindow: Schema.optionalKey(Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(100_000)), Schema.Literal('auto')])).annotate({
    description:
      "The window Claude Code auto-compacts against, in tokens (at least 100000), or 'auto' for the CLI's own (400k on Opus, compacting at ~367k). A smaller window compacts sooner, so each call re-reads fewer cached tokens. Default 200000.",
  }),
  claudeCompactWindowTrial: Schema.optionalKey(CompactWindowTrial).annotate({
    description:
      'Compare compaction windows: each new Claude Code session on `model` is given one of `windows` (tokens) at random, keeps it for its whole life and records it in its session marker. Every other session follows claudeCompactWindow. Unset it to end the trial: no more sessions are given one, and those that have one keep it. Off by default.',
  }),
  claudeOutputCap: Schema.optionalKey(OutputCap).annotate({
    description:
      'Claude Code only: the most characters of one Bash result the model reads in full, from 4000 to 30000; 0 (the default) turns the cap off. A longer result is cut: its start and end are shown, one marker line names the saved full text and how to search or read it. The full text is kept in the session’s folder. Per thread too: a thread’s own value wins over the trial below. A turn reads the value when it starts; a warm session keeps the value it started with until it goes idle.',
  }),
  claudeOutputCapTrial: Schema.optionalKey(Schema.NonEmptyArray(OutputCap)).annotate({
    description:
      'Compare output caps: each new Claude Code session is given one of these caps (characters, 0 for none) at random, keeps it for its whole life and records it in its session marker. Unset it to end the trial; sessions then go back to no cap. Off by default.',
  }),
  claudeOutputCapTrialMinCuts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'The output cap trial stops after this many cut results. Default 50.',
  }),
  claudeOutputCapTrialReadShare: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: 'The output cap trial stops once more than this share of its cut results were read again, in percent. Default 35.',
  }),
  claudeCacheWarmMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "How long after a Claude Code turn its idle session's prompt cache is kept warm: at 90% of the cache's hour it resumes the session without saving to it, so the next message reads the cached prompt instead of writing it again at 2× input. 0 disables it. Default 1 h (one ping, about a twentieth of one rewrite).",
  }),
  claudeCacheWarmMinTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'The smallest prompt, in tokens, whose Claude Code session gets a keep-warm ping: below it a rewrite costs less than the ping. Default 50000.',
  }),
  claudeIdleMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'With claudeSessions: how long a warm Claude Code session waits unused before it stops. Default 10 min.',
  }),
  claudeDetachAfterMs: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(2_000))])).annotate({
    description:
      'How long a command Claude Code runs in the foreground holds the turn, in milliseconds (at least 2000). Past it the command keeps running in the background, the agent goes on with its id and the output so far, and its end wakes the thread. A person’s message moves it after 2 seconds. 0 leaves commands in the foreground until their own timeout. Default 30000.',
  }),
  claudeSummaryWords: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isBetween({ minimum: 300, maximum: 10_000 }))])).annotate({
    description:
      'Claude Code only: the word count its compaction summary is held to, in words (300 to 10000). Claude Code writes the summary when a session nears its context limit and continues from it; a short one costs less to write, to cache and to carry. The limit goes in as an instruction, and the rules, limits and refusals the summary must keep are listed first so the short summary does not drop them. A thread sets its own with `notre config set agent-runtimes.claudeSummaryWords N --thread <id>`; 0 leaves the summary to Claude Code, also for a thread that sets 0 while the installation holds it. A turn counts the value it launches with: with warm sessions (`agent-runtimes.claudeSessions`) a turn that starts an idle session reads the new value, while a turn that joins a session still answering or running background work keeps the value that session started with until it goes idle. Default 0 (off) until it is measured on real threads.',
  }),
  piCommandLimitMs: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000))])).annotate({
    description:
      'How long a command Pi runs may take when the agent named no timeout, in milliseconds (at least 1000). Past it the command is stopped, and the agent is told how to ask for longer. Pi itself sets no end, so a command that hangs would hold the turn until you stop it. Applies to turns on this machine. 0 sets no end. Default 1800000 (30 min).',
  }),
  antigravityWaitMs: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000))])).annotate({
    description:
      'How long an Antigravity turn waits for a command its agent left running, in milliseconds (at least 1000), counted from the moment the agent is done. Antigravity holds its answer back until that command ends; past this it is stopped and the answer comes out. Applies to turns on this machine. 0 waits for as long as the command runs. Default 1800000 (30 min).',
  }),
  claudeBackgroundPinMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: how long a running background agent or command keeps an idle session alive at most; it is then stopped with the session. Default 4 h.',
  }),
  claudeWakeIdleMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: how long the run started by a background task’s report waits for a Claude Code that prints nothing and starts no turn for it. The run then completes with no answer and the session stays warm. Once a message sent to the run is answered, it waits only a few seconds more. A turn Claude Code did start is always waited for. Default 10 min.',
  }),
  claudeUnansweredMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: how long a Claude Code that waits for an answer (a permission, a question) is kept with no server connected to give it, for example with this plugin off. It is then stopped, and the next turn resumes its session. A Claude Code that still works is left to finish. Default 15 min.',
  }),
  backgroundOutputNotice: Schema.optionalKey(Schema.Boolean).annotate({
    default: true,
    description:
      'With claudeSessions: tell a thread once when the output file of a background command its Claude Code runs grows too large, before it fills the disk. Threads that delegated the work to it are told too. A subagent’s commands count; after a server restart one of those is known again from the thread’s next turn on. Commands still in the foreground, other agents and turns on a remote worker are not watched. Nothing is stopped or deleted. Default true.',
  }),
  backgroundOutputLimitMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'With backgroundOutputNotice: the size of an output file, in MB, past which it is told. Default 1024.',
  }),
  backgroundOutputLowDiskMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'With backgroundOutputNotice: when the disk has less than this free, in MB, an output file past backgroundOutputLowDiskFileMb is told too. 0 disables this. Default 3072.',
  }),
  backgroundOutputLowDiskFileMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'With backgroundOutputLowDiskMb: the size of an output file, in MB, past which it is told while the disk is that full. Default 200.',
  }),
  backgroundOutputCheckMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000))).annotate({
    description:
      'With backgroundOutputNotice: how often the sizes are read, in milliseconds (at least 1000). Nothing is read while no background command runs. Default 5000.',
  }),
  maxWarmIdleSessions: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: idle warm sessions kept at most; over it the least recently used idle one stops. A running turn is never refused or delayed by it. Default one per 2 GB of this machine’s memory, at most 16.',
  }),
  keeperAttachTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      "How long the server waits for a local turn's keeper process to start listening, and the keeper for a server to attach before it exits without running the CLI. Raise it on a heavily loaded machine. Default 2 min.",
  }),
  keeperLostMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'The longest a running local turn takes to notice that its keeper process died. The turn then stops what is left of the CLI, withdraws a question or permission request nobody can answer any more, and ends so you can retry it. Default 5 s.',
  }),
  keeperProgram: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      "The full path of the native keeper, a small program that holds each local turn's CLI in about 1 MB instead of about 50 MB. Applies to sessions started afterwards. When it is missing, does not start or belongs to another version, the turn runs under the built-in keeper, and `notre health list` and a notification say why. A program of another version is recognised at its first session, named once in a warning, and not started again until the server restarts. OpenCode and Antigravity turns always run under the built-in one, which also does what only they need. Default: the built-in keeper.",
  }),
  mcpGateway: Schema.Boolean.annotate({
    description:
      "Hand each Claude Code, Codex and OpenCode turn on this machine notrecode's own MCP server (`notre mcp serve`): the exposed operations and the configured MCP servers' tools. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  mcpGatewayTransport: Schema.Literals(['stdio', 'http'])
    .annotate({
      description:
        'With mcpGateway: how a Claude Code turn reaches it. `http` lets the session use the running server, with no process of its own, and keeps its tools while that server restarts; a turn with no running server uses `stdio`. `stdio` starts `notre mcp serve` beside each session, about 50 MB more for each. Applies to sessions started afterwards. Codex and OpenCode always use `stdio`. Default http.',
      default: 'http',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed<'stdio' | 'http'>('http'))),
  shellHook: Schema.Boolean.annotate({
    description:
      "With mcpGateway: run each command a Claude Code or Codex turn on this machine starts with its own shell tool past the guards notrecode's own shell tool has (the local main bookmark stays the landing queue's, the processes plugin's command limits), through a hook handed to that turn only. A command the guards refuse is refused in the CLI with the reason. Codex asks to trust a hook once: notrecode records that trust in the account's Codex config. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  shellHookWaitSeconds: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 480 }))
    .annotate({
      description:
        'With shellHook: how many seconds a command waits for a busy server to check it. After that the command is refused with the reason, never run unchecked. At most 480, because Claude Code and Codex stop waiting after 600. A new value makes Codex ask to trust the hook again. Default 120.',
      default: 120,
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(120))),
  codexHookTrust: Schema.Literals(['allHomes', 'notrecodeHomes'])
    .annotate({
      description:
        'With shellHook: which Codex homes a turn records its trust in the hook in on its own. `allHomes` trusts it in every home a Codex turn runs in, an adopted account or your own `~/.codex` included; `notrecodeHomes` only in the homes notrecode made, and leaves the guard off elsewhere until you trust it in AI accounts. Default allHomes.',
      default: 'allHomes',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed('allHomes' as const))),
  codexProjectDocBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_024))).annotate({
    description:
      'Codex only: how many bytes of the project AGENTS.md a turn reads, in bytes (at least 1024). Codex keeps the first 32 KiB of a longer file and drops the rest without a word, so a project whose last rules are cut is run with them missing. The default reads a file up to 131072 bytes whole; a longer file is cut at this limit. Isolated turns read none of it, whatever this says. This limit wins over a profile config.toml that sets project_doc_max_bytes. Default 131072.',
  }),
  globalInstructions: Schema.Boolean.annotate({
    description:
      "Let Claude Code and OpenCode load your own global instructions (`~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`) in a turn on this machine. Off runs them with the thread's instructions only (Claude Code then skips every CLAUDE.md); Codex has no switch and always reads `$CODEX_HOME/AGENTS.md`. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  waitForSignIn: Schema.Boolean.annotate({
    description:
      'Park a turn with no usable account as a durable wait for sign-in instead of failing, and resume the same turn once an account is signed in. Off by default. Default false.',
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  quotaResume: Schema.Boolean.annotate({
    description:
      'After a spent plan or an ended sign-in ends a turn (no account could take it, or it was stopped or refused half way), start one follow-up turn that goes on with the same message and the same session: at once on another account that has room, never on extra usage, else at the earliest reset the account plugin names, or once an account is signed in. A thread that names its account waits for that one. At most 3 in a row that get nothing done; a new message stops a waiting one. A thread sets its own from the composer, so one thread goes on and another stays stopped. Default true.',
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  unreadRetryMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'How long a message no turn could be started for (the model of its thread belongs to another agent CLI, or something refused the start) waits before it is tried again, so it is read without a restart once the cause is fixed. Each refusal for the same reason doubles the wait, up to 15 times this value. Default 2 min.',
  }),
  unreadMailMaxAgeMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      "When the server starts, how old another agent's unread mail may be to start a turn by itself, counted from the mail or from the end of the thread's last turn, whichever is later. Older mail stays unread until the thread's next turn; a person's message always starts one. Default 6 h.",
  }),
  unreadMailSkips: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "The agent CLIs another agent's unread mail alone never starts a turn on (`vibe`, `codex`…): it waits for a turn someone starts. Default `vibe`, whose CLI does not say whether a turn past the plan is billed; an empty list lets every agent CLI start.",
  }),
  handoverRetry: Schema.Literals(['manual', 'auto'])
    .annotate({
      description:
        'What happens to a CLI turn a server restart or drain cut off before its outcome was recorded (`delivery uncertain`): `manual` leaves it failed until you press Retry, which resumes its session; `auto` resumes it once on its own. A resumed turn may repeat the one tool call that was in flight, so check its effects. Limit, sign-in and provider failures never resume. Default manual.',
      default: 'manual',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed('manual' as const))),
  models: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyString.annotate({ [settingKindKey]: 'model' }))).annotate({
    description:
      'The model each CLI runs when neither the turn nor its thread names one, by agent id, as the CLI spells it: { "codex": "gpt-6-sol" }. The model picker\'s Default sets it. Unset, a CLI runs its own default.',
  }),
  // The one setting behind where an agent's command tree sits in the machine's schedule (`LaunchPriority`), shared with
  // the processes plugin's `processPriority` so both halves describe it the same way. Unset is the default, and `null`
  // is off: `LaunchPriority.chosen` keeps the two apart.
  processPriority: Schema.optionalKey(LaunchPriority.setting),
})
export type AgentRuntimesConfig = typeof AgentRuntimesConfig.Type

/**
 * The `agent-runtimes` built-in entry, as data: external CLI agents on the accounts ai-accounts selects. Off by default:
 * a turn through them spends the person's subscription, and a project may load its own runtime for the same agent id from
 * a plugin file. Setup enables it once a signed-in subscription needs it (ai-accounts' `agent-runtimes` step).
 */
export const agentRuntimesBuiltin = {
  id: 'agent-runtimes',
  description:
    'Claude Code, Codex, OpenCode, Copilot, Vibe, pi, Antigravity and Command Code as agents: turns run through their official CLIs, on the accounts ai-accounts selects.',
  enabledByDefault: false,
  config: AgentRuntimesConfig,
  // A thread turns the follow-up on or off from the composer, over the project's or the installation's value.
  threadSettings: ['quotaResume', 'claudeSummaryWords', 'claudeOutputCap', 'claudeAiSkillsByName'],
  pageSettings: ['quotaResume'],
  manifest: {
    area: 'models' as const,
    tags: ['agents'] as const,
    name: 'Agent runtimes',
    requires: { plugins: ['agent-loop', 'runs'] },
    capabilities: { permissions: ['process' as const] },
  },
  notificationKinds: async () => (await import('./notification.ts')).agentRuntimeNotificationKinds,
  load: async (config: AgentRuntimesConfig) => {
    const { agentRuntimesEntryPlugins } = await import('./builtin-plugins.ts')
    return agentRuntimesEntryPlugins(config)
  },
}
