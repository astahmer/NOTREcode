# NOTREclaude

NOTREclaude is an unofficial NOTREcode pack that configures NOTREcode to work and look as close as possible to Claude Code: the terminal REPL, headless turns, skills, hooks, checkpoints, plan tools and the `.claude/` project files a Claude Code repository already holds.

**Unofficial.** NOTREclaude is not affiliated with, sponsored by or endorsed by Anthropic. "Claude" and "Claude Code" are Anthropic trademarks. Nothing is copied from Claude Code's code, which is all rights reserved: the pack configures NOTREcode's own plugins and reads Claude Code's public file formats so an existing project keeps working. It ships no Anthropic logo, mascot or wordmark.

**Claude runs through its official CLI or an API key.** Turns on Claude models use Anthropic's official `claude` CLI through `agent-runtimes` (one profile per account) or an Anthropic API key configured in NOTREcode. The pack never reads or reuses a credential stored by Claude Code itself.

## What it changes

- Enables the plugins Claude Code has an equivalent of: `cli-repl`, `cli-headless`, `agent-loop`, `agent-runtimes`, `instructions`, `memory`, `skills`, `external-hooks`, `agent-presets`, `delegation`, `mcp`, `checkpoints`, `agent-plan`, `models`, `usage`, `policies`, `approved-command`, `sessions` and `workspace`, together with the core plugins they require (`threads`, `runs`, `tools`, `triggers`).
- Turns on Claude Code hook and skill sources where a setting exists: `external-hooks` reads `~/.claude/settings.json`, `.claude/settings.json` and `.claude/settings.local.json` beside NOTREcode's own hooks, including the `PreCompact`, `SubagentStop` and `Notification` events (`sources: ["notrecode", "claude"]`); `skills` reads `.claude/skills` before `.agents/skills`. `instructions` already reads `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules`.
- Turns on the Claude Code readers that are off by default: `agent-presets` loads `.claude/agents/*.md` and `~/.claude/agents` as agent presets (`claudeAgents`), `skills` runs `.claude/commands` files as `/name` commands (`claudeCommands`), `policies` applies the allow, ask and deny rules and `defaultMode` of `~/.claude/settings.json` and a trusted project's `.claude/settings.json` (`claudeSettings`), and `mcp` loads a trusted project's `.mcp.json` (`projectMcpJson`) with environment and header values as `secret:ALIAS` references and unsupported SSE or WebSocket transports listed with their reason. Project files load only for a trusted project.
- Draws the REPL as one column, as Claude Code does (`cli-repl.look: transcript`): a welcome block with the version, model and folder, a `>` prompt, each tool call on a `● tool(argument)` line with its result under it, the answer after a `●`, a `✻ Working…` line while the model thinks, and no thread ids (`/threads` still names them). The full-screen TUI (`notre tui`) keeps its own panes.
- Adds `/cost` as another name for `/usage` in the REPL and the TUI (`cli-repl.aliases`).
- Enables `output-styles`: pick a style with the `output-styles.style` setting from the built-in ones (`concise`, `explanatory`, `learning`, `proactive`), `~/.claude/output-styles` or a trusted project's `.claude/output-styles`; the default is none.
- Enables `notreclaude-themes`, six web UI themes with our own colour values (dark, light, colour-blind friendly and ANSI variants).
- Project hooks wait for your approval (`notre hooks approve`), as every hook outside `<home>/hooks.json` does.

- Sets Claude Code's look: `web.theme` paints `notreclaude-dark`, whose themes are quiet (grey view tiles, one focus line around the composer), `web.tintOwnMessages` keeps your messages grey, `web.contextColumnStartsFolded` starts the context column folded until you open it, and `web.threadMarks` is `list`: no marks beside the thread, so the messages line up with the message box, and Your messages lists what you wrote, as Claude Code's double Escape does.
- Sets Claude Code's defaults: `approvals.cycle` walks the permission modes in Claude Code's order (`ask`, `auto-edit`, `plan`, then `auto-review` while `approvals.autoReview.enabled` is on and `full-access` only in a thread that started with it). Step through them with `notre approvals cycle-mode --thread <id>` (the `plan` step belongs to a thread, so a call without `--thread` skips it). A `permissions.defaultMode` of `auto` maps onto `auto-review`.

The pack only switches plugins on and sets their configuration; it is not a fork, and it does not disable plugins yet. Parts of Claude Code not covered yet (Shift+Tab as the key for the mode cycle, which waits on the key remap, and a status line command, which Claude Code also leaves empty by default) come in later phases.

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
