# @notrecode/mcp

One declaration exposes an operation everywhere: plugins mark operations as **exposed tools** (and live state as
**resources**); `tools.list` resolves the marks against the registry with JSON Schemas, and every channel reads it: the
built-in **MCP server** (`notre mcp serve`, and a Streamable HTTP endpoint on the server profile), the `notre tools` / `notre tool`
CLI commands, and agents. The same plugin is an **MCP client**: each configured server's tools become kernel operations
`mcp.<server>.<tool>`, so agents and plugins call them like any operation. Server notifications become **events**
(`events.watch`), the seam automations react to.

To offer a trusted server’s reads through the shared tool catalog, run
`notre config set mcp.exposeReadToolsFrom '["starboard"]'` on the server host.
The list replaces the previous selection. It defaults to empty. Only tools the named server marks with
`readOnlyHint: true` qualify, including new ones after refresh. The server must enforce read-only access itself.

Built on Effect's `effect/ai` MCP modules (`McpServer`, `McpClient`, `McpSchema`, `McpTest`) at Effect 4.1.5, protocol
revisions `2025-11-25` (stateful: stdio, sessions, `resources/subscribe`) and `2026-07-28` (stateless HTTP, MCP spec
[changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).

## Operations

| Operation             | Kind         | What                                                                                                                                                                            |
| --------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.exposed`       | query        | The exposure marks plugins contribute (`exposeTools`, a `finalize` on this operation).                                                                                          |
| `tools.list`          | query        | Marked (plus `include` ids or `prefix.*`) unary operations as tools with input/output JSON Schema, and resources.                                                               |
| `tools.ids`           | query        | The ids `tools.list` would list, without JSON Schemas (agent-loop's catalog, the server's `@tools`).                                                                            |
| `tools.search`        | query        | `tools.list` ranked by `query` (BM25 over ids and descriptions, `/regex/`, `select:id,id`): ids and short descriptions.                                                         |
| `tools.describe`      | query        | The calling contract (description, input JSON Schema) of exposed tools by id; unknown ids in `missing`.                                                                         |
| `tools.call`          | mutation     | Run one exposed tool by id with its input, as the caller, under that tool's own guards; `ToolNotExposed` / `ToolCallFailed`.                                                    |
| `tools.surface`       | query        | What a channel (`mcp`, `webmcp`) lists now: flat, or a core plus search/describe/call past `maxTools`/`maxTokens`, with token estimates (`notre tools surface mcp`).            |
| `mcp.servers.add`     | mutation     | Register a stdio or HTTP server; header/env values may be `secret:ALIAS`; `replace: true` to change. An agent's add asks first.                                                 |
| `mcp.servers.list`    | query        | State (`connected` / `failed` / `disconnected` / `unsupported` / `untrusted`), `source` (`configured` / `project`), registered operations, server info, last error with a hint. |
| `mcp.servers.remove`  | mutation     | `{ name, confirm: true }`: disconnect and unregister its tools (add again to undo).                                                                                             |
| `mcp.servers.restore` | mutation     | Put back the settings a change made with `keep` (a pack's) replaced; without `confirm: true` it only names what would change, never a value. Asks like an add.                  |
| `mcp.servers.config`  | query        | The stored configs (all, or `name`); credential-looking header/env values (by name or token shape) shown only as `secret:<KEY>`, listed in `redacted`. Pack export reads it.    |
| `mcp.servers.refresh` | mutation     | Reconnect (one or all) and re-list tools.                                                                                                                                       |
| `mcp.<server>.<tool>` | query/mut.   | One per remote tool: `query` when the tool says `readOnlyHint`; output `{ text, content, structured }`; error `McpToolFailed`.                                                  |
| `events.watch`        | subscription | Live events filtered by `sources` (`mcp:*`) and `types`; `after: <seq>` replays retained events first (gap-free).                                                               |
| `events.recent`       | query        | The last retained events, filtered the same way.                                                                                                                                |
| `events.publish`      | mutation     | Publish an event (any plugin or user).                                                                                                                                          |

For `mcp.servers.add`: a person's turn passes; an agent's add asks once, and a plain-text key is refused (a key is written as `secret:NAME`). Another server's keys and NOTREcode's own secrets are refused for an agent; a server's own key asks like any other secret. The full rule per case is in [plans/09](../../plans/09-decisions.md).

Use secret references for sensitive values. In an agent turn, values NOTREcode does not recognise are hidden in cards, but kept in the run record.

For hidden resource subscriptions or tool selections, use `mcp.servers.add` with the full configuration and `replace: true`. Edit sends the whole configuration and keeps the server name fixed. Enter hidden values again before saving. The label `(hidden)` is reserved and cannot be saved as a literal argument. To switch a server on or off without entering those values, use the switch in the list.

Default marks (`defaultExposures`, on by default): `runtime.info`, `threads.list/get/search`, `messages.list`,
`runs.list/get`, `inbox.list/counts`, `tools.list`, `mcp.servers.list`, `events.recent`, `threads.create`,
`messages.send`; resources `notrecode://threads|runs|inbox|events` (read with the list query, updated by the watch
subscription). Marks naming operations that are not loaded are skipped.

