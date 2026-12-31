# NOTREcodex

NOTREcodex is a distribution pack for NOTREcode: a configuration that makes a
NOTREcode installation work and look as close as possible to Codex. It turns
on the plugins Codex has an equivalent of and leaves their behaviour to
NOTREcode; it is configuration, never a fork.

> **Unofficial.** NOTREcodex is not affiliated with, sponsored by or endorsed
> by OpenAI. Its behaviour is modelled on openai/codex under Apache-2.0; no OpenAI or Codex logos,
> app icons or wordmarks are used. That licence covers the code, not its marks or trade dress.

## What it changes

The pack names every built-in plugin. It turns on only the 50 that match a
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
| `notrecodex-themes`    | The default colours, Codex's accent on dark and light                 | `codex-rs/tui/src/style.rs`                        |

It turns the other 112 built-ins off: Codex has no equivalent of them.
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
in the Codex look it first asks `How was this?` in a bottom-pane list (bug, bad
result, good result, safety check, other; `codex-rs/tui/src/bottom_pane/feedback_view.rs`)
and writes a local JSON diagnostic bundle under `<home>/feedback/` with the
chosen category, the doctor report, runtime details and recent log tails, with
credential-shaped text redacted, then prints its path as a transcript note. It
never uploads or sends anything by itself, so Codex's upload-to-maintainers and
its note form stay out (`codex-rs/feedback`); share the file yourself if you
choose to. `/copy` opens Codex's copy list (`Copy whole response` and each code
block of the last answer; `codex-rs/tui/src/transcript_view/copy_mode.rs`) rather
than copying silently.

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
list with the call's own `Reason:` line and Codex's command-prefix answer
(`1. Yes, proceed (y)`, `2. Yes, and don't ask again for commands that start
with …`, `3. No, and tell NOTREcodex what to do differently (esc)`), the
decision recorded above the call (`✔ You approved NOTREcodex to run … this
time`), two footer rows: the status line values, then `← for agents · ? for
shortcuts` with `⚠ N warning · f2 to view` on the right while open health
entries exist (`codex-rs/tui/src/bottom_pane/footer.rs`,
`codex-rs/tui/src/bottom_pane/chat_composer/warning_notice.rs`), your messages
on a shaded row (`codex-rs/tui/src/style.rs`), a finished turn closed by
`▸ Worked for 5s • 12:00 PM` (`codex-rs/tui/src/history_cell/separators.rs`)
with no `Answered on` receipt under the first answer (Codex draws none), and
bottom-pane pickers (`tui.look.overlay: bottom`) for the slash list, `/model`,
`/statusline`, `/tui`, `/copy` and `/feedback`, with a local command's answer or
failure written into the transcript as a `• ` or `■ ` note
(`codex-rs/tui/src/history_cell/notices.rs`). The OpenAI logo splash and the
name Codex stay out (decision X3 of the NOTREcodex plan).

