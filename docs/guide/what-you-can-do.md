# What you can do

A tour of what NOTREcode does today, one task at a time. Every command here is a real `notre` command, and each one calls an
operation, so the same action is also an agent tool, an MCP tool and a web palette action
([Write a plugin](plugin-author.md) explains why). The [plugin catalog](../catalog/README.md) has one page per built-in
with its switches, operations and settings; [Commands](../reference/commands.md) lists every command.

## Start a turn

1. `notre` on a terminal opens the REPL; `notre -p "<prompt>"` runs one headless turn and prints the answer, and
   `notre chat "<prompt>"` runs one turn on a new thread and streams it here. Words after `notre` are never a prompt by
   accident: a word that names no command is an unknown command whose hint names those three forms (`cli.barePrompt:
   chat` brings the old bare prompt back).
2. `notre chat new "<text>"` starts a fresh thread, and `--workspace` gives it its own Jujutsu workspace beside the
   project, so parallel agents never edit the same checkout.
3. `notre threads list` and `notre runs list` show what exists; `notre status` prints the home, project, participant, plugins, approvals and inbox counts in one place.
4. `notre guide <chapter>` explains a concept (`overview`, `runs`, `models`, `json`, `headless`, …) without leaving the
   terminal.

## Keep work durable

1. A turn is a durable run: close the laptop on a permission request and `notre runs approve` or `runs.reject` from anywhere
   resumes it, because the journal is on disk.
2. `notre runs replay <id>` re-drives a recorded run against the recorded model answers, so a bug reproduces without
   spending tokens, and `runs.fork` starts a new run from an earlier one.
3. `notre runs storage` says what the journal costs (run rows, settled runs a prune could delete, artifacts they hold);
   `runs.retention` and `runs.storageWarning` decide what happens past the threshold. Details:
   [runs](../catalog/runs.md).

## Pick a model and who pays for it

1. `notre models list` shows every model the installed providers offer, with prices and whether an account is configured;
   `notre models recommend` picks the cheapest available one.
2. `models.accounts` holds the accounts, each `apiKey` a `secret:ALIAS` reference resolved from the environment — never a
   token on the command line. Several accounts per provider are supported.
3. Providers are plugins: Anthropic, OpenAI, DeepSeek, OpenRouter, any OpenAI-compatible server, and OpenCode Go through
   its OpenAI-compatible gateway (`models.accounts` with `"provider": "opencode-go"`, then `--model
   opencode-go/<model>`). `models.fallbacks` decides what runs when one fails. Details: [models](../catalog/models.md).

## Show a session that is not live

1. `notre replay record` runs the full-screen TUI with the session written to a `.notrereplay`: every call, answer, input
   and frame, scrubbed by the TUI's projectors, so a field no projector names is left out and reported instead of
   guessed.
2. `notre replay play <file>` opens that file offline: `space` plays, the arrows step, `home`/`end` jump. The web app opens
   the same file at `/?replay=<url>` (or a bare `/?replay` to pick one) and draws it in the real thread view, with
   play/pause, step, seek and speed, under a banner that says it is a replay.
3. For a bug report: record the session, then press `Copy` in the web player to put the archive on the clipboard, or
   attach the `.notrereplay` file itself. A recording holds no home path, no secret and no payload a projector did not
   declare, so it is safe to attach and it opens without this machine's kernel.

## Let the agent ask you a question

1. An agent asks with `questions.ask` (question, options, optional HTML preview, timeout) and the turn waits for the
   answer instead of guessing.
2. You answer from whichever channel you have open: the card under the tool row in the web UI, the inbox row,
   `notre questions list` then `notre questions answer`, or an MCP client. The same call asked again after a restart finds
   its question instead of asking twice.
3. `agent-loop.questions` turns the tool off (`{ "enabled": false }`) or changes the default timeout. Details:
   [agent-loop](../catalog/agent-loop.md).

## Make "done" mean the checks passed

1. Declare the project's typecheck, lint and test commands once in `project-checks.checks`; `notre checks list` shows them
   and each check's last result in the thread.
2. `notre checks run` runs them in the thread's workspace and records a receipt (status, exit code, duration, output tail,
   parsed test results); `notre checks done` answers whether the newest receipt passed on the workspace's current revision.
