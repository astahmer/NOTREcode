---
readme: plugins/mcp/README.md
screenshots: apps/web/artifacts/desktop-palette-tools-01-rows.png, apps/web/artifacts/desktop-palette-tools-02-table-result.png, apps/web/artifacts/phone-palette-tools-01-rows.png
recordings: apps/cli/artifacts/generated-command.txt, apps/cli/artifacts/generated-help.txt, plugins/mcp/artifacts/tools-surface.txt
---

One declaration exposes an operation everywhere: as an agent tool, an MCP tool on the built-in MCP server, a generated `notre` command and a web palette action. It also mounts outside MCP servers as operations.

## Use cases

1. **Use NOTREcode from Claude Code or Codex**: `notre mcp serve` publishes every exposed operation as an MCP tool, so another harness can create threads, start runs or search memory.
2. **Give your agents an outside MCP server**: `notre mcp servers add` mounts a server; its tools become `mcp.<server>.<tool>` operations that guards, budgets and approvals apply to.
3. **Keep a client's context small**: past 40 tools or 10k tokens a client gets a small core plus `tools.search`, `tools.describe` and `tools.call` instead of ~265 tools (~48k tokens); `notre tools surface mcp` prints what a channel lists now, with both token estimates, and `claude-code`-style clients that defer tools themselves keep the flat list.
4. **Script anything**: every exposed operation is a generated CLI command with flags from its schema (`notre <group> <verb> --help`).

## Key settings

1. `mcp.connectTimeoutSeconds`: how long to wait for an outside MCP server to answer its handshake before marking it unavailable.
2. `mcp.surface`: the tool surface a channel lists (`mode` `auto` | `flat` | `progressive`, `core`, `maxTools` 40, `maxTokens` 10 000, `flatClients`); past the size limit `auto` switches to the progressive surface.
3. `mcp.defaultExposures`: also expose the harness's own reads, `threads.create`, `messages.send` and the live lists to MCP callers; off means only what plugins mark is served.
4. `mcp.http`: serve the Streamable HTTP MCP endpoint on the server profile (authenticated by `server.tokens`); off by default, stdio is the default transport.
5. `mcp.exposeReadToolsFrom` lists trusted server names whose read-only tools appear in the shared catalog. It defaults to an empty list.
