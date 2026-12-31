# @notrecode/acp

`notre acp` serves notrecode as an [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview) agent: Zed,
Cursor, Goose and anything else that spawns an ACP agent as a subprocess talk to it over JSON-RPC 2.0 (one JSON object
per line) on the process stdio. Sessions are notrecode threads, prompts are ordinary `messages.send` + `agent.run` turns,
and each tool-call permission request an editor shows is a `runs.approve` / `runs.reject` on the waiting run.

ACP is a channel, like MCP: this plugin adds no business operation. Everything it does is an existing one.

## Gemini CLI over ACP

Install [Gemini CLI](https://geminicli.com/docs/cli/acp-mode/) on the machine serving NOTREcode and sign in there.
Enable the `acp.gemini` setting (off by default), then choose `gemini` in the thread. The runtime starts `gemini --acp` in the workspace,
passes an explicit model with `--model`, and uses the CLI's own credentials and settings. Model calls can incur charges.

Each local turn opens a fresh stdio connection. Later turns load the saved session and skip the history Gemini replays.
Text, thoughts, tool calls and results stream into the thread. The CLI decides which operations require confirmation.
For each ACP permission request the runtime applies the thread's approval policy and selects only a one-time option.
If no matching option exists, it cancels that request. Interrupting a turn stops the local process.

This client supports text prompts and agents that exit on stdin EOF. It does not delegate file or terminal operations,
forward MCP servers, run on remote workers or preserve a live process across a server restart. Another local ACP agent
can use `acpProtocol` from `@notrecode/acp/client` and supply its own binary, arguments, id and default model.

## Editor wiring

```json
{ "agent_servers": { "notrecode": { "type": "custom", "command": "notre", "args": ["acp"] } } }
```

Run it from the project you want served (or set `NOTRECODE_PROJECT`): `session/new` only accepts a `cwd` equal to that
project or inside it. Diagnostics go to stderr; stdout carries only JSON-RPC lines. Caller provenance, permission policy
and credentials are the installation's own, the same as `notre -p`; stdio is spawned by your editor under your account.

## Wire mapping

| ACP                                  | notrecode                                                                                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`                         | `protocolVersion: 1`, `loadSession`, prompt capabilities (image/audio off, embedded context on), `session/list`                                                 |
| `session/new {cwd, mcpServers}`      | `threads.create {title: "ACP session", project}`; a foreign `cwd` is `-32602` naming the served project                                                         |
| `session/load {sessionId}`           | `threads.get`, then `messages.list` page by page as `user_message_chunk` / `agent_message_chunk` / `tool_call` / `tool_call_update`                             |
| `session/list {cwd?, cursor?}`       | `threads.list {project, cursor}` → `{sessions: [{sessionId, cwd, title, updatedAt}], nextCursor?}`                                                              |
| `session/prompt {sessionId, prompt}` | `Text` parts, `resource_link` as `@<uri>`, embedded `resource` text; then `messages.send` + `agent.run {wait:false}`                                            |
| `agent.events` deltas                | `agent_message_chunk` / `agent_thought_chunk`; `ToolCalled` → `tool_call` (`pending`), `ToolFinished` → `tool_call_update`                                      |
| Run waiting `waitingApproval`         | `session/request_permission` with `approve` (allow once) and `reject` (reject once); anything but `approve` is a rejection                                      |
| `session/cancel {sessionId}`         | `agent.interrupt` on the session's active run; the prompt then answers `cancelled`                                                                              |
| Turn end                             | `stop`, `max-steps`, `interrupted`, `rejected` → `end_turn`, `max_turn_requests`, `cancelled`, `end_turn`; a failed run is `-32603` with `notre runs show <id>` |

Tool kinds map from the operation id: `fs.read`/`fs.list`/`fs.glob` → `read`, `fs.grep`/`*.search` → `search`,
`fs.write`/`fs.edit`/`fs.patch` → `edit`, `shell.*`/`processes.*` → `execute`, `web.*` → `fetch`, everything else `other`.

## Provenance

1. The hand-written schema subset (`src/schema.ts`) follows ACP schema v1 as published in
   `@agentclientprotocol/sdk@2.12.0/schema/v1/schema.json` (Apache-2.0, Zed Industries). The SDK is not a dependency: it
   is the test oracle of `plugins/acp/test/acp-cli.system.test.ts`, which checks the real wire shapes against the upstream
   client.
2. `src/prompt-turn.ts` adapts `apps/cli/src/turn.ts` (`settle`, `untilResting`, `runTurn`). It is a copy on purpose, so
   the plugin keeps no dependency on `apps/`.

## Limitations (v1)

1. **Editor-supplied `mcpServers` are ignored**, with one stderr line per session that names the count. ACP wants
   stdio MCP servers mapped to the agent's own MCP client; notrecode serves its catalog from its own plugins, and adding
   them would persist installation-wide servers behind the person's back. A session-scoped attach needs a seam in
   `plugins/mcp` (follow-up task); `mcpCapabilities` stays unadvertised.
2. Image and audio prompt blocks are refused `-32602` with a recovery hint, and `promptCapabilities` says so.
3. `session/set_mode` (modes ↔ `agents.list`), `available_commands_update` (exposed operations as slash commands), plan
   updates, `fs/*` and `terminal/*` client delegation, and `session/resume` / `session/close` are not wired.
4. One turn at a time per connection: a second `session/prompt` while a turn is in flight is answered by the run that is
   already active, the same rule `agent.run` applies per thread.

## Open

1. The turn driver is adapted, not shared, with `apps/cli/src/turn.ts`. A follow-up extracts it into
   `@notrecode/agent-loop` so the CLI, ACP and any future editor bridge drive one turn implementation.
2. Session-scoped MCP servers (limitation 1) once `plugins/mcp` exposes a per-session attach.

## Tests

`pnpm exec vitest run plugins/acp/test`
