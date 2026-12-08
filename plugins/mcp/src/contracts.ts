import { contribute, defineOperation } from '@maocode/kernel'
import { Effect, Schema } from 'effect'
import { CliNaming } from '@maocode/runtime-contracts/cli-naming'
import { RenderSpec } from '@maocode/runtime-contracts/render'

/**
 * Where a field's candidate values come from: the `id` (or `name`) of each row of an exposed list operation's output, or
 * the row field `value` names; a picker shows the row's `label` field (else its title or name).
 */
export const CompletionSource = Schema.Struct({
  list: Schema.NonEmptyString,
  rows: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
})

/**
 * Who calls a tool: `people` (the default) see it among the palette's operations; `agents` marks plumbing an agent or a
 * pairing drives (a paired terminal's actions, a page's WebMCP calls), still listed under the palette's `>` commands.
 */
export const ToolAudience = Schema.Literals(['people', 'agents'])

/** An operation a plugin offers as a tool to other plugins, agents and MCP callers. */
export const ToolExposure = Schema.TaggedStruct('Tool', {
  operation: Schema.NonEmptyString,
  /** A query is read-only by default; set it for a mutation that changes nothing. */
  readOnly: Schema.optionalKey(Schema.Boolean),
  /** Destroys or overwrites state: MCP clients show it with a warning. */
  destructive: Schema.optionalKey(Schema.Boolean),
  title: Schema.optionalKey(Schema.String),
  /** How the CLI, the TUI and the web palette show the result as text (`@maocode/runtime-contracts/render`); omitted is pretty JSON. */
  render: Schema.optionalKey(RenderSpec),
  /** The command-line spelling of the generated `mao` command; without it the path is the id and flags are the fields. */
  cli: Schema.optionalKey(CliNaming),
  /** Input field → the exposed list whose rows complete it, and the dotted path to those rows (`backlog.list`, `columns`). */
  complete: Schema.optionalKey(Schema.Record(Schema.String, CompletionSource)),
  /** `agents` keeps plumbing out of the palette's everyday list; omitted is `people`. */
  audience: Schema.optionalKey(ToolAudience),
})
export type ToolExposure = typeof ToolExposure.Type

/**
 * An operation deliberately not offered as a tool, with the reason: a plugin-to-plugin seam, a boot step, an agent-only
 * tool. `tools.list` ignores it; `pnpm run audit` counts an operation that is neither exposed nor internal as unclassified.
 */
export const InternalExposure = Schema.TaggedStruct('Internal', {
  operation: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
})
export type InternalExposure = typeof InternalExposure.Type

/** Live state as an MCP resource: `read` answers `resources/read`; each element of `watch` sends `resources/updated`. */
export const ResourceExposure = Schema.TaggedStruct('Resource', {
  uri: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  read: Schema.NonEmptyString,
  readInput: Schema.optionalKey(Schema.Json),
  watch: Schema.optionalKey(Schema.NonEmptyString),
  watchInput: Schema.optionalKey(Schema.Json),
})
export type ResourceExposure = typeof ResourceExposure.Type

/**
 * An operation a plugin's own views call and nothing else does (a panel's live feed, a stream it plays): served to every
 * client granted `@tools`, as the plugin's tools are, so a plugin installed from outside maocode reaches its page without
 * a line in the runtime's exposure lists; never offered as a tool to agents or MCP callers.
 */
export const ViewExposure = Schema.TaggedStruct('View', {
  operation: Schema.NonEmptyString,
  reason: Schema.NonEmptyString,
})
export type ViewExposure = typeof ViewExposure.Type

export const Exposure = Schema.Union([ToolExposure, ResourceExposure, InternalExposure, ViewExposure])
export type Exposure = typeof Exposure.Type

export const toolsExposed = defineOperation({
  id: 'tools.exposed',
  kind: 'query',
  description:
    'What plugins mark as exposed: operations offered as tools and live state offered as resources. Plugins add entries with `exposeTools` (a finalize contribution); `tools.list` resolves them against the registry.',
  input: Schema.Struct({}),
  output: Schema.Array(Exposure),
})

