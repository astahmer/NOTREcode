# NOTREcodex

NOTREcodex is a distribution pack for NOTREcode: a configuration that makes a
NOTREcode installation work and look as close as possible to Codex. It turns
on the plugins Codex has an equivalent of and leaves their behaviour to
NOTREcode; it is configuration, never a fork.

> **Unofficial.** NOTREcodex is not affiliated with, sponsored by or endorsed
> by OpenAI. Its behaviour is modelled on openai/codex under Apache-2.0; no OpenAI or Codex logos,
> app icons or wordmarks are used. That licence covers the code, not its marks or trade dress.

## What it changes

The pack names every built-in plugin. It turns on only the 49 that match a
Codex feature, each listed below with where Codex has it. The sources were read
in openai/codex at `cfbdbdc` on 2026-12-31.

| Plugin                 | Codex feature                                                         | Source in openai/codex                             |
| ---------------------- | --------------------------------------------------------------------- | -------------------------------------------------- |
| `cli-repl`             | Terminal chat composer and slash commands                             | `codex-rs/tui/src/slash_command.rs`                |
| `cli-headless`         | `codex exec`, the headless run                                        | `codex-rs/exec`                                    |
| `threads`              | `/new`, `/resume`, `/rename`, `/fork`, `/archive`, `/delete`          | `codex-rs/thread-store`                            |
| `sessions`             | `/import` from Claude Code                                            | `codex-rs/external-agent-migration`                |
| `runs`                 | The rollout journal a session resumes from                            | `codex-rs/rollout`                                 |
| `agent-loop`           | The turn loop and `/compact`                                          | `codex-rs/core`                                    |
| `agent-runtimes`       | Model providers (OpenAI, Ollama, LM Studio)                           | `codex-rs/model-provider`                          |
| `ai-accounts`          | Sign in with ChatGPT, `/logout`                                       | `codex-rs/login`                                   |
| `models`               | `/model` and reasoning effort                                         | `codex-rs/models-manager`                          |
| `policies`             | `/permissions` and exec policy rules                                  | `codex-rs/execpolicy`                              |
| `decide`               | Auto-review of denied commands, `/auto-review`                        | `codex-rs/guardian-context`                        |
| `tools`                | The shell and `apply_patch` tools                                     | `codex-rs/apply-patch`                             |
| `web-tools`            | The `web_search` tool                                                 | `codex-rs/tools/src/tool_spec.rs`                  |
| `artifacts`            | Image input and `view_image`                                          | `codex-rs/attachment-store`                        |
| `workspace`            | `/cd`, `/pwd`, `/worktree`                                            | `codex-rs/worktree`                                |
| `reviews`              | `/review`                                                             | `codex-rs/tui/src/slash_command.rs`                |
| `code-viewer`          | `/diff` with untracked files                                          | `codex-rs/tui/src/get_git_diff.rs`                 |
| `diagrams`             | Mermaid diagrams in answers                                           | `codex-rs/mermaid`                                 |
| `processes`            | Background terminals, `/ps`                                           | `codex-rs/core/src/tools/handlers/unified_exec`    |
| `processes-supervisor` | `/stop` for every background terminal                                 | `codex-rs/core/src/tools/handlers/unified_exec`    |
| `delegation`           | Subagents, `/agents`, `/multi-agents`                                 | `codex-rs/prompts/src/multi_agent_instructions.rs` |
| `agent-presets`        | Agent roles                                                           | `codex-rs/agent-roles`                             |
| `side-chat`            | `/side`, `/btw`                                                       | `codex-rs/tui/src/slash_command.rs`                |
| `agent-plan`           | `/plan` and the plan tool                                             | `codex-rs/collaboration-mode-templates`            |
| `goals`                | `/goal`                                                               | `codex-rs/features/src/lib.rs`                     |
| `triggers`             | Goal and subagent turns that start themselves when the thread is idle | `codex-rs/core/src/codex_thread.rs`                |
| `instructions`         | `AGENTS.md` and `/init`                                               | `codex-rs/tui/src/slash_command.rs`                |
| `skills`               | `/skills`                                                             | `codex-rs/skills`                                  |
| `prompt-stash`         | `/presets`, reusable prompts                                          | `codex-rs/tui/src/slash_command.rs`                |
| `external-hooks`       | `/hooks`                                                              | `codex-rs/hooks`                                   |
| `mcp`                  | MCP servers and `codex mcp-server`                                    | `codex-rs/codex-mcp`                               |
| `memory`               | `/memories`                                                           | `codex-rs/memories`                                |
| `usage`                | `/usage` and token use in `/status`                                   | `codex-rs/tui/src/slash_command.rs`                |
| `thread-titles`        | Generated thread titles                                               | `codex-rs/tui/src/app/thread_title.rs`             |
| `config`               | `config.toml`, `/config`, `/debug-config`                             | `codex-rs/config`                                  |
| `plugin-manager`       | `/plugins` and the marketplace                                        | `codex-rs/plugin`                                  |
| `doctor`               | `codex doctor`, `/feedback`                                           | `codex-rs/cli/src/doctor`                          |
| `health`               | `/warnings`                                                           | `codex-rs/tui/src/slash_command.rs`                |
| `secrets`              | Stored credentials                                                    | `codex-rs/secrets`                                 |
| `secret-stores`        | Keyring credential storage                                            | `codex-rs/keyring-store`                           |
| `cloud-sessions`       | Codex cloud tasks                                                     | `codex-rs/cloud-client`                            |
| `web-app`              | The desktop app, `/app`                                               | `codex-rs/cli/src/app_cmd.rs`                      |
| `web-auth`             | The desktop app's sign-in to the local server                         | `codex-rs/websocket-auth`                          |
| `web`                  | The desktop app's preferences                                         | `codex-rs/cli/src/desktop_app/mod.rs`              |
| `ui-host`              | The side panels of the TUI and the desktop app                        | `codex-rs/tui/src/sidebar_tab_strip.rs`            |
| `docklayout`           | The desktop app's panel layout                                        | `codex-rs/tui/src/sidebar_chooser.rs`              |
| `themes`               | `/theme`                                                              | `codex-rs/tui/src/slash_command.rs`                |
| `voice`                | `/voice`, dictation into the composer                                 | `codex-rs/voice-host`                              |
| `catch-up`             | `/recap`                                                              | `codex-rs/tui/src/slash_command.rs`                |

