# @notrecode/agent-presets

Agent presets as data (VISION §3.3): a named role (prompt, model, tool policy, stricter permissions, a step cap) that a
thread chooses, or that the installation uses by default. The agent loop asks `agentPresets.resolve` when a turn starts
and applies the answer; a thread without a preset runs exactly as before. Built, not ported: opencode's agents
(`.opencode/agent/*.md`) and Claude Code's subagents (`.claude/agents/*.md`) are the same idea as prompt files, but
neither has a tool policy that can only narrow, nor a rule that an agent cannot loosen its own role. A Claude Code
project's subagent files can be read as presets with the `claudeAgents` setting (below).

## A preset

```json
{
  "id": "reviewer",
  "name": "Reviewer",
  "description": "Reads the change and reports problems ranked by impact; never edits.",
  "instructions": "You are reviewing, not building. …",
  "model": "anthropic/claude-sonnet-5-6",
  "tools": { "allow": ["fs.read", "fs.grep", "code.*"], "deny": ["fs.write"] },
  "approvals": "ask",
  "memory": "own",
  "budget": { "maxSteps": 30 },
  "tags": ["review", "read-only"]
}
```

| Field          | What the agent loop does with it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instructions` | Appended to the agent's system prompt after a blank line (`<agent prompt>\n\n<instructions>`), before the instruction files and memory. It is part of the frozen prompt prefix, so it is cached like the rest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `model`        | A route id. Used when neither the caller (`agent.run { model }`) nor the thread (`agent-loop.defaultModel --thread`) names one; before the agent's own model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `tools`        | `inherit` (default), or `{ allow?, deny? }` over operation ids and `prefix.*`. It filters the agent's always-loaded tools **and** its deferred catalog, so a denied tool is neither offered nor callable by name, and `tools_search` never finds it. It never adds a tool. The MCP server checks the same list on every tool call, and Claude Code holds its own tools to it; a CLI that cannot be held refuses the turn. `rules: [{ tool, match, reason, grant }]` refuse single calls of a tool the agent keeps: `match` is a regular expression over the call's input as JSON (empty: every call; one that does not compile refuses every call), and the refusal the model reads names `reason` and `grant`, the step that allows it. A refused call is never offered for approval. A list also holds `wake.me` to the calling thread's own agent: a wake that names another agent, or that watches `poll` or `script` while the list leaves out `shell.run`, is refused (those sources run a command), and so is mail to a `run:<id>` address, which resumes as that run's agent. |
| `approvals`    | `inherit` (default) or `ask` (ask before every mutation). There is no looser value: `inherit` under an agent configured with `approvalMode: 'ask'` still asks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `memory`       | `shared` (default) or `own`. `own` makes the agent loop ask `memory.digest` and its own `memory.search` calls for this preset's `role:<id>` notes, which come first; the shared notes stay in view. Not a permission: switching between `shared` and `own` is never a loosening, so an agent may do it alone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `budget`       | `{ maxSteps }`: the lower of this and the agent's own `maxSteps` applies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tags`         | Free labels; `agentPresets.list { tag }` filters by one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Eight presets are seeded as defaults (editable and hidable, below): `reviewer` (read-only tools, `approvals: ask`), `planner` (read-only tools, 30 steps) and `coordinator` (read-only tools plus thread, run, mail, landing and workstream reads, `agent.delegate`, `agent.children`, `agent.steer`, `agent.interrupt`, `agent.timeLimit`, `workflows.run`, mail, questions and wakes), the
roles the review steps and only reads name (plans/09); and the restricted roles the agent templates name
([plugins/agents](../agents/README.md)): `executor` (all tools, but call rules refuse pushing, opening pull requests,
settings, plugin and account writes, installs, and secret reads, each naming how to grant it), `designer` (the
executor's rules plus no history edits), `qa-tester` (the executor's rules, and file writes only under `plans/`, `.tmp/`
or an `artifacts/` folder), `researcher` (read-only tools and the web, writes only under `plans/`) and `drawer` (the
read-only tools plus `whiteboard.list|read|create|update|draw|export`, so it can draw and export a board but never
remove or restore one). None of them
sets `memory`, so every built-in role stays shared until an eval shows per-role notes pay for themselves. File
tools already refuse paths outside the workspace; a shell command is held to it by `tools.sandbox` mode `enforce`. Any
layer below can replace them whole.

