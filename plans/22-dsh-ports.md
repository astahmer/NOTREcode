# 22 — Native ports of the DSH plugins

User decision 2026-11-25 ([02 §Compatibility](02-kernel-plugins.md#compatibility-decided) item 2): keep
[dsh-compat](../plugins/dsh-compat/README.md) as the on-ramp, and long term port the DSH plugins that matter as native
notrecode plugins: typed operation contracts on every channel, Foldkit UI, no embedded Cordis, no isolation cost for
first-party code. This plan ranks every package under `~/dev/dshfiles/plugins/@dshfiles` (read-only, 123 directories:
121 packages and 2 empty folders) by **value for notrecode users × porting cost** and gives each one a verdict:

1. **ported**: a native notrecode plugin exists (this plan's first batch).
2. **port next**: worth a native plugin; ranked by value ÷ cost.
3. **covered**: a notrecode plugin already owns the behavior (named).
4. **compat**: keep importing it with `notre dsh import` until someone needs more.
5. **drop**: DSH-shell infrastructure, a native fork of DSH code, or a library whose seam notrecode already has.

Porting reimplements the package against notrecode operations and contributions (AGENTS.md "Adopt, port or build"). A port keeps
provenance (package, version, MIT) and must not clash with its compat import: imports are `dsh-<package>.*`, ports use
their own ids ([plugins/dsh-compat/test/native-ports.test.ts](../plugins/dsh-compat/test/native-ports.test.ts)).

## Usage signals (2026-11-25)

Read cheaply from the user's DSH profile `~/.dsh/profiles/web` (names only, no values printed):

1. `package.json` depends on **104 of the 121** `@dshfiles/*` packages: the user runs almost everything, so "installed"
   does not separate valuable from incidental.
2. `cordis.patch.yml` carries 18 `disabled: true` rows; the `@dshfiles` ones are session-search, tool-ask-user, editor,
   traces, main-tabs and loopback-access (their native replacements or other plugins win there).
3. A sample of the 400 most recent session logs (`~/.dsh/sessions/**/session.v4.jsonl.zstd`, decompressed with
   `nix shell nixpkgs#zstd`) counts tool names: nearly every tool appears once (the request-header tool catalog), and
   the only repeated calls are `diffs_review` and `diffs_review_revisions` (10 each). Tool calls are not where these
   plugins earn their value (most are UI or guards), so the ranking below weighs the product gaps in
   [14-gap-audit.md](14-gap-audit.md) and [11-feature-gap.md](11-feature-gap.md) over call counts. Missing analytics do
   not prove a plugin unused.

## Porting rule (user, 2026-11-25)

Port only what is worthwhile for notrecode; the goal is not to bring back tech debt. "Port next" is a candidate list, not a queue: each item is re-checked before work starts (do users need it, does an existing plugin cover it with a small extension) and may end as drop. All or none is fine.

## Ranking

Value: **H** a daily need of a coding harness or a safety property, **M** a useful workflow, **L** niche. Cost: **S**
under a day (host logic + tests), **M** a few days or a Foldkit view of some size, **L** a subsystem.

### 1. Ported (first batch)

Chosen as the top three by value ÷ cost among packages no notrecode plugin covered.

| #   | Package      | Value | Cost | Native plugin                                 | Why first                                                                                                                                                         |
| --- | ------------ | ----- | ---- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `policies`   | H     | S    | [policies](../plugins/policies/README.md)     | A safety floor notrecode lacked: approval modes ask, nothing refused outright. 201 lines upstream; an `admit` on every operation is the natural notrecode seam.   |
| 2   | `references` | H     | S    | [references](../plugins/references/README.md) | Outside directories and git clones as read-only thread material, the way this repository itself uses `~/.references`; needed one seam fix in the agent loop.      |
| 3   | `agent-plan` | H     | M    | [agent-plan](../plugins/agent-plan/README.md) | notrecode agents had no plan tool at all; `todos.write` / `todos.get` plus the pinned step in the thread header (Foldkit module). Activity strip etc. not ported. |

`DECIDED` 2026-12-03 (owner, round 11: "the dshfiles plugin that makes it easy to download a tweet … and the one that makes it easy to reverse engineer an animation"): `tweet-context` is ported on request as [tweet-context](../plugins/tweet-context/README.md), `tweets.context` and `animations.frames` on every channel, images through `artifacts.put`, a built-in off by default (its tools cost every agent prompt tokens and post ids go to FxEmbed). Its Backlog import API is not ported.

### 2. Port next (ranked)

| #   | Package                          | Value | Cost | Target                                                     | Reason                                                                                                              |
| --- | -------------------------------- | ----- | ---- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 4   | `goal-stall-guard`               | H     | S    | contribution on `goals.continue` (goals plugin)            | Stops no-progress goal loops; 418 lines; goals exist, the guard does not.                                           |
| 5   | `project-checks`                 | H     | M    | `checks.*` operations + reviews completion receipts        | Trusted project actions and "done means checks passed" receipts; reviews has gates, not project-defined checks.     |
| 6   | `turn-summary`                   | M     | S    | `threads.turnSummary` query + `timeline.card` slot         | One line per turn (commands, failures, edits) is a fold over stored tool calls; no projection registry needed.      |
| 7   | `git-worktrees`                  | M     | S    | a `workspace.root` impl like workspace                     | Per-thread isolation for git-only users; 436 lines.                                                                 |
| 8   | `whiteboard`                     | M     | M    | `whiteboards.*` + a Foldkit panel                          | Agent tools appear in the user's catalogs; the Excalidraw view needs a renderer decision (SVG export vs embedding). |
| 9   | `test-runs`                      | M     | M    | `timeline.card:shell_run` module reading vitest JSON       | Test results as a card is core coding UX; needs a reporter contract.                                                |
| 10  | `diffs-review` + `diff-viewed`   | M     | M    | reviews plugin: viewed marks, per-turn scopes              | The only tools with repeated calls in the usage sample; reviews has the diff, not the read-tracking.                |
| 11  | `preview`                        | H     | L    | `browser.*` operations over a per-thread headless Chromium | High value (agents checking UI) but a subsystem: process lifecycle, CDP, dev-server discovery.                      |
| 12  | `thread-share`                   | M     | M    | members/relay: read-only share link                        | Sharing exists between members; a public read-only link does not.                                                   |
| 13  | `secret-catalog`                 | M     | M    | a secrets view over `secret:ALIAS` references              | notrecode resolves aliases server-side; there is no browse/manage UI.                                               |
| 14  | `backlog-jira`, `backlog-notion` | M     | M    | backlog sources (`backlog.sources`, `backlog.sync`)        | The backlog has a source seam; these two trackers are not sources yet.                                              |
| 15  | `mermaid-diagrams`               | M     | S    | a transcript renderer in apps/web's markdown               | Pure client; belongs to the web shell's markdown pipeline (owned by apps/web).                                      |
| 16  | `html-render`                    | M     | S    | `timeline.card` frame                                      | Inherently a sandboxed frame; cheap once a card slot takes Frame sources.                                           |
| 17  | `annotations`                    | M     | L    | apps/web element picker → draft note                       | Needs source maps of the running app; large.                                                                        |
| 18  | `conversation-cleanup`           | L     | S    | `threads.purge` (confirm)                                  | Archive exists; permanent purge of cold threads does not.                                                           |
| 19  | `tool-meta`                      | L     | S    | apps/web timeline (duration per tool row)                  | Runs journal already has the times; a view change in the shell.                                                     |

### 3. Covered by a notrecode plugin

| Package                                                                                                                                   | notrecode owner                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `apply-patch`                                                                                                                             | tools-core (`fs.applyPatch`, `fs.edit`)                                               |
| `agent-communication`                                                                                                                     | agent-mail (`agents.send`, `agents.mail`)                                             |
| `agent-questions`, `user-questions`, `tool-ask-user`                                                                                      | inbox (asks needing a human) and runs approvals                                       |
| `agents`                                                                                                                                  | agent-loop agent definitions (`agents.list`, `agents.get`)                            |
| `agentsview`, `session-search`                                                                                                            | sessions (other CLIs' archives), threads (`threads.search`)                           |
| `ai-accounts`, `model-effort-picker`, `settings-models`                                                                                   | ai-accounts, models (`models.list`, `models.recommend`)                               |
| `activity-timeline`, `agent-telemetry`, `traces`, `usage`                                                                                 | observability (traces, `usage.report`, run inspector)                                 |
| `background-jobs`                                                                                                                         | processes, runs (`runs.list`, `shell.output`)                                         |
| `backlog`                                                                                                                                 | backlog                                                                               |
| `btw`                                                                                                                                     | threads (`threads.fork`) and handoff; the side-panel view is a web-shell item         |
| `capabilities-hub`, `agent-toolkit`, `onboarding`                                                                                         | plugin-manager (`plugins.list`, `onboarding.status`), skills, `tools.list`            |
| `context-compaction`                                                                                                                      | agent-loop (`context.compact`)                                                        |
| `fff-search`                                                                                                                              | tools-core (`fs.grep`, `fs.glob`); a resident index is a performance idea, unmeasured |
| `jj-integration`, `jujutsu`                                                                                                               | workspace                                                                             |
| `mcp-endpoint`, `mcp-servers`                                                                                                             | mcp (built-in MCP server, `mcp.servers.*`)                                            |
| `memory`, `optmem-core`                                                                                                                   | memory                                                                                |
| `multi-host`                                                                                                                              | fleet, compute-ssh, relay                                                             |
| `phone-pairing`, `phone-access`, `loopback-access`, `pwa`                                                                                 | relay (`devices.pair`), transport, apps/web                                           |
| `project-automations`                                                                                                                     | triggers                                                                              |
| `prompt-stash`                                                                                                                            | prompt-stash (migrated earlier with the skill)                                        |
| `pull-requests`                                                                                                                           | pr-steward                                                                            |
| `session-undo`                                                                                                                            | checkpoints                                                                           |
| `thread-transfer`                                                                                                                         | threads (export/import)                                                               |
| `tool-search`                                                                                                                             | agent-loop deferred tools (`tools.search`)                                            |
| `whiteboard`                                                                                                                              | whiteboard (ported 2026-12-05; drawing and export run on the server)                  |
| `web-fetch-readable`, `web-search-brave`                                                                                                  | web-tools (`web.fetch`, `web.search`)                                                 |
| `command-palette`, `shortcuts`, `dialogs`, `mentions`, `attachment-gallery`, `image-preview`, `workspace-folder-picker`, `settings-shell` | apps/web shell, docklayout, config (`config.*`), artifacts                            |
| `main-tabs`, `workbench`, `thread-sidebar`                                                                                                | docklayout (panels, presets) and apps/web                                             |

### 4. Keep on compat

These load with `notre dsh import` today (the compat probe's list of plugins that activate with tools) or matter to too
few users to port:

| Package                                       | Reason                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `plugin-guide`                                | A static catalog of DSH extension surfaces; notrecode's own docs site is plan 19.      |
| `resource-packs`                              | Niche typed property packs; loads unmodified.                                          |
| `opencode-compat`                             | Other ecosystems are `CANDIDATE` (02 §Compatibility 3); revisit with that decision.    |
| `whiteboard`                                  | Until #8 lands: loads under compat with its tools.                                     |
| `worktree-memory`                             | Process memory per workspace; the processes plugin could absorb it if a need shows up. |
| `sidebar-terminal`, `editor`, `queue-reorder` | UI-heavy, disabled or rarely needed; `DEFERRED` until a workflow asks.                 |

### 5. Drop

| Package                                                                                                                                                                                                                                                                                                                                                                                                                    | Reason                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-loop`, `agent-preset`, `chat`, `cordis-cards`, `cordis-client-runner`, `deliverables`, `frame-layout`, `goal-tool`, `input-trigger`, `model-selection`, `rich-composer`, `schedule`, `session-controller`, `session-persistence-jsonl`, `settings-subagent`, `settings-web-search`, `sidebar-right`, `storage-domain`, `storage-json`, `subprocess-local`, `tool-bash`, `tool-fs`, `tool-subagent`, `workspace-nav` | Native forks of DSH packages (`native-fork.json`): each exists because DSH lacked a seam. notrecode has the operation or phase for it (the reason the project exists); vendoring is refused. |
| `credential-port`, `git-cli`, `jj-cli`, `jev`, `sqlite-store`, `vcs-provider-port`, `session-source-port`, `session-log-window`, `request-messages`                                                                                                                                                                                                                                                                        | Libraries or Host ports between DSH plugins; in notrecode the same boundary is an operation contract or `@notrecode/storage-sqlite`.                                                         |
| `plugin-ui`, `ui-styles`, `component-gallery`, `shared-runtime`, `shared-streams`, `hmr-gate`                                                                                                                                                                                                                                                                                                                              | DSH client infrastructure (React, Tailwind, HMR, EventSource sharing); notrecode's UI is Foldkit + `@notrecode/design` + docklayout.                                                         |
| `pulls-review`, `send-after-upload`                                                                                                                                                                                                                                                                                                                                                                                        | Empty directories in the checkout (no `package.json`).                                                                                                                                       |

## Still to cherry-pick from DSH and dshfiles

Ranked by daily value after the terminal, open in editor, generated titles, the Files panel, viewed files in review and
the turn summary landed. Re-check a row against main before starting it: some may have landed since.

| Rank | Source                                                            | What notrecode lacks                                                                                  | Size |
| ---- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---- |
| 1    | dshfiles `memory` (archive, restore, history, review, use counts) | Notes can only be hard-deleted; no archive, history, pin, use counts or review                        | M    |
| 2    | DSH memory and threads                                            | No import of DSH notes (read-only adapter over DSH's memory database)                                 | M    |
| 3    | dshfiles `memory` digester                                        | No per-thread digest and no "threads in this project" block at the start of a new thread              | M    |
| 4    | `html-render`, `user-questions`                                   | No sandboxed HTML card in the transcript; questions render text only                                  | M    |
| 5    | `pull-request-viewer`                                             | Only the thread's own pull request, not every one involving you (Summary / Timeline / Code)           | M    |
| 6    | `deliverables`, `image-preview`                                   | Review draws a changed image's new version only, no base version beside it                            | S    |
| 7    | `browse` (paired real browser)                                    | `agent-browser` drives its own Chromium; a bridge to the person's browser waits on the owner          | L    |
| 8    | `model-effort-picker` Fast mode                                   | No fast-mode flag beside effort                                                                       | S    |
| 9    | `backlog-jira`, `backlog-notion`, `backlog-gitea`                 | Backlog syncs GitHub and Linear only; others come through the provider seam when a project needs them | M    |
| 10   | `seasonal-theme`                                                  | Themes are data, so this is a theme pack, not code                                                    | S    |
| 11   | Edit an earlier prompt and re-run from there                      | `checkpoints.rewind` and `threads.fork` exist, but no message action drives them                      | S    |

Deliberately skipped: a whiteboard per project (spaces pages cover shared notes), voice input (the OS keyboard
dictates), computer use (`agent-browser` covers web checks), office kits, plain-git worktrees (until a git-only project
needs them), message thumbs feedback (`self-improve` signals instead), a public tunnel wizard (relay and portals cover
reach), and DSH internals (frame layout, input triggers, request messages, shared streams, resource packs).

## Progress

| Step                                                                                                                                                                | Status                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ranking of all packages                                                                                                                                             | done (this file)                                                                                                                                                                               |
| policies, references, agent-plan ported, built-ins off by default (agent-plan on by default since 2026-11-25, like the todo tool of Claude Code and Codex)          | done: `packages/runtime/src/dsh-ports-builtins.ts`, tests in each plugin, CLI recordings                                                                                                       |
| Compat and ports coexist (ids, one kernel)                                                                                                                          | done: `plugins/dsh-compat/test/native-ports.test.ts`                                                                                                                                           |
| Pinned-step screenshots (desktop + phone)                                                                                                                           | open: plans/17 DP1                                                                                                                                                                             |
| `mcp-servers` quick panel: `/mcp-servers` hangs dshfiles' popover above the composer (`thread.composer.popover`), add/edit in place, `mcp.servers.disable`/`enable` | `DECIDED` 2026-12-06 by council (C with changes), done: plugins/mcp/README.md, `apps/web/artifacts/mcp-servers/`; follow-ups in plans/31                                                       |
| Profile policy rules → native policies (`dsh.policies`, `dsh.import` `nativePort` preview)                                                                          | done 2026-11-25: `plugins/dsh-compat/src/policies.ts`, `plugins/dsh-compat/artifacts/dsh-policies.txt`; the user's web profile has no rules (plans/17 UP5)                                     |
| #4 goal-stall-guard, #5 project-checks, #6 turn-summary, #9 test-runs, #15 mermaid, #16 html-render, #19 tool-meta, tool-ask-user                                   | done 2026-11-25: goals rules, `plugins/project-checks`, agent-loop `turns.*` and `questions.*`, artifacts card ([23 §9](23-dshfiles-review.md#9-built-top-10-items-4-6-7-9-2026-11-25-wave-3)) |

Resume here: #7 `git-worktrees`, then #10 `diffs-review`. `tool-ask-user` moved from covered to ported (agent-loop `questions.*`): inbox and approvals carried no choices back to the call.