It turns the other 109 built-ins off: Codex has no equivalent of them.
A plugin with no row in this table stays off; a test fails when the two
disagree.

It sets `cli.defaultInterface` to `tui`, so bare `notre` opens the terminal
chat on the current folder like `codex`. The Codex CLI is the intended default
runtime through `agent-runtimes`; no setting names a default runtime yet, so
the pack sets no model route.

It binds Codex's TUI slash names to NOTREcode's existing commands, screens and
operations through `cli-repl.aliases`: `/delete` → `/purge`, `/mcp` →
`mcp.servers.list`, `/rename` → `threads.rename`, `/recap` → `catchUp.recap`,
`/worktree` → `workspaces.startThread`, and more. Names NOTREcode already offers
(`/clear`, `/resume`, `/hooks`, `/export`, `/permissions`) need no alias. A
Codex name with no existing operation is not bound.

`/recap` uses the `catch-up` plugin's `catchUp.recap` operation, which counts
the current thread's turns, tool calls, changed files, how the newest turn
ended and the first line of the last answer, without a model. Codex's
model-written recap cell is not generated; the counts come from the messages.

`/feedback` is the `doctor` plugin's composer command (`installation.feedback`):
it writes a local JSON diagnostic bundle under `<home>/feedback/` — the doctor
report, runtime details and recent log tails, with credential-shaped text
redacted — and prints its path. It never uploads or sends anything by itself,
so Codex's upload-to-maintainers and its category and note form are not
offered (`codex-rs/feedback`); share the file yourself if you choose to.

