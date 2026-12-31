# NOTREcodex

NOTREcodex is a distribution pack for NOTREcode: a configuration that makes a
NOTREcode installation work and look as close as possible to Codex. It turns
on the plugins Codex has an equivalent of and leaves their behaviour to
NOTREcode; it is configuration, never a fork.

> **Unofficial.** NOTREcodex is not affiliated with, sponsored by or endorsed
> by OpenAI. Its behaviour is modelled on openai/codex under Apache-2.0; no OpenAI or Codex logos,
> app icons or wordmarks are used. That licence covers the code, not its marks or trade dress.

## What it changes

It enables these built-in plugins:

- `cli-repl`, `cli-headless`
- `threads`, `sessions`, `agent-loop`, `agent-runtimes`, `ai-accounts`
- `models`, `policies`
- `workspace`, `checkpoints`, `reviews`, `code-viewer`
- `processes`, `delegation`, `side-chat`, `agent-plan`, `goals`
- `instructions`, `skills`, `external-hooks`, `mcp`, `memory`, `usage`

It disables the 99 NOTREcode-only built-ins the Phase 0 audit flags off:

- `acp`, `activity`, `advisor`, `agent-mail`, `agent-toolkit`, `agents`, `annotations`, `approved-command`, `assist`, `backlog`
- `backup`, `best-of`, `branch-map`, `browser-use`, `bubblify`, `budgets`, `cache`, `carrier-iroh`, `carrier-lan`, `catch-up`
- `chat-bridge`, `chat-discord`, `chat-slack`, `cli-chat`, `code-intel`, `codex-resets`, `comments`, `compositions`, `compute`, `compute-hetzner`
- `compute-local`, `compute-microvm`, `compute-ssh`, `decisions`, `device-cockpit`, `disk`, `draft-names`, `drafts`, `drop`, `dsh-compat`
- `evals`, `fabric`, `federation`, `federation-discovery`, `fleet`, `fork-sync`, `guards`, `handoff`, `host-monitor`, `host-open`
- `inspect`, `integration-queue`, `invites`, `keep-awake`, `launcher`, `leftovers`, `members`, `multiplayer`, `notreui`, `plans`
- `pools`, `portals`, `pr-cockpit`, `pr-steward`, `presence`, `project-checks`, `project-scripts`, `projects`, `references`, `relay`
- `replay`, `secret-sharing`, `secret-vaults`, `self-improve`, `share-links`, `shared-panels`, `shared-work`, `skill-bench`, `spaces`, `starters`
- `swarm`, `tailscale`, `task-collab`, `team`, `terminal`, `thread-notify`, `timestamps`, `toolchain`, `tui-mcp`, `tunnel`
- `tweet-context`, `ui-kit`, `vision`, `watchtower`, `webmcp`, `whiteboard`, `workflows`, `workstream`, `workstream-github`

`cli-repl`, `participants`, and the core and TUI surface plugins stay on
(`config`, `storage-libsql`, `threads`, `runs`, `models`, `agent-loop`,
`tools-core`, `plugin-manager`, `web-app`, `web-auth`, `docklayout`, `tui`).
It sets `cli.defaultInterface` to `tui`, so bare `notre` opens the terminal
chat on the current folder like `codex`. The Codex CLI is the intended default
runtime through `agent-runtimes`; no setting names a default runtime yet, so
the pack sets no model route.

It binds Codex's TUI slash names to NOTREcode's existing commands, screens and
operations through `cli-repl.aliases`: `/delete` → `/purge`, `/mcp` →
`mcp.servers.list`, `/rename` → `threads.rename`, `/worktree` →
`workspaces.startThread`, and more. Names NOTREcode already offers (`/clear`,
`/resume`, `/hooks`, `/export`, `/permissions`) need no alias. A Codex name with
no existing operation is not bound.

It also selects Codex's permission choices: `approvals.mode` is `auto-edit`
(Auto: workspace edits run, commands ask), and `approvals.cycle` walks Read
Only, Auto and Full Access (`ask`, `auto-edit`, `full-access`) with
`approvals.cycleFullAccess` set to `always`. The three presets themselves come
from `approvals.presets`: Read Only, Auto and Full Access as data, picked with
`/approvals` in the TUI (`/permissions` shows the mode in effect and the deny
policies).

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notrecodex
    notre packs install packs/notrecodex
    notre packs remove notrecodex

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
