# One system instead of two: duplicates across server and clients (owner r16)

Owner, 2026-12-04: "things we re-implement or do slightly differently in different parts of the code, different plugins,
clients: refactor/unify, maintain 1 system instead of 2+". Read-only survey of `main@origin` at `692d94d9`
(grep / glob / ast-outline; counts are `src` files only, tests and benches excluded unless said).

Not repeated here, cited instead:

1. dupes-knip: test kits (C3 shared-server kit), markdown (`packages/web-plugin/src/markdown.ts`), bounded output, the
   secret runner. Its T3 served-UI boot and T8 scripted boot are D10 below.
2. [ownership-round-2](ownership-round-2.md) C1/T2/T4: REPL and TUI slash tables and the TUI `@` menu belong to plugins.
   §1 D5 below is only the "one registry" half and lands with those slices.
3. [web-polish-phase](web-polish-phase.md) PP3 (settings controls from the schema): D6 is its cross-client half.
4. [web-load-and-fetch](web-load-and-fetch.md) L2–L5 (one follower per read): request dedup is decided there.

## 1. Findings

| #   | One thing, done N ways                                     | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                       | Cost of leaving it                                                                                                     |
| --- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| F1  | **Run lifecycle sets.** "Is this run settled / resting?"   | `['completed', 'failed', 'cancelled']` written inline **31** times; named copies in `apps/cli/src/turn.ts:68-69`, `plugins/acp/src/prompt-turn.ts:15,20`, `plugins/thread-notify/src/watch-model.ts:37`, `plugins/best-of/src/plugin.ts:32`, `plugins/federation/src/sharing.ts:130`, `plugins/workflows/src/plugin.ts:20`, `plugins/triggers/src/wake.ts:10`. `runs/src/contracts.ts` exports no predicate.                | A new state (e.g. `superseded`) must be found in 38 places; a missed one leaves a waiter hanging.                      |
| F2  | **Wait until a run rests.** Same stream, two copies        | `untilResting` in `apps/cli/src/turn.ts:216` and `plugins/acp/src/prompt-turn.ts:107`, byte-identical except the error mapper.                                                                                                                                                                                                                                                                                                 | ACP and CLI drift on what "the turn is over" means.                                                                    |
| F3  | **Relative age.** Three shared, ~14 local                  | Shared: `packages/cli-plugin/src/presentation.ts:225` (`5m ago`, `unknown` for null), `packages/runtime-contracts/src/text.ts:35` (`TextKit.age` `5m`, `TextKit.fullDate` the absolute tip), `plugins/workspace/src/ui/vcs-history.ts:730` (`5m`, then `3mo`, `2y`). Local: TUI `watchtower/src/tui/watchtower.ts:32`, `activity/src/tui/activity.ts:43` (reads `Date.now()`), `triggers/src/tui/triggers.ts:48`, `sessions/src/tui/sessions.ts:84`, `keep-awake/src/tui/awake.ts:15`, `integration-queue/src/tui/queue.ts:48`; web `agents/src/ui/agents.ts:65`, `ai-accounts/src/ui/status.ts:257`, `plugin-manager/src/ui/update.ts:124`, `integration-queue/src/ui/queue.ts:177`, `runs/src/ui/others.ts:131`; CLI `apps/cli/src/thread-picker.ts` (`pickerAge`). | The same thread is `5m ago` in the CLI, `5m` on the web and `now` vs `0m ago` in two TUI screens; only `presentation` handles a missing stamp (`unknown`). |
| F4  | **Plural, duration, clip.** Tiny helpers, many copies      | `plural`: 9 local definitions (`reviews/src/cli/review.ts:21`, `reviews/src/ui/diff-stat.ts:77`, `apps/cli/src/commands/logs.ts:60`, `runs/src/cli/thread-digest.ts:234`, `plugin-manager/src/cli/setup-walk.ts:197`, `relay/src/tui/devices.ts:19`, `plugin-manager/src/ui/update.ts:121`, `agents/src/ui/agents.ts:62`, `agent-loop/src/turn-summary.ts:115`) plus **88** inline `=== 1 ? '' : 's'` in 65 files. Duration: `web-plugin/src/stack-card.ts:223` `elapsed` (exported) and copies in `apps/web/src/web/views/running-tool-component.ts:22`, `timeline-component.ts:641`, `runs/src/cli/runs.ts:34`, `runs/src/ui/runs.ts:153`, `agent-plan/src/ui/plan.ts:61`, `plugins/tracing/src/tui/traces.ts:45`. Clip with `…`: 8 (`notification-os/src/backends.ts:27`, `inbox/src/plugin.ts:175`, `share-links/src/page.ts:52`, `starters/src/derive.ts:15`, `watchtower/src/render.ts:9`, `apps/cli/src/thread-picker.ts:51`, `apps/web/src/web/format.ts:33`, `apps/tui/src/render/text.ts:121`). | `1m 5s` vs `65 s` vs `1:05` for one duration; off-by-one clips (`max` vs `max - 1`) differ per copy.                   |
| F5  | **Error → hint for kernel/transport tags.** Four tables    | `packages/sdk/src/errors.ts:20` (`errorHint`, 12 tags), `apps/cli/src/errors.ts:241-263` (switch on the same tags), `plugins/mcp/src/server.ts:194-220` (switch again), `packages/web-plugin/src/errors.ts:58` (page remedies, falls back to the server hint). `errorHint` has 3 callers.                                                                                                                                       | A better `ResolutionError` hint lands in one channel; golden rule 3 (same capability everywhere) holds for ops, not for their errors. |
| F6  | **Run a process and capture its output.** ≥9 runners      | `plugin-manager/src/sources.ts:17`, `plugin-manager/src/checkout-update.ts:36`, `workspace/src/conflict-repair.ts:138`, `project-checks/src/test-select.ts:87`, `triggers/src/sources/commands.ts:22`, `plugins/toolchain/src/fix.ts:210`, `fleet/src/run-process.ts:36` (own `makeTail`), `apps/cli/src/lkg/process.ts:14`, `apps/cli/src/commands/serve-install.ts:168` (unbounded `Stream.mkString`). 16 local `collect` stream helpers. `packages/kernel/src/bounded-output.ts:21` bounds bytes; only 8 files use it. 74 files call `ChildProcess.make`. | Each copy picks its own timeout, `forceKillAfter`, stdin and byte cap; two copies buffer unbounded output.            |
| F7  | **Slash commands.** Three registries                       | 63 plugin `slash:` declarations (`runtime-contracts/src/ui.ts`, read by the web composer); TUI hard-codes 10 op mappings in `apps/tui/src/app/slash.ts:83` (`['compact', 'context.compact']`…); REPL hard-codes 24 `/` rows in `apps/cli/src/command-table.ts:546` and a switch in `repl-loop.ts:969`.                                                                                                                         | `/compact` exists three times; a plugin's new slash shows on the web only.                                             |
| F8  | **Fast config reads.** Eight "read `config.json` without booting" readers | `apps/cli/src/shared-server/setting.ts:36,53`, `shared-server/daemon.ts:229`, `shared-server/projects.ts:81`, `shared-server/thin-tui.ts:46` (`tui.mouse`), `apps/tui/src/mouse-setting.ts:10` (`tui.mouse` again, own home resolution), `command-aliases.ts:452`, `exposed/plugin-state.ts:68`, `exposed/manifest.ts:93`. One Schema exists: `runtime-contracts/src/cli-settings.ts:22` (`CliFileSettings`).                         | Two `tui.mouse` readers resolve home differently (`--home` vs slot `homeOf`); a malformed file fails in some, is ignored in others. |
| F9  | **Schema → form.** Two walkers                             | `packages/runtime-contracts/src/schema-fields.ts:159` `fieldsOf` (170 lines: CLI flags, palette forms `apps/web/src/web/views/palette-component.ts:441`, TUI forms `apps/tui/src/app/update.ts:723`) and `apps/web/src/web/views/setting-shape.ts` (485 lines: settings, config and plugin-manager forms).                                                                                                                       | The palette cannot draw an enum select or a bounded number the settings form draws; two bugs to fix per schema shape.  |
| F10 | **Status glyphs and padded tables.**                       | CLI `presentation.statusLabel` (`presentation.ts:198`, 5 roles); TUI screens keep their own maps (`runs/src/tui/runs.ts:42`, `goals/src/tui/goals.ts:46`, `task-collab/src/tui/tasks.ts:14`, `plugin-manager/src/cli/plugins.ts:41`, `setup-walk.ts:13`): `runs` prints a run as `✓` via `presentation` in its CLI and via its own map in its TUI. 18 of 54 TUI screen files define a local `ago`/`plural`/`glyphs`/`marks`. Tables: `TableLayout` (`runtime-contracts/src/render.ts:415`) has 4 users; 3 local width-aware `pad`s (`inbox/src/cli/inbox.ts:31`, `activity/src/cli/activity.ts:71`, `plugin-manager/src/cli/discover.ts:224`) and 14 `padEnd` in 9 CLI files. | Wide glyphs or emoji misalign in the copies that use `padEnd` instead of `cellWidth`.                                  |
| F11 | **URL flags outside the URL-state API** (low)              | `?replay` `apps/web/src/web/entry.ts:191`, `replay/page.ts:187`; `?gallery` `entry.ts:196`; `?relay` `connection-choice.ts:25`; `web-plugin/src/params.ts:34` parses its own search.                                                                                                                                                                                                                                          | Boot flags are not typed or listed with the other URL state (AGENTS rule 8).                                           |