export const ToolDescriptor = Schema.Struct({
  /** The operation id; also the MCP tool name (MCP allows letters, digits, `_`, `-` and `.`). */
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  /** JSON Schema 2020-12 of the encoded input, the same document `mao ops describe <id>` prints as `input`. */
  inputSchema: Schema.Json,
  outputSchema: Schema.Json,
  render: Schema.optionalKey(RenderSpec),
  cli: Schema.optionalKey(CliNaming),
  complete: Schema.optionalKey(Schema.Record(Schema.String, CompletionSource)),
  audience: Schema.optionalKey(ToolAudience),
})
export type ToolDescriptor = typeof ToolDescriptor.Type

export const ResourceDescriptor = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  description: Schema.String,
  read: Schema.String,
  readInput: Schema.Json,
  watch: Schema.NullOr(Schema.String),
  watchInput: Schema.Json,
})
export type ResourceDescriptor = typeof ResourceDescriptor.Type

export const ToolsListInput = Schema.Struct({
  /** Only these operation ids. */
  operations: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `exposed` (default): what plugins marked plus `include`; `all`: every unary operation in the registry. */
  scope: Schema.optionalKey(Schema.Literals(['exposed', 'all'])),
  /** Extra operation ids or `prefix.*` patterns to expose on top of the marked ones. */
  include: Schema.optionalKey(Schema.Array(Schema.String)),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ToolsListInput = typeof ToolsListInput.Type

export const toolsList = defineOperation({
  id: 'tools.list',
  kind: 'query',
  description:
    'Exposed operations as tools with the JSON Schema of their input and output, and exposed resources. Agents and the MCP server derive their tool lists from it.',
  input: ToolsListInput,
  output: Schema.Struct({ tools: Schema.Array(ToolDescriptor), resources: Schema.Array(ResourceDescriptor) }),
})

export const toolsIds = defineOperation({
  id: 'tools.ids',
  kind: 'query',
  description:
    'The operation ids tools.list would list for the same input, without building their JSON Schemas: for callers that only need ids. `views` are the operations plugins mark for their own views (`View` exposures): what a client granted `@tools` also reaches. Read-only.',
  input: ToolsListInput,
  output: Schema.Struct({ operations: Schema.Array(Schema.String), views: Schema.Array(Schema.String) }),
})

export const ToolMatch = Schema.Struct({
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  /** The first sentence of the description, at most 160 characters. */
  description: Schema.String,
})
export type ToolMatch = typeof ToolMatch.Type

export const ToolsSearchInput = Schema.Struct({
  ...ToolsListInput.fields,
  /** Words describing the capability (BM25 over ids and descriptions), `/regex/`, or `select:id,id` for exact ids. */
  query: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
})
export type ToolsSearchInput = typeof ToolsSearchInput.Type

export const toolsSearch = defineOperation({
  id: 'tools.search',
  kind: 'query',
  description:
    'Finds tools by what they do: words (ranked over tool ids and descriptions), `/regex/`, or `select:id,id`. Returns ids and short descriptions, best first; an agent that searches gets the full schemas of the matches on its next step and can call them. Use it before saying a capability is missing.',
  input: ToolsSearchInput,
  output: Schema.Struct({ tools: Schema.Array(ToolMatch), searched: Schema.Int }),
})

/** One tool's calling contract, without the CLI and render hints the channels keep for themselves. */
export const ToolSchema = Schema.Struct({
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  inputSchema: Schema.Json,
})
export type ToolSchema = typeof ToolSchema.Type

export const toolsDescribe = defineOperation({
  id: 'tools.describe',
  kind: 'query',
  description:
    'The full description and input JSON Schema of exposed tools by id (found with tools.search), so they can be called with tools.call. Ids that are not exposed are listed in `missing`. Read-only.',
  input: Schema.Struct({ operations: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)) }),
  output: Schema.Struct({ tools: Schema.Array(ToolSchema), missing: Schema.Array(Schema.String) }),
})

