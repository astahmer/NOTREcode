# NOTREclaude

NOTREclaude is an unofficial NOTREcode pack that configures NOTREcode to work and look as close as possible to Claude Code: the terminal REPL, headless turns, skills, hooks, checkpoints, plan tools and the `.claude/` project files a Claude Code repository already holds.

**Unofficial.** NOTREclaude is not affiliated with, sponsored by or endorsed by Anthropic. "Claude" and "Claude Code" are Anthropic trademarks. Nothing is copied from Claude Code's code, which is all rights reserved: the pack configures NOTREcode's own plugins and reads Claude Code's public file formats so an existing project keeps working. It ships no Anthropic logo, mascot or wordmark.

**Claude runs through its official CLI or an API key.** Turns on Claude models use Anthropic's official `claude` CLI through `agent-runtimes` (one profile per account) or an Anthropic API key configured in NOTREcode. The pack never reads or reuses a credential stored by Claude Code itself.

## What it changes

- Enables the plugins Claude Code has an equivalent of: `cli-repl`, `cli-headless`, `agent-loop`, `agent-runtimes`, `instructions`, `memory`, `skills`, `external-hooks`, `agent-presets`, `delegation`, `mcp`, `checkpoints`, `agent-plan`, `models`, `usage`, `policies`, `approved-command`, `sessions` and `workspace`, together with the core plugins they require (`threads`, `runs`, `tools`, `triggers`).
- Turns on Claude Code project sources where a setting exists: `external-hooks` reads `.claude/settings.json` and `.claude/settings.local.json` beside NOTREcode's own hooks (`sources: ["notrecode", "claude"]`); `skills` reads `.claude/skills` before `.agents/skills`. `instructions` already reads `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules`.
- Project hooks wait for your approval (`notre hooks approve`), as every hook outside `<home>/hooks.json` does.

The pack only switches plugins on and sets their configuration; it is not a fork, and it does not disable plugins yet. Parts of Claude Code not covered yet (custom slash commands, `.claude/agents`, `.mcp.json`, permission modes, themes) come in later phases.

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
