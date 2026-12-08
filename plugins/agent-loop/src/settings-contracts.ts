import { AccountChoice, ModelId, ReasoningEffort } from '@maocode/models/contracts'
import { settingKindKey } from '@maocode/runtime-contracts/settings'
import { Schema } from 'effect'
import { QuestionsOptions } from './question-contracts.ts'
import { TurnSummaryOptions } from './turn-summary-contracts.ts'
import { AgentApprovalMode, AgentMode, AgentRoute, AgentTone } from './contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0))

/**
 * The two ids a settings form draws pickers for (`x-kind`): `ModelId` itself stays the contract's, so a caller passes a
 * plain `provider/model` string and only the config Schema says a picker fills it.
 */
const PickedModel = ModelId.annotate({ [settingKindKey]: 'model' })
/** `AccountChoice` stays the contract's: one account id, or several in an order; a picker fills the single id. */
const PickedAccount = AccountChoice.annotate({ [settingKindKey]: 'account' })

/** The plugin's configuration schemas: kept out of `./contracts` so clients that import the operations do not carry them. */
/**
 * How the agent's tool catalog reaches the model. `auto`: in full while it is small (`deferThreshold`), else deferred.
 * `always`: deferred: the model gets `tools_search`, and the full schemas of what a search found from the next step on.
 * `off`: every catalog tool is in every model call.
 */
/**
 * The default agent's catalog: what plugins expose and every MCP server's tools, deferred behind `tools_search` once it
 * is large. Managing MCP servers spawns processes, and `tools.list` returns every schema at once, so both stay out.
 * `fs.reveal` opens the server's file manager for the installation's own user only and refuses an agent, so it stays out.
 * An agent that names its own `tools` gets it only by naming it in `deferredTools` (the web dev agent does).
 */
export const defaultAgentCatalog: ReadonlyArray<string> = ['@exposed', 'mcp.*', '!mcp.servers.*', '!tools.list', '!tools.call', '!tools.surface', '!fs.reveal']

export const DeferredMode = Schema.Literals(['auto', 'always', 'off'])
export type DeferredMode = typeof DeferredMode.Type

/**
 * Which file-edit tool a model gets: `patch` (`fs.applyPatch` only, what Codex/GPT models are trained on), `edit`
 * (`fs.edit` only, string replacement as Claude models use), `both`.
 */
export const EditFormat = Schema.Literals(['patch', 'edit', 'both'])
export type EditFormat = typeof EditFormat.Type

/** Prompt caching: the frozen per-thread prefix and the provider breakpoints (`models.invoke { cache }`). */
const PromptCacheSettings = Schema.Struct({
  /** Default on: in a loop every step re-reads the same prefix, and a cache read costs a tenth of an input token. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Anthropic breakpoint lifetime; default `5m`. `1h` pays off only when steps are minutes apart. */
  ttl: Schema.optionalKey(Schema.Literals(['5m', '1h'])),
  /**
   * Keep-warm: while a thread is idle, resend its last request with a one-token answer shortly before the provider's
   * cache lifetime ends, so the user's next message reads the prefix instead of paying for all of it again. On by
   * default on the routes in `lifetimes` (the ones a measurement shows the ping pays for); `false` turns it off.
   */
  warm: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      /**
       * Model id pattern → cache lifetime in seconds, first match wins; a model no pattern matches is never warmed.
       * Default `{ 'anthropic/*': 300, 'opencode-go/*': 1800 }` (3600 for `anthropic/*` with `ttl: '1h'`): the measured
       * lifetimes of the two routes where a ping pays.
       */
      lifetimes: Schema.optionalKey(Schema.Record(Schema.String, PositiveCount)),
      /** Stop warming this long (seconds) after the thread's last real request. Default 1800. */
      duration: Schema.optionalKey(PositiveCount),
      /** Prompts under this many tokens are not warmed: their miss costs little. Default 50000. */
      minTokens: Schema.optionalKey(Count),
    }),
  ),
  /**
   * Pre-expiry compaction: shortly before the provider's cache lifetime ends, compact a long root thread, so the next
   * message after a long gap sends a smaller prompt (the summary reads the cached prefix). Off by default: each
   * compaction is a billed model call. Lifetimes come from `warm.lifetimes` (one table), and subagent threads are never
   * compacted: they rarely come back, so the call costs more than the miss.
   */
  preExpiryCompaction: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      /** Only a root thread whose last step sent at least this many prompt tokens is compacted. Default 300000. */
      minTokens: Schema.optionalKey(Count),
    }),
  ),
})
type PromptCacheSettings = typeof PromptCacheSettings.Type

