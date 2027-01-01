# NOTREt3

NOTREt3 is a distribution pack for NOTREcode: a configuration that makes a
NOTREcode installation work and look as close as possible to t3code. It turns
on the plugins t3code has an equivalent of and leaves their behaviour to
NOTREcode; it is configuration, never a fork.

> **Unofficial.** NOTREt3 is not affiliated with, sponsored by or endorsed by
> T3 Tools Inc. It is derived from the behaviour of t3code, whose code is
> MIT-licensed; that licence covers the code, not its marks or trade dress. The
> pack uses no T3 logos, app icons or wordmarks, and does not use the names
> "T3 Code" or "T3 Chat".

## What it changes

NOTREt3 is a 1:1 starter: a plugin stays on only when t3code has the same
feature, or when such a plugin cannot run without it. Where the match
is not obvious from the name, the row quotes the t3code page. Each row names the
t3code page that documents the feature, in t3code's `docs/user/` at commit
`4ecc20bc`, read on 2026-12-30.

| Plugin | t3code feature | Source |
| --- | --- | --- |
| `threads` | Threads: start, settle, snooze and archive | `thread-sidebar.md` |
| `projects` | Projects: pin, archive and restore | `project-settings.md` |
| `workspace` | A worktree per thread (New worktree) | `thread-sidebar.md` |
| `agent-runtimes` | Claude, Codex, OpenCode, Copilot, pi and Antigravity as agents | `providers-claude.md`, `providers-codex.md` |
| `ai-accounts` | Several accounts per provider | `providers-claude.md#multiple-accounts-and-presets` |
| `models` | Text generators for titles and summaries | `text-generation.md` |
| `thread-titles` | Generated thread titles | `text-generation.md` |
| `checkpoints` | Edit from here, Revert files too | `composer.md` |
| `reviews` | Review turn changes, diff line comments | `source-control.md#review-turn-changes` |
| `code-viewer` | The Diff panel | `source-control.md` |
| `terminal` | The terminal panel | `terminal.md` |
| `processes` | The Servers list of running dev servers | `browser.md` |
| `processes-supervisor` | Stops and lists what the Servers list started | `browser.md` |
| `project-scripts` | `t3.json` actions | `t3-json.md` |
| `delegation` | Subagents and delegation | `subagents.md` |
| `thread-notify` | A delegated thread reports back to its parent | `subagents.md` |
| `goals` | `/goal` | `composer.md#goals` |
| `side-chat` | Side chats (`/side`, `/btw`) | `thread-sidebar.md` |
| `handoff` | `/fork` and switching providers | `composer.md` |
| `annotations` | "Select reply or plan text and choose **Cite**. Select the quote to add a comment" | `composer.md` |
| `artifacts` | Attach files | `composer.md#attach-files` |
| `usage` | Usage and limits | `usage.md` |
| `mcp` | MCP servers, and the app as an MCP server for other apps | `tools.md`, `outside-agents.md` |
| `skills` | Skills (`$`) | `tools.md` |
| `triggers` | Scheduled tasks and webhooks | `project-settings.md#scheduled-tasks-and-webhooks` |
| `pr-steward` | "Ask the parent agent to watch a PR … Required checks passing, failures, approval requests, reviews, comments, conflicts and merge or closure can wake the agent" | `source-control.md#linked-pull-requests-and-watching` |
| `agent-browser` | "**Settings → Browser → Agent browser access** applies to the next agent session" | `browser.md#agent-browser-access` |
| `device-cockpit` | Devices: "Stream and interact with live iOS Simulators, Android Emulators, and physical Android devices right beside a thread" | `devices.md` |
| `notreui` | "Agents can render self-contained HTML visuals (charts, diagrams, tables …) inline in a thread": charts and tables | `html-renders.md` |
| `diagrams` | The same visual replies: diagrams | `html-renders.md` |
| `secrets` | Secrets | `secrets.md` |
| `secret-stores` | Secrets kept on the host | `secrets.md` |
| `secret-vaults` | 1Password: "Choose that provider in a credential field and enter `op://vault/item/field`" | `secrets.md#connect-1password` |
| `pairing` | `t3 pair`: "Generate a one-time pairing URL / QR code" | `cli.md` |
| `paired-servers` | Environments: the machines you connect to | `remote-access.md` |
| `tailscale` | "Run `t3 serve --tailscale-serve` or `t3 pair --tailscale`" | `remote-access.md` |
| `web-auth` | `t3 auth`: pairing codes and sessions | `cli.md` |
| `server-clients` | `t3 auth session list` | `cli.md` |
| `keep-awake` | "**Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn or background agent is running" | `diagnostics.md` |
| `disk` | `t3 doctor`: "Inspect database size and reclaim disk space" | `cli.md` |
| `leftovers` | Storage cleanup: "**Settings → Maintenance → Cleanup → Delete now** runs them immediately" | `project-settings.md#storage-cleanup` |
| `tracing` | `t3 trace summary` | `cli.md` |
| `cli-chat` | `t3 thread`: "Script threads on the host (`start`, `send`, …)" | `cli.md` |
| `notret3-themes` | The default look and the five t3code palettes | `appearance.md` |
| `notret3-prompt-links` | Prompt links: open a thread with a drafted prompt, never sent | `prompt-links.md` |
| `notret3-stash` | Prompt stash: Mod+S stashes or restores a draft | `composer.md#prompt-stash` |
| `notret3-header` | The thread header's Toggle thread details panel, Toggle terminal drawer and Toggle right panel, the phone header's Toggle sidebar, and the floating thread details card (checkout, Open in editor, scripts, branch, Changes vs main) | `apps/web/src/components/chat/PanelLayoutControls.tsx` |
| `host-open` | Open in editor (`editor.openFavorite`, Mod+O) and the details card's folder row | `apps/web/src/components/chat/OpenInPickerShortcut.tsx` |
| `notret3-sidebar` | The thread sidebar: search row, two-line rows, Snoozed and Settled rows and the icon foot | `thread-sidebar.md` |
| `agent-loop` | Needed by `agent-runtimes` and `side-chat` (turn queue) | `requires` |
| `runs` | Needed by `agent-runtimes`, `checkpoints` and `delegation` | `requires` |
| `tools` | Needed by `workspace` | `requires` |
| `config` | Settings | `README.md` |
| `plugin-manager` | Installs and removes this pack | `install.md` |
| `ui-host` | The web app's panels | `install.md` |
| `web` | Web settings: theme, layout, keys | `appearance.md` |
| `web-app` | The web app | `install.md` |
| `docklayout` | The right panel layout | `browser.md` |

