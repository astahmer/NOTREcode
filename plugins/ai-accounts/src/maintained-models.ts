/**
 * The model ids each subscription CLI offers, kept by hand: what a picker lists while no read of that CLI's own catalog
 * answered, so a person with a Claude Code, Codex, OpenCode, Copilot or Vibe login nobody read or ran yet still picks a
 * real model instead of an empty list. A new model needs no change here: a read the CLI answers (Copilot's ACP session
 * included), or the cache Codex and Vibe keep after a run, replaces the list whole (`discovered`); these stay
 * `configured`, never `discovered`. `cli.<kind>.models` replaces a kind's list and `cli.<kind>.extraModels` adds to it.
 *
 * Keeping it current: each list names where its ids were read and when. Refresh a list from the same source, keep the
 * exact spelling the CLI's `--model` takes, and leave out what the CLI's own picker does not offer (embeddings, hidden
 * models, decision models). An id a CLI refuses only fails the turn that asked for it, with the CLI's own message.
 */
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import type { AccountKind } from './contracts.ts'

type CliKind = Exclude<AccountKind, 'api'>

/** What a model id nobody listed efforts for is offered: the levels every model that takes an effort has. */
const commonEfforts = ['low', 'medium', 'high'] as const satisfies ReadonlyArray<ReasoningEffort>
const toMax = [...commonEfforts, 'xhigh', 'max'] as const satisfies ReadonlyArray<ReasoningEffort>
const toUltra = [...toMax, 'ultra'] as const satisfies ReadonlyArray<ReasoningEffort>

