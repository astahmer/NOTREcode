import { AgentRoute, AgentTone } from '@notrecode/agent-loop/contracts'
import { defineOperation } from '@notrecode/kernel/operation'
import { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { Schema } from 'effect'
import { agentGlyphNames, AgentTemplate } from './options.ts'

export { agentGlyphNames, AgentTemplate }

/**
 * The agent directory's contracts, ported from `@dshfiles/agents` `src/agent.ts` (MIT, 0.1.0): an agent is a saved
 * `@handle` with a name, a glyph, a colour, a brief, a model and a tool preset. The directory reads agents through the
 * loop's own `agents.list` / `agents.get` and writes them as the loop's configuration (`agent-loop.agents`), so an agent
 * saved here is the agent `agent.run { agent }` runs and the one `@agent:<handle>` mentions resolve.
 */

/** A mentionable handle: lowercase, starting with a letter, at most 32 characters (DSH's rule). */
const AgentHandle = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)).annotate({
  description: 'The agent’s @handle without the @: lowercase letters, digits and dashes (`notre agents list` names them).',
})

/** The loop's own agent, always present; it may be edited and disabled, never removed. */
export const builtInHandle = 'default'

export const AgentGlyph = Schema.Literals(['', ...agentGlyphNames])
export type AgentGlyph = typeof AgentGlyph.Type

export const agentLimits = {
  name: 60,
  description: 200,
  instructions: 8_000,
  /** Newest threads kept per agent; an older row is pruned so one agent cannot grow the table without bound. */
  threads: 50,
  /** Newest history rows kept per agent. */
  events: 200,
} as const

/**
 * Everything a person or an agent decides about an agent; usage (threads, events) is the directory's own record. Only
 * `handle` is required: a field left out keeps its saved value (a new agent: its default), so `notre agents save
 * --agent.handle reviewer --agent.reasoning-effort high` changes the effort alone. `null`, `''` and `enabled: true` are
 * the defaults and clear a saved value.
 */
export const AgentDraft = Schema.Struct({
  handle: AgentHandle,
  /** What lists, the `@` menu and mention cards show; default: the handle. */
  name: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(agentLimits.name)).annotate({
      description: 'The name shown in the agent list and the @ menu.',
    }),
  ),
  glyph: Schema.optionalKey(AgentGlyph.annotate({ description: 'The icon on the agent’s tile; empty draws its first letter.' })),
  /** One of six identity slots the theme paints; `null` follows the slot the handle hashes to. */
  tone: Schema.optionalKey(Schema.NullOr(AgentTone).annotate({ description: 'The tile’s colour, 1 to 6; null returns to the default for the handle.' })),
  description: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(agentLimits.description)).annotate({ description: 'One line under the name in the agent list.' }),
  ),
  /** The standing brief: it follows the system prompt of every turn the agent runs. */
  instructions: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(agentLimits.instructions)).annotate({
      description: 'The brief added after the system prompt on every turn the agent runs.',
    }),
  ),
  /** A model id (`provider/model`); an agent the native loop runs cannot be saved without one. */
  model: Schema.optionalKey(
    Schema.NullOr(Schema.NonEmptyString).annotate({
      description:
        'The model it runs on (`provider/model`, `notre models list`); an agent the native loop runs needs one, so null is refused unless an agent CLI runs it.',
    }),
  ),
  /** Who pays for `model` (`notre accounts list`): an id, or several as `{ ids, order, rest }`; `null` is any account. */
  account: Schema.optionalKey(
    Schema.NullOr(AccountChoice).annotate({
      description:
        'Who pays for its model (`notre accounts list`): an account id; or several as JSON {"ids":[…],"order":"listed"|"best","rest":"stop"|"any"}; null lets any usable account pay, best first.',
    }),
  ),
  /** The routes its turns move to, in order, when its model fails in a retryable way; `[]` clears them. */
  fallbacks: Schema.optionalKey(
    Schema.Array(AgentRoute).annotate({
      description:
        'Models its turns move to in order when its own model is rate-limited, down or its accounts are spent: a list of fallback routes, each with `model`, `account` and the `harness` (an agent CLI id), and `enabled: false` skips one. A route naming an agent CLI runs on that CLI once no native route before it can.',
    }),
  ),
  /** `null` asks the provider for its own default effort. */
  reasoningEffort: Schema.optionalKey(
    Schema.NullOr(ReasoningEffort).annotate({ description: 'Its reasoning effort when a run names none; null uses the model default.' }),
  ),
  /** An agent preset id (`agentPresets.list`); `null` runs the host default. */
  preset: Schema.optionalKey(
    Schema.NullOr(Schema.NonEmptyString).annotate({ description: 'The tool preset it runs with (`notre presets list`); null uses the installation default.' }),
  ),
  /** The external runtime that runs its turns; `null` returns it to the native loop. */
  harness: Schema.optionalKey(
    Schema.NullOr(Schema.NonEmptyString).annotate({
      description: 'The agent CLI that runs its turns (`claude-code`, `codex`, `opencode`…); null runs it on NOTREcode’s own loop.',
    }),
  ),
  /** `false`: the `@` menu and mentions leave it out. */
  enabled: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Whether the @ menu and mentions reach it.' })),
})
export type AgentDraft = typeof AgentDraft.Type