Every other built-in plugin is listed with `"enabled": false`: inbox, memory,
planning extras, multi-user, federation, fleet, chat bridges,
developer tools, the dshfiles themes and the rest. Turn any of them back on
with `notre plugins enable <id>`. `notre packs preview packs/notret3` lists
every plugin it changes.

It sets `project-scripts` to read a project's `t3.json` actions next to its
NOTREcode scripts, and these settings that match t3code:

- `threads.snoozePresets`: t3code's Snooze options (in an hour, in 3 hours,
  later today, tomorrow, next week; `thread-sidebar.md`)
- `threads.phoneHeader`: a phone's thread header reads "project / title",
  t3code's crumb, with the sidebar and panel toggles beside it
- `web.theme`: the Default theme, t3code's own neutral look (`appearance.md`)
- `web.layoutPresets` and `web.layoutPreset`: the t3code layout with the
  NOTREt3 thread sidebar beside the thread, no rail and no tabs, the right
  panel and the terminal closed
- `web.keymapActive`: the t3code key bindings (`keybindings.md`)
- `web.settingsOpensIn` and `web.settingsFrame`: Settings opens over the
  page, near the window's size, with its section list alone, as t3code's does
- `web.settingsChrome` and `web.settingsNav`: Settings has one Search box in
  its list ("/" focuses it), a "Settings / General" crumb with Restore
  defaults and a close button, plain group headings, and t3code's group and
  section names where NOTREcode holds the same settings (General,
  Keybindings, Diffs & pull requests; Agents: Providers, Tools, Threads,
  Browser, Devices, Scheduled tasks; Code; Connections); every other section
  follows under Plugins. A phone shows an icon rail beside the section
