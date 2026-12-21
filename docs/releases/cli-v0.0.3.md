# notre cli-v0.0.3

Window: from cli-v0.0.2 (2026-11-28) to main on 2026-12-05.

## What changed

A week of polish across every surface. The web app now reads and feels like DSH: a new composer, a thread list with
sections, a command palette with nested pages, and a Version control panel. The terminal UI gained a screen for almost
every feature, and the CLI prints one consistent, readable vocabulary. Releases are now signed, and `notre upgrade`
installs only a release the NOTREcode key signed.

### CLI

- `notre upgrade` swaps in the newest release and refuses one whose checksums the NOTREcode release key did not sign.
- `notre --help` lists the everyday commands first and names the groups below them; one-letter aliases are available.
- `notre status` and `notre doctor` lead with a verdict, then what needs you, then the record.
- Tables fit the terminal's width, and every command uses the same layout for facts, counts and next steps.
- `notre chat --follow` attaches to a running turn; `notre -p "<prompt>" --detach` sends a one-shot turn to the shared server.
- `notre chat new --title` and `--workspace` name a thread and create its workspace on a remote server.
- A bare prompt is refused as an unknown command, with the forms that do start a turn.
- `notre serve` names the addresses it binds; `notre serve install --profile` writes the profile into the service.
- After an update, the managed service drains, then restarts on the new binary.
- The REPL completes threads and agents after `@` and prints notices above the line you are typing.
- The CLI starts faster: it loads only the built-ins a command needs.

### Web

- A new composer: inline `@` references as chips, a `+` menu, a tools popover, plan as a chip, and large pastes
  attached as a file the model reads whole.
- Enter queues a message while a turn runs; Alt+Enter steers it. Each thread keeps its own unsent draft.
- The thread list has sections, two-line rows, filters, a project picker and a row menu with keys.
- The command palette has tabs, recent threads, nested pages and shows each command's key; Tab asks the agent.
- A thread opens on its "Since you left" line; long messages fold; a turn rail lets you jump between turns.
- A finished turn folds its tool calls into one line, such as "Ran 3 commands, read 2 files".
- A Version control panel shows the jj or git history, with drag-to-rebase, a right-click menu and inline confirms.
- Settings has DSH's layout: sections contributed by plugins, a theme picker with previews, and a font size control.
- An AI accounts panel shows quotas, plans and which threads use each account; you can import DSH's accounts without
  signing in again.
- Filters, searches and the open panel stay in the address bar, so reload and Back restore them.
- Start a thread in any folder or on a paired server from the new-thread page; pair a phone from the rail.
- A failed turn offers Retry; hiding a rail view can be undone.

### TUI

- New screens: setup, sessions, members, agents, team, mail, drafts, tasks, review, queue, leftovers, config,
  subscriptions, starters, pull requests, activity, usage and compute machines.
- Press `?` to see the open screen's keys; Esc puts the screen back.
- Ctrl+R searches prompt history; `$EDITOR` edits the draft; `@` completes mentions.
- Diffs use two columns on wide terminals; Markdown tables are drawn as columns.
- Goals can be paused, resumed and completed from the terminal.

### Agents and accounts

- Agents carry a name, glyph, colour, brief, effort and tool preset.
- Approvals say who wants to do what; a question can show an HTML preview for each option.
- Copilot, Mistral, Command Code, OpenCode Go and Vibe accounts are supported, and logins already on the machine
  can be adopted during setup.

### Plugins

- Each plugin has a panel with generated tabs, a Versions tab with its changelog, screenshots and an anatomy diagram.
- A plugin can be reverted to a recorded version after a confirm, from the web, the TUI or the CLI.

## Technical notes

- Releases carry `SHA256SUMS.sig`, an Ed25519 signature; binaries hold the public key and refuse unsigned releases
  unless `--allow-unsigned` is passed.
- The web shell boots on Effect UI; plugin UIs written for the older API are hosted unchanged.
- Release binaries are built on a self-hosted runner, because GitHub-hosted jobs are currently refused.

## Known failing tests at this commit

A full unit run on the cachyos host passed 8710 tests and failed 16. None of the failures is on the install, upgrade or
release path.

Known baseline (environment or already tracked):

- Settings sections island: the arrows, Home and End move the focus; a phone opens a section pushed
- The names a backup archive carries: hands GNU tar the same names and payloads
- A view keeps its shareable choices in the URL
- The plugins screen: configures the plugin under the cursor, and reverts to a recorded version
- Hand-recorded CLI evidence stays true
- Catalog projection: the real docs catalog is complete; the generator writes the manifest deterministically
- `pnpm run docs:serve`, when the opener cannot start
- Feature map: the committed map parses and every path in it resolves

New on main, with a fix in progress:

- Layout bundle: keeps what a shell imports at boot under budget
- God plugin ranking: reviews every plugin past the threshold; lists the plan's rows with the measured verdicts
- The agent loop serves its timeline views from its ui/ folder with a web shell loaded
- `toolkit.describe` lists the tools a thread's agent is offered
- `notre chat --remote-url`: a new thread and a follow-up turn run on the server
