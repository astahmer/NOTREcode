import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, Option, Schema } from 'effect'
import { AgentMode, ThreadModelRoute } from './contracts.ts'
import { CompactionSettings, DeferredMode } from './settings-contracts.ts'
import type { ResolvedAgent, ResolvedCompaction, Settings } from './settings.ts'

/**
 * The agent-loop settings a thread may override (`notre config set agent-loop.<field> <value> --thread <id>`), read per
 * turn through `config.resolve`. Only the thread's own value counts: the plugin's generation already holds the project
 * and installation values, and a kernel without `config.resolve` keeps them. The retired `defaultAgent` stays listed, unread,
 * so a thread that saved one before still takes writes.
 */
const fields = ['agent', 'defaultAgent', 'defaultModel', 'modelRoute', 'reasoningEffort', 'deferred', 'compaction', 'mode'] as const

interface ThreadOverrides {
  readonly agent: Option.Option<string>
  readonly model: Option.Option<string>
  readonly route: Option.Option<ThreadModelRoute>
  readonly deferred: Option.Option<DeferredMode>
  readonly compaction: Option.Option<CompactionSettings>
  readonly mode: Option.Option<AgentMode>
}

const overridesOf = (threadId: string) =>
  Effect.all(
    {
      agent: resolveSetting({ key: 'agent-loop.agent', threadId, schema: Schema.String, threadOnly: true }),
      model: resolveSetting({ key: 'agent-loop.defaultModel', threadId, schema: Schema.String, threadOnly: true }),
      route: resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: ThreadModelRoute, threadOnly: true }),
      deferred: resolveSetting({ key: 'agent-loop.deferred', threadId, schema: DeferredMode, threadOnly: true }),
      compaction: resolveSetting({ key: 'agent-loop.compaction', threadId, schema: CompactionSettings, threadOnly: true }),
      mode: resolveSetting({ key: 'agent-loop.mode', threadId, schema: AgentMode, threadOnly: true }),
    },
    { concurrency: 'unbounded' },
  ).pipe(Effect.withSpan('agent thread settings', { attributes: { threadId } }))

/** The agent as this thread runs it: its deferred-tools mode replaced when the thread sets one. */
const agentFor = (agent: ResolvedAgent, overrides: ThreadOverrides): ResolvedAgent =>
  Option.match(overrides.deferred, { onNone: () => agent, onSome: mode => ({ ...agent, deferral: { ...agent.deferral, mode } }) })

/** A thread's `compaction` replaces the plugin's whole (like a project's built-in config does). */
const compactionFor = (settings: Settings, overrides: ThreadOverrides): ResolvedCompaction =>
  Option.match(overrides.compaction, { onNone: () => settings.compaction, onSome: settings.compactionOf })

/**
 * The reasoning effort a turn asks the provider for: the thread's own `agent-loop.reasoningEffort`, else the project's
 * or the installation's. Unlike the fields above there is no value in the plugin's generation to fall back on (the loop
 * has no default effort) and an unset effort must send none at all, so one read resolves every layer.
 */
const reasoningEffortFor = (threadId: string) =>
  Effect.map(resolveSetting({ key: 'agent-loop.reasoningEffort', threadId, schema: ReasoningEffort }), Option.getOrUndefined)

/**
 * The route a thread a person starts with no choice of its own runs on: `agent-loop.modelRoute` set above the thread (the
 * picker's "Use for new threads" writes the installation's). Read apart from `overrides`, which keeps only the thread's
 * own value.
 */
const startRoute = Effect.map(resolveSetting({ key: 'agent-loop.modelRoute', schema: ThreadModelRoute }), Option.getOrUndefined)

/** The thread's mode: its own `agent-loop.mode`, else the plugin's. */
const modeFor = (settings: Settings, overrides: ThreadOverrides): AgentMode => Option.getOrElse(overrides.mode, () => settings.mode)

export class ThreadSettings {
  static readonly modeFor = modeFor
  static readonly reasoningEffortFor = reasoningEffortFor
  /** Top-level agent-loop fields a thread may set: the built-in entry's `threadSettings`. */
  static readonly fields = fields
  /** The fields only a thread may set: no installation or project picks them for every thread. */
  static readonly threadOnlyFields = ['agent'] as const
  static readonly overrides = overridesOf
  static readonly startRoute = startRoute
  static readonly agentFor = agentFor
  static readonly compactionFor = compactionFor
}
