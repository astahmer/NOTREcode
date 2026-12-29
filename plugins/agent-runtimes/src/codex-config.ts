import type { McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import { codexReadingHook } from './only-reads-hooks.ts'
import { Efforts, type ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'

/** A TOML key or a TOML basic string: a JSON string literal is both, quoting only what needs it. */
const tomlKey = (key: string) => (/^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key))

/** Codex's `-c mcp_servers.<name>.…` overrides, TOML values: the server for this run only, never the user's config.toml. */
const codexGatewayArgs = (gateway: McpGatewayServer | null | undefined) => {
  if (gateway == null) return []
  const prefix = `mcp_servers.${gateway.name}`
  const env = Object.entries(gateway.env).map(([key, value]) => `${tomlKey(key)} = ${JSON.stringify(value)}`)
  return [
    '-c',
    `${prefix}.command=${JSON.stringify(gateway.command)}`,
    '-c',
    `${prefix}.args=${JSON.stringify(gateway.args)}`,
    ...(env.length === 0 ? [] : ['-c', `${prefix}.env={ ${env.join(', ')} }`]),
  ]
}

/**
 * Codex's hooks: around its shell tool, and in a thread that only reads the one that refuses what can write, as `-c hooks.*` session flags (never written to a config.toml): the claim before
 * a command and the release after it. Codex runs a session-flag hook only once its hash is trusted in `$CODEX_HOME`
 * (`ensureCodexHookTrust`), and lets a command run when the hook itself fails, so the hook denies on its own errors.
 */
export const codexHookArgs = (gateway: McpGatewayServer | null | undefined, onlyReads: boolean) => {
  const handler = (hook: { readonly matcher: string; readonly command: string }) =>
    `{ matcher = ${JSON.stringify(hook.matcher)}, hooks = [{ type = "command", command = ${JSON.stringify(hook.command)} }] }`
  const guard = gateway?.shellHook === undefined ? [] : [handler({ matcher: 'Bash', command: gateway.shellHook })]
  // The guard keeps its place whether the thread is held or not: Codex keys its trust by the place of a hook.
  const before = onlyReads ? [...guard, handler(codexReadingHook(gateway?.name))] : guard
  return [
    ...(before.length === 0 ? [] : ['-c', `hooks.PreToolUse=[${before.join(', ')}]`]),
    ...(guard.length === 0 ? [] : ['-c', `hooks.PostToolUse=[${guard.join(', ')}]`]),
  ]
}

/**
 * Codex's default `project_doc_max_bytes` set to the raised limit: a turn reads the whole project AGENTS.md (Codex keeps
 * the first 32 KiB of a longer one and drops the rest without a word). Installations change it with
 * `agent-runtimes.codexProjectDocBytes`.
 */
const codexDefaultProjectDocBytes = 131_072

/**
 * The `-c` overrides a Codex turn runs with, the same for `codex exec` and `codex app-server` (both read root-level
 * overrides): notrecode's MCP server for this run and the turn's reasoning effort.
 */
export const codexConfigArgs = (input: {
  readonly gateway: McpGatewayServer | null | undefined
  readonly effort: ReasoningEffort | null | undefined
  /** The limit on the project AGENTS.md bytes a turn reads; a missing value takes `codexDefaultProjectDocBytes`. */
  readonly projectDocBytes?: number | undefined
  /**
   * The turn is isolated: it sets its own `project_doc_max_bytes=0` (`codexIsolatedArgs`), so this flag is left out here
   * whatever the caller asks, and no launch path can raise an isolated turn's limit by forgetting it.
   */
  readonly isolated?: boolean | undefined
  /** The brief of the turn's agent profile: Codex's `developer_instructions`, a TOML string (JSON's quoting is valid TOML). */
  readonly instructions?: string | null | undefined
  /** The thread only reads (`ReadingHold`). */
  readonly onlyReads?: boolean
  /** The thread's own mode, which a hold leaves as it is. */
  readonly fullAccess?: boolean
  /** The thread itself opens with the server (`CodexOwnServer`), so no flag names it. */
  readonly opensWithServer?: boolean
}) => [
  ...(input.opensWithServer === true ? [] : codexGatewayArgs(input.gateway)),
  ...codexHookArgs(input.gateway, input.onlyReads === true),
  // Codex searches the live web only without a sandbox: its tool would read otherwise than the parent's, and the fork would
  // lose the parent's cached context.
  ...(input.onlyReads === true && input.fullAccess === true ? ['-c', 'web_search="live"'] : []),
  ...(input.effort == null ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(Efforts.providerName(input.effort))}`]),
  ...(input.instructions == null || input.instructions === '' ? [] : ['-c', `developer_instructions=${JSON.stringify(input.instructions)}`]),
  ...(input.isolated === true ? [] : ['-c', `project_doc_max_bytes=${input.projectDocBytes ?? codexDefaultProjectDocBytes}`]),
]
