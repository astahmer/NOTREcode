import { Schema } from 'effect'

/**
 * One slash table for every terminal surface: the line REPL (`repl-loop.ts`) and the TUI (`apps/tui/src/app/slash.ts`)
 * both read the names, usages, summaries and operation targets here, so `/help`, completion and the did-you-mean name the
 * same commands. A command whose operation is missing is not listed; each surface runs the operation through the kernel
 * (`calls.invoke` / `Connection.invoke`) and never imports the plugin that implements it.
 */

/** What a slash command calls: its operations, or a documented action local to the session. */
type SlashCommandTarget = { readonly kind: 'operations'; readonly operations: ReadonlyArray<string> } | { readonly kind: 'local'; readonly action: string }

export interface SlashCommand {
  readonly name: string
  readonly usage: string
  readonly summary: string
  readonly target: SlashCommandTarget
}

const ops = (...operations: ReadonlyArray<string>): SlashCommandTarget => ({ kind: 'operations', operations })
const local = (action: string): SlashCommandTarget => ({ kind: 'local', action })

/** The operations `/permissions` reads, named once for every channel that runs it. */
export const PermissionsReads = { mode: 'approvals.getMode', policies: 'policies.list' } as const

/** The commands both terminals understand, in the order `/help` lists them. */
export const slashCommands: ReadonlyArray<SlashCommand> = [
  {
    name: 'new',
    usage: '/new [title]',
    summary: 'Start a new thread (created with your next message unless a title is given).',
    target: ops('threads.create'),
  },
  {
    name: 'clear',
    usage: '/clear',
    summary: 'Start a new thread: the next message begins one (same as /new with no title).',
    target: local('start a new thread'),
  },
  { name: 'threads', usage: '/threads', summary: 'Threads in this project, newest first.', target: ops('threads.list') },
  { name: 'switch', usage: '/switch <threadId>', summary: 'Continue another thread.', target: ops('threads.get', 'messages.list') },
  {
    name: 'resume',
    usage: '/resume [threadId]',
    summary: 'Continue a recent thread, or the one named: pick one on a terminal, otherwise the latest.',
    target: ops('threads.list', 'threads.get', 'messages.list'),
  },
  { name: 'model', usage: '/model [id]', summary: 'Show the models, or use one for the next turns.', target: ops('models.list') },
  {
    name: 'effort',
    usage: '/effort [default|minimal|low|medium|high|xhigh|max|ultra|persistent]',
    summary: 'Show or set the reasoning effort for the next turns.',
    target: ops('models.route.get', 'models.route.set'),
  },
  { name: 'agent', usage: '/agent [id]', summary: 'Show the agents, or use one for the next turns.', target: ops('agents.list') },
  { name: 'agents', usage: '/agents', summary: 'The agent presets (roles) available, with their source.', target: ops('agentPresets.list') },
  {
    name: 'permissions',
    usage: '/permissions',
    summary: 'The approval mode in effect and the deny policies.',
    target: ops(PermissionsReads.mode, PermissionsReads.policies),
  },
  {
    name: 'hooks',
    usage: '/hooks [status]',
    summary: 'The hooks this installation reads: active, pending approval, unsupported or untrusted.',
    target: ops('hooks.list'),
  },
  { name: 'approve', usage: '/approve', summary: 'Approve the call the current run waits for.', target: ops('runs.get', 'runs.approve') },
  { name: 'reject', usage: '/reject [reason]', summary: 'Reject the call the current run waits for.', target: ops('runs.get', 'runs.reject') },
  { name: 'stop', usage: '/stop', summary: 'Stop the running turn (Ctrl-C does the same).', target: ops('agent.interrupt') },
  {
    name: 'steer',
    usage: '/steer [--now] <message>',
    summary: 'Steer the current turn: read at its next step, or with --now stop the step in flight. Typing while a turn runs does the same.',
    target: ops('agent.steer'),
  },
  { name: 'now', usage: '/now <message>', summary: 'Stop the step in flight and continue with this message.', target: ops('agent.steer') },
  { name: 'tree', usage: '/tree', summary: "This thread's forks, imports, subagents and handoffs as one tree.", target: ops('threads.tree') },
  {
    name: 'diff',
    usage: '/diff [otherThreadId]',
    summary: 'What this fork and its parent (or another thread) each have after the fork point.',
    target: ops('threads.diff'),
  },
  {
    name: 'plan',
    usage: '/plan [off|approve]',
    summary: 'Only reads: the agent answers with a plan; /plan approve switches back to build and runs it, /plan off just switches back.',
    target: ops('agent.mode', 'agent.plan.approve'),
  },
  {
    name: 'context',
    usage: '/context',
    summary: "Where this thread's prompt tokens go: sections, window, cache hit rate, what compaction would drop.",
    target: ops('agent.context'),
  },
  { name: 'status', usage: '/status', summary: 'Server, thread, run, model and agent of this session.', target: ops('runtime.info') },
  {
    name: 'doctor',
    usage: '/doctor',
    summary: 'Check this installation and say what to fix (installation.doctor).',
    target: ops('installation.doctor'),
  },
  {
    name: 'export',
    usage: '/export',
    summary: 'Export this thread with its messages as versioned JSON (threads.export).',
    target: ops('threads.export'),
  },
  {
    name: 'memory',
    usage: '/memory',
    summary: 'The instruction files (AGENTS.md, CLAUDE.md, rules) that apply here (instructions.list).',
    target: ops('instructions.list'),
  },
  {
    name: 'project',
    usage: '/project [path]',
    summary: 'The projects the shared server serves, or switch this REPL to one (a thin terminal only).',
    target: local('switch the session’s project on the shared server'),
  },
  {
    name: 'detach',
    usage: '/detach',
    summary: 'Leave and keep the runs this terminal started running (`notre runs watch <id>` follows one).',
    target: local('leave the REPL, keeping its runs'),
  },
  { name: 'help', usage: '/help', summary: 'This list, then every command you can run as /<command>.', target: local('command table') },
  {
    name: 'exit',
    usage: '/exit (or /quit, Ctrl-D)',
    summary: 'Leave. A running turn stays durable: `notre runs list` shows it.',
    target: local('leave the REPL'),
  },
  { name: 'quit', usage: '/quit', summary: 'Same as /exit.', target: local('leave the REPL') },
]