**Every built-in operation is classified beside the plugin that owns it**, in that plugin's `src/exposures.ts`
(composition wave 6c: the mcp plugin's hand-written catalog is gone): a `Tool` (agent tool, MCP tool, generated `notre`
command, web and TUI palette action) or an `{ _tag: 'Internal', operation, reason }` (a seam another operation drives, a
boot step, an agent-only tool, a subscription), or a `{ _tag: 'View', operation, reason }` (an operation only the
plugin's own views call: `tools.ids` returns it under `views` so it is discoverable; it is never listed as a tool and
`@tools` never grants it). A plugin publishes its rows with `exposeTools`; the ones that used to live in this catalog
pass `defaults: true`, which stamps `harnessDefault` so `defaultExposures: false` still drops them. Two entries for one
operation merge, the later fields winning. `pnpm run audit plugins packages apps` reports an
operation that is neither as `unexposed-operation` (0 since 2026-11-24) and an `Internal` without a reason as an error.

## Exposure entries: render, cli, complete

A `Tool` entry may carry, besides `readOnly`, `destructive` and `title`:

1. `render` (`RenderSpec` in [exposure-presentation.ts](../../packages/runtime-contracts/src/exposure-presentation.ts), rendered by [render.ts](../../packages/runtime-contracts/src/render.ts), `@notrecode/runtime-contracts/render`): how every channel shows the result as text. The CLI's
   generated command prints it (`--json` still prints the encoded output), the TUI's operation result shows it, the web
   palette draws it (a `Table` as an HTML table). Three shapes:
   1. `{ _tag: 'Text', lines }`: templates (`{path}`, `{path|format:arg}`, optional `[[…]]`), `{ status: … }` lines
      (stderr in the CLI), `{ each: path, lines, empty?, where?, sort?, take? }` blocks (an object's entries are
      `{key, value}` rows) and `{ when: template, lines }` blocks (printed when the template renders to something),
      nested four levels. Formats: `time`, `fixed:N`, `dollars`, `join[:sep]`, `count[:field]`, `json`, `default:`,
      `yes:`/`no:`, `present:`/`missing:`, `unless:`, `first`/`last`, `pick:path`, `pad:N`/`padStart:N`, `head:N`,
      `firstLine`, `chomp`, `map:a=x,b=y,*=z`, `guard` (prints nothing but counts for `[[…]]`); `{@count}`, `{@index}`,
      `{.}` (the row), `{@input.x}` (the call's input).
   2. `{ _tag: 'Table', rows?, columns: [{ label, value }], empty?, after? }`.
   3. `{ _tag: 'Formatter', operation }`: another operation renders, taking `{ operation, input, output }` and answering
      `{ lines: [{ status, text }] }` (`RenderFormatterInput` / `RenderFormatterOutput`).
2. `cli` ([exposure-presentation.ts](../../packages/runtime-contracts/src/exposure-presentation.ts), `@notrecode/runtime-contracts/exposure-presentation`): how the generated `notre` command is spelled.
   `path` replaces the id-derived path (`reviews.get` → `['review', 'show']`; one word is a top-level command);
   `aliases` are other paths to the same command, unlisted in help and completion (`[['reviews', 'get']]`, `[['ps']]`);
   `flags` maps a dotted input field to its flag name, or `{ name, aliases }` (`includeArchived: 'all'`,
   `message: { name: 'message', aliases: ['m'] }`); `positional` lists the arguments in order, each a field name or
   `{ field, env }` read from the environment when omitted (`{ field: 'thread', env: 'NOTRE_THREAD_ID' }`), an array field
   last takes every remaining argument (`code diagnostics <file…>`); `capabilities` narrows what the one-shot command
   boots (`[]`: the core profile of threads, runs, inbox, reviews…; `['tools', 'workspace']` adds those CLI
   capabilities; omitted boots every one); `featured` lists the command as one of the everyday ones in `notre --help`;
   `default` makes it the action a bare group runs (`inbox.list` → `notre inbox` is `notre inbox list` with its flags, and
   `notre inbox --help` still lists the verbs below the word). `capabilities` is a naming field because it is the CLI's cost
   of the same spelling:
   MCP, the web palette and the TUI call the operation in a runtime that is already up and ignore it, and a value the
   CLI does not know is skipped. Without `positional`, a required `id`-like string is the one argument.
3. `complete`: input field → `{ list, rows? }`, the exposed list operation whose rows' ids complete it (`backlog.move`
   `status` → `backlog.list` `columns`).