## On external CLIs

A list is held on Claude Code for the CLI's own tools, and by the MCP server for NOTREcode's operations; a CLI that cannot be
held is refused before the turn. Call rules are checked by the MCP server and the agent loop, but not on a CLI's own Bash or
Edit when the preset has rules only. Helpers are not bound by it: each thread runs its own preset.

## Built in, edited, hidden

The eight built-ins are defaults, not the list. `list` marks each preset `active` or `disabled` and names its source, so:

1. **Built in** (`source: builtin`) is the seeded default. Editing one writes a home copy with the same id (it shadows the
   built-in) and the entry becomes `home` with `shadows: ['builtin']`; **Reset** is `agentPresets.remove`, which deletes the
   copy so the built-in shows again.
2. **Hidden** is the `agentPresets.disabled` setting: a list of ids in config, so it exports with the profile. A disabled
   preset keeps its place in `list` (a built-in has no file, so hiding is the only way to take it out) and leaves every
   choice — the pickers, `set` — while a thread bound to it fails closed with `is disabled` and the command that shows it.
3. The Agents panel's **Tool presets** tab is the UI: the list with its Built in / Edited / Hidden chip, New preset,
   Duplicate, edit (name, description, the tools it keeps and the tools it never has), Reset and Delete for a copy, Hide and
   Enable for any. It calls the same operations as `notre presets …`, agents and MCP.

## Where presets come from (resolution order)

Strongest first; the first layer that defines an id wins **whole** (no field merge: half a role from each layer is a role
nobody wrote), and `list`/`show` report the layers it shadows:

1. **Home**: `<home>/agents/<id>.json` (`NOTRECODE_HOME`, `~/.notrecode` by default).
2. **Project**: `<project>/.notrecode/agents/<id>.json`, only while the project is trusted (`notre trust grant`). An untrusted
   project's folder is listed under `skipped` with how to load it.
3. **Config**: `plugins.builtin.agent-presets.config.presets` (installation, profile or trusted project config).
4. **Built-in**: `reviewer`, `planner`, `coordinator`, `designer`, `drawer`, `executor`, `qa-tester`, `researcher`.

Why this order: it is the order named profiles already use (`packages/runtime/src/user-profiles.ts`): a person's home
comes before what a repository suggests, so a cloned repository cannot redefine a role the person relies on, and a
project's files load only under the same trust rule as the rest of its `.notrecode/`. Files beat config because a file is
what `create`/`update` write and what a person edits by hand; config is for presets shipped with a profile or pack. A
file whose `id` does not match its name, or that does not decode, is skipped with the reason.

### Claude Code subagent files

`plugins.builtin.agent-presets.config.claudeAgents` (default `false`: nothing is read) turns on loading
`~/.claude/agents/*.md` (honoring `CLAUDE_CONFIG_DIR`) and `<project>/.claude/agents/*.md` as presets, in the home and
project layers respectively. A project's Claude agents load only while the project is trusted (`notre trust grant`),
like hooks; an untrusted one is listed under `skipped` with how to trust it. Native `.notrecode/agents/*.json` files in
the same layer win over a Claude file with the same id, which is skipped with the reason.

The YAML front matter is decoded with Effect Schema and mapped onto the preset fields:

