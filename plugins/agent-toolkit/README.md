# @notrecode/agent-toolkit

Everything the agent of a thread can use, in one read and one panel. Ported from `@dshfiles/agent-toolkit` 0.1.0 (MIT,
`toolkit-model.ts`, `toolkit-panel.tsx`, `context-model.ts`): DSH read its registries in the page; here one operation
answers every channel.

## What it does

- `toolkit.describe { threadId?, agent? }` (query, read-only): the tools the thread's agent is offered as the model sees
  them (name, operation, source `native` / `plugin` / `mcp` / `memory`, owner plugin, read-only or may write,
  destructive, always offered or found through `tools_search`), the plugins behind them with their tool counts, the
  skills, the MCP servers, the memory notes the thread can see and what the next turn's digest adds, and the instruction
  files and prompt sections the next turn loads. Without `threadId`: the agent's tools outside any thread.
- Every part is read through its owner's operation (`agent.tools`, `agent.context`, `plugins.list`, `skills.list`,
  `mcp.servers.list`, `memory.list`, `tools.exposed`). A part whose plugin is off is `null` with a gap that names the
  command that turns it on; only the tool set itself is required.
- The **Agent toolkit** panel (palette and the new tab's launcher): a thread picker (the thread it was opened on, else
  the newest), a filter by name, owner or description, the tabs All / Native / Plugins / MCP / Memory / Skills, then
  the Tools table, Plugins, MCP servers, Skills, Memory and Next turn. The tab and the filter narrow the one answer in
  the panel, so a keystroke never re-reads the registry. Two panels keep their own thread, tab and filter.
- `notre toolkit describe [--thread-id <id>]` prints the Tools table; `--json` the whole answer.

On by default: it only reads, stores nothing and starts nothing.

## Proof

- `test/toolkit.test.ts`: the read on a real kernel (sources, owners, read-only vs may write, a plugin that is off,
  an unknown thread).
- `test/ui.effect.test.ts`: the panel's scenes (pills, tabs, filter, a thread switch, Retry, two instances).
- `test/panel.system.test.ts`: the panel in the running app, desktop and phone screenshots under
  `artifacts/`.
