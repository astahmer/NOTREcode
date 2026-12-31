import { defineOperation } from '@notrecode/kernel/operation'
import { compilePattern } from '@notrecode/kernel/pattern'
import { Effect, Option, Schema } from 'effect'

/**
 * A call a preset refuses while the tool stays offered: `tool` is an operation id or `prefix.*`, `match` a regular
 * expression over the call's input as JSON (empty: every call). The refusal the model reads names `reason` and `grant`,
 * the step a person takes to allow it.
 */
const PresetCallRule = Schema.Struct({
  tool: Schema.String,
  match: Schema.String,
  /** Exempt a matching top-level file path from this refusal. */
  unlessPath: Schema.optionalKey(Schema.NonEmptyString),
  reason: Schema.String,
  grant: Schema.String,
})

/**
 * Which tools a preset leaves the agent: `allow` (`null`: every tool the agent has) narrowed by `deny`. Patterns are
 * operation ids or `prefix.*`. A policy only filters what the agent already has; it never adds a tool. `rules` refuse
 * single calls of a tool the agent keeps (absent: none).
 */
export const PresetToolPolicy = Schema.Struct({
  allow: Schema.NullOr(Schema.Array(Schema.String)),
  deny: Schema.Array(Schema.String),
  rules: Schema.optionalKey(Schema.Array(PresetCallRule)),
})
export type PresetToolPolicy = typeof PresetToolPolicy.Type

/**
 * What the agent loop takes from a thread's preset, resolved at turn start: the role prompt appended to the agent's
 * system prompt, the model when nobody named one, the tool policy, and limits that may only tighten the agent's own
 * (`approvals: 'ask'` asks before every change; `maxSteps` caps the agent's).
 */
export const PresetOverlay = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  instructions: Schema.String,
  model: Schema.NullOr(Schema.String),
  tools: PresetToolPolicy,
  approvals: Schema.Literals(['inherit', 'ask']),
  /** `shared` (default) keeps every note; `own` scopes the memory digest and search to this preset's `role:<id>` notes. */
  memory: Schema.Literals(['shared', 'own']),
  maxSteps: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
})
export type PresetOverlay = typeof PresetOverlay.Type

export const PresetResolution = Schema.Struct({
  threadId: Schema.NullOr(Schema.String),
  /** `null`: no preset applies and the thread runs exactly as without the presets plugin. */
  preset: Schema.NullOr(PresetOverlay),
  /**
   * `thread`: the thread's own preset; `agent`: the one the thread's agent names (the thread chose none); `default`: the
   * installation's (or project's) default; `opted-out`: the thread chose no preset, even though a default may exist;
   * `none`: nothing is chosen anywhere.
   */
  selectedBy: Schema.Literals(['thread', 'agent', 'default', 'opted-out', 'none']),
  /** Where the preset was read from: `home`, `project`, `config` or `builtin`. */
  source: Schema.NullOr(Schema.String),
})
export type PresetResolution = typeof PresetResolution.Type

export class PresetResolveFailed extends Schema.TaggedError<PresetResolveFailed>()('PresetResolveFailed', {
  preset: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The preset a thread's next turn runs with. Defined here, implemented by a presets plugin (`@notrecode/agent-presets`):
 * the loop asks it at `agent.run` when an implementation is loaded, and a thread bound to a preset that no longer
 * resolves fails the turn instead of silently running without the preset's limits.
 */
export const agentPresetsResolve = defineOperation({
  id: 'agentPresets.resolve',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The agent preset a thread's next turn runs with (its own, else the installation default), as the agent loop applies it: role prompt, model, tool policy, approvals and step cap. Read-only.",
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    /** The preset the thread's agent names: it wins over the default, never over the thread's own choice. */
    agentPreset: Schema.optionalKey(
      Schema.String.annotate({ description: 'The preset the thread’s agent names; it wins over the default, never over the thread’s own choice.' }),
    ),
  }),
  output: PresetResolution,
  error: PresetResolveFailed,
})

const matches = (pattern: string, operationId: string) => (pattern.endsWith('.*') ? operationId.startsWith(pattern.slice(0, -1)) : pattern === operationId)

const permits = (policy: PresetToolPolicy, operationId: string): boolean =>
  (policy.allow === null || policy.allow.some(pattern => matches(pattern, operationId))) && !policy.deny.some(pattern => matches(pattern, operationId))

/** The list part only: null allow and empty deny means there is no list. */
const hasList = (policy: PresetToolPolicy): boolean => policy.allow !== null || policy.deny.length > 0

