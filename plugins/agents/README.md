# @notrecode/agents

The agent folder, ported from `@dshfiles/agents` (MIT): saved agents as `@handles` with a name, a glyph, a colour, a
brief, a model, a reasoning effort and a tool preset, and the record of what each one did.

The agents themselves are the loop's settings (`agent-loop.agents`), so they export, import and compare like any other
setting, and the agent `agent.run { agent }` runs is the one the folder saved. This plugin owns the identity fields
and their edits; its own SQLite tables hold what a settings file cannot: the threads each agent ran in and its
history.

| Operation          | What it does                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents.save`      | Creates (`create: true`) or edits an agent; a field left out keeps its saved value. `from: <template>` fills the fields the draft leaves out from a template. |
| `agents.templates` | The roles an agent can be created from, with which of their routes this install can call.                                                                     |
| `agents.enable`    | Turns an agent on or off: an agent that is off is left out of the `@` menu and mentions.                                                                      |
| `agents.remove`    | Removes an agent (`confirm: true`); its threads stay. The built-in `@default` cannot be removed.                                                              |
| `agents.threads`   | The threads an agent ran in, newest first, with how many and when it last ran.                                                                                |
| `agents.events`    | Its history: created, edited (which fields), enabled or off, removed, each thread it started.                                                                 |

The Agents panel (`Open Agents` in the palette) lists the loop's own agents beside an editor with Settings, Threads and
Events tabs. Start thread runs `page.thread.new { agent }`: a new tab whose first message runs that agent.

A fallback route may name the CLI that runs it (`"harness": "vibe"`, with a model and an account of that CLI). Each turn
starts on the first route with room, on the API or on that CLI, and the thread says which account took it and why the
ones before it were skipped.

The editor lists an agent's models in the order they are tried: name, who pays, the CLI that runs it when it is not
NOTREcode, and at the right what holds now (`Runs next`, `Limit reached until 14:20`). A click opens one row to change
the model, the account and the program that runs it, or to move it, disable it or remove it. A row also moves by its
grip, with a mouse or a finger (Escape puts it back), and with Alt and the up or down arrow; what each row says follows
the new order, and Save stores it. Add a fallback offers every API model and each CLI's recorded models under "Any <CLI> account" and each account that is on, here and signed in; a CLI row says "runs in <CLI>" beside its model, and a fallback saves the CLI it runs in. A model that only a CLI runs cannot come first. ![The models of an agent](artifacts/cli-fallback-desktop.webp)
![A model carried above the first one](artifacts/model-order-drag-desktop.webp)

## Templates

A template is an agent draft, not a third concept (Claude Code subagents, opencode agents and Raycast's "Create from
template" do the same): a role with a brief, a restricted [agent preset](../agent-presets/README.md), an effort and a
**preferred route list**. `agents.save { from }` makes the first route this install can call the agent's model and the
rest its fallbacks, so a missing account falls through to the next route instead of pinning one model; with no callable
route it refuses and names the account or slot to set up.

| Template         | Preset       | Routes, first to last                                     |
| ---------------- | ------------ | --------------------------------------------------------- |
| `designer`       | `designer`   | Claude Opus (claude-work), then any account               |
| `ui-reviewer`    | `reviewer`   | Claude Opus (claude-work), then any account               |
| `planner`        | `planner`    | Claude Opus, then GPT-6.2 Sol, then GPT-6.1 Terra         |
| `executor`       | `executor`   | DeepSeek 4.1 Flash on every account, then GPT-6.1 Terra   |
| `cheap-executor` | `executor`   | DeepSeek 4.1 Flash on every account, then GPT-6 Luna last |
| `reconciler`     | `executor`   | GPT-6.1 Terra                                             |
| `reviewer`       | `reviewer`   | Claude Opus, then GPT-6.1 Terra                           |
| `researcher`     | `researcher` | GPT-6.1 Terra, then DeepSeek 4.1 Flash                    |
| `qa-tester`      | `qa-tester`  | DeepSeek 4.1 Flash on every account, then GPT-6.1 Terra   |
| `drawer`         | `drawer`     | GPT-6.1 Terra, then DeepSeek 4.1 Flash                    |
| `lead`           | host default | Claude Opus, then GPT-6.2 Sol                             |

A route is `{ "model": "<provider>/<model>", "account": "<accountId>" }`, the model as `notre models list` names it and the
account that pays; without `account` the default one does. It is ready when `models.list` offers the model and the
account, if named, is set up and on.

`plugins.builtin.agents.config.templates` replaces the list whole. A template route may name a slot (`{ "slot":
"<name>" }`) for a model nobody can name yet; `slots.<name>` fills it (`notre config set
plugins.builtin.agents.config.slots.<name> '{"model":"<provider/model>"}'`).