const DeferThreshold = Schema.Struct({
  /** `auto` defers once the catalog has more tools than this. Default 8. */
  tools: Schema.optionalKey(Count),
  /** `auto` defers once the catalog's schemas would cost more estimated tokens than this. Default 2000. */
  tokens: Schema.optionalKey(Count),
})
type DeferThreshold = typeof DeferThreshold.Type

/** A named agent as configured. Omitted fields take the plugin defaults. */
const AgentDefinition = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  /** What people read in lists, the `@` menu and mention cards; default: the id. */
  name: Schema.optionalKey(Schema.String),
  /** The icon drawn on the agent's colour tile (a name the Agents panel offers: `bot`, `search`…); default: the name's first letter. */
  glyph: Schema.optionalKey(Schema.String),
  tone: Schema.optionalKey(AgentTone),
  /** `false`: the `@` menu and mentions leave the agent out; a turn that names it still runs. Default true. */
  enabled: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  /** The agent's standing brief, appended to its system prompt after a blank line. */
  instructions: Schema.optionalKey(Schema.String),
  /** The effort its turns ask for when the run names none; wins over `reasoningEffort`. */
  reasoningEffort: Schema.optionalKey(ReasoningEffort),
  /** The agent preset (`agentPresets.list`) its threads run with when the thread chose none. */
  preset: Schema.optionalKey(Schema.String),
  /**
   * The harness that runs its turns: absent for this loop, else the id of an external CLI runtime (`claude-code`,
   * `codex`, `opencode`… as `agent-runtimes` registers them), which then runs the turn on the CLI's own login and model.
   */
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(PickedModel),
  /**
   * Who pays for `model` (`mao accounts list`): an account id, or `{ ids, order: listed|best, rest: stop|any }` for
   * several; default: any usable account, best first.
   */
  account: Schema.optionalKey(PickedAccount),
  /** The routes its turns move to, in order, when `model` fails in a retryable way; one with `enabled: false` is kept but skipped. */
  fallbacks: Schema.optionalKey(Schema.Array(AgentRoute)),
  systemPrompt: Schema.optionalKey(Schema.String),
  /** Operation ids the agent may call as tools. Streaming operations are never offered. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  approvalMode: Schema.optionalKey(AgentApprovalMode),
  /** Model calls per turn before the loop stops; unset follows the loop's `maxSteps`, which is itself no cap. */
  maxSteps: Schema.optionalKey(PositiveCount),
  /**
   * The catalog beyond `tools`: `@exposed` (what plugins mark, `tools.list`), operation ids, `prefix.*`, and `!pattern`
   * to leave some out. Default for an agent without `tools`: `['@exposed', 'mcp.*', '!mcp.servers.*', '!tools.list', '!tools.call', '!tools.surface', '!fs.reveal']`
   * (the exposed tools and every MCP server's tools); for an agent with `tools`: none.
   */
  deferredTools: Schema.optionalKey(Schema.Array(Schema.String)),
  deferred: Schema.optionalKey(DeferredMode),
  deferThreshold: Schema.optionalKey(DeferThreshold),
  /** Wins over `editFormats` for this agent. */
  editFormat: Schema.optionalKey(EditFormat),
})
type AgentDefinition = typeof AgentDefinition.Type

/** Native coding profile used by the Discord bridge unless the installation chooses another. */
export const discordReplyProfile = {
  id: 'didi',
  description: 'The default coding agent on DeepSeek V4.1 Flash for Discord replies.',
  model: 'opencode-go/deepseek-v4.1-flash',
} satisfies AgentDefinition

/**
 * The role profiles every installation has (owner round 51: "These tool profiles should just be agent profiles"): who
 * each one is and the policy it carries, the agent preset of the same id (`agentPresets.list`), whose role prompt and
 * tool rules apply on its turns. Each runs on the default agent's model until it names its own; a configured agent of
 * the same id replaces it whole, which is how the Agents panel edits one.
 */
