# NOTREcode

A coding-agent harness where every part is a plugin you can replace.

NOTREcode runs Claude Code, Codex, OpenCode and its own agent loop in threads you open from the terminal, the browser,
your phone or a TUI. The agent loop, storage, the CLI and every panel of the web UI are plugins on the same public API
as the ones you write.

![A thread in the web UI: the thread list grouped into Needs you, Active and Idle; the request, the agent's folded tool calls, its answer with a table of checks, a Land card for the thread's own workspace, the composer, and the status bar with the AI accounts](docs/assets/readme-hero.png)

## Install

macOS or Linux. The installer checks the release's `SHA256SUMS`, puts `notre` in `~/.local/bin`, never uses sudo and never
edits your shell profile.

```sh
curl -fsSL https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/cli/install.sh | sh
```

Windows: [docs/start/windows.md](docs/start/windows.md).

## First run

```sh
notre setup      # guided: trust the project, connect an account, pick a model
notre serve      # the web UI and the server your other devices connect to
notre --help     # everyday commands; `notre --help --all` lists every one
```

Pass `--help` to a command group to see its commands. An unknown command gets a suggestion. The
[quick start](docs/start/quick-start.md) walks from install to a first answer and a second device.

## Agents and accounts you already have

1. **Official CLIs, never extracted tokens.** Claude Code, Codex and OpenCode run through their own CLIs (Copilot and
   Mistral Vibe too), next to NOTREcode's own agent loop. API keys work as well, stored as `secret:ALIAS` references.
2. **Several accounts per provider.** Each turn picks an account, skips a signed-out or exhausted one and falls back
   when a quota refuses. The status bar shows what each account has left and when it resets.
3. **Accounts on other machines.** A turn can run on the machine that holds the account, and its edits come back to
   the thread.

![The status bar with one chip per AI account, two Claude accounts and a Codex one, and the tooltip of the Work account: 14% of its session left, working for one thread](docs/assets/readme-accounts.png)

## Parallel agents, separate checkouts

1. **A workspace per thread.** In a Jujutsu repository each thread gets its own jj workspace; in a git-only repository,
   its own git worktree. Parallel agents never edit the same checkout.
2. **See where every thread sits.** The VCS graph draws the repository's changes in lanes, with each thread's
   workspace and bookmark inline.
3. **Land in batches.** An optional integration queue stacks queued workspaces, runs the project's checks once and
   bisects a red batch. It is off until you turn it on.