Two Codex TUI names are commands in the TUI itself rather than aliases: `/raw
[on|off]` toggles Codex's raw output mode, drawing the transcript as plain
message text and Markdown source for clean terminal selection, and `/tui` opens
Codex's picker for the next launch's mode: Scrollback is NOTREcode's line REPL
(native terminal copy, paste and scrollback) and Fullscreen is the full-screen
TUI, saved as `cli.defaultInterface` without changing the running session.

It also selects Codex's permission choices: `approvals.mode` is `auto-edit`
(Auto: workspace edits run, commands ask), and `approvals.cycle` walks Read
Only, Auto and Full Access (`ask`, `auto-edit`, `full-access`) with
`approvals.cycleFullAccess` set to `always`. The three presets themselves come
from `approvals.presets`: Read Only, Auto and Full Access as data, picked with
`/approvals` in the TUI (`/permissions` shows the mode in effect and the deny
policies).

It draws Codex's default status line: `tui.statusLine` lists
`model-effort` (`gpt-5.5 default`), the folder under your home as `~/demo`
and the thread name, as Codex's `model-with-reasoning`, `current-dir` and
`thread-name` (`codex-rs/tui/src/chatwidget.rs`, `DEFAULT_STATUS_LINE_ITEMS`).

It draws `notre tui` the way Codex's terminal draws, as `tui.look` data: one
borderless column that opens on the thread, a `>_ NOTREcodex (v0.1.0)` header
with the folder (`codex-rs/tui/src/history_cell/session.rs`), the composer
`› Ask NOTREcodex to do anything` between two rules
(`codex-rs/tui/src/bottom_pane/chat_composer.rs`), answers after `•`, a call
as `▸ Running <command>` and finished calls folded into `▸ Ran 1 command`
(`codex-rs/tui/src/exec_cell/render.rs`), the approval as Codex's numbered
list (`Would you like to run the following command?`, `1. Yes, proceed (y)`,
`Press enter to confirm or esc to cancel`;
`codex-rs/tui/src/bottom_pane/approval_overlay.rs`), two footer rows:
the status line values, then `? for shortcuts`
(`codex-rs/tui/src/bottom_pane/footer.rs`), your messages on a shaded row
(`codex-rs/tui/src/style.rs`), a finished turn closed by
`▸ Worked for 5s • 12:00 PM` (`codex-rs/tui/src/history_cell/separators.rs`)
with no `Answered on` receipt under the first answer (Codex draws none),
and `/model` as a numbered list under the composer. Option 2 is NOTREcode's
"don't ask again for this tool in this thread" (`runs.approve` with
`remember: thread`): NOTREcode has no allow rule by command prefix, so the
pack does not offer Codex's `commands that start with` answer. The OpenAI
logo splash and the name Codex stay out (decision X3 of the NOTREcodex plan).

It lays out the web shell like the Codex desktop app, as `web.*` settings: the
`neutral` theme (Codex's dark grey with a blue accent) following the system's
light or dark, your messages untinted, a left rail of Threads, Plugins,
Automations and Skills only (`web.railKinds`, with `discover` named Plugins
and `triggers` named Automations through `web.panelNames`), no usage meter,
context ring, context column or status row (`web.regions`), no line under a
turn and no time beside a tool row (`agent-loop.turnSummary`), no tabs, view
header, row marks, model chip, share button, turn rail, date dividers, answer
receipts, composer extras or status bar (`web.hiddenParts`), the context
column folded to its toggle like the app's side panel
(`web.contextColumnStartsFolded`),
and a phone bar of Threads, New, Search and More (`web.phoneBar`; the app has
no phone layout). The app's screens are compared with its official
screenshots, since the app needs a ChatGPT sign-in (pairs
`web-codex-vs-notrecodex-*.png`).

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notrecodex
    notre packs install packs/notrecodex
    notre packs remove notrecodex

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