/** A lower-case command name an alias may add (`cost`), or a command/operation id it points at (`usage`, `threads.export`). */
const AliasName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/u))
const AliasTarget = Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9.-]*$/u))
const LooseAliasRecord = Schema.Record(Schema.String, Schema.Unknown)

/** The `cli-repl.aliases` setting: an alias name without the slash → an existing command name or exposed operation id. */
export const SlashAliasTable = Schema.Record(AliasName, AliasTarget)
export type SlashAliasTable = typeof SlashAliasTable.Type

export type AliasResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'target'; readonly target: string; readonly chain: ReadonlyArray<string> }
  | { readonly kind: 'cycle'; readonly name: string }

/** The alias table as the terminals read it: decoded, normalized without leading slashes, and followed at most 16 hops. */
export class SlashAliases {
  /** Decode a setting value; a value the Schema refuses leaves no aliases (the defaults apply). */
  static readonly decode = (value: Schema.Json) => {
    const loose = Schema.decodeUnknownOption(LooseAliasRecord)(value)
    if (loose._tag === 'None') return {}
    const normalized: Record<string, string> = {}
    for (const [rawName, rawTarget] of Object.entries(loose.value)) {
      if (typeof rawTarget !== 'string') return {}
      const name = rawName.replace(/^\/+/, '')
      const target = rawTarget.replace(/^\/+/, '')
      if (!/^[a-z][a-z0-9-]*$/u.test(name) || !/^[a-z][a-zA-Z0-9.-]*$/u.test(target)) return {}
      normalized[name] = target
    }
    return normalized
  }