```ts
{ _tag: 'Tool', operation: 'runs.kinds', render: { _tag: 'Text', lines: [{ each: '', lines: ['{kind}\t{description}'], empty: 'no run kind registered' }] } }
```

[packages/runtime-contracts/src/schema-fields.ts](../../packages/runtime-contracts/src/schema-fields.ts) (`@notrecode/runtime-contracts/schema-fields`) derives the fields of an input JSON Schema
(scalars, choices, repeated arrays, dotted nested objects, JSON for the rest, the destructive opt-in): the CLI's flags,
the web palette's form and the TUI's prefilled input all come from it.

## Use it

```ts
import { exposeTools } from '@notrecode/runtime-contracts/exposure'

// In a plugin's setup: offer two operations and a live list on every channel.
return [
  ...contributions,
  exposeTools({
    name: 'notes',
    entries: [
      { _tag: 'Tool', operation: 'notes.list' },
      { _tag: 'Tool', operation: 'notes.delete', destructive: true },
      { _tag: 'Resource', uri: 'notrecode://notes', name: 'notes', read: 'notes.list', watch: 'notes.watch' },
    ],
  }),
]
```

```sh
notre tools                                   # what is exposed (same list as MCP tools/list)
notre tool threads.create title="Fix login"   # key=value strings, key:=<json> for other types, or one JSON object
notre mcp serve                               # stdio MCP server: claude mcp add notrecode -- notre mcp serve
notre mcp add github --env GITHUB_TOKEN=secret:GITHUB -- npx -y @modelcontextprotocol/server-github
notre mcp add docs --url https://example.com/mcp --header authorization=secret:DOCS_TOKEN
notre mcp list | notre mcp refresh [name] | notre mcp remove <name> --yes   # remove is destructive: it asks without --yes
```

Runtime built-in `mcp` (on by default), configured under `plugins.builtin.mcp.config`: `connectTimeoutSeconds` (10),
`retainEvents` (256), `defaultExposures` (true), `callerWrites` (`ask`: every mutation an MCP caller runs asks unless
`approvals.mode` is `full-access`, alias `full-auto`, which `approvals.getMode` resolves per thread and project; `guards`
leaves it to the other guards), `http: { enabled, path }` (off; `/mcp`): the Streamable HTTP endpoint
`notre serve` mounts beside the transport, authenticated by the same `server.tokens` bearer tokens, and `projectMcpJson`
(false): load a trusted project's `.mcp.json`.

## A project's `.mcp.json`

With `plugins.builtin.mcp.config.projectMcpJson` on (default **off**; the NOTREclaude pack turns it on), a **trusted**
project's `.mcp.json` is read through the sessions plugin's Claude settings reader (`@notrecode/sessions/settings-readers`, the
same reader `sessions.settings.apply` uses): `mcpServers` entries become MCP servers of the running installation without
being stored in `mcp_servers`, so turning the setting off removes them again on the next generation. A stored server with
the same name wins over the project entry. `mcp.servers.list` reports them with `source: "project"` (stored servers keep
`source: "configured"`), and their tools register as `mcp.<name>.<tool>` operations.

Claude Code's file formats are interpolated safely: environment and header values are never copied in clear. Each
environment variable or header becomes the same `secret:ALIAS` reference the settings importer uses (`<SERVER>_<KEY>`,
upper-case, `[^A-Z0-9_]` becomes `_`, e.g. `notre secrets set SECRET_SERVER_API_KEY`). A server whose secret is not set stays
listed as `failed` with the `notre secrets set <ALIAS>` command in its problem detail and error; set it and refresh (or
reload) to connect. An entry whose transport NOTREcode lacks (`sse`, `ws`/`websocket`, or an unknown type) is listed with
`state: "unsupported"`, `transport` set to the declared kind and a `reason`, never dropped silently; the same goes for an
invalid server name, an HTTP URL with a query string (which may carry a token) and a file that does not decode. An
**untrusted** project loads no server and lists one `state: "untrusted"` notice naming `notre trust`; a trust change
reloads the plugin generation. Project servers are edited in `.mcp.json`, not with `notre mcp add`/`remove`.