Checked, no slice: retry/poll loops use Effect `Schedule` (31 uses, 23 files) — no hand-rolled retry worth merging;
`fs.watch` has 3 call sites with 3 owners (`plugin-host`, `profiles`, `config-store`); markdown is already one parser.

## 2. Slices, ranked (value ÷ cost)

Every slice: own jj revision, Conventional Commit, migrate every caller and delete the old helper in the same change
(pre-release rule), no new compatibility alias. Gates from the brief rules; unit files run alone locally.

### D1 — Run lifecycle predicates (F1, F2) · 2 h

1. `plugins/runs/src/contracts.ts`: export `RunStates = { terminal, resting }` as `ReadonlyArray<RunState>` and
   `isTerminal(state)` / `isResting(state)`; export `untilResting({ stream })` (takes the `runs.watch` stream, returns
   `Effect<Option<Entry>>`) from `plugins/runs/src/index.ts`.
2. Replace the 9 named copies and the 31 inline lists (`rg "'completed', 'failed', 'cancelled'"`); delete both `untilResting`.
3. Failing first: `plugins/runs/test/run-states.test.ts` asserts every `RunState` literal is classified (terminal ⊂
   resting, `running`/`queued` in neither) — fails before because the export does not exist.
4. Proof: the rg above prints only `contracts.ts`; `pnpm exec vitest run plugins/runs/test/run-states.test.ts`,
   `apps/cli/test/turn*.test.ts` and `plugins/acp/test` one file at a time.