export const maintainedModelIds = {
  /**
   * `claude --help` (Claude Code 2.1.355): `--model` takes "an alias for the latest model (e.g. 'fable', 'opus', or
   * 'sonnet') or a model's full name"; https://code.claude.com/docs/en/model-config adds `haiku`. The aliases follow
   * each new release on their own; the full names are the current ones of each tier (its `initialize` model list, read 2026-12-22).
   */
  claude: ['opus', 'sonnet', 'haiku', 'fable', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
  /** `codex app-server` `model/list`, its visible models (codex-cli 0.177.4, read 2026-12-13). */
  codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'],
  /**
   * The OpenCode Go gateway's chat models (`GET https://opencode.ai/inference/go/openai/v1/models`, `type: "chat"`, read
   * 2026-12-06), as `opencode models` names them: `opencode-go/<id>`.
   */
  opencode: [
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/deepseek-v4-pro',
    'opencode-go/glm-5.4',
    'opencode-go/glm-5.3',
    'opencode-go/glm-5.3-flash',
    'opencode-go/kimi-k3.1-pro',
    'opencode-go/kimi-k3',
    'opencode-go/qwen4-max',
    'opencode-go/qwen3.8-max',
    'opencode-go/qwen3.8-flash',
    'opencode-go/qwen3.7-plus',
    'opencode-go/minimax-m4',
    'opencode-go/minimax-m3.1-flash',
    'opencode-go/minimax-m3',
    'opencode-go/mimo-v2.6-pro',
    'opencode-go/mimo-v2.6-flash',
    'opencode-go/gpt-6-luna',
    'opencode-go/gpt-5.6-luna',
    'opencode-go/claude-haiku-5-5',
    'opencode-go/gemini-4-argon',
    'opencode-go/grok-4.7',
    'opencode-go/hy4',
    'opencode-go/hy4-preview',
    'opencode-go/hy4-flash',
    'opencode-go/hy3',
    'opencode-go/longcat-2.5',
    'opencode-go/step-5',
    'opencode-go/muse-spark-1.3-contributor',
    'opencode-go/muse-spark-1.2-contributor',
    'opencode-go/beam-contributor',
    'opencode-go/iceman-contributor-free',
    'opencode-go/subq-savant-1.4-free',
  ],
  /**
   * The models GitHub lists for Copilot CLI (github/docs `data/tables/copilot/model-supported-clients.yml`, `cli: true`,
   * read 2026-12-06), spelled as `copilot --model` takes them: the display name lowercased, words joined by hyphens.
   */
  copilot: [
    'claude-sonnet-5.5',
    'claude-opus-5.5',
    'claude-haiku-5.5',
    'claude-fable-5.2',
    'claude-sonnet-5',
    'claude-sonnet-4.6',
    'claude-opus-4.8',
    'claude-haiku-4.5',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-6-astra',
    'gpt-5.6-sol',
    'gpt-5.6-luna',
    'gpt-5.3-codex',
    'gemini-4-argon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-3.8-flash',
    'grok-4.7',
    'kimi-k3',
  ],
  /**
   * The models `agy models` printed for an Antigravity plan (Antigravity CLI 1.6.2, read 2026-12-28). It prints one id per
   * reasoning level (`gemini-4-neon-high`); `--model` takes the id without it, and `antigravityEfforts` keeps the levels.
   */
  antigravity: [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ],
  /**
   * Vibe's built-in chat models on Mistral's API (https://docs.mistral.ai/vibe/code/cli/configuration, "Providers and
   * models", read 2026-12-06), plus the one this harness asks for by default (`agent-runtimes`' `vibeDefaultModel`), and
   * Mistral 5 Flash and Nano as Vibe 3.2's own model list names them (2026-12-18), before the docs list them.
   */
  vibe: ['mistral-5-0-flash', 'mistral-5-0-nano', 'mistral-large-4-0', 'mistral-medium-latest', 'zai-glm-5-3', 'zai-glm-5-3-flash', 'deepseek-v4-1-flash-1017'],
} satisfies Readonly<Record<CliKind, ReadonlyArray<string>>>

/**
 * The aliases in `maintainedModelIds` and the exact id each resolves to with the same kept list, so a picker shows one
 * row per model before any read answers. A read the CLI answers brings its own (Claude Code's `resolvedModel`).
 */
export const maintainedAliases = {
  claude: { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' },
} satisfies Partial<Readonly<Record<CliKind, Readonly<Record<string, string>>>>>

/**
 * The reasoning efforts each kept id takes, for as long as no read of its CLI says (a read brings its own, per model).
 * Codex: the `supported_reasoning_levels` of its model cache (codex-cli 0.179.0, read 2026-12-22).
 */
const codexEfforts = new Map<string, ReadonlyArray<ReasoningEffort>>([
  ['gpt-6.3-astra', [...toUltra, 'persistent']],
  ['gpt-6.2-sol', toUltra],
  ['gpt-6.2-astra', toUltra],
  ['gpt-6.1-terra', toUltra],
  ['gpt-6.1-sol', toUltra],
  ['gpt-6-astra', toUltra],
  ['gpt-6-sol', toUltra],
  ['gpt-6-luna', toMax],
  ['gpt-5.6-luna', toMax],
])

const lowHighMax = ['low', 'high', 'max'] as const satisfies ReadonlyArray<ReasoningEffort>

/** Vibe: the `parameters.reasoning` of its model cache (Vibe 3.2.1, read 2026-12-22). */
const vibeEfforts = new Map<string, ReadonlyArray<ReasoningEffort>>([
  ['mistral-5-0-flash', lowHighMax],
  ['mistral-5-0-nano', lowHighMax],
  ['mistral-large-4-0', commonEfforts],
  ['mistral-medium-latest', ['off', 'high']],
  ['zai-glm-5-3', lowHighMax],
  ['zai-glm-5-3-flash', lowHighMax],
  ['deepseek-v4-1-flash-1017', ['off', ...lowHighMax]],
])

/**
 * Antigravity: the levels every `agy models` read so far printed an id for, per model (Antigravity CLI 1.5.32, read
 * 2026-12-19, and 1.6.2, read 2026-12-28), so a level an installed agy may lack is offered only once its own list was
 * read: 1.6.2 added `xhigh` on Neon and Hydrogen, and `low` on Opus. Only 1.6.2 lists Helium. The orchestrators have none.
 */
const antigravityEfforts = new Map<string, ReadonlyArray<ReasoningEffort>>([
  ['gemini-4-neon', commonEfforts],
  ['gemini-4-carbon', commonEfforts],
  ['gemini-helium', [...commonEfforts, 'xhigh']],
  ['gemini-4-hydrogen', commonEfforts],
  ['claude-opus-5-5', ['medium', 'high']],
  ['claude-sonnet-5-5', commonEfforts],
])

/** OpenCode: the levels `opencode acp` names per OpenCode Go model (OpenCode 2.4.4, read 2026-12-22). */
const opencodeGoEfforts = new Map<string, ReadonlyArray<ReasoningEffort>>([
  ['opencode-go/deepseek-v4.1-flash', lowHighMax],
  ['opencode-go/deepseek-v4-pro', ['high', 'max']],
  ['opencode-go/glm-5.4', lowHighMax],
  ['opencode-go/glm-5.3', lowHighMax],
  ['opencode-go/glm-5.3-flash', lowHighMax],
  ['opencode-go/kimi-k3.1-pro', lowHighMax],
  ['opencode-go/kimi-k3', ['max']],
  ['opencode-go/qwen4-max', ['off', 'low', 'high', 'xhigh']],
  ['opencode-go/qwen3.8-max', ['off', 'low', 'medium', 'xhigh']],
  ['opencode-go/qwen3.8-flash', ['off', 'low', 'medium', 'xhigh']],
  ['opencode-go/qwen3.7-plus', ['off', 'high', 'max']],
  ['opencode-go/minimax-m4', toMax],
  ['opencode-go/minimax-m3.1-flash', toMax],
  ['opencode-go/minimax-m3', ['off']],
  ['opencode-go/gpt-6-luna', ['off', ...toMax]],
  ['opencode-go/gpt-5.6-luna', ['off', ...toMax]],
  ['opencode-go/claude-haiku-5-5', ['off', ...toMax]],
  ['opencode-go/gemini-4-argon', commonEfforts],
  ['opencode-go/grok-4.7', [...commonEfforts, 'xhigh']],
  ['opencode-go/hy4', ['off', 'high']],
  ['opencode-go/hy4-flash', ['off', 'high']],
  ['opencode-go/step-5', toMax],
  ['opencode-go/beam-contributor', toMax],
  ['opencode-go/subq-savant-1.4-free', lowHighMax],
])

/**
 * The efforts AI accounts keeps for a CLI's model. Claude Code's `initialize` lists `low` to `max` for every model it
 * offers (2.1.354, read 2026-12-22). An OpenCode or Vibe model nobody listed levels for offers none: a level is that
 * model's own there. Copilot's runtime passes no effort. An Antigravity id that names its level (`gemini-4-neon-high`, from
 * an older pick or a setting) offers none.
 */
export const maintainedEffortsOf = (kind: CliKind, id: string): ReadonlyArray<ReasoningEffort> => {
  switch (kind) {
    case 'claude':
      return maintainedModelIds.claude.includes(id) ? toMax : commonEfforts
    case 'codex':
      return codexEfforts.get(id) ?? commonEfforts
    case 'vibe':
      return vibeEfforts.get(id) ?? []
    case 'opencode':
      return opencodeGoEfforts.get(id) ?? []
    case 'antigravity':
      return antigravityEfforts.get(id) ?? []
    default:
      return []
  }
}