Two pipes stand between an agent CLI and that endpoint, and both outlive a server: `notre mcp serve` on stdio
([src/forward.ts](src/forward.ts)) and the address a keeper gives a Claude Code session
([src/forward-http.ts](src/forward-http.ts)). They share one rule ([src/resend.ts](src/resend.ts)): a request that never
reached a server is sent to the next one; one whose answer was lost is sent again only when it changes nothing; and one its client cancelled or walked
away from while it waited is dropped, because the agent may have made the call again. Both use a recorded server only while
its process runs, because any program may listen on the port a dead server left. The stdio one sends the owner's token. The
keeper's address never does: its CLI sends a password that only this address takes, and it sends the server the password that
server minted when it started and recorded in `servers/served.json` (mode 0600). It sends nothing before that server has
proved on `/health?nonce=` that it holds this password, asked once per recorded server; without a proof the request waits
as if no server ran. A 401 after that means that the record is not the running server's yet: the request ran nowhere, so
it is sent again once the record changes.

## Tool surface: what a client's context pays

Measured 2026-11-25 (`o200k_base` via js-tiktoken, fresh `NOTRECODE_HOME`): the flat `tools/list` was 259 tools,
51 805 tokens with the `minimal` profile and 302 tools, 60 411 tokens with `full` (~30 % of a 200k window before the
first question); WebMCP `getTools` cost the same. Declaring every tool to code mode instead would be 89 054 tokens, and a
static per-channel allowlist would silently drop a new plugin's tools, so neither was taken (decision in
[plans/09](../../plans/09-decisions.md)). `tools.surface` ([src/surface.ts](src/surface.ts)) cuts it per channel, from the same exposure marks:

1. `surface.mode`: `auto` (default) lists every tool while they fit `maxTools` (40) and `maxTokens` (10 000, 4
   characters per token), past that the **progressive** surface: `tools.search`, `tools.describe`, `tools.call`, then
   `core` (ids or `prefix.*`; default `runtime.info`, `threads.list/get/create`, `messages.list/send`, `inbox.list`,
   `runs.get`), then the tools of the caller's `view` (WebMCP's open panels). `flat` and `progressive` force a mode.
   Without the three meta-tools exposed (`defaultExposures: false`) it stays flat, so no tool becomes unreachable.
2. The MCP server registers every tool and hides the deferred ones in `tools/list` per client: `flatClients` (default
   `claude-code`, which defers MCP tools with its own tool search, and `notrecode`, whose agents search `mcp.*`) see all.
   `tools.call` is served by the named tool's own handler (same caller, guards and approval).
3. Configure under `plugins.builtin.mcp.config.surface` (`notre config set plugins.builtin.mcp.config.surface.mode flat`);
   WebMCP has its own `webmcp.surface`. With the `full` profile a client without tool search now gets 11 tools, ~1.9k
   tokens ([apps/cli/artifacts/tool-context-mcp.txt](../../apps/cli/artifacts/tool-context-mcp.txt)); the WebMCP thread
   view 21 operations, 4 373 tokens ([tool-context-webmcp.txt](../../apps/cli/artifacts/tool-context-webmcp.txt)). The
   agent loop (25 offered tools, 5 021 tokens) and code mode (7 168) were already small and are unchanged; the agent
   loop's own threshold (`deferThreshold`, 8 tools / 2 000 tokens) is lower on purpose, since an agent pays it every step
   and a connection pays once.

## Design

1. **Exposure is a contribution, not a kernel field.** `exposeTools` returns a `finalize` on `tools.exposed`, so marks follow
   plugin generations, are explainable (`ops explain tools.exposed`) and need no kernel change. Input schemas are the
   `Schema.toJsonSchemaDocument` documents `notre ops describe` prints (byte-identical, tested). MCP requires an object
   schema: an input that accepts `{}` but is not described as an object (`Schema.Struct({})`) is served as
   `{ type: 'object', properties: {} }`; other non-object inputs and streaming operations are not tools.
2. **Same participants, guards and approvals.** The server never bypasses the kernel: stdio callers run as
   `{ kind: 'mcp', id: 'mcp:<client name>', onBehalfOf: <person> }`, HTTP callers as their bearer
   token's participant. A command-line agent's call, over stdio or HTTP, acts for the person whose turn its thread is in,
   read at each call (`agent.turn.person`); when that person cannot be read, it follows the rules for another person's
   turn. A client outside any turn acts for the installation's person. An `Ask` verdict returns `isError` with the reason and the command the user can run, and what
   the client answers never approves. A Codex turn's own call waits on the thread's approval card instead
   (`CardApprovals`): a person's yes covers that call with that input, once, and goes with the turn. Denials, invalid input and operation failures are tool errors with the encoded `WireError`. The bearer
   token's grant travels with the call (`CallerGrant`), so `runs.start` refuses a kind the token was not granted, exactly
   as over the transport.