### D2 — One text kit for every client (F3, F4) · 1 d, four revisions

1. **D2a** `packages/runtime-contracts/src/text.ts` (browser-safe, no deps; add `./text` export): `relativeAge({ now,
   at, style: 'ago' | 'short' })` (null/NaN → `unknown`, future → `now`, ≥ 7 d → `Nov 22`), `plural({ count, one,
   many? })`, `duration({ millis })` (`850 ms`, `4.2 s`, `3m 05s`, `2h 10m`), `clip({ text, max })` (result ≤ `max`,
   ends in `…`). `presentation.relativeAge` and `web-plugin/relative-time` and `stack-card` `elapsed` become the kit's
   functions (delete the two files' bodies, re-point callers). Test `packages/runtime-contracts/test/text.test.ts`:
   table of inputs incl. null, NaN, future, 59 s, 7 d, 1 and 0 counts, clip at `max` 1 and 0.
2. **D2b** TUI screens (`plugins/*/src/tui/*.ts`, 18 files): replace local `ago`/`plural` with the kit;
   `activity/src/tui/activity.ts:43` takes `now` from the screen model instead of `Date.now()`.
3. **D2c** web plugin UIs and `apps/web` (agents, ai-accounts, plugin-manager, integration-queue, runs, agent-plan,
   timeline, running-tool, `format.ts`) and `workspace` `relativeAge` (decision §3.1).
4. **D2d** CLI and server text: the 9 `plural`s, 88 inline ternaries (`rg "=== 1 \\? '' : 's'"`), 8 `clip`s
   (`agent-loop/src/history.ts:375` keeps its "[…N characters omitted]" form: different meaning).
5. Proof per revision: the rg for the removed helper name in the touched tree is empty; each touched screen's existing
   test file passes alone (e.g. `apps/tui/test/screen-sessions.test.ts`, `triggers-preview.test.ts`); TUI/web
   screenshots unchanged except the unified wording (look at one TUI and one web screen).

### D3 — One error→hint table (F5) · 4 h

1. Move the tag table to `packages/sdk/src/errors.ts` as `errorHint({ error, channel: 'cli' | 'mcp' | 'sdk' })`: one
   entry per tag with the channel's command (`notre ops describe X` vs `tools.list`). The operation's own `hint` wins.
2. `apps/cli/src/errors.ts:241-263` and `plugins/mcp/src/server.ts:194-220` call it; `web-plugin/src/errors.ts`
   keeps its page remedies and takes `errorHint(…, 'sdk')` as the fallback instead of the raw server hint.
3. Failing first: `packages/sdk/test/error-hint.test.ts` — for every tag in `SdkError` × channel, the hint is non-empty
   and names a command; `apps/cli/test/errors.test.ts` asserts `renderError(new ResolutionError(…)).hint` equals
   `errorHint({ …, channel: 'cli' })` (fails before: CLI text differs).
4. Check first that `apps/cli` and `plugins/mcp` may depend on `@notrecode/sdk` (`node --run lint:cycles`); if not, put
   the table in `@notrecode/runtime-contracts/errors` and let sdk re-export it.

### D4 — One process runner (F6) · 4 h

1. `packages/kernel/src/bounded-output.ts`: add `capture({ command, args, cwd, env?, timeout, maxBytes, stdin? })` →
   `{ exitCode, stdout, stderr, truncated }`, `forceKillAfter: '1 second'`, one span `process run` (command name and
   exit code only). Reuse `boundedOutput`; no new package.
2. Migrate the 9 runners in F6 and their local `collect`s; `fleet/src/run-process.ts` keeps its streaming tail if it
   streams to a log (read it first), else migrate. Leave long-lived supervised processes (`processes`, `agent-runtimes`).
3. Failing first: `packages/kernel/test/capture.test.ts` — a child printing 2 MB is cut at `maxBytes` with
   `truncated: true`; a child that ignores SIGTERM is killed within the timeout (signal-based, no sleeps).
4. Proof: `rg "const (run|runCommand|runProcess|capture) =" ` over the 9 files is empty; each owner's test file alone.

### D5 — Slash commands from one registry (F7) · lands with ownership-round-2 C1/T2

1. TUI `apps/tui/src/app/slash.ts` and REPL `command-table.ts` read the contributed `slash` declarations (same read
   the web composer uses); the shell keeps only its own (`/new`, `/exit`, `/switch`…).
2. Failing first: `apps/tui/test/slash-parity.test.ts` boots the scripted install and asserts the TUI slash rows ⊇ the
   contributed `slash` names (fails before: the TUI maps 10 of 63). Same assertion for the REPL in `apps/cli/test`.

### D6 — Fast config reader (F8) · 3 h

1. `packages/runtime-contracts/src/cli-settings.ts`: add `tui.mouse` to `CliFileSettings`; export
   `readFileSettings({ home, project? })` (Effect `FileSystem`/`Path`; missing file → defaults; malformed → defaults
   plus a typed warning the caller may print).
2. Migrate the 8 readers in F8; delete `apps/tui/src/mouse-setting.ts`; one home resolution (`sharedServerSlots.homeOf`).
3. Failing first: `packages/runtime-contracts/test/cli-settings.test.ts` — `--home` and `NOTRECODE_HOME` give the same
   `tui.mouse` in the thin TUI and the full TUI (fails before: two resolutions).
4. Keep `apps/cli/test/help-no-boot.test.ts` and the import-graph test green (no runtime import).

### D7 — Status glyphs and padded rows (F10) · 3 h

1. `runs` exports `runStateRole(state): StatusRole`; `runs/src/tui/runs.ts` and `goals`/`task-collab` TUI screens
   draw through `presentation.statusLabel` (decision §3.2 on the `○ ● ◐` set).
2. Add `presentation.pad({ text, width })` (cell-width aware); replace the 3 local pads and the 14 `padEnd` in
   CLI/TUI text, or use `TableLayout` where a row is a table.
3. Failing first: a CLI test row with `名前` and an emoji aligns (fails before on `padEnd` copies).

### D8 — Schema → form, one walker (F9) · 1 d, after PP3

1. Move `setting-shape.ts`'s `Shape` into `runtime-contracts/schema-fields.ts`; `fieldsOf` becomes a projection of it
   for CLI flags. Palette and TUI forms gain select and bounded number.
2. Failing first: the palette draws an enum field as a select (`apps/web/test/palette-*.test.ts`, one file).

### D9 — Boot flags through URL state (F11) · 1 h

1. Declare `replay`, `gallery`, `relay` in `apps/web/src/web/url-state.ts`; read them through it; fold
   `web-plugin/src/params.ts` into the same parser. Test: decoding each flag from a search string.

### D10 — Finish dupes-knip T8 and T3 (tests)

1. T8: move the 35 `turns.json` writers to `withScript` (`apps/cli/test/harness.ts:74`), 5 files per revision.
2. T3: `apps/web/test/served-server.ts` shared by the 4 served-UI system tests (run on cachyos).

## 3. Owner decisions

1. **Age wording.** One form for all clients: `5m ago` in sentences and CLI lists, `5m` in narrow web/TUI cells,
   date after 7 days. `workspace` history shows `3mo`/`2y` like DSH: keep that one exception or switch it to dates?
   Default if unanswered: dates everywhere (one rule).
2. **Status glyphs.** CLI roles (`✓ ! ✗ › ·`) vs TUI run states (`○ ● ◐ ✓ ✗`). Default: add `running` (●) and
   `waiting` (◐) roles to `StatusRole` so one map serves both.

## 4. Progress

Verified on `main@origin` `39462350` (2026-12-07).

| Slice | State                                                                                                                                                                                                                                         |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1    | ✓ landed `70e6222c`, `5f410c9b`: `RunStates` (`plugins/runs/src/contracts.ts:222`), `plugins/runs/test/run-states.test.ts`                                                                                                                   |
| D2    | ✓ landed `f0cae654`, `671caf87`, `5ca3cd27`, `e048f60b`: `TextKit` (`packages/runtime-contracts/src/text.ts`). ⚠ residue: inline `=== 1 ? '' : 's'` in 25 src files; local `plural` in `meter-line-component.ts:99`, `plugin-manager/src/ui/plugin.ts:665`, `catch-up/src/ui/bar.ts:82`, `workspace-chip.ts:400`, `processes/src/supervisor-plugin.ts:17` |
| D3    | ✓ built (this revision): `errorHint({ error, channel })` in `packages/runtime-contracts/src/error-hints.ts` (sdk depends on mcp, so the table cannot live in sdk); CLI `errors.ts` and MCP `server.ts` read it; tests `packages/runtime-contracts/test/error-hints.test.ts`, `apps/cli/test/errors.test.ts`. Kept by reason: CLI overrides that need its manifest or command table (unknown operation, boundary input, undecodable answer), MCP overrides that need the client (elicitation, deferred schemas), the web's page remedies (page actions, not commands) |
| D4    | ✓ built (this revision): `captureProcess` in `packages/kernel/src/bounded-output.ts` (bounded tails, `timedOut` keeps what was printed, one `process run` span), `packages/kernel/test/capture.test.ts`; the 9 runners in F6 call it and keep only a thin adapter to their owner's error type. Not migrated (⚠ follow-up): the `collect` copies in `external-hooks`, `fork-sync`, `backlog` github, `watchtower` git, `pr-steward`, `fleet` host-reading, `ai-accounts` provision-mint, `toolchain` installer |
| D5    | blocked on ownership-round-2 C1/T2 (not started)                                                                                                                                                                                              |
| D6    | ✓ built (this revision): `installationHomeOf` and `readFileSettings` (`cli` + `tui.mouse`) in `packages/runtime-contracts/src/cli-settings.ts`, `packages/runtime-contracts/test/cli-settings.test.ts`; the shared-server mode, default interface, query route, daemon settings, thin and full TUI mouse, aliases and first-frame cache read through them; `apps/tui/src/mouse-setting.ts` and `sharedServerSlots.homeOf` deleted. F8's `exposed/plugin-state.ts` and `exposed/manifest.ts` read plugin layers and stamps, not settings: no change. ⚠ `served.ts` and `commands/logs.ts` keep their own `NOTRECODE_HOME` reads (they fail or answer differently when none is set) |
| D7    | ✓ built (this revision, with `44274122`, `b44e065e`): goals and task-collab TUI screens draw their state through `presentation.statusGlyph` (same glyphs as `RunStateIcons`); the local width pads in inbox, activity, ai-accounts provision, budgets and the usage report use the existing `padToWidth` (`packages/cli-plugin/src/cell-width.ts`), no new helper. Kept: `padEnd` over ASCII words (command names, phases), plugin-manager's plugin and onboarding marks (their own states, no run role fits). ⚠ new finding: `cli-plugin` holds two `cellWidth` implementations (`presentation.ts:102`, `cell-width.ts:68`) |
| D8    | not started (after PP3, partial)                                                                                                                                                                                                              |
| D9    | ✓ built (this revision): `BootFlags` in `apps/web/src/web/url-state.ts` declares `replay`, `gallery`, `relay`, `setup`; the entry, the replay page and the connection choice read them through it; `apps/web/test/boot-flags.test.ts`. Kept by reason: `web-plugin/src/params.ts` (`PluginUrl`) stays in `@notrecode/web-plugin`, which `apps/web` depends on, so it cannot read the shell's parser; it already parses only its own `p.<plugin>.*` names |
| D10   | ✓ T8 done in four revisions: every CLI test that keeps its script in the scratch project writes it through `withScript` (13 files, `attach` and `repl-exit-pty` among the system tests). Kept by reason: the tests that keep the script in the scratch root or a home they build themselves (outside the project the agent reads: `remote-chat`, `remote-b2`, `serve-approve`, `remote-generated`, `side-chat`, and 11 system tests), `cli.test` (a missing file on purpose), `scripted.test` (tests the loader). T3 ✓ already on main under another name: `apps/web/test/served-app.ts` (`a03e6d24`, one `notre serve` bundle per system run) is imported by 26 served-UI tests and no test boots its own `notre serve` |

Resume here: D5 waits on ownership-round-2 C1/T2 and D8 on web-polish-phase PP3; D2's 24 leftover inline plurals (several print the count apart from the word, some in packages without the text kit) are optional.