- `web.timeDividers`: no day and time lines between messages
- `web.composerFocus`: the message box keeps its resting border when focused
- `web.composerPadding`: the message box keeps t3code's room, the words 16 px
  in on two lines
- `web.phoneComposer`: on a phone, an open thread's message box rests as one
  line, "Ask anything…" or the draft, with a round send beside it and the model
  chip under it, 80 px high, and opens into the whole box when tapped
- `web.tintOwnMessages`: your messages take a neutral fill
- `web.modelNames`: the model chip names the model without its provider path
- `threads.newPageHeading`, `threads.newPageQuestion`, `threads.newPageMark`
  and `threads.newPageWidth`: a new thread asks "What should we build in
  <project>?" over a 652 px message box (`composer.md`)
- `web.sidebarLines`: a line between the sidebar and the thread, and none over the
  sidebar's icon foot
- `web.projectBadge`: a project without a picture shows a plain folder glyph in the
  thread header instead of tinted initials
- `web.pathLinks`: a file a reply names is coloured text after a small file icon,
  not a code chip
- `web.startRow`: under it, the folder on the left, where it runs on the right
- `reviews.filesStartCollapsed` and `reviews.toolbar`: the diff panel lists
  its files folded, under a Diff tab and a "Changes vs main" row
- `web.topBars`: the sidebar's and the thread's top bars are 52 px tall with no line under the sidebar toggle
- `web.threadStart`: a short thread starts under the header instead of the foot
- `web.workRow`: a finished turn's "Worked for" row spans the column, shows when it ended and a line under it, with no Expand all
- `web.settingsRows` and `web.settingsControls`: Settings rows drop the "Set in … · default" line and Reset, and choices are switches and selects
- `web.startHeading`: the new-thread question is regular weight with the project in medium; on a phone the heading and message box centre and the boxed project/machine buttons go; on a desktop the row under the box is small and muted
- `web.startWorks`: under a new thread's message box, the checkout's branch with a branch icon next to the folder
- `workspace.folderActions`: the git actions in the details card are one button for the next step (Commit, Push, Create PR) with a menu of all three, t3code's split button
- `web.terminalChrome`: the terminal has no tab bar, only a small floating cluster of split, new, kill and hide buttons
- `web.settingsNav`: each section has its own icon
- `web.composerPlaceholder` and `web.replyPlaceholder`: the empty message box
  says "Ask anything. @ files, $ skills, / commands", on a new thread and in
  an open one, as t3code's does (`composer.md`)
- `web.composerStart`: a bare paperclip at the message box's start
- `web.contextPlacement`: thread details float as a card over the thread's
  top right instead of a docked column
- `web.replyMeta`: no "Answered on" and tool-time lines under a reply, and the
  newest reply's Copy shows on hover
- `web.answerActions`: under a reply, Copy, Fork from here, Reply and the
  time as icons, t3code's row; Reply quotes the reply in the next message and
  never sends
- `web.workSummary`: a finished turn reads "Worked for 1s", then what it did
  ("Read 1 file and ran 1 command")
- `web.regions`: no status bar under the page; a thread header with only
  its project and title, the run state and the three toggles; a message box
  with attach, the model, send and nothing under it; no timeline rail; the
  details card instead of the docked thread details; no phone navbar; a
  sidebar top bar with its toggle and the app's name and no header over
  the thread sidebar; Settings, Pull requests and Usage in the sidebar's foot,
  and nothing else there; the git actions
  of a thread in its project folder (branch, Commit, Push, Create PR) in the
  details card, as t3code draws them

Removing the pack puts each of these settings back as it was.

## Preview, install and leave

From a NOTREcode checkout, run:

    notre packs preview packs/notret3
    notre packs install packs/notret3
    notre packs remove notret3

`notre packs install` shows the plan and asks before changing anything; pass
`--yes` to skip the question in a script. `notre packs remove` undoes every
item the pack changed and puts the previous settings back; pass `--yes` to
skip the question.
