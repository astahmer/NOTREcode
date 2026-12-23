import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { LaunchPriority } from '@notrecode/host'
import { Effect, Schema } from 'effect'

export const AgentRuntimesConfig = Schema.Struct({
  auth: Schema.Literals(['cli', 'oidc'])
    // Annotated before the decoding default: annotating after it leaves both on the decoded side, where the settings
    // registry's JSON Schema read drops them (`notre config search` then shows `agent-runtimes auth.`).
    .annotate({
      description:
        "Vibe authentication: oidc (default) bills the subscription's browser login and drops MISTRAL_API_KEY from the turn; cli keeps the CLI's environment, so an API-key login (and its API credit) is used.",
      default: 'oidc',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed<'cli' | 'oidc'>('oidc'))),
  remoteSetup: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'Install a project\'s dependencies on a worker before a turn whose account lives there: e.g. ["pnpm","install","--frozen-lockfile","--prefer-offline"]. A snapshot carries no node_modules, so without it a remote turn starts with none. Off by default.',
  }),
  remoteTurnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'How long a turn on a fleet worker may run before its process group is killed. Default 4 h.',
  }),
  remoteStallMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'How long a turn on a fleet worker may stream nothing before its thread shows a stall line with the next step. Default 1 min.',
  }),
  claudeSessions: Schema.Boolean.annotate({
    description:
      'Answer each thread’s Claude Code turns on one warm CLI kept between turns instead of starting one per turn (faster follow-ups, background agents outlive the turn; the user’s own Claude settings, including its 1 h prompt cache, stay in effect). Set false to start one CLI per turn. Default true.',
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  claudeBuiltinSubagents: Schema.Boolean.annotate({
    description:
      "Let Claude Code's built-in Agent/Task subagents run inside a claude-code turn. Off by default: they use a 5-minute prompt cache, so an idle gap rewrites a 300–500k-token prompt, while delegation through notrecode's agent.delegate runs a child thread and reports cache use per step. Set true to keep Claude Code's subagents. Default false.",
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
  claudeCompactWindow: Schema.optionalKey(Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(100_000)), Schema.Literal('auto')])).annotate({
    description:
      "The window Claude Code auto-compacts against, in tokens (at least 100000), or 'auto' for the CLI's own (400k on Opus, compacting at ~367k). A smaller window compacts sooner, so each call re-reads fewer cached tokens. Default 200000.",
  }),
  claudeCacheWarmMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "How long after a Claude Code turn its idle session's prompt cache is kept warm: at 90% of the cache's hour it resumes the session without saving to it, so the next message reads the cached prompt instead of writing it again at 2× input. 0 turns it off. Default 1 h (one ping, about a twentieth of one rewrite).",
  }),
  claudeCacheWarmMinTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'The smallest prompt, in tokens, whose Claude Code session gets a keep-warm ping: below it a rewrite costs less than the ping. Default 50000.',
  }),
  claudeIdleMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'With claudeSessions: how long a warm Claude Code session waits unused before it stops. Default 10 min.',
  }),
  claudeBackgroundPinMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'With claudeSessions: how long a running background agent keeps an idle session alive at most. Default 30 min.',
  }),
  claudeWakeIdleMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: how long the run started by a background task’s report waits for a Claude Code that prints nothing and starts no turn for it. The run then completes with no answer and the session stays warm. A turn Claude Code did start is always waited for. Default 10 min.',
  }),
  claudeUnansweredMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: how long a Claude Code that waits for an answer (a permission, a question) is kept with no server connected to give it, for example with this plugin off. It is then stopped, and the next turn resumes its session. A Claude Code that still works is left to finish. Default 15 min.',
  }),
  maxWarmIdleSessions: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'With claudeSessions: idle warm sessions kept at most; over it the least recently used idle one stops. A running turn is never refused or delayed by it. Default one per 2 GB of this machine’s memory, at most 16.',
  }),
  keeperAttachTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      "How long the server waits for a local turn's keeper process to start listening, and the keeper for a server to attach before it exits without running the CLI. Raise it on a heavily loaded host. Default 2 min.",
  }),
  keeperLostMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'The longest a running local turn takes to notice that its keeper process died. The turn then stops what is left of the CLI, withdraws a question or approval nobody can answer any more, and ends so you can retry it. Default 5 s.',
  }),
  mcpGateway: Schema.Boolean.annotate({
    description:
      "Hand each Claude Code, Codex and OpenCode turn on this machine notrecode's own MCP server (`notre mcp serve`): the exposed operations and the configured MCP servers' tools. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  mcpGatewayTransport: Schema.optionalKey(Schema.Literals(['stdio', 'http'])).annotate({
    description:
      "With mcpGateway: how a Claude Code turn reaches it. `stdio` spawns `notre mcp serve` beside each session; `http` hands the session the running serve's own `/mcp`, so no process per session, and falls back to stdio when no serve recorded an address. Codex and OpenCode stay on stdio. Default stdio.",
  }),
  shellHook: Schema.Boolean.annotate({
    description:
      "With mcpGateway: run each command a Claude Code or Codex turn on this machine starts with its own shell tool past the guards notrecode's own shell tool has (the local main bookmark stays the landing queue's, the processes plugin's command limits), through a hook handed to that turn only. A command the guards refuse is refused in the CLI with the reason. Codex asks to trust a hook once: notrecode records that trust in the account's Codex config. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  codexHookTrust: Schema.Literals(['allHomes', 'notrecodeHomes'])
    .annotate({
      description:
        'With shellHook: which Codex homes a turn records its trust in the hook in on its own. `allHomes` trusts it in every home a Codex turn runs in, an adopted account or your own `~/.codex` included; `notrecodeHomes` only in the homes notrecode made, and leaves the guard off elsewhere until you trust it in AI accounts. Default allHomes.',
      default: 'allHomes',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed('allHomes' as const))),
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
      'After a turn fails because every account refused it for quota before any output, start one follow-up turn that waits for the earliest reset the account plugin names, then runs the same message. At most 3 in a row; a new message cancels a waiting one. A thread sets its own from the composer, so one thread waits for a reset and another fails as before. Off by default. Default false.',
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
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
 * a turn through them spends the user's subscription, and a project may load its own runtime for the same agent id from
 * a plugin file. Setup turns it on once a signed-in subscription needs it (ai-accounts' `agent-runtimes` step).
 */
export const agentRuntimesBuiltin = {
  id: 'agent-runtimes',
  description:
    'Claude Code, Codex, OpenCode, Copilot, Vibe, pi, Antigravity and Command Code as agents: turns run through their official CLIs, on the accounts ai-accounts selects.',
  enabledByDefault: false,
  config: AgentRuntimesConfig,
  // A thread turns the follow-up on or off from the composer, over the project's or the installation's value.
  threadSettings: ['quotaResume'],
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