export class ToolNotExposed extends Schema.TaggedError<ToolNotExposed>()('ToolNotExposed', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Find the tool with tools.search, then read its input with tools.describe.'))),
}) {}

export class ToolCallFailed extends Schema.TaggedError<ToolCallFailed>()('ToolCallFailed', {
  operation: Schema.String,
  message: Schema.String,
  /** The called operation's own error, as its wire encoding. */
  error: Schema.Json,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed("Read `error` for the operation's reason; fix the input (tools.describe shows its schema) and call again.")),
  ),
}) {}

export const toolsCall = defineOperation({
  id: 'tools.call',
  kind: 'mutation',
  description:
    'Runs one exposed tool by id with its input: the way to reach a tool this channel does not list (find it with tools.search, read its input with tools.describe). The tool runs as the caller with its own guards and approvals; one that changes something runs only when the user asked.',
  input: Schema.Struct({ operation: Schema.NonEmptyString, input: Schema.optionalKey(Schema.Json) }),
  output: Schema.Json,
  error: Schema.Union([ToolNotExposed, ToolCallFailed]),
})

/** How a channel lists tools: every exposed tool (`flat`), or a small core plus search, describe and call (`progressive`). */
export const SurfaceMode = Schema.Literals(['auto', 'flat', 'progressive'])
export type SurfaceMode = typeof SurfaceMode.Type

/**
 * One channel's tool surface. `auto` (default) lists every tool while they fit `maxTools` and `maxTokens`, and the
 * progressive surface past either. Every exposed tool stays reachable through `tools.search`, `tools.describe` and
 * `tools.call` either way.
 */
export const ToolSurface = Schema.Struct({
  mode: Schema.optionalKey(SurfaceMode),
  /** Always-listed tools in the progressive surface: operation ids or `prefix.*`. Default: the harness's thread, message and inbox basics. */
  core: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** `auto` goes progressive past this many tools. Default 40. */
  maxTools: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
  /** `auto` goes progressive past this many estimated tokens of tool definitions (4 characters per token). Default 10 000. */
  maxTokens: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 1_000_000 }))),
  /**
   * MCP clients (`clientInfo.name`) that always get the flat list because they defer tools themselves. Default
   * `['claude-code', 'maocode']` (Claude Code's tool search is on by default; maocode agents search `mcp.*`); `[]` gives
   * every client the same surface.
   */
  flatClients: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ToolSurface = typeof ToolSurface.Type

export const SurfaceChannel = Schema.Literals(['mcp', 'webmcp'])
export type SurfaceChannel = typeof SurfaceChannel.Type

export const ToolsSurfaceInput = Schema.Struct({
  channel: SurfaceChannel,
  /** Overrides the channel's configured surface (the WebMCP page passes `webmcp.surface`). */
  surface: Schema.optionalKey(ToolSurface),
  /** The MCP client's `clientInfo.name`: a `flatClients` entry gets the flat list. */
  client: Schema.optionalKey(Schema.String),
  /** What the caller shows now (the web page's open panel kinds): exposed tools whose id starts with one join the core. */
  view: Schema.optionalKey(Schema.Array(Schema.String)),
  include: Schema.optionalKey(Schema.Array(Schema.String)),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ToolsSurfaceInput = typeof ToolsSurfaceInput.Type

export const ToolsSurfaceOutput = Schema.Struct({
  channel: SurfaceChannel,
  mode: Schema.Literals(['flat', 'progressive']),
  /** Why this mode: the configured one, a flat client, or the measured size against the thresholds. */
  reason: Schema.String,
  /** The tools the channel lists, with full descriptors. */
  tools: Schema.Array(ToolDescriptor),
  /** Exposed tools reachable only through search, describe and call. */
  deferred: Schema.Int,
  /** Estimated tokens of the listed definitions (name, description, input schema; 4 characters per token). */
  estimatedTokens: Schema.Int,
  /** The same estimate for the flat list. */
  flatEstimatedTokens: Schema.Int,
  /** The configured `flatClients`, so a server can list everything to them. */
  flatClients: Schema.Array(Schema.String),
})
export type ToolsSurfaceOutput = typeof ToolsSurfaceOutput.Type

export const toolsSurface = defineOperation({
  id: 'tools.surface',
  kind: 'query',
  description:
    'What one channel (`mcp`, `webmcp`) lists as tools now: the flat exposed list, or past the configured size a small core plus tools.search, tools.describe and tools.call, with token estimates for both. Read-only.',
  input: ToolsSurfaceInput,
  output: ToolsSurfaceOutput,
})

/** A header value or environment variable: literal text, or `secret:ALIAS` resolved on the server when connecting. */
const ConfigValue = Schema.String

export const StdioServer = Schema.TaggedStruct('Stdio', {
  command: Schema.NonEmptyString,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, ConfigValue)),
  cwd: Schema.optionalKey(Schema.String),
})

