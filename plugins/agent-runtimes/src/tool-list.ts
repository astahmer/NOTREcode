/* oxlint-disable antislop/no-export-bag -- the mapping, signature and refusal helpers are boundary exports the protocols, runtime and tests import together; a namespace class would only wrap them. */
import type { ExternalProtocol, ExternalToolList } from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { type PresetToolPolicy, ToolPolicy } from '@notrecode/runtime-contracts/tool-policy'
import type { TurnIsolation } from '@notrecode/runtime-contracts/turn-isolation'
import { claudeDeny, claudeGuard } from './only-reads-hooks.ts'

/**
 * Every Claude Code built-in tool a preset's operation can run, keyed by the operation id. `Agent`, `Task` and `Skill`
 * are never mapped: a skill can run a command while it loads, and delegation goes through `agent.delegate`.
 */
const claudeToolsOf: ReadonlyArray<{ readonly operation: string; readonly tools: ReadonlyArray<string> }> = [
  { operation: 'fs.read', tools: ['Read'] },
  { operation: 'fs.glob', tools: ['Glob'] },
  { operation: 'fs.grep', tools: ['Grep'] },
  { operation: 'fs.write', tools: ['Write'] },
  { operation: 'fs.edit', tools: ['Edit', 'NotebookEdit'] },
  { operation: 'shell.run', tools: ['Bash', 'BashOutput', 'KillShell', 'TaskOutput', 'TaskStop'] },
  { operation: 'web.fetch', tools: ['WebFetch'] },
  { operation: 'web.search', tools: ['WebSearch'] },
  { operation: 'questions.ask', tools: ['AskUserQuestion'] },
  { operation: 'todos.write', tools: ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate'] },
]

/** Always offered, whatever the list: NOTREcode's own MCP tools are found through it. */
const claudeToolSearch = 'ToolSearch'

/**
 * The Claude Code built-in tools a preset's tool list leaves, sorted so a warm session's arguments never vary. An
 * operation with a call rule leaves none: a static hook cannot check the rule, so the agent uses the operation through
 * NOTREcode's MCP server, which does.
 */
export const claudeToolListNames = (policy: PresetToolPolicy): ReadonlyArray<string> =>
  [
    ...new Set([
      claudeToolSearch,
      ...claudeToolsOf.flatMap(entry => (ToolPolicy.permits(policy, entry.operation) && !ToolPolicy.hasRule(policy, entry.operation) ? entry.tools : [])),
    ]),
  ].sort()

/** What the model reads when a call is refused because the agent's tool list leaves it out. */
export const toolListRefusal = (preset: string) =>
  `This agent's tool list (preset ${preset}) leaves this tool out, so it was not run. Hand the work to a helper instead (agent.delegate), or ask the person to change the agent's preset.`

/**
 * The PreToolUse hook that holds Claude Code to a tool list: refuses every tool that is neither on the list nor one of
 * NOTREcode's own MCP tools, so another MCP server's tools are refused too. `onFailure: block` refuses the call when the
 * hook itself cannot run, and `disableAllHooks: false` keeps a person's settings from switching it off.
 */
export const claudeToolListSettings = (list: ExternalToolList, gateway: string | undefined) => {
  const allowed = [...claudeToolListNames(list.policy), ...(gateway === undefined ? [] : [`mcp__${gateway}__.*`])]
  const denyAll = `cat >/dev/null; ${claudeDeny('PreToolUse', toolListRefusal(list.preset))}`
  return {
    disableAllHooks: false,
    hooks: {
      PreToolUse: [claudeGuard(`^(?!(?:${allowed.join('|')})$)`, denyAll)],
    },
  }
}

/** What a live warm session was started with: the preset and its built-in tools, compared before it takes a turn. */
export const toolListSignature = (list: ExternalToolList): string => `${list.preset}\u0000${claudeToolListNames(list.policy).join(',')}`

/**
 * What a live warm session carries that a turn must match: the agent's preset its gateway environment names, and the
 * tool list it is held to. Nothing when neither names one, so a turn with no preset records nothing.
 */
export const warmSessionSignature = (input: {
  readonly toolList?: ExternalToolList | undefined
  readonly agentPreset?: string | undefined
}): string | undefined =>
  input.toolList === undefined && input.agentPreset === undefined
    ? undefined
    : `${input.agentPreset ?? ''}\u0000${input.toolList === undefined ? '' : toolListSignature(input.toolList)}`

/** The tool list a preset holds its turns to, or undefined when it names no list (absent, or `allow: null` and no deny). */
export const heldToolList = (preset: { readonly id: string; readonly tools: PresetToolPolicy }): ExternalToolList | undefined =>
  ToolPolicy.hasList(preset.tools) ? { preset: preset.id, policy: preset.tools } : undefined

const toolListRefusalOf = (preset: string, threadId: string, reason: string, hint: string) =>
  new ExternalAgentFailure({
    message: `this agent runs under preset ${preset}, and ${reason}, so the turn was not started`,
    hint: `${hint} Or let the thread use every tool: \`notre presets set none ${threadId}\`.`,
  })

/** The refusal of a preset whose tool list this CLI cannot be kept to; undefined when it can. */
const cannotKeepListText = (turn: {
  readonly threadId: string
  readonly preset: string
  readonly protocol: Pick<ExternalProtocol, 'id' | 'holdsToToolList'>
}) => {
  if (turn.protocol.holdsToToolList === true) return undefined
  return toolListRefusalOf(
    turn.preset,
    turn.threadId,
    `${turn.protocol.id} cannot be kept to its tool list`,
    'Pick a Claude Code or API model for this thread.',
  )
}

/**
 * Why a saved agent that runs on another CLI cannot take a turn through this one when its preset names a tool list: this
 * CLI cannot be kept to a list, or, on one that can (Claude Code), the agent belongs to another CLI. Undefined when this
 * CLI can hold the list and the agent runs on it.
 */
export const cannotHoldAgentToolList = (turn: {
  readonly threadId: string
  readonly agent: string
  readonly harness: string
  readonly preset: string
  readonly protocol: Pick<ExternalProtocol, 'id' | 'holdsToToolList'>
}) => {
  const cannotKeep = cannotKeepListText(turn)
  if (cannotKeep !== undefined) return cannotKeep
  return turn.harness === turn.protocol.id
    ? undefined
    : toolListRefusalOf(
        turn.preset,
        turn.threadId,
        `the agent ${turn.agent} runs on ${turn.harness}, not on ${turn.protocol.id}`,
        `Pick another agent in the composer, or run this one on ${turn.harness}.`,
      )
}

/**
 * Why a turn whose preset names a tool list cannot start here, if it cannot: this CLI cannot be kept to a list, the CLI
 * runs on another machine, an isolated turn has no MCP gateway, or none is configured. An isolated turn without tools
 * has nothing to hold.
 */
export const cannotHoldToolList = (turn: {
  readonly threadId: string
  readonly preset: string
  readonly protocol: Pick<ExternalProtocol, 'id' | 'holdsToToolList'>
  readonly local: boolean
  readonly gateway: boolean
  readonly isolation?: TurnIsolation | undefined
}) => {
  if (turn.isolation === 'no-tools') return undefined
  const cannotKeep = cannotKeepListText(turn)
  if (cannotKeep !== undefined) return cannotKeep
  if (!turn.local)
    return toolListRefusalOf(
      turn.preset,
      turn.threadId,
      'a CLI on another machine cannot be kept to its tool list',
      'Use an account signed in on the machine that serves notrecode.',
    )
  if (turn.isolation !== undefined)
    return toolListRefusalOf(
      turn.preset,
      turn.threadId,
      'an isolated turn has no MCP gateway to hold its tool list',
      'Drop `isolation` from this turn so it runs in its thread.',
    )
  if (!turn.gateway)
    return toolListRefusalOf(
      turn.preset,
      turn.threadId,
      'its tool list cannot be held without an MCP gateway',
      'Turn the MCP gateway on with `notre config set agent-runtimes.mcpGateway true`.',
    )

  return undefined
}
