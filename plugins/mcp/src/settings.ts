import { Schema } from 'effect'
import { ServerName } from './contracts/servers.ts'
import { ToolSurface } from './contracts/tools.ts'

/** `plugins.builtin.mcp.config`: MCP client timeouts, the event buffer, default exposures, caller writes and the HTTP endpoint. */
export const McpConfig = Schema.Struct({
  connectTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))),
  retainEvents: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))),
  exposeReadToolsFrom: Schema.optionalKey(Schema.Array(ServerName)).annotate({
    description: 'MCP servers whose read-only tools appear in tools.search and tools.call. Use exact server names. Defaults to none.',
  }),
  defaultExposures: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Mark the harness's own reads, `threads.create`, `messages.send` and the live lists as exposed tools and resources.",
  }),
  callerWrites: Schema.optionalKey(Schema.Literals(['ask', 'guards'])).annotate({
    description:
      "MCP callers' writes: `ask` (default) asks before every mutation unless `approvals.mode` is `full-access`; `guards` leaves it to the other guards.",
  }),
  surface: Schema.optionalKey(ToolSurface).annotate({
    description:
      'How MCP clients see the tools: `auto` (default) lists a core plus tools.search/describe/call past 40 tools or ~10k tokens; `flatClients` (default `claude-code`, `notrecode`) always get every tool.',
  }),
  http: Schema.optionalKey(Schema.Struct({ enabled: Schema.Boolean, path: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\/[\w/-]*$/))) })).annotate(
    {
      description: 'The Streamable HTTP MCP endpoint on the server profile, authenticated by `server.tokens`; `notre mcp serve` forwards to it. On by default.',
    },
  ),
  projectMcpJson: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Load the servers in a trusted project's `.mcp.json` automatically: their tools become `mcp.<name>.<tool>` operations and they show in mcp.servers.list with source `project`. Environment and header values become `secret:ALIAS` references (never copied in clear); an unsupported transport (SSE, WebSocket) is listed as unsupported; an untrusted project loads nothing and names `notre trust`. Off by default: only a NOTREclaude pack or a person turns it on.",
    default: false,
  }),
})
export type McpConfig = typeof McpConfig.Type
