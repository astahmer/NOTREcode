# NOTREcode CLI 0.2.0

You can now answer questions, review changes and follow an agent’s progress without leaving the thread. On a phone, the bottom bar puts Threads, Inbox, PRs and Search within reach. Hold New for shortcuts or rearrange the bar in Settings → Page regions.

For a phone page built around threads and projects, turn on Zen mode in Settings → General. It changes every device that uses the same server. Settings you change while it is on stay when you leave it.

## Conversations and reviews

- The row above the message box shows what needs your answer, what’s running and what’s queued. Open it to stop, resume or jump to a task.
- Answer several questions together. Compare before and after pictures right over your thread, then return to the same spot. A question or review stays open until you answer, unless the agent set a deadline.
- See whether the server received a message. You can resend after a disconnect without posting twice, take back a message or reorder and pause the queue. Merge all sends the waiting messages as one turn, and Split separates them again.
- “Since you left” marks your reading position. Choose whether sending takes you to the new message or keeps you where you were. Saving a picture keeps the thread open.
- Drafts follow you between devices. The composer grows to half the chat height, and ⌘Z restores a picture you removed. Files and threads you name are recognized as you type.
- Accept a review, send it back or reject it from the code viewer, or open its changes from the card with See diff. Threads waiting for your review are listed under Needs you.
- Waiting reviews fold into one line and open one after the other in their own tab. Refuse one with a single comment, or add one comment to the whole review.
- Annotate a message with files and pictures. Sent annotations stay underlined and open the agent’s answer.
- A summary NOTREcode writes reads as meeting notes: Topics, Decisions and Follow-ups. Press a point to open the message it came from.
- Drag over threads to select several, then archive them with one Undo. Threads show their project’s picture, and the list can put Needs you first.
- Generate a new title from a thread’s menu, and choose the model that writes titles in Settings.
- Find Files, checkpoints and other thread views under ⋯ → Views. Each subagent opens as its own thread and can send you questions.
- Open a pull request on GitHub or start a draft about it from the PRs page. On a phone, hold a command palette result to see its actions, or pin it to the top of Search.
- On a phone, the code viewer opens on the list of changed files and wraps long lines, keeping their + and −.
- In the terminal, open `/inbox` and press Enter to visit a thread or `r` to mark it read. On a review card, Ctrl+1 accepts, Ctrl+2 requests changes and Ctrl+3 rejects.

## Agents and permissions

- Choose the approval mode before your first message or change it in the composer. Thread and project choices survive restarts, including for Claude Code and Codex.
- Compare an agent’s requested permissions with its current ones before granting access. Making a thread read-only also stops writes from subagents already running.
- Unless its thread has full access, an agent asks before it installs or changes a plugin, pack or MCP server, or runs a command on another machine. In the ask and auto-edit modes, it also asks before version control actions.
- See which account is waiting for a reset and when work will resume. A turn can continue with another account you listed. If its model or account disappears, automations pause until you choose a replacement.
- Set a session, weekly or monthly maximum for an account in AI accounts. When a message waits for quota, a card names the reset time and another account with room.
- Turn on `ai-accounts.quotaRing` to see from the thread list what each account has left. You can also follow announced Codex resets.
- Give a subagent a time limit and see what’s left of it. The agent that started it hears when later work ends too.
- Set shared effort and context caps in Settings → Models. While a turn runs, the composer keeps its model apart from the one you picked for the next turn.
- Stop ends the current step. Background commands keep running until you stop them individually or use Force stop, which lists what it will end. With NOTREcode’s own agent, Send now moves a running command to the background.

## Projects, machines and runs

- Start or link a thread from a task, share it with a coworker, or start several backlog items together. The board tracks follow-up work through landing.
- Answer questions and change approvals on a paired machine. Threads catch up after it reconnects. Fleet shows when readings are stale, lets you pause a machine and sets the hours it can work.
- Runs on, in a new draft, shows each machine’s busy slots and free memory. Pick one to start or pair it. You can also add a project from a folder or a clone on that machine.
- A project’s page has its overview, threads, pull requests and history. Change its picture with a photo, or go back to the repository’s icon.
- Open GitLab merge requests in the code viewer, and GitHub pull requests without `gh`, using a token you saved.
- Tests start on an available machine and stream output back. Ctrl-C stops the remote run. A queued job shows how many are ahead of it.
- Use one landing queue across repositories. Keep a pull request’s commits and merge resolutions, see why a change was refused, and requeue or drop it. A refusal names the test that left a process or folder behind.
- A run can resume at its next step after a restart. Disabling an unrelated plugin no longer breaks it. Switching agents or upgrading during a turn no longer starts a second one.
- Discover plugins from multiple HTTPS catalogs or GitHub. Local plugin edits reload dependent plugins together and roll back if a save fails. Syncing a plugin keeps the files you edited and says where to compare them.
- If a thread’s workspace was removed, the graph identifies the project it’s showing and disables actions that could change it. When the disk is nearly full, a new workspace is refused with a way to free space.