export const HttpServer = Schema.TaggedStruct('Http', {
  url: Schema.NonEmptyString,
  headers: Schema.optionalKey(Schema.Record(Schema.String, ConfigValue)),
})

export const ServerTransport = Schema.Union([StdioServer, HttpServer])
export type ServerTransport = typeof ServerTransport.Type

export const ServerName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/))

export const ServerConfig = Schema.Struct({
  name: ServerName,
  transport: ServerTransport,
  /** Resource URIs to subscribe to after connecting; their `resources/updated` notifications become events. */
  subscribe: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Tool names to register; omitted registers every tool the server lists. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ServerConfig = typeof ServerConfig.Type

/**
 * Why a server is not connected, for a person (owner round 38 item 8): what went wrong in plain words, never a command or
 * an operation id, and the one action that fixes it. `error` keeps the raw message for agents and the CLI.
 */
export const ServerProblem = Schema.Struct({
  summary: Schema.String.annotate({ description: 'What went wrong, in plain words: "Can’t reach example.com", "Needs you to sign in".' }),
  fix: Schema.Literals(['retry', 'sign-in', 'edit']).annotate({
    description:
      'The action that fixes it: reconnect (mcp.servers.refresh), sign in (mcp.servers.login), or change the command, address or secrets (mcp.servers.add with replace).',
  }),
  detail: Schema.String.annotate({ description: 'The connection\u2019s own message, without advice: what a person opens under Technical details.' }),
})
export type ServerProblem = typeof ServerProblem.Type

export const ServerStatus = Schema.Struct({
  name: Schema.String,
  transport: Schema.Literals(['stdio', 'http']),
  /** The command (stdio) or URL (http); never header or environment values. */
  target: Schema.String,
  state: Schema.Literals(['connected', 'failed', 'disconnected']),
  error: Schema.NullOr(Schema.String),
  /** Why it is not connected, for a person; `null` while it is connected or switched off. */
  problem: Schema.NullOr(ServerProblem),
  /** Operation ids registered for this server's tools. */
  operations: Schema.Array(Schema.String),
  serverInfo: Schema.NullOr(Schema.Struct({ name: Schema.String, version: Schema.String })),
  /** `false`: switched off with mcp.servers.disable: kept configured, never connected, no tools until mcp.servers.enable. */
  enabled: Schema.Boolean,
})
export type ServerStatus = typeof ServerStatus.Type

export class McpServerNotFound extends Schema.TaggedError<McpServerNotFound>()('McpServerNotFound', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('List the configured servers with mcp.servers.list, or add this one with mcp.servers.add.')),
  ),
}) {}

export class McpServerConflict extends Schema.TaggedError<McpServerConflict>()('McpServerConflict', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Pick another name, or remove the existing server first with mcp.servers.remove.'))),
}) {}

export class McpStorageFailure extends Schema.TaggedError<McpStorageFailure>()('McpStorageFailure', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the SQLite database under MAOCODE_HOME is writable and not locked by another process, then retry.'),
    ),
  ),
}) {}

/**
 * A standing approval: one MCP client may run the mutations an operation pattern selects without asking each time.
 * `client` is the caller's participant id (`mcp:<the name the client reports>`), so a row never widens to another caller.
 */