export const roleProfiles: ReadonlyArray<AgentDefinition> = [
  { id: 'designer', name: 'Designer', glyph: 'pen', description: 'UI, copy and visual polish from screenshots.', preset: 'designer' },
  { id: 'drawer', name: 'Drawer', glyph: 'ruler', description: 'Diagrams on a whiteboard, drawn from the code.', preset: 'drawer' },
  { id: 'executor', name: 'Executor', glyph: 'wrench', description: 'Carries out a written plan in its own workspace.', preset: 'executor' },
  { id: 'planner', name: 'Planner', glyph: 'compass', description: 'Explores the code and answers with a plan.', preset: 'planner' },
  { id: 'qa-tester', name: 'QA tester', glyph: 'flask', description: 'Drives the app like a user and ranks what breaks.', preset: 'qa-tester' },
  { id: 'researcher', name: 'Researcher', glyph: 'book', description: 'Reads code, docs and the web, and writes notes.', preset: 'researcher' },
  { id: 'reviewer', name: 'Reviewer', glyph: 'shield', description: 'Reads the change and ranks problems by impact.', preset: 'reviewer' },
]

export const CompactionSettings = Schema.Struct({
  /** Compact automatically before a model call whose prompt passes the threshold. On by default: without it a long thread fails once it outgrows the window. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Context window in tokens for models neither `contextWindows` nor the model catalog (`models.limits`) knows. Default 200 000. */
  contextWindow: Schema.optionalKey(PositiveCount),
  contextWindows: Schema.optionalKey(Schema.Record(Schema.String, PositiveCount)),
  /** Fraction of the window the estimated prompt may fill before compaction runs. */
  threshold: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0.05, maximum: 1 }))),
  /** User turns kept verbatim at the end of the prompt. */
  keepRecentTurns: Schema.optionalKey(PositiveCount),
  /** Older tool results longer than this (JSON characters) are pruned before anything is summarized. */
  pruneMinChars: Schema.optionalKey(PositiveCount),
  /** Characters kept from the start of a pruned result, cut back to a line end. Default 4096; 0 with pruneTailChars 0 drops the whole result. */
  pruneHeadChars: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Characters kept from the end of a pruned result, cut forward to a line start. Default 1024. */
  pruneTailChars: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** List the skills loaded before a summary under it, so the agent does not reload them. Default on: a few tokens. */
  keepLoadedSkills: Schema.optionalKey(Schema.Boolean),
  /** Model that writes summaries; defaults to the turn's model. */
  model: Schema.optionalKey(PickedModel),
})
export type CompactionSettings = typeof CompactionSettings.Type

/**
 * The memory digest included in every system prompt. On when the memory plugin is loaded: it is bounded, and without it
 * the agent cannot see notes that a future thread would otherwise have to rediscover.
 */
const MemorySettings = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Byte budget for the digest block. */
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 128, maximum: 8_000 }))),
})
type MemorySettings = typeof MemorySettings.Type

/** How `agent.steer { mode: 'now' }` treats a tool call in flight. */
const SteeringSettings = Schema.Struct({
  /**
   * Operations a `now` steer may cancel while they run, besides every query (reads are always safe to cut). A mutation
   * not listed here finishes first; tool calls the step had not started yet are skipped either way.
   */
  interruptibleTools: Schema.optionalKey(Schema.Array(Schema.String)),
})
type SteeringSettings = typeof SteeringSettings.Type