/** One thread an agent ran in: a real row, so the list and its count survive a restart. */
export const AgentThread = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  startedAt: Schema.Number,
  lastRunAt: Schema.Number,
})
export type AgentThread = typeof AgentThread.Type

export const AgentEventKind = Schema.Literals(['created', 'edited', 'enabled', 'disabled', 'removed', 'thread'])
export type AgentEventKind = typeof AgentEventKind.Type

/** One line of an agent's history: what changed and when; `detail` names the fields or the thread, never a payload. */
export const AgentEvent = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  kind: AgentEventKind,
  detail: Schema.String,
  threadId: Schema.NullOr(Schema.String),
})
export type AgentEvent = typeof AgentEvent.Type

export class AgentUnknown extends Schema.TaggedError<AgentUnknown>()('AgentUnknown', {
  handle: Schema.String,
  known: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class AgentHandleTaken extends Schema.TaggedError<AgentHandleTaken>()('AgentHandleTaken', {
  handle: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class AgentBuiltIn extends Schema.TaggedError<AgentBuiltIn>()('AgentBuiltIn', {
  handle: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A template that does not exist, or none of whose routes this install can call; `hint` names the accounts or slots to set up. */
export class AgentTemplateFailure extends Schema.TaggedError<AgentTemplateFailure>()('AgentTemplateFailure', {
  template: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A native agent saved with no model: its turns would have nothing to run on, so the save is refused. */
export class AgentModelRequired extends Schema.TaggedError<AgentModelRequired>()('AgentModelRequired', {
  handle: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * An agent an external harness (a CLI such as codex) runs, saved with no model or one that harness's own catalog does
 * not list: its turns would fall back to the CLI's own default, so the save is refused (owner 2026-12-16, option b).
 */
export class HarnessModelRequired extends Schema.TaggedError<HarnessModelRequired>()('HarnessModelRequired', {
  handle: Schema.String,
  harness: Schema.String,
  model: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The configuration or the history store could not be read or written; `hint` says what to check. */
export class AgentDirectoryFailure extends Schema.TaggedError<AgentDirectoryFailure>()('AgentDirectoryFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const agentsSave = defineOperation({
  id: 'agents.save',
  kind: 'mutation',
  asksAs: 'changes a saved agent',
  description:
    'Creates or edits a saved agent: its name, glyph, colour, description, instructions, model, the account paying for it, its fallback models, reasoning effort, policy (tool preset), the agent CLI that runs it and whether mentions reach it. Writes `agent-loop.agents` in the installation settings, so the next turn that names the agent runs with it; running threads keep the turn they are in. `create: true` refuses a handle that exists; without it an unknown handle is refused, so a typo never creates an agent. An agent the native loop runs is refused without a model. Runs only when the person asked.',
  input: Schema.Struct({
    agent: AgentDraft,
    create: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Create a new agent; refused when the handle exists. Without it an unknown handle is refused.' }),
    ),
    from: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'A template id (`notre agents templates`): fills every field the draft leaves out, and sets the model and fallbacks from the template routes this install can call.',
      }),
    ),
  }),
  output: Schema.Struct({ handle: Schema.String, created: Schema.Boolean, changed: Schema.Array(Schema.String) }),
  error: Schema.Union([AgentUnknown, AgentHandleTaken, AgentModelRequired, HarnessModelRequired, AgentTemplateFailure, AgentDirectoryFailure]),
})

/** One template route as this install sees it: `ready` routes become the agent's model and fallbacks, in order. */
export const TemplateRouteView = Schema.Struct({
  /** The model, or `null` for a slot nobody filled yet. */
  model: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  /** The slot the route comes from, or `null` for a named model. */
  slot: Schema.NullOr(Schema.String),
  state: Schema.Literals(['ready', 'missing', 'unfilled']),
  /** Why it is not ready, with the step that makes it ready; empty when ready. */
  reason: Schema.String,
})
export type TemplateRouteView = typeof TemplateRouteView.Type

export const AgentTemplateView = Schema.Struct({
  ...AgentTemplate.fields,
  routes: Schema.Array(TemplateRouteView),
  /** True when at least one route is ready, so `agents.save { from }` can create the agent. */
  ready: Schema.Boolean,
})
export type AgentTemplateView = typeof AgentTemplateView.Type

export const agentsTemplates = defineOperation({
  id: 'agents.templates',
  kind: 'query',
  description:
    'The roles an agent can be created from (designer, planner, executor, reviewer…): each one’s brief, tool preset, effort and preferred routes in order, with which routes this install can call and, for the others, the account or slot to set up. Create one with agents.save { from }. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(AgentTemplateView),
})

export const agentsRemove = defineOperation({
  id: 'agents.remove',
  kind: 'mutation',
  asksAs: 'removes a saved agent',
  description:
    'Removes a saved agent from `agent-loop.agents` and its list of threads; the threads themselves stay, and `@handle` mentions stop reaching it. The built-in `default` agent cannot be removed (disable it with agents.enable). Runs only when the person asked; `confirm: true` is required.',
  input: Schema.Struct({
    handle: AgentHandle,
    confirm: Schema.Literal(true).annotate({ description: 'Required: removing it clears its saved record and thread list; the threads stay.' }),
  }),
  output: Schema.Struct({ handle: Schema.String, removed: Schema.Literal(true) }),
  error: Schema.Union([AgentUnknown, AgentBuiltIn, AgentDirectoryFailure]),
})

export const agentsEnable = defineOperation({
  id: 'agents.enable',
  kind: 'mutation',
  asksAs: 'switches a saved agent on or off',
  description:
    'Turns a saved agent on or off. An agent that is off is left out of the `@` menu and mentions; a turn that names it explicitly still runs. Runs only when the person asked.',
  input: Schema.Struct({ handle: AgentHandle, enabled: Schema.Boolean.annotate({ description: 'true enables it, false off.' }) }),
  output: Schema.Struct({ handle: Schema.String, enabled: Schema.Boolean }),
  error: Schema.Union([AgentUnknown, AgentDirectoryFailure]),
})

export const agentsThreads = defineOperation({
  id: 'agents.threads',
  kind: 'query',
  description: 'The threads an agent ran in, newest first (at most 50 are kept per agent), with how many there are and when the agent last ran. Read-only.',
  input: Schema.Struct({
    handle: AgentHandle,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: agentLimits.threads })).annotate({ description: 'How many threads to return, newest first.' }),
    ),
  }),
  output: Schema.Struct({ handle: Schema.String, total: Schema.Number, lastUsedAt: Schema.NullOr(Schema.Number), threads: Schema.Array(AgentThread) }),
  error: AgentDirectoryFailure,
})

export const agentsEvents = defineOperation({
  id: 'agents.events',
  kind: 'query',
  description:
    'An agent’s history, newest first: created, edited (which fields), enabled or off, removed, and each thread it started. At most 200 are kept per agent. Read-only.',
  input: Schema.Struct({
    handle: AgentHandle,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: agentLimits.events })).annotate({ description: 'How many events to return, newest first.' }),
    ),
  }),
  output: Schema.Struct({ handle: Schema.String, events: Schema.Array(AgentEvent) }),
  error: AgentDirectoryFailure,
})

export const operations = [agentsSave, agentsRemove, agentsEnable, agentsThreads, agentsEvents, agentsTemplates] as const