export const StandingApproval = Schema.Struct({
  id: Schema.String,
  client: Schema.String,
  operations: Schema.String,
  grantedBy: Schema.String,
  grantedAt: Schema.Number,
})
export type StandingApproval = typeof StandingApproval.Type

export class McpApprovalInvalid extends Schema.TaggedError<McpApprovalInvalid>()('McpApprovalInvalid', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Pass an operation id (threads.create) or a prefix pattern (threads.*); mao ops list shows the ids.')),
  ),
}) {}

export class McpToolFailed extends Schema.TaggedError<McpToolFailed>()('McpToolFailed', {
  server: Schema.String,
  tool: Schema.String,
  message: Schema.String,
  /** The tool's content blocks (text, images) when the server reported the error as a result. */
  content: Schema.Array(Schema.Json),
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed("Read `content` for the server's explanation; fix the arguments or the server's configuration, then call the tool again."),
    ),
  ),
}) {}

export const ServersError = Schema.Union([McpServerNotFound, McpServerConflict, McpStorageFailure])

/** A remote server's OAuth sign-in could not start or finish: discovery, registration or the token exchange refused. */
export class McpLoginFailed extends Schema.TaggedError<McpLoginFailed>()('McpLoginFailed', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const LoginError = Schema.Union([McpServerNotFound, McpStorageFailure, McpLoginFailed])

export const mcpServersLogin = defineOperation({
  id: 'mcp.servers.login',
  kind: 'mutation',
  description:
    'Start the OAuth sign-in of a remote (HTTP) MCP server: discovers its authorization server, registers maocode as a client when it allows that, and answers the URL a person opens in a browser; the browser comes back to `redirectUri` with a code for mcp.servers.loginComplete. `mao mcp login <name>` runs both steps with a loopback redirect. Person-only; runs only when the user asked.',
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The remote MCP server to sign in to, as `mao mcp list` names it.' }),
    redirectUri: Schema.String.annotate({ description: 'Where the browser returns with the code: a loopback URL the caller listens on.' }),
    clientId: Schema.optionalKey(
      Schema.String.annotate({ description: "A client id registered with the server's provider; omitted, maocode registers itself." }),
    ),
  }),
  output: Schema.Struct({ name: Schema.String, authorizationUrl: Schema.String, state: Schema.String }),
  error: LoginError,
})

export const mcpServersLoginComplete = defineOperation({
  id: 'mcp.servers.loginComplete',
  kind: 'mutation',
  description:
    "Finish an OAuth sign-in mcp.servers.login started: exchanges the browser's code for tokens, stores them as secret references (never answered, logged or traced), points the server's Authorization header at them and reconnects. The access token is refreshed on its own when the server refuses it. Person-only; runs only when the user asked.",
  input: Schema.Struct({
    state: Schema.String.annotate({ description: 'The `state` mcp.servers.login answered, which the browser hands back unchanged.' }),
    code: Schema.String.annotate({ description: 'The code the browser came back with to the redirect URI.' }),
  }),
  output: ServerStatus,
  error: LoginError,
})

export const mcpServersLogout = defineOperation({
  id: 'mcp.servers.logout',
  kind: 'mutation',
  description:
    'Sign out of a remote MCP server: deletes the tokens mcp.servers.loginComplete stored and drops the Authorization header that used them; mcp.servers.login signs in again. Needs an explicit `confirm: true`. Person-only; runs only when the user asked.',
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The remote MCP server to sign out of, as `mao mcp list` names it.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ name: Schema.String, signedOut: Schema.Boolean }),
  error: LoginError,
})

export const mcpServersAdd = defineOperation({
  id: 'mcp.servers.add',
  kind: 'mutation',
  description:
    'Register an MCP server (stdio command or HTTP URL) and expose its tools as `mcp.<name>.<tool>` operations. Header and environment values may be `secret:ALIAS`. Runs only when the user asked; `mcp.servers.remove` reverses it.',
  input: Schema.Struct({ server: ServerConfig, replace: Schema.optionalKey(Schema.Boolean) }),
  output: ServerStatus,
  error: ServersError,
})