  /** Every alias, sorted by name, for `/help`, the slash list and did-you-mean. */
  static readonly entries = (aliases: Readonly<Record<string, string>>): ReadonlyArray<{ readonly name: string; readonly target: string }> =>
    Object.entries(aliases)
      .map(([name, target]) => ({ name: name.replace(/^\//u, ''), target: target.replace(/^\//u, '') }))
      .filter(entry => entry.name !== '' && entry.target !== '')
      .sort((left, right) => left.name.localeCompare(right.name))

  /** What a typed name means through the alias table: the name itself, the command it aliases, or a cycle. */
  static readonly target = (name: string, aliases: Readonly<Record<string, string>>): AliasResolution => {
    let current = name
    const chain: Array<string> = []
    while (true) {
      const next = aliases[current]
      if (next === undefined) return chain.length === 0 ? { kind: 'none' } : { kind: 'target', target: current, chain }
      if (chain.includes(current) || chain.length >= 16) return { kind: 'cycle', name: current }
      chain.push(current)
      current = next.replace(/^\//u, '')
    }
  }

  /**
   * The command a mistyped word probably meant: a unique prefix first, then the one word one keystroke away (a swap
   * counts as one). Two equally close words give no guess. Shared with the REPL and the TUI so both suggest the same name.
   */
  static readonly suggest = (typed: string, candidates: ReadonlyArray<string>): string | undefined => {
    const word = typed.replace(/^\//u, '').toLowerCase()
    if (word.length === 0) return undefined
    const names = [...new Set(candidates.map(candidate => candidate.replace(/^\//u, '')).filter(candidate => candidate.length > 0))]
    const prefixed = names.filter(candidate => candidate.toLowerCase().startsWith(word))
    if (prefixed.length === 1) return prefixed[0]
    const ranked = names
      .map(candidate => ({ candidate, distance: editDistance(word, candidate.toLowerCase()) }))
      .filter(entry => entry.distance <= 1)
      .sort((left, right) => left.distance - right.distance)
    const best = ranked[0]
    if (best === undefined) return undefined
    return ranked.filter(entry => entry.distance === best.distance).length === 1 ? best.candidate : undefined
  }
}

/** One keystroke's distance between two words: substitution, insertion, deletion or a swapped adjacent pair. */
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  let twoBack: ReadonlyArray<number> = []
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = (previous[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1)
      const least = Math.min((previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1, substitution)
      const swapped = row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]
      current[column] = swapped ? Math.min(least, (twoBack[column - 2] ?? 0) + 1) : least
    }
    twoBack = previous
    previous = current
  }
  return previous[right.length] ?? 0
}

/** What each new command reads from its operation, decoded once at the boundary. */
export const PermissionModeAnswer = Schema.Struct({ mode: Schema.String, source: Schema.String })
export type PermissionModeAnswer = typeof PermissionModeAnswer.Type

export const PolicyRulesAnswer = Schema.Struct({
  rules: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tool: Schema.String,
      match: Schema.String,
      reason: Schema.String,
      enabled: Schema.Boolean,
      source: Schema.String,
    }),
  ),
})
export type PolicyRulesAnswer = typeof PolicyRulesAnswer.Type

export const HooksListAnswer = Schema.Struct({
  hooks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      event: Schema.String,
      matcher: Schema.String,
      command: Schema.String,
      onFailure: Schema.String,
      source: Schema.String,
      scope: Schema.String,
      status: Schema.String,
      why: Schema.optionalKey(Schema.String),
    }),
  ),
  sources: Schema.Array(Schema.Struct({ path: Schema.String, loaded: Schema.Boolean, why: Schema.optionalKey(Schema.String) })),
})
export type HooksListAnswer = typeof HooksListAnswer.Type

export const AgentsListAnswer = Schema.Struct({
  presets: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.String,
      source: Schema.String,
      active: Schema.String,
    }),
  ),
  default: Schema.NullOr(Schema.String),
})
export type AgentsListAnswer = typeof AgentsListAnswer.Type