/** Plugin configuration (`plugins.builtin.agent-loop.config` once the runtime lists it). */
export const AgentLoopSettings = Schema.Struct({
  /** How `agent.steer { mode: 'now' }` treats a tool call in flight: which operations a `now` steer may cancel. */
  steering: Schema.optionalKey(SteeringSettings).annotate({
    description: "How `agent.steer { mode: 'now' }` treats a tool call in flight: which operations a `now` steer may cancel.",
  }),
  agents: Schema.optionalKey(Schema.Array(AgentDefinition)),
  /** The agent `agent.run` uses without `agent`. Defaults to `default`, which exists even when `agents` does not list it. */
  defaultAgent: Schema.optionalKey(Schema.String).annotate({
    description: 'The agent `agent.run` uses without `agent`. Defaults to `default`, which exists even when `agents` does not list it.',
  }),
  /** The default agent's own model: the installation's first usable one, picked at setup. */
  defaultModel: Schema.optionalKey(PickedModel).annotate({
    description: 'The model the default agent (@default) runs on; every other agent names its own (`mao agents save --agent.model`).',
  }),
  /**
   * How much the model may think before it answers. `low` is the cheapest and fastest, `medium` balances, `high` spends
   * the most output tokens and time on reasoning. Unset sends no effort, so the provider's own default applies.
   */
  reasoningEffort: Schema.optionalKey(ReasoningEffort).annotate({
    description:
      'How much the model may think before it answers: low is cheapest and fastest, medium balances, high spends the most output tokens and time. Unset sends no effort and the provider decides.',
  }),
  /** Model calls per run before the loop stops; unset: no cap; use budgets to limit spend. Agents may set their own. */
  maxSteps: Schema.optionalKey(PositiveCount).annotate({
    description: 'Model calls per run before the loop stops; unset: no cap; use budgets to limit spend. Agents may set their own.',
  }),
  /** How the tool catalog reaches the model for agents that set no `deferred` of their own. Default `auto`. */
  deferred: Schema.optionalKey(DeferredMode).annotate({
    description: 'How the tool catalog reaches the model for agents that set no `deferred` of their own. Default `auto`.',
  }),
  compaction: Schema.optionalKey(CompactionSettings),
  memory: Schema.optionalKey(MemorySettings),
  /** `build` (default) or `plan` (read-only); usually set per thread (`agent.mode`, `/plan`). */
  mode: Schema.optionalKey(AgentMode).annotate({ description: '`build` (default) or `plan` (read-only); usually set per thread (`agent.mode`, `/plan`).' }),
  /**
   * Model id pattern (`*` matches anything: `openai/*`, `*codex*`) → edit format, first match wins. Replaces the default
   * `{ 'openai/*': 'patch' }`; models that match nothing get `both`.
   */
  editFormats: Schema.optionalKey(Schema.Record(Schema.String, EditFormat)).annotate({
    description:
      "Model id pattern (`*` matches anything: `openai/*`, `*codex*`) → edit format, first match wins. Replaces the default `{ 'openai/*': 'patch' }`; models that match nothing get `both`.",
  }),
  /** Prompt caching: the frozen per-thread prefix and the provider breakpoints (`models.invoke { cache }`). */
  promptCache: Schema.optionalKey(PromptCacheSettings).annotate({
    description: 'Prompt caching: the frozen per-thread prefix and the provider breakpoints (`models.invoke { cache }`).',
  }),
  toolConcurrency: Schema.optionalKey(PositiveCount).annotate({
    description: 'Maximum concurrent read-only tools in a model step. Default 8; set to 1 to run every tool sequentially.',
  }),
  /** How many times per turn a stop check (`agent.stopCheck`, e.g. a Stop hook) may keep a turn going. Default 3; 0 turns it off. */
  maxStopContinues: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'How many times per turn a stop check (`agent.stopCheck`, e.g. a Stop hook) may keep a turn going. Default 3; 0 turns it off.',
  }),
  /** The line under each turn and the time of each tool call (`turns.summary`, `turns.timing`); a summary model is off until set. */
  turnSummary: Schema.optionalKey(TurnSummaryOptions).annotate({
    description: 'The line under each turn and the time of each tool call (`turns.summary`, `turns.timing`); a summary model is off until set.',
  }),
  /** Questions agents ask the user and wait for (`questions.ask`). On by default; `{ enabled: false }` removes them. */
  questions: Schema.optionalKey(QuestionsOptions).annotate({
    description: 'Questions agents ask the user and wait for (`questions.ask`). On by default; `{ enabled: false }` removes them.',
  }),
  /**
   * A model step a rate limit, an overload, a provider or network error or a quota with a known reset stopped: the run
   * waits with a visible countdown and tries again, the provider's retry-after first, else exponential backoff from
   * `baseDelaySeconds` capped at `maxWaitSeconds`; after `maxAttempts`, or for a wait longer than `maxWaitSeconds`, it
   * parks as resumable. Defaults 8 attempts, 600 s, 5 s; `maxAttempts: 0` turns it off and the step fails as before.
   */
  modelRetry: Schema.optionalKey(
    Schema.Struct({
      maxAttempts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      maxWaitSeconds: Schema.optionalKey(PositiveCount),
      baseDelaySeconds: Schema.optionalKey(PositiveCount),
    }),
  ).annotate({
    description:
      'When a rate limit, an overload or a quota with a known reset stops a model step, the run waits with a countdown and retries: maxAttempts tries (default 8; 0 turns it off and the turn fails as before), never waiting longer than maxWaitSeconds (default 600) before it parks as resumable; backoff starts at baseDelaySeconds (default 5).',
  }),
  /** The thread message queue (`agent.queue.*`): sent one per turn after the running turn completes. On by default. */
  queue: Schema.optionalKey(Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) })).annotate({
    description:
      'The thread message queue (`agent.queue.*`): messages sent one per turn after the running turn completes. On by default; `{ enabled: false }` removes it.',
  }),
})
export type AgentLoopSettings = typeof AgentLoopSettings.Type