export const mcpServersList = defineOperation({
  id: 'mcp.servers.list',
  kind: 'query',
  description: 'Configured MCP servers: connection state, the operations their tools registered, and the last connection error.',
  input: Schema.Struct({}),
  output: Schema.Array(ServerStatus),
  error: ServersError,
})

export const mcpServersRemove = defineOperation({
  id: 'mcp.servers.remove',
  kind: 'mutation',
  description:
    "Remove an MCP server: disconnects it and unregisters its tools' operations. Runs only when the user asked: needs an explicit `confirm: true`; add it again to undo.",
  input: Schema.Struct({ name: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ name: Schema.String, removed: Schema.Boolean }),
  error: ServersError,
})

const SwitchInput = Schema.Struct({ name: Schema.String.annotate({ description: 'The MCP server, as `mao mcp list` names it.' }) })

export const mcpServersDisable = defineOperation({
  id: 'mcp.servers.disable',
  kind: 'mutation',
  description:
    'Switch an MCP server off: it disconnects and its tools leave every agent, but its configuration stays, and saving it again keeps it off. Runs only when the user asked; `mcp.servers.enable` switches it back on.',
  input: SwitchInput,
  output: ServerStatus,
  error: ServersError,
})

export const mcpServersEnable = defineOperation({
  id: 'mcp.servers.enable',
  kind: 'mutation',
  description: 'Switch an MCP server back on: it connects and registers its tools again. Runs only when the user asked; `mcp.servers.disable` reverses it.',
  input: SwitchInput,
  output: ServerStatus,
  error: ServersError,
})

export const ServerConfigReport = Schema.Struct({
  /** The stored configuration with every credential-looking literal (by name or shape) replaced by a `secret:<KEY>` reference. */
  server: ServerConfig,
  /** `<header or env name>` values that were literals and are shown as references instead. */
  redacted: Schema.Array(Schema.String),
})
export type ServerConfigReport = typeof ServerConfigReport.Type

export const mcpServersConfig = defineOperation({
  id: 'mcp.servers.config',
  kind: 'query',
  description:
    'The stored configuration of MCP servers (all, or `name`): transport, command or URL, arguments, tool filter. A header or environment value that looks like a credential (its name, or a token shape) is only ever shown as a `secret:ALIAS` reference: a literal one becomes `secret:<KEY>` and is listed in `redacted`, so the result is safe to export or share.',
  input: Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(ServerConfigReport),
  error: ServersError,
})

export const mcpServersRefresh = defineOperation({
  id: 'mcp.servers.refresh',
  kind: 'mutation',
  description: "Reconnect failed MCP servers and list every server's tools again, re-registering their operations. Runs only when the user asked.",
  input: Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(ServerStatus),
  error: ServersError,
})

export const mcpApprovalsGrant = defineOperation({
  id: 'mcp.approvals.grant',
  kind: 'mutation',
  description:
    'Let one MCP client run the mutations matching a pattern without asking each time, until revoked. Destructive operations still ask. Only a person may grant it; runs only when the user asked; mcp.approvals.revoke reverses it.',
  input: Schema.Struct({
    client: Schema.String.annotate({
      description:
        'The name the MCP client reports (`clientInfo.name`), as `mao mcp approvals` prints it: exact, without the `mcp:` prefix of its participant id.',
    }),
    operations: Schema.String.annotate({
      description: 'An operation id (`threads.create`, as `mao ops list` prints it), or a pattern ending in `.*` (`threads.*`).',
    }),
  }),
  output: StandingApproval,
  error: Schema.Union([McpApprovalInvalid, McpStorageFailure]),
})

export const mcpApprovalsList = defineOperation({
  id: 'mcp.approvals.list',
  kind: 'query',
  description: 'Standing approvals MCP clients hold: which client, which operations, who granted them and when.',
  input: Schema.Struct({
    client: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the standing approvals this client holds. Default: every client.',
    }),
  }),
  output: Schema.Array(StandingApproval),
  error: McpStorageFailure,
})