3. **The MCP server follows generations.** Tools and resources are re-synced on every `kernel.generations` change; added
   ones emit `tools/list_changed`, removed ones disappear from lists (`EnabledWhen`) and answer "not found".
4. **Client connections outlive generations.** `mcpPlugin`'s `operations` and `version` are getters over the tool lists
   its setup learned; connections are leased per generation from a pool that closes a server only when no generation
   holds it, so `Kernel.refresh` (added to the kernel for this) re-registers tools without restarting server processes
   (make-before-break). `tools/list_changed` from a server re-lists and refreshes the kernel from a fiber that reaches
   it through `KernelHandle.ready`.
5. **Own stdio transport.** Effect's `McpClient.stdio` drops server notifications; `stdio-transport.ts` is the same
   newline-delimited JSON-RPC transport but keeps them (and answers `ping`), so list changes and resource updates reach
   the harness. Configured `subscribe` URIs are subscribed after connecting.
6. **Fast path.** The runtime imports `@notrecode/mcp/plugin` (~3–12 ms on this M-series Mac, `node` import timing); the
   client modules load only when a server is configured, and the server modules (~140 ms) only for `notre mcp serve` or
   an enabled HTTP endpoint.

## Events and automations

`events.watch` is the trigger seam: every MCP notification is an event `{ seq, at, source: 'mcp:<server>', type:
'notifications/…', subject: null, data }`. Resource updates and remote log messages omit their payload. Any plugin can `events.publish`. The hub outlives generations
and retains the last `retainEvents` events, so a watch passing `after` resumes gap-free across reloads.
[`@notrecode/triggers`](../triggers/README.md)' `event` source subscribes with a filter (e.g.
`{ sources: ['mcp:github'], types: ['notifications/resources/updated'] }`) and owns dedup and loop protection (plan 14
D16/D17): `notre wake <thread> on event mcp:github --event notifications/resources/updated`. The hub's sequence restarts
with the process, so that source is live-only.

## Design: servers from the composer

`/mcp-servers` opens dshfiles' quick panel above the composer (`thread.composer.popover`) instead of navigating away:
search, failed servers first with a transport glyph, a status line, Reconnect, and a `⋯` with Edit and a confirmed
Remove; Refresh, Manage and Add at the foot. One add/edit form (Command or URL, `secret:` rows, "Save and connect"
naming what runs) serves the popover and Settings › MCP servers. `mcp.servers.enable` / `disable` switch a server Off
without removing it. Left for later ([plans/31-deferred.md](../../plans/31-deferred.md)): known providers as plugin data,
registry search, browser sign-in, a card in the thread when the agent calls a failed server's tool, per-tool toggles
and per-thread scope.

## Tests

`pnpm exec vitest run plugins/mcp/test`

## Open

1. **Agents read `tools.list` through a deferred catalog**: agent-loop's `deferredTools` (`@exposed`, `mcp.*`) behind
   `tools.search` (see the agent-loop README, "Tool discovery"); MCP and WebMCP clients through `tools.surface`. Codex's
   MCP client name is not in `flatClients` yet (unverified).
2. **Phones through the relay** get `@default` only: `@tools` (every exposed operation, resolved per generation by the
   runtime server) is not expanded by the relay's static `expandExposure`, so a paired phone's palette lists tools it
   cannot call.
3. **CLI completions** for `notre tool` complete every operation id, not only exposed ones, and do not complete argument
   keys; both need a runtime boot that `__complete` avoids today.
4. **HTTP client notifications**: Effect's HTTP client transport has no GET/`subscriptions/listen` stream, so remote HTTP
   servers' `list_changed` is picked up only by `mcp.servers.refresh`.
5. **Resources are per server, not per caller**: a watched resource's `resources/updated` comes from one stream run as the
   server's caller (the inbox resource notifies on the serving participant's changes); reads run as the caller.
   Resource templates (parameterized subscriptions), prompts, `completion/complete` and `2026-07-28` input-required
   (MRTR) approvals are not served.
6. **Remote resources and prompts** of client servers are not operations yet (`mcp.<server>.resources.read` would be
   cheap: `McpClient.readResource`).
7. OAuth for remote MCP servers (`notre mcp sign-in`) is deferred (plan 13).