| Claude Code field | Preset field      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | `id` and `name`   | Lower-case letters, digits and hyphens; the preset id.                                                                                                                                                                                                                                                                                                                                                                           |
| `description`     | `description`     | Required.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| prompt body       | `instructions`    | Required; the role prompt after the closing `---`.                                                                                                                                                                                                                                                                                                                                                                               |
| `tools`           | `tools.allow`     | `Read`→`fs.read`, `Write`→`fs.write`, `Edit`/`MultiEdit`→`fs.edit`, `Glob`/`LS`→`fs.glob`, `Grep`→`fs.grep`, `Bash`→`shell.run`, `BashOutput`→`shell.output`, `KillBash`/`KillShell`→`shell.kill`, `Task`→`agent.delegate`, `WebFetch`→`web.fetch`, `WebSearch`→`web.search`, `TodoWrite`→`todos.write`, `mcp__<server>__<tool>`→`mcp.<server>.<tool>`. Only these are kept, so the preset narrows tools and never loosens them. |
| `disallowedTools` | `tools.deny`      | Same mapping; the named operations are denied.                                                                                                                                                                                                                                                                                                                                                                                   |
| `model`           | `model`           | Only a `provider/model` route id is set; `inherit` leaves it unset. A Claude alias such as `sonnet` is reported, never guessed.                                                                                                                                                                                                                                                                                                  |
| `permissionMode`  | `approvals`       | `default` becomes `ask` (stricter); any other value has no preset equivalent and is reported.                                                                                                                                                                                                                                                                                                                                    |
| `maxTurns`        | `budget.maxSteps` | A whole number from 1 to 10000.                                                                                                                                                                                                                                                                                                                                                                                                  |

Every field or tool with no preset equivalent (`hooks`, `mcpServers`, `skills`, `background`, `isolation`, `effort`, an
unmapped tool, a `Bash(...)` restriction, a model alias, a stricter-only `permissionMode` value) is listed on the
preset's `unsupported` array with its field, value, why and what to do instead; it is never silently dropped. A file
that does not decode, has no `name` or prompt body, or has a bad `maxTurns` is listed under `skipped` with its path and
the fix, and the other files beside it still load.

Which preset a thread runs with is the setting `agent-presets.preset`, read through `config.resolve`, in three states:

1. **Inherit** (no thread value; `set inherit <thread>` returns to it): the project, profile or installation value
   (`set <id>` without a thread), else none. `resolve` says `default` or `none`.
2. **A preset** (`set <id> <thread>`): that preset. `resolve` says `thread`.
3. **None** (`set none <thread>`): no preset at all, even under a default: no role prompt, no tool filter. `resolve` says
   `opted-out`. On a thread that had no choice and no default, this changes nothing.

For the default itself, `none` and `inherit` both remove it. Reusing the config layers means `notre config get agent-presets.preset --thread <id>` shows where the choice came
from, and exporting config carries the default.

## Operations (every channel)

| Id                     | Kind     | CLI                                                 | What                                                                                                                     |
| ---------------------- | -------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `agentPresets.list`    | query    | `notre presets list [--tag t]`                      | Every preset with its source, shadows, whether it is `active` or `disabled`, files skipped and why, the default.         |
| `agentPresets.show`    | query    | `notre presets show <id>`                           | One preset as it resolves.                                                                                               |
| `agentPresets.resolve` | query    | `notre presets resolve [thread]`                    | What the next turn of a thread applies (contract in `@notrecode/runtime-contracts/tool-policy`).                         |
| `agentPresets.create`  | mutation | `notre presets create --preset … [--where project]` | Writes a new file (home by default); fails when that place already has the id.                                           |
| `agentPresets.update`  | mutation | `notre presets update <id> --instructions …`        | Rewrites a home/project file in place; a config or built-in preset is copied to the home with the change (shadowing it). |
| `agentPresets.remove`  | mutation | `notre presets remove <id> [--confirm]`             | Deletes the home/project copy; the next layer shows again (Reset in the panel). Without `--confirm` it previews.         |
| `agentPresets.disable` | mutation | `notre presets disable <id> [--confirm]`            | Hides a preset from every choice without deleting it: it stays listed as disabled. Works on a built-in. Previews first.  |
| `agentPresets.enable`  | mutation | `notre presets enable`                              | Shows a hidden preset again.                                                                                             |
| `agentPresets.set`     | mutation | `notre presets set <id\|inherit\|none> [thread]`    | Chooses the thread's state (above), or the default without a thread. Applies from the next turn.                         |