export const mcpApprovalsRevoke = defineOperation({
  id: 'mcp.approvals.revoke',
  kind: 'mutation',
  description: 'Withdraw a standing approval: that MCP client asks again before those mutations. Runs only when the user asked.',
  input: Schema.Struct({
    id: Schema.String.annotate({ description: 'The approval id `mao mcp approvals` prints.' }),
  }),
  output: Schema.Struct({ id: Schema.String, revoked: Schema.Boolean }),
  error: McpStorageFailure,
})

/** Something happened that automations may react to. MCP notifications are one source; any plugin may publish. */
export const HarnessEvent = Schema.Struct({
  /** Monotonic per process; pass it back as `after` to resume. */
  seq: Schema.Int,
  at: Schema.Int,
  /** `mcp:<server>` for MCP notifications, else the publisher's choice (`plugin:<id>`). */
  source: Schema.String,
  /** The MCP method for notifications (`notifications/tools/list_changed`, `notifications/resources/updated`, …). */
  type: Schema.String,
  /** What changed: a resource URI, a thread id, … */
  subject: Schema.NullOr(Schema.String),
  data: Schema.NullOr(Schema.Json),
})
export type HarnessEvent = typeof HarnessEvent.Type

export const EventFilter = Schema.Struct({
  /** Exact sources, or `prefix:*` (`mcp:*`). */
  sources: Schema.optionalKey(Schema.Array(Schema.String)),
  types: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Replay retained events with a larger `seq` first. */
  after: Schema.optionalKey(Schema.Int),
})
export type EventFilter = typeof EventFilter.Type

export const eventsWatch = defineOperation({
  id: 'events.watch',
  kind: 'subscription',
  description:
    'Live events (MCP server notifications and anything plugins publish), filtered by source and type. Automations bind triggers to it; pass the last `seq` as `after` to resume.',
  input: EventFilter,
  output: HarnessEvent,
  onGenerationChange: 'restart',
  resume: { cursor: event => String(event.seq), from: (input, cursor) => ({ ...input, after: Number(cursor) }) },
})

export const eventsRecent = defineOperation({
  id: 'events.recent',
  kind: 'query',
  description: 'The most recent retained events, oldest first, filtered like `events.watch`.',
  input: Schema.Struct({ ...EventFilter.fields, limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))) }),
  output: Schema.Array(HarnessEvent),
})

export const eventsPublish = defineOperation({
  id: 'events.publish',
  kind: 'mutation',
  description: 'Publish an event to `events.watch` subscribers (automations, MCP resource subscribers). Runs only when the user or a plugin asked.',
  input: Schema.Struct({
    source: Schema.NonEmptyString,
    type: Schema.NonEmptyString,
    subject: Schema.optionalKey(Schema.String),
    data: Schema.optionalKey(Schema.Json),
  }),
  output: HarnessEvent,
})

export const operations = [
  toolsExposed,
  toolsList,
  toolsIds,
  toolsSearch,
  toolsDescribe,
  toolsCall,
  toolsSurface,
  mcpServersAdd,
  mcpServersList,
  mcpServersRemove,
  mcpServersDisable,
  mcpServersEnable,
  mcpServersRefresh,
  mcpServersConfig,
  mcpServersLogin,
  mcpServersLoginComplete,
  mcpServersLogout,
  mcpApprovalsGrant,
  mcpApprovalsList,
  mcpApprovalsRevoke,
  eventsWatch,
  eventsRecent,
  eventsPublish,
] as const

/**
 * The exposure convention: a plugin marks what it offers by returning this contribution from its setup. Entries naming
 * operations that are not loaded are ignored by `tools.list`, so a plugin may mark optional operations.
 */
export const exposeTools = (options: { readonly name: string; readonly entries: ReadonlyArray<Exposure> }) =>
  contribute(toolsExposed).finalize({ name: `expose-${options.name}`, map: exposed => Effect.succeed([...exposed, ...options.entries]) })