export const InstructionsListAnswer = Schema.Struct({
  workspaceRoot: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      scope: Schema.String,
      reason: Schema.Struct({ _tag: Schema.String }),
      status: Schema.Struct({ _tag: Schema.String, problem: Schema.optionalKey(Schema.String), recovery: Schema.optionalKey(Schema.String) }),
    }),
  ),
})
export type InstructionsListAnswer = typeof InstructionsListAnswer.Type

export const EffortRouteAnswer = Schema.NullOr(Schema.Struct({ model: Schema.String, effort: Schema.NullOr(Schema.String) }))
export type EffortRouteAnswer = typeof EffortRouteAnswer.Type

/** The lines each slash command prints in a terminal, shared so the REPL and the TUI report one answer the same way. */
export class SlashText {
  static readonly permissions = (mode: PermissionModeAnswer, rules: PolicyRulesAnswer | undefined, unavailable = ''): ReadonlyArray<string> => [
    `approval mode  ${mode.mode}${mode.source === 'default' ? '' : ` (${mode.source})`}`,
    rules === undefined
      ? `deny policies  unavailable${unavailable === '' ? '' : ` (${unavailable})`}`
      : rules.rules.length === 0
        ? 'deny policies  none'
        : `deny policies  ${rules.rules.length}`,
    ...(rules?.rules ?? []).map(
      rule =>
        `  ${rule.enabled ? 'on ' : 'off'} ${rule.name}\t${rule.tool}\t${rule.match === '' ? '*' : rule.match}\t${rule.source}${rule.reason === '' ? '' : `\t${rule.reason}`}`,
    ),
  ]

  static readonly hooks = (answer: HooksListAnswer): ReadonlyArray<string> => {
    const hooks =
      answer.hooks.length === 0
        ? ['no hooks.']
        : answer.hooks.flatMap(hook => [
            `${hook.status.padEnd(11)} ${hook.event} ${hook.matcher === '' ? '*' : hook.matcher}\t${hook.command}\t(${hook.source}, on failure ${hook.onFailure})`,
            ...(hook.why === undefined ? [] : [`    ${hook.why}`]),
          ])
    const sources = answer.sources.map(
      source => `${source.loaded ? 'loaded' : 'not loaded'}\t${source.path}${source.why === undefined ? '' : ` · ${source.why}`}`,
    )

    return [...hooks, ...sources]
  }

  static readonly presets = (answer: AgentsListAnswer): ReadonlyArray<string> => [
    ...(answer.presets.length === 0
      ? ['no agent presets.']
      : answer.presets.map(
          preset =>
            `${preset.active === 'disabled' ? 'off' : 'on '} ${preset.id.padEnd(12)} ${preset.source.padEnd(8)} ${preset.name}${preset.description === '' ? '' : ` · ${preset.description}`}`,
        )),
    `default  ${answer.default ?? '(none)'}`,
  ]

  static readonly instructions = (answer: InstructionsListAnswer): ReadonlyArray<string> => [
    `workspace  ${answer.workspaceRoot}`,
    ...(answer.entries.length === 0
      ? ['no instruction files.']
      : answer.entries.map(entry => {
          const state =
            entry.status._tag === 'Loaded'
              ? 'loaded'
              : entry.status._tag === 'NotApplicable'
                ? 'skipped (applyTo)'
                : `skipped${entry.status.problem === undefined ? '' : `: ${entry.status.problem}`}`
          return `${state.padEnd(20)} ${entry.path}\t${entry.scope}\t${entry.reason._tag}`
        })),
  ]

  static readonly effort = (route: EffortRouteAnswer): ReadonlyArray<string> =>
    route === null ? ['effort  default · no route picked'] : [`effort  ${route.effort ?? 'default'} · model ${route.model}`]
}