It lays out the web shell like the Codex desktop app, as `web.*` settings: the
`codex` theme (see Themes) following the system's
light or dark, your messages untinted, a new thread headed "What should we build
in <project>?" (`threads.newPageHeading`, `threads.newPageQuestion`) over a
message box that reads "Ask NOTREcodex anything, @ to use plugins or use
files" (`web.composerPlaceholder`), one sidebar of rows like the app's: Threads,
Plugins, Automations and Skills only (`web.railKinds`, with `discover` named
Plugins and `triggers` named Automations through `web.panelNames`) drawn as rows
over the thread list, Settings and the other foot icons under it
(`web.railPlace: sidebar`), no usage meter,
context ring, context column or status row (`web.regions`), no line under a
turn and no time beside a tool row (`agent-loop.turnSummary`), no tabs, view
header, row marks, model chip, share button, turn rail, date dividers, answer
and approval receipts, composer extras or status bar (`web.hiddenParts`), the context
column folded to its toggle like the app's side panel
(`web.contextColumnStartsFolded`),
and a phone bar of Threads, New, Search and More (`web.phoneBar`; the app has
no phone layout). A thread with changes shows Commit in its header, which opens
the app's commit dialog: branch, changes, a message and Commit, Commit and push
or Commit and create PR (the workspace plugin's, on every installation). The app's screens are compared with its official
screenshots, since the app needs a ChatGPT sign-in (pairs
`web-codex-vs-notrecodex-*.png`).

## Themes

The pack enables `notrecodex-themes` and sets `web.theme` to
`{ "mode": "system", "name": "codex" }`, picking the Codex palette in Settings ›
Appearance on the system's light or dark. `notrecodex-themes` ships one palette
document (`palettes/codex.json`) built from Codex's default colours: Catppuccin
Mocha on dark and Catppuccin Latte on light (Codex's adaptive default syntax
themes), with Codex's fixed UI accent (`#63a8f8` dark, `#1c64c8` light), light
selection fill (`#a4cdfb`) and muted warning (`#c4a767` dark, `#8b6214` light)
from `codex-rs/tui/src/style.rs`. The document decodes with `PaletteDocument`
and goes through the shared `loadPaletteThemes` loader
(`@notrecode/notret3-themes/palette`); there is no second theme system, and the
`notret3-themes` plugin itself stays off, as Codex has no other palettes.
Provenance, the Apache-2.0 Codex licence and the MIT Catppuccin licence are in
`plugins/notrecodex-themes/NOTICE.md` and the `LICENSE-*` files beside it.

## Keymap

The pack declares a `codex` keymap preset in `web.keymapPresets` and activates
it for the TUI with `web.keymapActive: { "tui": "codex" }`; `web.keymapBindings`
is left for the person's own overrides. The bindings are data on the shared
keymap contract (`packages/runtime-contracts/src/keymap.ts`), written with
`surface: "tui"`. `notre tui` reads them at start (`apps/tui/src/setting.ts`,
`tuiKeymapOf`) and runs a bound press as the command it names before its own
keys; `composerFocus` holds while the composer has the keys and Vim editing is
off. A `super+` key never reaches a terminal program, so those bindings stay
inert in the TUI. Every `command` is a typed command id that
NOTREcode already declares on the TUI controller (`apps/tui/src/app/ui-control.ts`
and `apps/tui/src/app/key-help.ts`), never a new command.

Codex binding source: openai/codex `cfbdbdcc4a6308425c91e70d30fca332f1bdd530`
(2026-12-28), `codex-rs/tui/src/keymap.rs` (`built_in_defaults`),
`codex-rs/tui/src/keymap/chords/leader_defaults.rs` and
`codex-rs/config/src/tui_keymap.rs`. No `~/.references/codex` checkout exists on
this machine; the same commit was read from the reference checkout and verified
against GitHub raw files at that hash. Anything Codex changes after that commit
is unknown.

Mapped Codex actions (`when: composerFocus` where a binding edits the composer):

- `toggle_shortcuts` (`?`, `shift+?`) → `tui.key.help`
- `open_transcript` (`ctrl+t`) → `tui.panes.set` with `{ "mode": "transcript" }`
- `history_search_previous` (`ctrl+r`) → `tui.composer.history.search`
- `insert_newline` (`ctrl+j` only) → `tui.composer.type` with `{ "text": "\n" }` (`enter`, `shift+enter`, `alt+enter` and `ctrl+m` stay the composer's own send/steer keys)
- `move_left` (`left`, `ctrl+b`), `move_right` (`right`, `ctrl+f`), `move_up` (`up`, `ctrl+p`), `move_down` (`down`, `ctrl+n`) → `tui.composer.edit`
- `move_word_left` (`alt+b`, `alt+left`, `ctrl+left`), `move_word_right` (`alt+f`, `alt+right`, `ctrl+right`) → `tui.composer.edit`
- `move_line_start` (`home`, `ctrl+a`, `super+left`), `move_line_end` (`end`, `ctrl+e`, `super+right`) → `tui.composer.edit`
- `delete_backward` (`backspace`, `shift+backspace`, `ctrl+h`), `delete_forward` (`delete`, `shift+delete`, `ctrl+d`) → `tui.composer.edit`
- `delete_backward_word` (`alt+backspace`, `ctrl+backspace`, `ctrl+shift+backspace`, `ctrl+w`, `ctrl+alt+h`), `delete_forward_word` (`alt+delete`, `ctrl+delete`, `ctrl+shift+delete`, `alt+d`) → `tui.composer.edit`
- `kill_line_start` (`ctrl+u`, `super+backspace`), `kill_line_end` (`ctrl+k`) → `tui.composer.edit`

Unmapped Codex actions (verified in the same source, no NOTREcode TUI command to
name; listed so nothing is silently dropped):

- App/global: `back`, `forward`, `open_agents`, `find_transcript`, `select_transcript`, `focus_activity`, `open_warnings`, `open_external_editor`, `copy`, `clear_terminal`, `toggle_vim_mode` (unbound), `toggle_fast_mode` (unbound), `toggle_raw_output`, `toggle_side_conversation`, `change_host`, `choose_cloud_environment`, `hide_pane`, `hide_all_sidebars`, `focus_pane_left`, `focus_pane_right`, `minimize_pane_width`, `maximize_pane_width`, `equalize_pane_widths`, `resize_panes`, `move_divider_left`, `move_divider_right`, `close_sidebar_tab`, `focus_sidebar_tabs`, `sidebar_up`, `sidebar_down`
- Leader chords (`ctrl+x` then a key, from `leader_defaults.rs`): `change_host` (`b`), `select_transcript` (`[`), `open_presets` (`p`), `focus_main_composer` (`c`), `focus_sidebar_content` (`s`), `hide_pane` (`-`), `focus_pane_left` (`left`, `h`), `focus_pane_right` (`right`, `l`), `toggle_pane_zoom` (`z`), `move_divider_left` (`H`), `move_divider_right` (`L`), `equalize_pane_widths` (`=`), `resize_panes` (`r`), `minimize_pane_width` (`,`), `maximize_pane_width` (`.`), `close_sidebar_tab` (`w`), `focus_sidebar_tabs` (`t`), `sidebar_up` (`shift-tab`, `up`, `k`), `sidebar_down` (`tab`, `down`, `j`), `mark_markdown` (`v`), `choose_cloud_environment` (`e`), `open_agents` (`a`), `hide_all_sidebars` (`o`). The keymap contract's `key` is one chord with no whitespace (`^\S+$`), so a two-stroke Codex leader cannot be written as a `KeymapBinding`; none is bound until the contract gives sequences a spelling.
- Chat: `scroll_up`, `scroll_down` (unbound), `toggle_voice` (`f8`; `/voice` is a slash command, not a command id), `toggle_voice_mute` (`f9`), `interrupt_turn` (`esc`; `tui.interrupt` needs a run id), `decrease_reasoning_effort`, `increase_reasoning_effort`, `previous_permission_mode`, `next_permission_mode` (unbound), `edit_queued_message`, `prompt_stack_back`, `skip_question`
- Composer/editor: `submit` (`enter`), `queue` (`tab`), `history_search_next` (`ctrl+s`; NOTREcode's TUI uses `ctrl+s` to steer now), `undo`, `redo`, `kill_whole_line` (unbound), `yank`, and the Vim normal/operator/search/text-object keys (the TUI's Vim mode handles its own keys; `toggle_vim_mode` has no default key)
- Pager and list: `scroll_up`, `scroll_down`, `page_up`, `page_down`, `half_page_up`, `half_page_down`, `jump_top`, `jump_bottom`, `close`, `close_transcript`, `find`, `mark_markdown`; list `move_up`, `move_down`, `move_left`, `move_right`, `page_up`, `page_down`, `jump_top`, `jump_bottom`, `reveal_in_file_manager`, `accept`, `cancel`
- Agents overview: `next_group`, `previous_group`, `resume`, `search`, `new_task`, `new_worktree`, `fork`, `rename`, `stop`, `archive`, `delete`, `hide`, `toggle_pin`, `toggle_grouping` (NOTREcode's TUI has no agents overview; sidebar thread actions are its own native keys)
- Approval: `open_fullscreen`, `open_thread`, `approve`, `approve_for_session`, `approve_for_prefix`, `deny`, `decline`, `cancel` (`tui.approve` and `dialog.answer` need the run, approval or choice id, which a static keymap input cannot carry; the TUI card keeps its own answer keys)

Codex's terminal foreground and background are queried at runtime (OSC 10/11)
and differ per terminal; the palette's canvas and text therefore come from the
adaptive default syntax themes Codex picks for a dark or light terminal, not
from a fixed Codex constant.

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notrecodex
    notre packs install packs/notrecodex
    notre packs remove notrecodex

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