## Commands worth trying

- Use `notre serve status`, `notre serve stop` or `notre serve stop --drain`. Source checkouts reload on save by default. Pass `--no-hot` to opt out.
- Diagnose a stall with `notre traces stops`. Find costly or repeated requests with `notre analytics statements`, `notre analytics repeats` and `notre analytics operations --last 24h`.
- Check account limits and resets with `notre accounts list --brief`. For duplicate Claude Code usage, run `notre usage check`, then `notre usage correct --apply`. Add `--put-back` to undo the correction.
- Inspect work with `notre landing queue --brief`, `notre landing refused`, `notre branch-map` and `notre agent children --live`. Use `notre fleet hours`, `pause` and `resume` to control availability.
- Add `--help` after a command to read its help without running it. For development, `nix develop path:tooling/nix` provides pinned Node and pnpm plus jj.
- Use `notre accounts guard-hook trust` and `notre accounts guard-hook revoke` to manage the Codex guard hook. The experimental `notre cloud sessions` command is off by default.
- Read pull requests with `notre vcs pull-request list`, `overview`, `get` and `search`, and see when a repository last fetched with `notre vcs last-fetch`. `notre presets active` names the presets that are on.

## Moving from 0.1.0

- `workspaces.integrate` is no longer offered to agents or to the CLI. Use `notre landing enqueue --thread <id>`;
  the operation stays internal.
- Agent tool ids moved under `federation.*`: `federation.agents.share`, `federation.agents.remote.*`,
  `federation.events.watch` and `federation.installation.info`. Allowlists, presets and MCP configs that name the
  old ids must change; the `notre agents share`, `notre agents remote …` and `notre installation info` commands are
  the same.
- `tui.pairing` is now `tui-mcp.pairing`. Rename it in your config.
- `agent-loop.defaultModel` is now `agent-loop.modelRoute`. A saved `defaultModel` still reads as that route, so
  there is nothing to do.
- Paired servers moved from `web-app.servers` and `web-app.serverThreads` to `paired-servers.servers` and
  `paired-servers.serverThreads`. An installation config is migrated once on load and the old file is kept as
  `config.json.before-paired-servers.bak`.
- The `codemode` tools are now `codemode.run` and `codemode.api`. Agent allowlists and budgets must name them.
- The setting `tracing.stops.nameBlockedCall` is gone. `notre traces stops` names the blocked call without it;
  remove it from any config that still holds it.
- `LANDQ_HOLD_ON_RED` is no longer read. Set `hold_on_red` in `landq.conf` (or `setup-lander.sh --queue
  --hold-on-red`).
- The land-line shell script is replaced by `landq.sh stage <tip> <bookmark>`.
- Five views left the web UI: Activity, Subagents, Reviews, Subscriptions and Goals. A thread's cards and its ⋯ ›
  Views replace them; `notre activity` and the terminal's activity screen still list the timeline.
- An agent can no longer choose or remove a profile, switch the approvals off, restore a backup or answer an
  approval for you; it asks you to do it and prints the command.
- A script, agent or MCP client that calls an operation which changes access must now pass `confirm: true` (an
  account copy, a revoked share or capability, a trusted device, a declined drop, a cancelled invitation, a land of
  a swarm step). The `notre` commands and the web UI work as before.
- The trace store keeps the newest 5000 spans instead of 20000. Raise it with
  `plugins.builtin.tracing.config.store.maxSpans`.
- `workspace.pullRequests.secret` and `workspace.pullRequests.apiBase` are now set per forge, under
  `workspace.pullRequests.github` and `workspace.pullRequests.gitlab`. Move your token and address to the one you use.
- The one-panel layout called Zen mode is now Focus panel (Ctrl+Alt+Z). Zen mode is the phone page above.

- If you maintain a client, follow the cursors returned by message and tool listings. Message pages also have a byte budget.
- Backups now include archived runs, steps and usage. Settled records older than 30 days move into compressed segments and are pruned from the database after a verified backup.

### For administrators

You can tune concurrent turns (`runs.maxRunningTurns`), database readers (`storage.sqlite.readers`), event batching (`events.batchMs`), write frequency (`store.writeIntervalMillis`), forced shutdown (`web.forceStopAfter`), context compaction (`agent-loop.compaction.thresholds`) and model timeouts (`models.streamTimeouts`).

Use `landq.sh share` to move the shared queue. The new `landq.conf` options include `base`, `spare`, `delete_landed_jj` and `land_scripts`.

## Release checks

On Linux, we built the Node bundle with the web UI, checked that `--version` reported 0.2.0 and opened `--help`. With a fresh home, `notre serve --port 0` printed a local address and exited successfully on both SIGTERM and SIGINT.

We did not test an upgrade from 0.1.0, compile or run the four standalone binaries, or exercise signing, attestations, publishing or the download mirror in this check.