The same declarations (`src/exposures.ts`) make them agent tools, MCP tools and web palette actions. The web thread header
has a preset picker (`thread.composer.start` slot, after Plan in the composer's control row, `ui/preset-picker.js`, Effect UI module): it lists the presets, shows
the thread's current one and calls `set`; `picker: false` removes it. Proven by
[`apps/web/test/agent-presets.system.test.ts`](../../apps/web/test/agent-presets.system.test.ts), its size and place in a browser by
[`apps/web/test/agent-boxes.system.test.ts`](../../apps/web/test/agent-boxes.system.test.ts).

## What an agent may do

1. **An agent asks, a person answers.** `set` (a thread's preset or the default), `create`, `update`, `remove`, `disable`
   and `enable` called by an agent put a card in the thread: who asks, the name of everything that changes, how many open
   threads it touches (also when that is none), what holds now and what would hold after a yes. A yes makes that one change
   once and gives no standing right: a changed request, or a preset that changed since, asks again. A change that fails uses
   the yes up too, and says whether nothing or a part of it was changed. A switch to the choice that already holds asks nobody. An agent cannot ask for another
   model: only a person picks a preset's model.
2. **Taken back in one place.** The Rights and changes panel (`@notrecode/runs`) lists each change a person allowed, and
   Take back puts the earlier choice back unless something changed it since. The settings of this plugin that decide what
   agents may do (`enabled`, `preset`, `presets`, `disabled`) are saved by a person only, or by such a yes.
   The default and the hidden presets are read in each call, so changing them loads no plugin again.
3. **No loosening by construction.** A preset filters tools and only tightens permissions and steps, so even a person's
   preset cannot give an agent more than its settings does.
4. **Fail closed.** A thread bound to a preset that no longer resolves fails `agent.run` with a hint (choose another or
   clear it) instead of running without the preset's limits.
   A turn on an external CLI that names no agent is refused too when the thread's saved agent was deleted, or runs on
   another CLI and its preset has a tool list. The message waits in the queue or the thread until another agent is chosen.
5. **Running turns keep their preset.** `agent.run` resolves the preset once and stores it in the turn's run input, so a
   `set` during a turn (or a resume after a restart) never changes it mid-turn; the next turn, including an automatic
   follow-up turn or a steer after the turn ended, reads the new one, and takes the new preset's model when the preset
   changed; a model the caller named (`agent.run { model }`, recorded as `requestedModel` in the run input) stays.

## Use

```ts
import { distributionBuiltins } from '@notrecode/runtime'

const entry = (yield * distributionBuiltins()).find(candidate => candidate.id === 'agent-presets') // on by default
```

Config (all optional): `{ preset?: '<id>', presets?: AgentPreset[], picker?: boolean, claudeAgents?: boolean }` (`claudeAgents` defaults to `false`).

## Design: Settings › Tool presets

Each row is a name, a state chip (Built in, Edited, Hidden) and counts on one line, its description on the next, as
Raycast's and VS Code's lists read; Hide and Reset sit on the row (Enable when hidden) and a hidden built-in keeps its
row. Editing a built-in saves a copy and Reset brings the default back (Raycast's duplicate); the editor holds the allow
and never lists (Cursor's form). The row says how narrow a preset is by counts, never by printing its patterns, and
hiding works for a built-in nobody copied.

## Tests

`pnpm exec vitest run plugins/agent-presets`

## Progress

1. Done: contracts, files/config/built-in catalog, seam in agent-loop, guards, exposures, picker, tests.
2. Done (lead feedback): the opt-out state (`none` on a thread), the new preset's model on later turns, the CLI command
   cache invalidated (`apps/cli/src/exposed/manifest.ts` format 5).
3. Page proof: [`apps/web/test/agent-presets.system.test.ts`](../../apps/web/test/agent-presets.system.test.ts) (the
   default is `inherit`, the built-in presets are offered, a pick is stored server-side and survives a reload), screenshots
   [`presets-desktop-01-picker.png`](../../plugins/agent-presets/artifacts/presets-desktop-01-picker.png),
   [`presets-desktop-02-chosen.png`](../../apps/web/artifacts/presets-desktop-02-chosen.png),
   [`presets-phone-01-picker.png`](../../plugins/agent-presets/artifacts/presets-phone-01-picker.png),
   [`presets-phone-02-chosen.png`](../../apps/web/artifacts/presets-phone-02-chosen.png).
