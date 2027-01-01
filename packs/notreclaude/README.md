# NOTREclaude

NOTREclaude is an unofficial NOTREcode pack that configures NOTREcode to work and look as close as possible to Claude Code: the terminal REPL, headless turns, skills, hooks, checkpoints, plan tools and the `.claude/` project files a Claude Code repository already holds.

**Unofficial.** NOTREclaude is not affiliated with, sponsored by or endorsed by Anthropic. "Claude" and "Claude Code" are Anthropic trademarks. Nothing is copied from Claude Code's code, which is all rights reserved: the pack configures NOTREcode's own plugins and reads Claude Code's public file formats so an existing project keeps working. It ships no Anthropic logo, mascot or wordmark.

**Claude runs through its official CLI or an API key.** Turns on Claude models use Anthropic's official `claude` CLI through `agent-runtimes` (one profile per account) or an Anthropic API key configured in NOTREcode. The pack never reads or reuses a credential stored by Claude Code itself.

## What it changes

Every built-in plugin is named once: on, because Claude Code has the feature, or off.

It enables the 36 plugins Claude Code has an equivalent of. Each row names the feature and the Claude Code page that describes it (read 2026-12-31):

| Plugin | Claude Code feature | Source |
| --- | --- | --- |
| `threads` | Conversations you resume, name and branch | [sessions.md](https://code.claude.com/docs/en/sessions.md) |
| `runs` | Permission prompts that hold a tool call until you answer | [permissions.md](https://code.claude.com/docs/en/permissions.md) |
| `tools` | Read, Edit, Write, Bash, Glob and Grep tools | [tools-reference.md](https://code.claude.com/docs/en/tools-reference.md) |
| `web-tools` | WebFetch and WebSearch tools | [tools-reference.md](https://code.claude.com/docs/en/tools-reference.md) |
| `triggers` | `/loop` and scheduled tasks | [scheduled-tasks.md](https://code.claude.com/docs/en/scheduled-tasks.md) |
| `models` | `/model` and model aliases | [model-config.md](https://code.claude.com/docs/en/model-config.md) |
| `agent-loop` | The agentic loop: read, act, check | [how-claude-code-works.md](https://code.claude.com/docs/en/how-claude-code-works.md) |
| `agent-runtimes` | Turns through the official `claude` CLI | [cli-reference.md](https://code.claude.com/docs/en/cli-reference.md) |
| `ai-accounts` | `/login`, `/logout`, one account per profile | [authentication.md](https://code.claude.com/docs/en/authentication.md) |
| `secret-stores` | An Anthropic API key kept on the machine | [authentication.md](https://code.claude.com/docs/en/authentication.md) |
| `cli-repl` | The interactive REPL and its slash commands | [interactive-mode.md](https://code.claude.com/docs/en/interactive-mode.md) |
| `cli-headless` | `claude -p` headless turns | [headless.md](https://code.claude.com/docs/en/headless.md) |
| `instructions` | `CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules` | [memory.md](https://code.claude.com/docs/en/memory.md) |
| `memory` | Auto memory and `/memory` | [memory.md](https://code.claude.com/docs/en/memory.md) |
| `skills` | Skills and `.claude/commands` as `/name` | [skills.md](https://code.claude.com/docs/en/skills.md) |
| `external-hooks` | Hooks from `settings.json` | [hooks.md](https://code.claude.com/docs/en/hooks.md) |
| `agent-presets` | `.claude/agents` subagents | [sub-agents.md](https://code.claude.com/docs/en/sub-agents.md) |
| `delegation` | The Task tool that runs subagents | [sub-agents.md](https://code.claude.com/docs/en/sub-agents.md) |
| `mcp` | MCP servers, `.mcp.json`, `/mcp` | [mcp.md](https://code.claude.com/docs/en/mcp.md) |
| `checkpoints` | Checkpoints and `/rewind` | [checkpointing.md](https://code.claude.com/docs/en/checkpointing.md) |
| `agent-plan` | The TodoWrite task list | [tools-reference.md](https://code.claude.com/docs/en/tools-reference.md) |
| `usage` | `/usage` (`/cost`) | [costs.md](https://code.claude.com/docs/en/costs.md) |
| `policies` | Allow, ask and deny rules, `/permissions` | [permissions.md](https://code.claude.com/docs/en/permissions.md) |
| `sessions` | `--continue`, `--resume`, `/resume` | [sessions.md](https://code.claude.com/docs/en/sessions.md) |
| `workspace` | Git worktrees per session (`--worktree`) | [worktrees.md](https://code.claude.com/docs/en/worktrees.md) |
| `output-styles` | `/output-style` | [output-styles.md](https://code.claude.com/docs/en/output-styles.md) |
| `notreclaude-themes` | `/theme` | [terminal-config.md](https://code.claude.com/docs/en/terminal-config.md) |
| `side-chat` | `/btw` side questions | [interactive-mode.md](https://code.claude.com/docs/en/interactive-mode.md) |
| `goals` | `/goal` | [goal.md](https://code.claude.com/docs/en/goal.md) |
| `processes` | Background Bash commands and `/tasks` | [interactive-mode.md](https://code.claude.com/docs/en/interactive-mode.md) |
| `reviews` | `/code-review` | [code-review-local.md](https://code.claude.com/docs/en/code-review-local.md) |
| `code-viewer` | `/diff` | [commands.md](https://code.claude.com/docs/en/commands.md) |
| `thread-titles` | `/rename` with a generated name | [commands.md](https://code.claude.com/docs/en/commands.md) |
| `artifacts` | Pasted images and files in a prompt | [interactive-mode.md](https://code.claude.com/docs/en/interactive-mode.md) |
| `doctor` | `/doctor` | [troubleshooting.md](https://code.claude.com/docs/en/troubleshooting.md) |
| `decide` | Auto mode: a classifier reviews each permission prompt | [permission-modes.md](https://code.claude.com/docs/en/permission-modes.md) |

These 8 stay as they are: NOTREcode needs them to boot and to serve the web UI, which stands for Claude Code's desktop and web apps:

| Plugin | Claude Code feature | Source |
| --- | --- | --- |
| `config` | Settings and `/config` | [settings.md](https://code.claude.com/docs/en/settings.md) |
| `plugin-manager` | `/plugin`: install, enable and disable plugins | [plugins/overview.md](https://code.claude.com/docs/en/plugins/overview.md) |
| `participants` | Names on messages in the desktop and web apps | [desktop.md](https://code.claude.com/docs/en/desktop.md) |
| `ui-host` | The desktop and web app surface | [desktop.md](https://code.claude.com/docs/en/desktop.md) |
| `docklayout` | The desktop app panes | [desktop.md](https://code.claude.com/docs/en/desktop.md) |
| `web-app` | The desktop and web app | [desktop.md](https://code.claude.com/docs/en/desktop.md) |
| `web-auth` | Signing in to the web app | [claude-code-on-the-web.md](https://code.claude.com/docs/en/claude-code-on-the-web.md) |
| `web` | Preferences of the desktop and web app | [desktop.md](https://code.claude.com/docs/en/desktop.md) |

It disables the other 117 built-ins, which Claude Code has no equivalent of or leaves off by default (Code Mode is experimental and off upstream; code intelligence is an add-on plugin there):

- `acp`, `activity`, `advisor`, `agent-browser`, `agent-mail`, `agent-toolkit`, `agents`, `annotations`, `approved-command`, `assist`
- `backlog`, `backup`, `best-of`, `branch-map`, `browser-cdp`, `browser-use`, `bubblify`, `budgets`, `carrier-iroh`, `carrier-lan`, `catch-up`
- `chat-bridge`, `chat-discord`, `chat-slack`, `cli-chat`, `cloud-sessions`, `code-intel`, `codemode`, `codex-resets`, `comments`, `compositions`
- `compute`, `compute-hetzner`, `compute-local`, `compute-microvm`, `compute-ssh`, `decisions`, `device-cockpit`, `diagrams`, `disk`, `draft-names`
- `drafts`, `drop`, `evals`, `fabric`, `federation`, `federation-discovery`, `fleet`, `fork-sync`, `guards`, `handoff`
- `health`, `host-monitor`, `host-open`, `inbox`, `inspect`, `integration-queue`, `invites`, `keep-awake`, `launcher`, `leftovers`
- `members`, `multiplayer`, `notification-os`, `notification-routing`, `notreui`, `paired-servers`, `pairing`, `plans`, `pools`, `portals`
- `pr-cockpit`, `pr-cockpit-github`, `pr-steward`, `presence`, `processes-supervisor`, `project-checks`, `project-scripts`, `projects`, `prompt-stash`, `pull-requests-github`
- `references`, `relay`, `replay`, `secret-sharing`, `secret-vaults`, `secrets`, `self-improve`, `server-clients`, `share-links`, `shared-panels`
- `shared-work`, `skill-bench`, `spaces`, `starters`, `swarm`, `tailscale`, `task-collab`, `team`, `terminal`, `themes`
- `thread-notify`, `timestamps`, `title-local`, `toolchain`, `tracing`, `tui-mcp`, `tunnel`, `tweet-context`, `ui-kit`, `vision`, `watchtower`
- `webmcp`, `whiteboard`, `workflows`, `workstream`, `workstream-github`

It also:

- Turns on Claude Code hook and skill sources where a setting exists: `external-hooks` reads `~/.claude/settings.json`, `.claude/settings.json` and `.claude/settings.local.json` beside NOTREcode's own hooks, including the `PreCompact`, `SubagentStop` and `Notification` events (`sources: ["notrecode", "claude"]`); `skills` reads `.claude/skills` before `.agents/skills`. `instructions` already reads `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules`.
- Turns on the Claude Code readers that are off by default: `agent-presets` loads `.claude/agents/*.md` and `~/.claude/agents` as agent presets (`claudeAgents`), `skills` runs `.claude/commands` files as `/name` commands (`claudeCommands`), `policies` applies the allow, ask and deny rules and `defaultMode` of `~/.claude/settings.json` and a trusted project's `.claude/settings.json` (`claudeSettings`), and `mcp` loads a trusted project's `.mcp.json` (`projectMcpJson`) with environment and header values as `secret:ALIAS` references and unsupported SSE or WebSocket transports listed with their reason. Project files load only for a trusted project.
- Draws the REPL as one column, as Claude Code does (`cli-repl.look: transcript`): a welcome block with the version, model and folder, a `>` prompt, each tool call on a `● tool(argument)` line with its result under it, the answer after a `●`, a `✻ Working…` line while the model thinks, and no thread ids (`/threads` still names them). The REPL stays one `notre repl` away.
- Opens the full-screen TUI on a bare `notre`, as `claude` opens its own screen (`cli.defaultInterface: tui`), and draws it the way Claude Code does (`tui.look`): one column with no boxes and the list of threads one key away; a welcome block with the version, the model by name and the folder under `~`; the reasoning effort above the composer (`◐ medium · /effort`); the draft after a `❯` between two rules, `Try "fix lint errors"` while it is empty; your messages on a shaded row; `●` before each answer; a running shell call as its description with `⎿  $ <command>` under it; a finished run of calls folded to one line such as `Ran 2 shell commands, read 1 file`; `✻ Cogitated for 3s · done 11:54` after each turn; an approval as a `Bash command` panel with `1. Yes`, `2. Yes, and don't ask again for: Bash (this session)`, `3. Yes, and switch to auto mode` and `4. No` (digits, arrows and Enter, Esc cancels); `/model` as a short list under the transcript (the default, the models your accounts can run, `More models`, ←/→ for the effort, its answer kept as `⎿  Kept model as …`); Shift+Tab stepping the open thread through the permission modes; and a dim footer that names the mode (`⏸ manual mode on · ? for shortcuts`, `⏵⏵ accept edits on (shift+tab to cycle)`). Its colours are the terminal's own greys and accent (`tui.look.palette`).
- Adds `/cost` as another name for `/usage` in the REPL and the TUI (`cli-repl.aliases`).
- Enables `output-styles`: pick a style with the `output-styles.style` setting from the built-in ones (`concise`, `explanatory`, `learning`, `proactive`), `~/.claude/output-styles` or a trusted project's `.claude/output-styles`; the default is none.
- Enables `notreclaude-themes`, six web UI themes with our own colour values (dark, light, colour-blind friendly and ANSI variants).
- Project hooks wait for your approval (`notre hooks approve`), as every hook outside `<home>/hooks.json` does.

- Sets Claude Code's look on the web, after Claude Code on the web and the desktop app's Code view ([claude-code-on-the-web.md](https://code.claude.com/docs/en/claude-code-on-the-web.md), [desktop.md](https://code.claude.com/docs/en/desktop.md)): `web.theme` paints `notreclaude-dark`, a near-black page with neutral greys and the brand's orange accent (`notreclaude-light` is its white twin on an off-white sidebar); `web.hiddenParts` leaves out what those apps do not draw (the activity rail, tabs, the sidebar's header, row marks, the thread header's launchers, model chip and share button, the turn rail, the context column, date dividers, answer receipts, the composer's extras and the status bar), so the page is the session list on the left and one centred conversation with the composer at the bottom; `web.tintOwnMessages` off draws your messages on a grey bubble and the answers as plain text; and a phone keeps one column with `Threads`, `New` and `More` in its bottom bar (`web.phoneBar`) and its thread list newest first (`web.newestAtBottom` off).
- Draws a session the way the desktop app's Code view does: the list's search, section headings, row buttons and archived link, a message's copy button, the `Approved by` line, the `Worked for` fold, the composer's `⋯` and folder are hidden too; `web.toolCalls` `open` lists each tool call as its own row, and `web.looks` draws each row as `Edit  src/x.ts  +28 -9 ›`, the path in a filled chip on a dark page (`call-chips`), the composer as a flat field with `Type / for commands` (`web.composerPlaceholder`) and its `+`, mode and model on one line under it, on the phone too, the context ring in the accent ink, Stop beside them while a turn runs and, on a phone, Send and Stop as an accent square inside the field (`flat-composer`), the approval mode named as the desktop app does (`Auto accept edits`, `Manual`, `Auto`, `Bypass permissions`: `web.modeLabels`), the model by its name in words such as `Opus 4.6` (`model-names`), and a short conversation from the top of the pane (`top-transcript`); the agent loop's `turnSummary` ends a turn with `✻ 2m 14s` (`footerLine: time`, `footerMark`), its mark drawn as an accent four-point star of our own (`turn-mark`) and no time beside each tool row (`toolTiming` off), with the tokens the turn wrote after its time when they are known (`✻ 2m 14s · ↓ 18.6k tokens`).
- Lays out the rest the same way: a waiting call reads like a finished one, and its answers stack with the yes first and number keys, borderless with the chosen one tinted, Reject asking for a reason only once pressed, in a card with the composer's corners (`approval-list`); the field and your messages have soft corners on a raised fill, the same on phone and desktop (`soft-corners`); the agent's words are a step quieter and set tighter, flush with its tool rows, with inline code as plain mono (`quiet-prose`); a new session is a tall field under `What should we work on?` (`roomy-start`, `web.newThreadHeading`) that offers `Describe a task or ask a question` while it is empty (`web.newThreadPlaceholder`), its folder and machine as two bordered chips under it and a square accent send button; the session list has a small `Threads` heading over one rule with a quiet `All ⌄` filter on its right, full-colour titles, each row with its folder on a second line and its dot in a gutter, a waiting row saying what it wants (`Wants to edit theme.ts`) at the right end of its second line, and the selected row as a flat tint (`list-heading`, `threads.listDisplay`), and the palette button shows a search glass; the session header has a quiet title, a chevron after it and a line under it once it has a title (`header-rule`); a running turn ends the conversation with one accent line, its spark, `Working…` and the time, the running call a plain row above it, with no status strip, chevron or timer under the field (`live-line`).
- Sets Claude Code's defaults: `approvals.cycle` walks the permission modes in Claude Code's order (`ask`, `auto-edit`, `plan`, then `full-access` only in a thread that started with it, then `auto-review`, Claude Code's auto mode: `approvals.autoReview.enabled` is on, so `decide` reviews each parked call and only the risky ones still ask; [permission-modes.md](https://code.claude.com/docs/en/permission-modes.md)). Step through them with Shift+Tab in the TUI or `notre approvals cycle-mode --thread <id>` (the `plan` step belongs to a thread, so a call without `--thread` skips it). A `permissions.defaultMode` of `auto` maps onto `auto-review`.

The pack only switches plugins on or off and sets their configuration; it is not a fork. A status line command is not set: Claude Code leaves it empty by default too.

## Install, preview and leave

From a NOTREcode checkout:

```sh
notre packs preview packs/notreclaude     # every item and what it would change; writes nothing
notre packs install packs/notreclaude --yes
```

In an installation that lists the pack by name:

```sh
notre packs preview notreclaude
notre packs install notreclaude --yes
```

Leave it and put back the switches and settings it changed:

```sh
notre packs remove notreclaude --yes
```

`notre packs list` shows the pack, its contents and whether it is applied.