3. `project-checks.afterTurn: report` also runs them when an agent turn stops, and `requireFor` makes operations such as
   `backlog.done` refuse a missing receipt. Off by default (`notre plugins enable project-checks`). Details:
   [project-checks](../catalog/project-checks.md).

## Find the tool you need

1. `notre tools search <words>` ranks exposed tools by what they do (`/regex/` and `select:id,id` work too), and
   `notre tools describe <id>` prints the full input schema.
2. `notre tools call <id> --input '<json>'` runs a tool your channel did not list, as you, with its guards and permission requests.
3. A channel's context is budgeted: past 40 tools or ~10k tokens MCP and WebMCP clients get a small core plus
   `tools.search`, `tools.describe` and `tools.call`; `notre tools surface mcp` prints what a channel lists now, with both
   token estimates. Details: [mcp](../catalog/mcp.md).

## Drive the open web UI

WebMCP is off on a fresh installation; `notre plugins enable webmcp` (or its switch in Settings › Plugins) enables it.

1. Pair the tab. The owner's own tab on a loopback server pairs itself when it loads (`webmcp.autoPair`, on by default;
   `notre config set webmcp.autoPair false` turns it off); any other tab, person or origin pairs when someone clicks
   **Pair WebMCP** in it. The pairing id lasts while the tab is open, dies with the tab, and is revoked from the strip.
2. `notre page tools --remote --pairing <id>` lists what that tab registered — its page actions (`page.layout.open`,
   `page.palette.open`, `page.state`, …) and the exposed operations.
3. `notre page call page.state --remote --pairing <id>` reads that page,
   `notre page call page.layout.open --input '{"kind":"settings"}' --remote --pairing <id>` opens a panel, and any exposed
   operation id runs through the page's own connection, so the same guards and permission requests apply. Answering a
   permission request, sending and accepting a review stay the person's clicks.
4. Nobody at the browser (a script, a scratch check)? Drive the page with Playwright instead, as the `verify-notrecode`
   skill's `shot` and `smoke` do: a script cannot pair a tab nobody opened. Details:
   [webmcp](../catalog/webmcp.md).

## Keep a setup you like

1. `notre profiles list` shows the named user profiles (the built-in `minimal` and `full`, yours in the home and
   in the project); `notre profiles diff` says what one changes against the defaults, and `notre profiles use` selects one.
2. [Compose profiles](profiles.md) puts one profile together out of several: all of `full`, the plugins of one and the
   approvals of another, then your own values on top, and `notre profiles show` says what each document gave.
3. The [profile builder](/builder/) in these docs starts from the defaults or a built-in profile, toggles plugins and
   key settings, shows the diff, and copies a `notre config import` / `notre profiles import` string; `notre setup --web`
   opens the web UI's own setup page on this installation.
4. Layout presets save a named workbench: name one in the web layout menu, and `notre docklayout presets list` shows the
   layouts saved across your devices (`docklayout.presets.save` writes one from a script from a layout document).
   Details: [docklayout](../catalog/docklayout.md).

## Know who is watching

1. The thread header shows who has the thread open and which agent run holds it; `notre presence list <thread>` prints the
   same list, and `notre presence watch <thread>` heartbeats from a client.
2. Someone who cannot read a thread cannot see its presence, so private threads stay private. Details:
   [presence](../catalog/presence.md).

## Reclaim disk from thread workspaces

1. `notre workspaces landing` marks each thread workspace `clean`, `stale`, `ready`, `blocked` or `needs-you`.
2. `notre workspaces remove <thread>` removes one workspace, deletes its folder and drops its record, and refuses while a
   run or another jj workspace still uses it, or while it holds unlanded work. Recipe and safety notes: [Clean up thread workspaces](workspace-cleanup.md).

## Where to go next

1. [Plugin catalog](../catalog/README.md): what each built-in does, whether it is on by default, its operations and
   settings.
2. [Operations](../reference/operations.md) and [Commands](../reference/commands.md): every contract with its JSON
   Schema, and the command that runs it.
3. [Write a plugin](plugin-author.md): the same operations, from the other side.
