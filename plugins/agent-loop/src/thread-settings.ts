import { Kernel } from '@notrecode/kernel/kernel-service'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, Option, Schema } from 'effect'
import { AgentMode, ThreadModelRoute, agentsGet } from './contracts.ts'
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

type OverrideField = keyof ThreadOverrides

const overrideReads = {
  agent: threadId => resolveSetting({ key: 'agent-loop.agent', threadId, schema: Schema.String, threadOnly: true }),
  model: threadId => resolveSetting({ key: 'agent-loop.defaultModel', threadId, schema: Schema.String, threadOnly: true }),
  route: threadId => resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: ThreadModelRoute, threadOnly: true }),
  deferred: threadId => resolveSetting({ key: 'agent-loop.deferred', threadId, schema: DeferredMode, threadOnly: true }),
  compaction: threadId => resolveSetting({ key: 'agent-loop.compaction', threadId, schema: CompactionSettings, threadOnly: true }),
  mode: threadId => resolveSetting({ key: 'agent-loop.mode', threadId, schema: AgentMode, threadOnly: true }),
} satisfies { readonly [K in OverrideField]: (threadId: string) => Effect.Effect<ThreadOverrides[K], never, Kernel> }

/**
 * The thread's own values of the `fields` asked for, each one `config.resolve`. A caller names only what it reads: a turn
 * asked all six four times though its readers use one to three (144 of about 2,040 calls in six bench turns, 2026-12-25).
 */
const overridesOf = <const K extends OverrideField>(threadId: string, fields: ReadonlyArray<K>): Effect.Effect<Pick<ThreadOverrides, K>, never, Kernel> =>
  Effect.all(Object.fromEntries(fields.map(field => [field, overrideReads[field](threadId)])), { concurrency: 'unbounded' }).pipe(
    // SAFETY: the record holds one read per name in `fields`, and `overrideReads` gives each its `ThreadOverrides` type.
    Effect.map(read => read as Pick<ThreadOverrides, K>),
    Effect.withSpan('agent thread settings', { attributes: { threadId, fields: fields.join(',') } }),
  )

/** The agent as this thread runs it: its deferred-tools mode replaced when the thread sets one. */
const agentFor = (agent: ResolvedAgent, overrides: Pick<ThreadOverrides, 'deferred'>): ResolvedAgent =>
  Option.match(overrides.deferred, { onNone: () => agent, onSome: mode => ({ ...agent, deferral: { ...agent.deferral, mode } }) })

/** A thread's `compaction` replaces the plugin's whole (like a project's built-in config does). */
const compactionFor = (settings: Settings, overrides: Pick<ThreadOverrides, 'compaction'>): ResolvedCompaction =>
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
const modeFor = (settings: Settings, overrides: Pick<ThreadOverrides, 'mode'>): AgentMode => Option.getOrElse(overrides.mode, () => settings.mode)

interface SavedAgent {
  readonly profile: string
  /** The agent's own model an ordinary turn on its CLI names, when the thread's stored route does not already name one. */
  readonly model?: string
}

/**
 * The saved agent a turn on `cli` runs as (`agent-loop.agent`, thread-only) with the model an ordinary turn names: none
 * when the thread set none, the agent is gone (`AgentNotFound`), is a CLI itself (`external: true`), runs on another CLI
 * harness, or is the default agent without a harness. A bound agent (`harness === cli`) names its own model unless the
 * thread route (`agent-loop.modelRoute`) names a model of `cli` (a default agent's foreign model is not named); a
 * no-harness agent names its own `<cli>/…` model only when the thread stores neither a route nor its own
 * `agent-loop.defaultModel` (both thread-only). Any other `agents.get` failure keeps the profile with no model; never
 * fails.
 */
const savedAgentFor = Effect.fn('saved agent read')(function* (threadId: string, cli: string): Effect.fn.Return<Option.Option<SavedAgent>, never, Kernel> {
  const agent = yield* resolveSetting({ key: 'agent-loop.agent', threadId, schema: Schema.String, threadOnly: true })
  if (Option.isNone(agent)) return Option.none<SavedAgent>()
  const kernel = yield* Kernel
  const read = yield* kernel.invoke(agentsGet, { id: agent.value }).pipe(
    Effect.map(info => ({ kind: 'found' as const, info })),
    Effect.catchTag('AgentNotFound', () => Effect.succeed({ kind: 'deleted' as const })),
    Effect.catchCause(() => Effect.succeed({ kind: 'failed' as const })),
  )
  if (read.kind === 'deleted') return Option.none<SavedAgent>()
  if (read.kind === 'failed') return Option.some({ profile: agent.value })
  const found = read.info
  if (found.external === true) return Option.none<SavedAgent>()
  if (found.harness !== undefined && found.harness !== null && found.harness !== cli) return Option.none<SavedAgent>()
  if (found.isDefault && (found.harness === undefined || found.harness === null)) return Option.none<SavedAgent>()
  const own = found.model
  let model: string | undefined
  if (own !== null) {
    if (found.harness === cli) {
      const route = yield* resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: ThreadModelRoute, threadOnly: true })
      const routed = Option.getOrUndefined(Option.map(route, entry => entry.model))
      if (routed === undefined ? own.startsWith(`${cli}/`) || !found.isDefault : own.startsWith(`${cli}/`) && !routed.startsWith(`${cli}/`)) model = own
    } else if (own.startsWith(`${cli}/`)) {
      const route = yield* resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: ThreadModelRoute, threadOnly: true })
      if (Option.isNone(route)) {
        const threadModel = yield* resolveSetting({ key: 'agent-loop.defaultModel', threadId, schema: Schema.String, threadOnly: true })
        if (Option.isNone(threadModel)) model = own
      }
    }
  }

  return Option.some(model === undefined ? { profile: agent.value } : { profile: agent.value, model })
})

export class ThreadSettings {
  static readonly modeFor = modeFor
  static readonly reasoningEffortFor = reasoningEffortFor
  static readonly savedAgentFor = savedAgentFor
  /** Top-level agent-loop fields a thread may set: the built-in entry's `threadSettings`. */
  static readonly fields = fields
  /** The fields only a thread may set: no installation or project picks them for every thread. */
  static readonly threadOnlyFields = ['agent'] as const
  static readonly overrides = overridesOf
  static readonly startRoute = startRoute
  static readonly agentFor = agentFor
  static readonly compactionFor = compactionFor
}