/** Refuse the first matching call. An unreadable rule must never let its tool through. */
const ruleRefusal = Effect.fnUntraced(function* (preset: { id: string; tools: PresetToolPolicy }, operationId: string, input: Schema.Json) {
  let text: string | undefined
  for (const rule of preset.tools.rules ?? []) {
    if (!matches(rule.tool, operationId)) continue
    const refusal = `preset ${preset.id} refuses this ${operationId} call: ${rule.reason}. It was not run; do not retry it. To allow it, the person can: ${rule.grant}`
    const denied = yield* Effect.gen(function* () {
      if (rule.match !== '') {
        text ??= JSON.stringify(input) ?? ''
        const pattern = yield* compilePattern(rule.match)
        if (!pattern.test(text)) return undefined
      }
      if (rule.unlessPath !== undefined && typeof input === 'object' && input !== null && 'path' in input && typeof input.path === 'string') {
        const exception = yield* compilePattern(rule.unlessPath)
        if (!input.path.split('/').includes('..') && exception.test(input.path)) return undefined
      }

      return refusal
    }).pipe(
      Effect.catch(error => Effect.succeed(`${refusal}. ${error.message} ${error.hint}`)),
      Effect.catchDefect(() => Effect.succeed(`${refusal}. The preset pattern could not run. Simplify the pattern and check the preset.`)),
    )
    if (denied !== undefined) return denied
  }
})

/** Whether any call rule names this operation. */
const hasRule = (policy: PresetToolPolicy, operationId: string): boolean => (policy.rules ?? []).some(candidate => matches(candidate.tool, operationId))

const WakeListCall = Schema.Struct({
  on: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
})
const wakeListCallOf = Schema.decodeUnknownOption(WakeListCall)
const SendListCall = Schema.Struct({
  to: Schema.optionalKey(Schema.String),
  wake: Schema.optionalKey(Schema.Boolean),
})
const sendListCallOf = Schema.decodeUnknownOption(SendListCall)
const agentKey = (value: string | undefined) => (value !== undefined && value.startsWith('agent:') ? value.slice('agent:'.length) : value)

/**
 * Why a preset that lists its tools refuses this call, or undefined when it allows it. Read from the decoded call, so
 * field order and spacing never matter: a listed preset wakes only the calling agent and, when it does not permit the
 * shell operation, never wakes on `poll` or `script` (which run a command); and mail to a run address is refused,
 * because the run's thread resumes as that run's own agent, another agent on the caller's thread when it names one there.
 * The operation ids are the caller's, from the operations' own definitions.
 */
const listRefusal = (options: {
  readonly preset: { readonly id: string; readonly tools: PresetToolPolicy }
  readonly operationId: string
  readonly input: Schema.Json
  readonly ownAgent: string | undefined
  readonly operations: { readonly wake: string; readonly send: string; readonly shell: string }
}): string | undefined => {
  const { preset, operations } = options
  if (!hasList(preset.tools)) return undefined
  if (options.operationId === operations.wake) {
    const call = Option.getOrUndefined(wakeListCallOf(options.input))
    // A malformed own field returns undefined here; wake.me's own decoding refuses the call before it runs.
    if (call === undefined) return undefined
    if (call.agent !== undefined && call.agent !== '' && agentKey(call.agent) !== agentKey(options.ownAgent))
      return `preset ${preset.id} refuses this ${operations.wake} call: it names agent ${call.agent}, not the agent that called it. Leave \`agent\` out and the wake runs this thread’s own agent`
    if ((call.on === 'poll' || call.on === 'script') && !permits(preset.tools, operations.shell))
      return `preset ${preset.id} refuses this ${operations.wake} call: its source ${call.on} runs a command, and this preset does not allow ${operations.shell}`
  }
  if (options.operationId === operations.send) {
    const call = Option.getOrUndefined(sendListCallOf(options.input))
    // A malformed own field returns undefined here; agents.send's own decoding refuses the call before it runs.
    if (call === undefined) return undefined
    if (call.wake !== false && call.to !== undefined && call.to.startsWith('run:'))
      return `preset ${preset.id} refuses this ${operations.send} call: a run address resumes that run’s thread as that run’s agent, which can be another agent on this thread; address agent:<id> or thread:<id> instead`
  }

  return undefined
}

export const ToolPolicy = {
  permits,
  hasList,
  ruleRefusal,
  hasRule,
  listRefusal,
} as const