![The VCS graph: the thread's workspace commit selected on top of main with its three changed files, then main and a side bookmark in its own lane](docs/assets/readme-vcs-graph.png)

## Everything is a plugin, and reloads live

1. **One declaration, every channel.** A plugin declares an operation once and gets an agent tool, an MCP tool on the
   built-in MCP server, a `notre` command with flags and completion, and a web palette action. `notre ops list` shows the
   registry.
2. **Hot reload without downtime.** Saving a server plugin builds the next generation, swaps it in, then drains the
   old one. Work already running keeps the behavior it started with. Web plugins reload too, keeping UI state and
   connections (partial: an edit is not re-tested yet).
3. **Every version kept.** Each loaded plugin version is recorded by content hash. A version that throws during
   probation is reverted on its own, and `plugins.revert` restores any earlier one, also after a restart.
4. **UI slots.** Every region of the web shell is a named slot a plugin can fill, reorder or replace (partial: a
   plugin cannot yet add a new region to the page frame, and the TUI's regions are not slots yet).
5. **Turn anything off.** Disable any plugin, or any set of them, and NOTREcode still boots on every surface.

## Discover plugins

Discover is the in-app store: search, filters by area, a page per plugin with its features and screenshots, and a
switch to turn it on. `notre plugins add` installs from a folder, git, a tarball or npm; a Claude Code plugin or
marketplace goes through `notre packs install <dir or git URL> [--plugin <name>]`; `notre plugins publish` checks a
plugin is ready to share on GitHub.

Custom catalog sources can be added next to the built-in catalog (`plugins.catalog.addSource`, from Discover or the CLI),
and remote marketplace installs are covered by end-to-end tests (`marketplace-remote.system.test.ts`). Not built yet: a
hosted public plugin directory.

![Discover: plugin cards with screenshots and an Enable or Disable button, and a filter column by category, state and source](docs/assets/readme-discover.png)

## A workbench, not a chat window

1. **Dock layout.** Split, tab, float and maximize any panel; layouts and presets are saved per device. Every thread
   tab is a live thread with its own run, timeline and composer.
2. **Panels from plugins.** Workstreams (plans and asks as a list, a board and a phone feed), the Host panel (CPU,
   memory and every process with the NOTREcode owner that started it, for this machine and paired ones), Usage,
   Traces, Files, Review, Terminal and more.
3. **Themes.** Light, dark, high contrast and animated themes, which move only while your system allows motion.
4. **WebMCP** (off until you turn it on: `notre plugins enable webmcp`). An agent drives an open page through the same
   typed commands a click sends (`notre page call`, the agent tool or the MCP tool), and can ask the person to point
   at an element. A tab pairs after a person presses Pair WebMCP; only the owner's own loopback tab pairs itself.
   Reading the page is off unless you turn it on.

![The dock: a thread, and a column split into Workstreams above the VCS graph](docs/assets/readme-dock.png)

<table>
  <tr>
    <td><img src="docs/assets/readme-workstreams.png" alt="The Workstreams board: items and asks in Queued, In progress and Built columns"></td>
    <td><img src="docs/assets/readme-hosts.png" alt="The Host panel: CPU, memory, load, disk and network, usage by thread, and processes with their notrecode owner"></td>
  </tr>
</table>

![The new-thread page in three themes side by side: Light, Dark and the animated Snow Pines theme](docs/assets/readme-themes.png)

## Usage and traces

1. **What each thread costs.** Usage per thread, model, account, project and participant, charted over the last 24
   hours, 7 days, 30 days or all time.
2. **Traces.** One span per operation (opt-in), exported to any OpenTelemetry collector, and a run inspector that
   shows the journal, the spans and the guard decisions that shaped a run.
3. **Runs survive.** A run on a server keeps going when every browser disconnects, and a crash or restart resumes it
   without repeating side effects that already happened.

![The Usage panel: cost, token and request totals for 7 days against the previous 7, then daily cost per model](docs/assets/readme-usage.png)

## Light, and runs where you are

1. **Light.** One embedded SQLite database and no services to run. On an Apple M1 Pro the compiled binary starts in
   about 36 ms, an idle session uses about 62 MB and `notre serve` idles at about 77 MB
   ([budgets and measurements](plans/03-harness.md#performance-budgets)).
2. **Laptop or VPS.** `notre serve install --now` installs a systemd user service on Linux; on a Mac `notre serve install`
   installs a guard that starts the server again after a crash or a restart. Neither needs root. A thread can move from a laptop to a VPS and keep its identity.
3. **Phone.** Pair a phone by scanning a QR code; it connects through an end-to-end encrypted relay, so the server
   needs no public address. The whole web UI works at 390 px.
4. **Other machines.** Send an agent's turn to another Mac, a VPS or a Pi over SSH or Tailscale while the thread
   stays home; fleet workers can be local, SSH, Docker or microVMs.
5. **Cloudflare.** A proof profile deploys to Workers and Durable Objects and is read back by a periodic check
   (partial: the hosted profile serves threads and messages; the full harness does not run there yet).

<img src="docs/assets/readme-phone.png" width="260" alt="A thread on a 390 px phone screen: the agent's answer, the Land card and the composer">

## Together

Alone, NOTREcode stays solo: a fresh installation loads no members, invitations or comments. The first Share turns
them on live, and `notre sharing status` says which mode you are in and why. `notre sharing start --team` turns the
team profile on, and `notre sharing stop` goes back to solo while nothing is shared.

1. **Shared threads.** Several people and agents work in the same thread live, with per-thread permissions for who may
   read, comment, queue, steer or approve. Presence shows who is watching, and one person can lead while the others
   follow across threads. Two installations can co-edit one shared thread's composer.
2. **Invites, join links and access requests.** Invite a guest to one thread or share a join link for a team. Someone
   signed out on a thread link can ask to View, Comment or get Full access. The owner grants what was asked or less, and
   Share lists who has access, each with Remove. A viewer from outside the team reads that one thread and nothing
   else, and a phone paired through the relay can be one invitation's guest, invited from Share with a QR code.
3. **Comments for people, not the agent.** Discuss any message, diff line or tool call, with replies, Resolve,
   @mentions that reach the inbox, and a commenter role that never feeds the agent.
4. **Faces and names.** People appear as round faces with their profile picture. Each agent has one identity
   (`agent:<handle>@<installation>`) and one square face with its glyph, the same in the timeline, thread rows,
   presence, Share and mentions. You follow or `@mention` the agent itself, not one of its runs.
5. **Teams.** A signed roster of installations on one repository, with a shared feed, and commits that name the thread
   they came from. One person can be in several teams and switch between them; "Join with a code" in the palette joins.
6. **Notifications that reach you.** Per-device push (phones that installed the web app too), quiet hours and rules
   per device, and an opt-in email channel set up in Settings, with a test send.
7. **Chat bridges.** A Discord thread can talk to a notrecode thread, its posters admitted as guests when the owner
   turns it on from the thread or Settings, under their names and pictures, and several servers can share one bot.
   Slack works the same way.
8. **Every action is attributed.** Agents, subagents and automations keep the person who started them at the root of
   every call.

Partial: the Discord and Slack bridges are proven against fakes only, and co-editing is proven with an emulated phone
keyboard. Not built: merging edits made offline, chat platforms beyond Discord and Slack, and asking for access
through the relay.
[plans/work/multiplayer-overview.md](plans/work/multiplayer-overview.md) says what is done and what is left.

## Not built yet

1. **A local-first sync engine.** Live views (threads, runs, the inbox) are snapshot-then-delta streams that resume
   after a dropped connection without duplicates, but the page keeps no local store: it needs the server to load.
2. **A public plugin directory** — custom catalog sources work (`plugins.catalog.addSource`), but there is no hosted
   public directory yet (see [Discover plugins](#discover-plugins)).

[VISION.md](VISION.md) lists every capability with its status.

## Learn more

1. [What you can do](docs/guide/what-you-can-do.md) — a tour, one task at a time.
2. [Concepts](docs/start/concepts.md) — threads, runs, operations, plugins.
3. [Write a plugin](docs/guide/plugin-author.md) and the [plugin catalog](docs/catalog/README.md).
4. [PRINCIPLES.md](PRINCIPLES.md) — the rules every change follows; [VISION.md](VISION.md) — every capability with its
   status; [plans/](plans/README.md) — decisions.
5. [COMPARISON.md](COMPARISON.md) — what other harnesses do that we do not, and the reverse.
6. [CONTRIBUTING.md](CONTRIBUTING.md) — working from a checkout, checks and CI.

## License

[MIT](LICENSE)
