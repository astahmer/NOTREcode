---
work: plan
id: nxcdxpk7
workstream: rcjhw814
short: NOTREcodex
audience: internal
---

# NOTREcodex: a NOTREcode distribution that works and looks as close as possible to Codex

Owner, 2026-12-30 (ask `8sw1xhcj`): "lets do a NOTREcodex like [NOTREt3] but instead of t3code we would do an equivalent
of Codex https://github.com/openai/codex". The NOTREt3 brief carries over: a pack that is a distribution of NOTREcode,
custom plugins for themes and any missing feature, a plan first, then executors. Sibling plan: NOTREt3 (thread a42399f4).
Status tags as in [plans/README.md](../README.md).

**Resume here** (2026-12-31) — Phase 0 done. This host has no fleet worker and no landing queue, so work
is kept on `keep/notrecodex-*` bookmarks, not pushed, until the owner says how it leaves (supervisor, 2026-12-31).
Built and verified as one linear stack on main `dc00a16a`: status line → Vim → permissions → /init → settings map →
skeleton → disable → NOTREclaude's slash mechanism (`keep/notreclaude-slash`) → slash pack data → presets → import (`keep/notrecodex-statusline`, `-vim-composer`, `-permissions`,
`-init`, `-settings`, `-skeleton`, `-disable`, `-slash`, `-presets`, `-import`; 99 plugins off, boot proved). On the tip: `lint:changed --base qwvlzyxz` 0 findings,
`regen -- --check` current, scoped vitest 10 files 101 tests and 21 files 191 tests green, whole typecheck exit 0, no
conflicts. NOTREclaude and NOTREt3 build on these bookmarks. Voice (`keep/notrecodex-voice`) tops the stack. After the alias dedup (^nxcdav2s), tip checks 2026-12-31: `lint:changed` 0 findings over 107 files, regen current, whole typecheck exit 0, no conflicts. The preset picker is `/approvals` (Codex's former name); `/permissions` is NOTREclaude's read-only view of the mode and deny policies. On voice since then: copy/clean (`keep/notrecodex-copy-clean`: TUI-local `/copy` over OSC 52, `/clean` runs `shell.endThreadJobs`), then the look (`keep/notrecodex-look`, a merge with NOTREt3's `keep/notret3-keymaps` and `keep/notret3-themes`: the `notrecodex-themes` plugin with the Codex palette, the pack's dark `codex` theme and its 43-binding `codex` TUI keymap preset). Voice now pins `voice.transcribe` for `@ui` and `voice` in the composition boundary list. Tip checks on the look 2026-12-31: scoped vitest 11 files 90 tests green, regen current; whole typecheck found one error in the `/clean` test, fixed in `keep/notrecodex-clean-typefix` (waits to be squashed into copy/clean). `lint:changed` shows 12 findings, all in NOTREt3's files; they fixed them in `keep/notret3-themes-lint` and `keep/notret3-keymaps-lint` (`loadPaletteThemes` now takes `[id, document]` pairs). Next: when the `/raw` + `/tui` executor reports (`keep/notrecodex-raw-tui`), squash the type fix, rebase the look onto NOTREt3's two lint revisions and adapt `notrecodex-themes`, rerun one whole typecheck, then `/recap` and `/feedback`, then the visual review (^nxcdvr8y).

Reference: openai/codex `cfbdbdc` (2026-12-28), shallow clone in `.tmp/notrecodex/2026-12-30/codex` (Apache-2.0 with a
`NOTICE`; `~/.references/codex` is absent on this machine). The repository's `docs/*.md` are stubs pointing at
developers.openai.com/codex, so the inventory comes from the source: TUI slash commands
`codex-rs/tui/src/slash_command.rs`, TUI modules `codex-rs/tui/src/`, config schema `codex-rs/config-schema`, exec mode
`codex-rs/exec`, sandbox and approvals `codex-rs/sandboxing`, `codex-rs/execpolicy`, `codex-rs/linux-sandbox`, the
desktop app's protocol `codex-rs/app-server-protocol`.

Codex differs from t3code in one way that shapes the whole plan: it is **terminal-first**. `codex` opens a full-screen
TUI; `codex exec` runs headless; the desktop app (`codex app`) and the IDE extension talk to the same `app-server`.
NOTREcodex therefore leans on NOTREcode's TUI (`apps/tui`, `plugins/tui`, `plugins/cli-chat`, `plugins/cli-headless`)
where NOTREt3 leans on the web shell.

## Decisions

| #   | Topic | Status | Direction |
| --- | ----- | ------ | --------- |
| X1 | Mechanism | `DECIDED` (_lead_, same as NOTREt3 N1) | A schema 2 pack `packs/notrecodex/notrecode.pack.json` (`PackDocument`, `plugins/plugin-manager/src/contracts.ts`): it enables the plugins Codex has an equivalent of, disables the NOTREcode-only extras, and sets their options. A configuration, never a fork; no plugin asks "is this NOTREcodex?". Every difference is a setting with a Schema whose default is today's behaviour. |
| X2 | Name | `DECIDED` (owner) | Shown as **NOTREcodex**; the pack id is `notrecodex` (`PackName` is lowercase). |
| X3 | Branding | `DECIDED` (_lead_) | Apache-2.0 covers Codex's code and grants no trademark rights (§6). The pack copies behaviour, layout, key bindings and colours, never the OpenAI or Codex logos, the CLI splash art, app icons or the product name "Codex" in its own UI. Ported code keeps the Apache licence text and the `NOTICE` lines next to it. The pack README says it is unofficial and not affiliated with OpenAI. The pack's own name contains "codex": publishing it outside this repository is an owner call. |
| X4 | Missing features | `DECIDED` (owner, from the NOTREt3 brief) | Each gap gets a plugin `plugins/notrecodex-<topic>` (built-in, public API, off unless the pack turns it on), or a setting on the plugin that already owns the concept (golden rule 15). A gap NOTREt3 also has (a layout option, a theme mechanism) gets one shared plugin or setting, never one per pack. |
| X13 | Who builds the shared features | `DECIDED` (supervisor, 2026-12-30) | NOTREt3 (thread a42399f4) owns the keybinding settings and remap plugin and the theme infrastructure; NOTREcodex adds only Codex's default keymap and terminal themes as data on top. NOTREcodex owns the Auto permission mode with one retry, voice, Vim mode in the composer, `/init` and the status line and terminal title items; NOTREclaude (thread 62254fa4) uses the permission work for its Shift+Tab mode switch. Mail the other lead before starting one of these; never build a second one. |
| X5 | Primary surface | `DECIDED` (supervisor, 2026-12-30) | The pack sets the existing `cli.defaultInterface: tui`, so bare `notre` opens the terminal chat on the current folder like `codex`; `notre exec` is the headless run. Inside the pack this is what the owner's ask means and changes nothing outside it, so no `megacook`; changing the global default would still need one. The web shell stays and is set to read like the Codex desktop app. |
| X6 | Slash commands | `CANDIDATE` | Codex's TUI command set (`/model`, `/permissions`, `/review`, `/diff`, `/compact`, `/resume`, `/fork`, `/new`, `/init`, `/status`, `/mention`, `/skills`, `/hooks`, `/goal`, `/plan`, `/agents`, `/side`, `/worktree`, `/export`, `/copy`, `/theme`, `/statusline`, `/keymap`, `/vim`, `/ps`, `/stop`, `/mcp`, `/plugins`, `/usage`, `/logout`, …) as bindings onto existing operations through the TUI's command table, declared as data (golden rule 16). Each name that has no operation becomes a gap row. Internal or unreleased ones (`/daybreak`, `/dot`, `/pets`, `/memory-*`, `/test-approval`) are out of scope. |
| X7 | Permissions | `CANDIDATE` | Codex's three presets (Read Only, Auto / workspace-write with on-request approval, Full Access) and its two axes (`sandbox_mode`: read-only, workspace-write, danger-full-access; `approval_policy`: untrusted, on-request, never) as presets on `policies`/`guards`/`approved-command`, chosen with `/permissions`. Codex's OS sandbox (Seatbelt, Landlock/bwrap, Windows) maps to the `compute-local`/`compute-microvm` isolation NOTREcode has, or is a gap the audit measures. `execpolicy` rules (`.rules` files) are checked against `approved-command`. |
| X8 | Codex configuration | `CANDIDATE` | NOTREcode keeps one configuration system (golden rule 15): no second `config.toml` reader at run time. A one-shot importer reads `~/.codex/config.toml` (model, profiles, MCP servers, approval and sandbox, `AGENTS.md` paths) and writes NOTREcode settings, with a preview, like Codex's own `/import` from Claude Code. Whether it is a NOTREcodex plugin or part of `config` is decided with the audit. |
| X9 | Provider | `DECIDED` (_lead_, from golden rule 7) | The pack's default runtime is the Codex CLI itself through `agent-runtimes`, signed in with the user's ChatGPT plan by that CLI, one profile per account (`ai-accounts`, `codex-resets`). No token taken from the Codex CLI, no Codex client identity. Other runtimes stay available. |
| X10 | Look | `CANDIDATE` | The TUI keeps Codex's layout (history cells, bottom pane composer, footer hints, status line, diff rendering) through `tui` options; the syntax themes `/theme` offers come from the same theme source as the web (`themes`, themes-v2) rather than a second registry. The web side follows the Codex desktop app's look as a `plugins/notrecodex-themes` palette. Exact palettes and screens come from Phase 0 screenshots. |
| X11 | `AGENTS.md` and `/init` | `CANDIDATE` | `instructions` already reads `AGENTS.md`; `/init` maps to an operation that writes one for the project, if none exists the audit names the gap. |
| X12 | A slim build | `DEFERRED` | A `packages/runtime/profiles/notrecodex.json` surface that ships only the pack's plugins. After the pack works; recorded in [31](../31-deferred.md). |

## Phase 0 result (2026-12-30)

Audit: `.tmp/notrecodex/2026-12-30/gap-audit.md` in the default checkout (Codex `cfbdbdc` against main `dc00a16`), 204
rows: ✓ 63 · ◐ 106 · ✗ 35. Live Codex captures are `?` (the `codex` CLI is not installed here).

Ranked ✗ gaps (audit §8): 1 `/keymap`, Codex default bindings and a settings page (shared with NOTREt3, L); 2 `/theme`,
one theme source projected to TUI syntax themes (shared, M); 3 `/voice` (shared, L); 4 an Auto permission mode with
auto-review of denials and one retry over `decide.ask` (shared, M); 5 OS sandbox parity: permission profiles, network
policy (X7, L); 6 `/statusline`, `/title`, `/raw`, `/tui` (S/M); 7 `/vim` composer mode (M); 8 `/init` writing
`AGENTS.md` (S); then `/recap` (S), thread sections (M), `/apps` (L), `/feedback` bundle (S).

Shared with NOTREt3 (X4, audit §2): keybindings, themes and theme editor, thread groups, managed policy, the auto
permission mode, voice, diff and review parity, cross-harness import and a project config file, project actions, per
project MCP and skills overrides. Each is built once for both packs.

Disable list: 94 candidates (audit §3). Keep for boot and the TUI: `cli-repl`, `participants` and the core and surface
plugins the audit lists. The audit corrects this plan's first guesses: `approved-command` (a remote service restart),
`guards` ("done when" checks) and `codex-resets` (a third-party tracker) are not Codex features and go off; `terminal`
is the web panel, Codex's background terminals are `processes`.

## Initial gap map (superseded by the Phase 0 audit; kept for its owner column)

`?` = nobody checked yet (golden rule 19).

| Codex area (source) | NOTREcode owner | State |
| --- | --- | --- |
| Full-screen TUI chat, history cells, composer, footer (`tui/src/chatwidget`, `bottom_pane`) | `tui`, `cli-chat`, `apps/tui` | ◐ ? |
| Slash commands (`tui/src/slash_command.rs`) | `tui`, `cli-repl` | ◐ ? (X6) |
| Headless `codex exec`, JSON events, last message to a file (`exec`) | `cli-headless` | ◐ ? |
| Resume, fork, archive, rename, export a session (`/resume`, `/fork`, `/export`) | `threads`, `sessions`, `replay` | ◐ ? |
| Model and reasoning effort picker (`/model`) | `models`, `agent-runtimes` | ◐ ? |
| Permissions presets, sandbox, approvals (`sandboxing`, `execpolicy`, `/permissions`) | `policies`, `guards`, `approved-command`, `compute-*` | ◐ ? (X7) |
| Auto-review of denied commands (`/auto-review`, `guardian-context`) | `advisor`, `guards` | ? |
| `/review` of current changes | `reviews` | ◐ ? |
| `/diff` with untracked files (`get_git_diff.rs`, `diff_render.rs`) | `code-viewer`, `workspace` | ◐ ? |
| Worktree per conversation (`/worktree`, `worktree`) | `workspace`, `workspace-jj` | ◐ ? |
| Plan mode, goals (`/plan`, `/goal`, `collaboration-mode-templates`) | `agent-plan`, `goals` | ◐ ? |
| Subagents and side conversations (`/agents`, `/multi-agents`, `/side`) | `delegation`, `side-chat`, `agents` | ◐ ? |
| Compaction and recap (`/compact`, `/recap`) | `agent-loop`, `catch-up` | ? |
| `AGENTS.md`, `/init` | `instructions` | ◐ ? (X11) |
| Skills, plugins, apps, hooks (`skills`, `plugin`, `hooks`, `/apps`) | `skills`, `plugin-manager`, `external-hooks` | ◐ ? |
| MCP client and Codex as an MCP server (`codex-mcp`, `rmcp-client`) | `mcp` | ✓ ? |
| Background terminals (`/ps`, `/stop`) | `processes`, `terminal` | ◐ ? |
| Memories (`memories`, `/memories`) | `memory` | ◐ ? |
| Voice (`voice-host`, `realtime-webrtc`, `/voice`) | `device-cockpit` | ? |
| Status line and terminal title items (`/statusline`, `/title`) | `tui` | ? |
| Key remapping, Vim mode in the composer (`/keymap`, `/vim`) | `tui` | ? |
| Syntax themes (`/theme`) | `themes` | ? (X10) |
| Usage and quotas (`/usage`, `/status`) | `usage`, `codex-resets`, `budgets` | ✓ ? |
| Config layers, profiles, `/debug-config` (`config`, `config-schema`) | `config` | ◐ ? (X8) |
| Import from Claude Code (`/import`, `external-agent-migration`) | none | ✗ ? |
| Local background server and remote control (`/daemon`, `/rc`, `app-server-daemon`) | `server`, `paired-servers`, `relay` | ◐ ? |
| Desktop app and IDE extension over `app-server` | `web-app`, `acp` | ◐ ? |
| Cloud tasks (`cloud-client`, `cloud-config`) | `cloud-sessions`, `compute-*` | ? |
| Web search, images, attachments | `web-tools`, `agent-loop` | ◐ ? |
| Feedback bundle (`/feedback`) | `doctor` | ? |

## Phases

| # | Work | Who | State |
| - | ---- | --- | ----- |
| 0 | Gap audit: every slash command in `slash_command.rs`, every `codex exec` flag, the config schema's top-level keys and the permission presets against NOTREcode on main, one row per user-visible feature with the owning plugin or operation, ✓/◐/✗/? and a file:line or command as evidence; the NOTREcode plugins Codex has no equivalent of (the pack disables them); the gaps NOTREt3's audit also found (shared, X4); reference TUI captures from a real `codex` run on a scratch home if the CLI is installed, otherwise marked `?`. Output: `.tmp/notrecodex/2026-12-30/gap-audit.md`, then folded into this plan. | executor | done |
| 1 | Pack skeleton: `packs/notrecodex/notrecode.pack.json` + README (unofficial notice, Apache `NOTICE` for any port, what it changes, how to leave it), a test that the pack decodes and plans on a scratch home (`packs.plan`), and that installing then removing it puts settings back. Reuses whatever NOTREt3's Phase 1 test helper is. | executor | built, kept on bookmarks |
| 2 | Primary surface (X5, after `megacook`) and slash commands (X6): the TUI command table entries, recorded CLI output as proof. | executors | waits on 0 |
| 3 | Permissions presets (X7) and the config importer (X8). | executors | waits on 0 |
| 4 | Look (X10): TUI layout options, `plugins/notrecodex-themes` for the web, screenshots desktop and phone. | executor | waits on 0 |
| 5 | The ✗ rows the audit ranks highest, one plugin or setting each. | executors | waits on 0 |
| 6 | Visual review: the same screens in NOTREcodex and Codex side by side (TUI captures, web desktop and phone) through `questions.ask` `review` (AGENTS baseline 16) and the `replicate-best` visual council. | lead | waits on 2–5 |

## Open work

- [ ] Phase 1 pack skeleton: built with the settings map and the disable list (`keep/notrecodex-settings`, `-skeleton`, `-disable`), lead reran the pack tests 4/4 green 2026-12-31; waits on the stack rebase and on how work leaves this host (ask `8sw1xhcj`) ^nxcdph3t
- [x] Phases 2–3: auto-review mode with one retry and `approvals.cycleMode`, status line and terminal title, `/init`, Vim mode, Codex slash names as `cli-repl.aliases` data (18 bindings), three permission presets (`approvals.presets`), the `config.toml` importer on `sessions.settings.preview/apply`; proof 2026-12-31: each revision's tests and `lint:changed` 0 findings, stack tip 4 files 34 tests, no conflicts (ask `8sw1xhcj`) ^nxcdpm5r
- [x] Codex keymap preset and palette as data in PR #209 (X13; ask `rv59fmh9`): `notrecodex-themes` with the Codex palette, pack `web.theme` `codex`, its `codex` TUI keymap preset, and `notre tui` runs its `tui` bindings (`tuiKeymapOf`, `apps/tui/src/setting.ts`); Shift+Tab is not an approval cycle in Codex 0.180.0 (`codex-rs/tui/src/keymap.rs`), so no key is bound; proof: `keymap-reader` 4/4 with `keys-through-controller`, `tui-mode`, pack test, thin bundle, `lint:changed` 0 ^nxcdkm2p
- [x] Voice, first slice: `voice` plugin (off by default, pack turns it on), `voice.transcribe` on every channel with a replaceable OpenAI-compatible backend (`secret:` key), TUI `/voice` dictation into the composer, never sends; proof: lead reran 10 files on the stack tip, 0 lint findings, regen current, whole typecheck exit 0 (2026-12-31); `keep/notrecodex-voice` (ask `8sw1xhcj`) ^nxcdv9ce
- [ ] Voice follow-ups: web composer mic (MediaRecorder → `voice.transcribe`, never sends), a push-to-talk key on NOTREt3's keymaps, Codex's realtime voice conversation; real microphone capture unproven (no recorder or microphone on rls-idriss); waits on the look phase and NOTREt3's TUI keymaps `^n3t3tq9k` (ask `8sw1xhcj`) ^nxcdvf7w
- [x] One `cli-repl.aliases`: NOTREclaude's `keep/notreclaude-slash` and this line's `keep/notrecodex-slash` both built it; done 2026-12-31: the shared table (REPL and TUI) stays, `keep/notrecodex-slash` is pack data and its test on top, camelCase targets allowed there; proof: 6 files 38 tests, tip typecheck exit 0 ^nxcdav2s
- [x] Phases 4–5: look and highest-ranked gaps in PR #209: `tui.look` on NOTREclaude's fields (marks, approval lines, answer keys, `turnLine`, two footer rows, no first-answer receipt with turn lines); `/copy`, `/raw`, `/tui`, `/recap`, `/feedback`; `/clean` as Codex's `/stop` alias ending background terminals (`shell.endThreadJobs`); proof: look 104 tests, raw/tui 111, copy 77, recap/feedback and pack 3/3, `tui-look` 14/14 and 18 more files 84/84, `slash-aliases` 3/3 (ask `8sw1xhcj`) ^nxcdkv6w
- [ ] Phase 6: side-by-side visual review with Codex; waits on phases 2–5 (ask `8sw1xhcj`) ^nxcdvr8y
- [x] Strict 1:1 pack: every built-in named, on only with a README row naming the Codex feature and its `codex-rs/` source (openai/codex `cfbdbdc`, read 2026-12-31); 50 on, 111 off; a test refuses an enabled plugin with no row and a built-in the pack does not name; proof: `notrecodex-pack.test.ts` 3/3, mutation test, `notre packs preview` 0 skip (owner, ask `sxmhdz8f`) ^nxcd1t1p
- [x] Re-port the Codex `config.toml` import onto main's sessions settings rework, then voice and `/copy`; done in PR #209 itself, no second pull request (owner, ask `6pe10jmp`); proof 2026-12-31: `settings.test.ts` 33/33, voice files 24/24 (supervisor, 2026-12-31, on ask `8sw1xhcj`) ^nxcdrp2t
- [x] Comparison pictures in every pull request: real Codex 0.180.0 TUI (scripted Responses server, `--no-daemon`) next to NOTREcodex at 100x30; twelve TUI pairs in `packs/notrecodex/artifacts/` (startup, approval, turn, slash list, `/model`, `/statusline`, `/copy`, `/recap`, `/feedback`, `/voice`, `/tui`, `/raw`) and the web shell against official screenshots; rebases that change a screen take a fresh set (ask `njc1gxe6`) ^nxcdcmp6
- [x] Codex status line in the TUI: the pack sets Codex's items (`tui.statusLine`), but the folder item printed the absolute path where Codex prints `~/demo`, and the folder and thread name dropped at 100 columns; done with the look's two footer rows: `<model> <effort> · ~/demo · <thread>` over the key hints, as Codex; proof: pair `codex-vs-notrecodex-03-turn-done.png` 2026-12-31 (ask `njc1gxe6`) ^nxcdst4f
- [ ] Slash table debt: `@notrecode/cli-plugin/slash-commands` lists plugin operation ids (`packages-no-plugin-operations` frozen at 29) and the TUI's `commands.ts`/`update.ts` grew plugin literals (frozen 7 and 23); `cli-repl` should contribute the table as data so the package names none; waits on PR 1 review; starts after it lands (ask `8sw1xhcj`) ^nxcdsq9t
- [x] Codex's approval record row: `tui.look.approvalRecord` draws `✔ You **approved** NOTREcodex to run <command> **this time**` (and the thread and rejected answers) above the call it answered, and `tui.look.durations: exact` writes `<1s` and `1h 0m 5s`; pair 03 recaptured, `tui-look.test.ts` (owner, ask `6pe10jmp`) ^nxcdwf3t
- [x] Borderless bottom-pane pickers and notes: `tui.look.overlay: bottom` draws the slash list, `/statusline`, `/title`, `/tui`, `/copy` and `/feedback` as borderless rows (`pickerHint`, `copyHint`, `modeNote`), and `tui.look.notes` writes command answers and failures as `• `/`■ ` transcript notes; proof: `tui-look.test.ts` 23/23, pairs 04 and 06–12 recaptured (owner, ask `6pe10jmp`) ^nxcdbp7r
- [x] `/feedback` category picker: with `tui.look.overlay: bottom`, `/feedback` asks "How was this?" (bug, bad result, good result, safety check, other) and passes the category in `installation.feedback`'s new input, kept in the local bundle; it still uploads nothing; proof: `plugins/doctor/test/feedback.test.ts`, `tui-look.test.ts`, pair 09 recaptured (owner, ask `6pe10jmp`) ^nxcdfb5k
- [x] `/copy` picker: with `tui.look.overlay: bottom`, `/copy` opens Codex's borderless list (`Copy whole response` plus each fenced code block of the last answer) with its hint and copies the marked row; proof: `tui-look.test.ts`, `copy.test.ts`, pair 07 recaptured (owner, ask `6pe10jmp`) ^nxcdcp8m
- [x] Approval prompt rest: shell calls carry a `description` reason; the approval rows fill `{prefix}` (dropped for a multi-line or missing command) and `runs.approve` takes `remember: prefix`, which `agent-loop` keeps and matches by starting words; proof: `tui-look.test.ts`, `remember-approval.test.ts`, pair 02 recaptured (owner, ask `6pe10jmp`) ^nxcdap2v
- [x] `/raw` tool rows: Codex prints `$ <command>` and `✓ • 0ms`; NOTREcodex printed the `shell.run` call and its JSON result (pair 12). Done: `tui.look.rawCommands` draws `$ <command>`, the output and `✓`/`✗ (<code>)` with ` • <duration>` from the shell result's new `durationMs`, and keeps the approval record and the turn line in `/raw`; `apps/tui/test/raw.test.ts` proves it, pair 12 recaptured (owner, ask `6pe10jmp`) ^nxcdrw4s
- [x] Startup footer: the footer reads the start model until a message or a pick names one; `tui.look.agentsHint` draws `← for agents` while the composer is empty and left opens the agent picker; `tui.look.warningsHint` draws the open `health.list` count and `f2` opens health; proof: `statusline.test.ts`, `tui-look.test.ts`, pairs 01 and 03 recaptured (scratch home has no open health entry; the test covers counts 1 and 2) (owner, ask `6pe10jmp`) ^nxcdft9z
- [x] Web shell as pack data (owner, ask `6pe10jmp`): `codex` theme, rail of Threads/Plugins/Automations/Skills (`web.railKinds`, `web.panelNames`), no meter/context/status (`web.regions`), hidden summary, tabs, header, marks, model chip, share, rail, dividers, receipts, extras, status bar, phone bar; eighteen `web-codex-vs-notrecodex-*` pairs against official screenshots (learn.chatgpt.com/docs/app, developers.openai.com/codex/app, 2026-12-31); app not run (no display, sign-in) ^nxcdwb6h
- [x] Web difference: Codex has one sidebar of rows; `web.railPlace: sidebar` (docklayout, default `column`) draws the rail's kinds as named rows over the open sidebar's thread list with the foot icons under it, and the pack sets it; the phone keeps its bottom bar; proof: `rail-place.test.ts` with rail, sidebar-head and pack tests 11/11, pairs `web-codex-vs-notrecodex-sidebar-<desktop|phone>.png` (owner, ask `6pe10jmp`) ^nxwbrq2k
- [x] Web difference: the empty thread asks "What should we build in <project>?" (`threads.newPageQuestion`, `{project}`) and `web.composerPlaceholder` words the empty box "Ask … anything, @ to use plugins or use files", with `threads.newPageHeading` on; the app's suggestion rows stay out (no source); proof: `new-page-question.test.ts` 3/3, `composer.effect.test.ts`, the pack test (owner, ask `6pe10jmp`) ^nxwbtt3m
- [x] Web difference: the thread header has Commit; the workspace plugin's Commit chip (`workspace.commit`, island `@notrecode/workspace/ui/commit-dialog`) draws when the workspace has changes and runs `workspaces.snapshot`, `vcs.bookmarkSet`, `vcs.push`, `threads.pullRequestOpen`, refusing a step with its reason; on for every installation; proof: `commit-dialog.effect.test.ts` 7/7, pairs `web-codex-vs-notrecodex-commit-<desktop|phone>.png` (owner, ask `6pe10jmp`) ^nxwbcp4h
- [x] Commit dialog look: a centred card through the kit Popover's `centredPanel`, the commit glyph in its square, the large title, body-size rows, a switch for Include unstaged, grouped next steps and a full-width Continue (pair `web-codex-vs-notrecodex-commit-desktop.png`, `commit-dialog.effect.test.ts`); the switch is on and disabled (NOTREcode commits the whole working copy) and Commit and create PR keeps the branch glyph, no third-party logo (owner, ask `6pe10jmp`) ^nxwbcm7d
- [x] Web difference: an approved call kept the "Approved by local" receipt where its buttons were, which the app does not draw; the runs plugin's receipt is now the `approval-receipts` page part (`data-part='approval-receipt'`) and the pack hides it with `web.hiddenParts`; proof 2026-12-31: `hidden-parts` and the pack test (owner, ask `6pe10jmp`) ^nxwbhd5s
- [x] Web difference: on a phone a panel drew its plugin's own title ("Discover", "Triggers") instead of the person's name from `web.panelNames` (Plugins, Automations); docklayout now marks the body of an untitled panel of a renamed kind with `data-wb-kind-name` and draws that name in place of the island's `[data-panel-title]` (group, phone and focus bodies); proof 2026-12-31: `renamed-kind-title.test.ts` fails before, 2/2 after (owner, ask `6pe10jmp`) ^nxwbph6t
- [x] Web difference: `timeline.turn.footer` items came through `slotItems`, ignoring `web.regions`; the page's slot source now hides a hidden item and redraws on change (`SlotRegions`, `page-registry.ts`), so a region hides a turn footer item (the pack keeps `agent-loop.turnSummary.footer`); proof: `page-registry-titles` 3/3 (owner, ask `6pe10jmp`) ^nxwbsg7v
- [ ] Web difference: no official screenshot shows the app's approval, its Plugins directory at phone size or any phone layout (the app has none), so those pairs set our screen next to a fitted desktop image or a placeholder; recheck when OpenAI publishes one (owner, ask `6pe10jmp`) ^nxwbap8r
- [ ] Finish everything in PR #209, with no later PR: the Codex look (on `tui.look`), every remaining side-by-side difference, the web shell vs the Codex desktop app (^nxcdcmp6), the `config.toml` re-port, voice, `/copy` and `/clean`. Done when every pair is near-indistinguishable from Codex 0.180.0. The work is with one Opus 5.5 subagent (owner, ask `6pe10jmp`: "each PRs should rly be 1:1 mirrors of the original distribution; we dont want to do it with later PRs we want it now") ^nxcdfw6p
