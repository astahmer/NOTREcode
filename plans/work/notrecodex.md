---
work: plan
id: nxcdxpk7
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
conflicts. NOTREclaude and NOTREt3 build on these bookmarks. Voice (`keep/notrecodex-voice`) tops the stack. After the alias dedup (^nxcdal2s), tip checks 2026-12-31: `lint:changed` 0 findings over 107 files, regen current, whole typecheck exit 0, no conflicts. The preset picker is `/approvals` (Codex's former name); `/permissions` is NOTREclaude's read-only view of the mode and deny policies. On voice since then: copy/clean (`keep/notrecodex-copy-clean`: TUI-local `/copy` over OSC 52, `/clean` runs `shell.endThreadJobs`), then the look (`keep/notrecodex-look`, a merge with NOTREt3's `keep/notret3-keymaps` and `keep/notret3-themes`: the `notrecodex-themes` plugin with the Codex palette, the pack's dark `codex` theme and its 43-binding `codex` TUI keymap preset). Voice now pins `voice.transcribe` for `@ui` and `voice` in the composition boundary list. Tip checks on the look 2026-12-31: scoped vitest 11 files 90 tests green, regen current; whole typecheck found one error in the `/clean` test, fixed in `keep/notrecodex-clean-typefix` (waits to be squashed into copy/clean). `lint:changed` shows 12 findings, all in NOTREt3's files; they fixed them in `keep/notret3-themes-lint` and `keep/notret3-keymaps-lint` (`loadPaletteThemes` now takes `[id, document]` pairs). Next: when the `/raw` + `/tui` executor reports (`keep/notrecodex-raw-tui`), squash the type fix, rebase the look onto NOTREt3's two lint revisions and adapt `notrecodex-themes`, rerun one whole typecheck, then `/recap` and `/feedback`, then the visual review (^nxcdvr8y).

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
- [x] Phases 2–3: Auto mode with one retry and `approvals.cycleMode`, the status line and terminal title, `/init`, Vim mode, Codex slash names as `cli-repl.aliases` data (18 bindings, ~20 gap names), the three permission presets (`approvals.presets`, `/permissions` screen), the `~/.codex/config.toml` importer on `sessions.settings.preview/apply`; proof: lead reran each revision's tests and `lint:changed` (0 findings) on 2026-12-31, stack tip 4 files 34 tests green, no conflicts; kept on `keep/notrecodex-slash`, `-presets`, `-import` above `-disable` (ask `8sw1xhcj`) ^nxcdpm5r
- [x] Codex keymap preset and palette as data, in PR #209 low on NOTREt3's duplicated themes and keymaps revisions (X13; owner ask `rv59fmh9`): the `notrecodex-themes` plugin with the Codex palette, the pack's `web.theme` `codex` on the system's light or dark (no neutral fallback), its `codex` TUI keymap preset, and `notre tui` now runs the preset's `tui` bindings (`tuiKeymapOf`, `apps/tui/src/setting.ts`; `super+` keys never reach a terminal and stay inert); Shift+Tab is not an approval cycle in Codex 0.180.0 (it cycles Default and Plan, `codex-rs/tui/src/keymap.rs`) and NOTREcode has no plan-mode toggle, so the look binds no key for it; proof 2026-12-31: `keymap-reader` 4/4 with `keys-through-controller`, `tui-mode`, the pack test and the thin bundle budget, 5 files 24/24, `lint:changed` 0 findings (ask `8sw1xhcj`) ^nxcdkm2p
- [x] Voice, first slice: `voice` plugin (off by default, pack turns it on), `voice.transcribe` on every channel with a replaceable OpenAI-compatible backend (`secret:` key), TUI `/voice` dictation into the composer, never sends; proof: lead reran 10 files on the stack tip, 0 lint findings, regen current, whole typecheck exit 0 (2026-12-31); `keep/notrecodex-voice` (ask `8sw1xhcj`) ^nxcdv9ce
- [ ] Voice follow-ups: web composer mic (MediaRecorder → `voice.transcribe`, never sends), a push-to-talk key on NOTREt3's keymaps, Codex's realtime voice conversation; real microphone capture unproven (no recorder or microphone on rls-idriss); waits on the look phase and NOTREt3's TUI keymaps `^n3t3tq9k` (ask `8sw1xhcj`) ^nxcdvf7w
- [x] One `cli-repl.aliases`: NOTREclaude's `keep/notreclaude-slash` and this line's `keep/notrecodex-slash` both built it; proposed 2026-12-31 to keep NOTREclaude's shared table (REPL and TUI), fold in this line's TUI behaviours, and shrink `keep/notrecodex-slash` to pack data; done 2026-12-31: NOTREclaude kept theirs, `keep/notrecodex-slash` is pack data and its test on top, camelCase targets allowed there; proof: 6 files 38 tests, tip typecheck exit 0 ^nxcdal2s
- [x] Phases 4–5: look and the highest-ranked gaps, all in PR #209: the Codex look on `tui.look`, built on NOTREclaude's look fields (`approvalRows`, `modelPicker: inline`, `turnVerbs`, `palette`, `placeholder`, duplicated from their otultxst) with marks, approval lines and answer keys, a `turnLine` template and two footer rows; a look with turn lines draws no first-answer receipt, so no field of our own does that; `/copy`, `/raw`, `/tui`, `/recap`, `/feedback`; `/clean` as in Codex 0.180.0, where it is `/stop`'s alias that ends every background terminal (`codex-rs/tui/src/slash_command.rs`), runs `shell.endThreadJobs` while NOTREcode's `/stop` still interrupts the turn; proof 2026-12-31: look files 104 tests, raw/tui 111, copy 77, recap and feedback with the pack test 3/3, `recap-render` fails before the count fix and passes after; after the merge with NOTREclaude's fields, `tui-look` 14/14 and 18 more files 84/84 (with `slash-aliases` 3/3 rerun alone after a timeout under load) (ask `8sw1xhcj`) ^nxcdkv6w
- [ ] Phase 6: side-by-side visual review with Codex; waits on phases 2–5 (ask `8sw1xhcj`) ^nxcdvr8y
- [x] Strict 1:1 pack: every built-in named, on only with a README row naming the Codex feature and its `codex-rs/` source (openai/codex `cfbdbdc`, read 2026-12-31), 47 on and 110 off (before: 49 on in effect, 2 stale ids; `triggers` on because `goals` and `delegation` need it, caught by installing the pack; `pr-cockpit-github`, new on main, off); a test refuses an enabled plugin with no row and a built-in the pack does not name; proof: `notrecodex-pack.test.ts` 3/3, a mutation dropping the `goals` row turns it red, `notre packs preview` on a scratch home 0 skip (owner, ask `sxmhdz8f`: "anything that doesnt fit shouldnt be there") ^nxcd1t1p
- [x] Re-port the Codex `config.toml` import onto main's sessions settings rework, then voice and `/copy`; done in PR #209 itself, no second pull request (owner, ask `6pe10jmp`); proof 2026-12-31: `settings.test.ts` 33/33, voice files 24/24 (supervisor, 2026-12-31, on ask `8sw1xhcj`) ^nxcdrp2t
- [x] Comparison pictures in every pull request: real Codex (0.180.0 TUI on a scripted Responses server, `--no-daemon`) next to NOTREcodex, same screen at 100x30; done for PR 1 (startup, approval, finished turn, slash list, `/model`, `/statusline`, in `packs/notrecodex/artifacts/`); left: the web shell against the Codex desktop app or its official screenshots, and a fresh set after each rebase; done 2026-12-31: twelve TUI pairs (adds `/copy`, `/recap`, `/feedback`, `/voice`, `/tui`, `/raw`) and the web shell next to the app's official screenshot, all in `packs/notrecodex/artifacts/`; a rebase that changes a screen takes a fresh set (owner via supervisor, ask `njc1gxe6`: "comparison screenshots of our distribution … vs the one we adapted") ^nxcdcmp6
- [x] Codex status line in the TUI: the pack sets Codex's items (`tui.statusLine`), but the folder item printed the absolute path where Codex prints `~/demo`, and the folder and thread name dropped at 100 columns; done with the look's two footer rows: `<model> <effort> · ~/demo · <thread>` over the key hints, as Codex; proof: pair `codex-vs-notrecodex-03-turn-done.png` 2026-12-31 (ask `njc1gxe6`) ^nxcdst4f
- [ ] Slash table debt: `@notrecode/cli-plugin/slash-commands` lists plugin operation ids (`packages-no-plugin-operations` frozen at 29) and the TUI's `commands.ts`/`update.ts` grew plugin literals (frozen 7 and 23); `cli-repl` should contribute the table as data so the package names none; waits on PR 1 review; starts after it lands (ask `8sw1xhcj`) ^nxcdsq9t
- [ ] Codex's approval record row: `✔ You approved codex to run <command> this time` above the turn's rows (pair 03); NOTREcodex already ends the turn with `▸ Worked for 2s • 1:13 PM` (`turnLine`) but draws no row for the answer given; needs an approval record row in the look; also Codex writes a turn under one second as `<1s` and an hour as `1h 0m 5s`, NOTREcode `1s` and `1h 0m` (owner, ask `6pe10jmp`) ^nxcdwf3t
- [ ] Borderless bottom-pane pickers and notes: Codex draws the slash list, `/statusline`, `/tui` and `/copy` as numbered rows under the composer with `enter select · esc back`, and a command's answer as a `■` or `•` line in the transcript; NOTREcodex opens a boxed overlay (slash list with operation ids, `/statusline` checklist, `/recap` and `/feedback` result views) and shows `/voice`'s error above the header (pairs 04–11); needs a look field for overlay placement and transcript notes (owner, ask `6pe10jmp`) ^nxcdbp7r
- [ ] `/feedback` category picker: Codex asks "How was this?" (bug, bad result, good result, safety check, other) before it uploads; NOTREcodex writes a local bundle at once and uploads nothing (pair 09); the picker is one `installation.feedback` input; waits:nxcdbp7r (owner, ask `6pe10jmp`) ^nxcdfb5k
- [ ] `/copy` picker: Codex lists `Copy whole response` and the answer's code blocks; NOTREcodex copies the last answer over OSC 52 with no picker and no visible note (pair 07); waits:nxcdbp7r (owner, ask `6pe10jmp`) ^nxcdcp8m
- [ ] Approval prompt rest: Codex prints the model's `Reason:` line and offers "don't ask again for commands that start with `<prefix>`"; NOTREcode tool calls carry no justification and allow rules have no command prefix (pair 02); needs both in the approvals contract (owner, ask `6pe10jmp`) ^nxcdap2v
- [ ] `/raw` tool rows: Codex prints `$ <command>` and `✓ • 0ms`; NOTREcodex prints the `shell.run` call and its JSON result (pair 12) (owner, ask `6pe10jmp`) ^nxcdrw4s
- [ ] Startup footer: Codex shows the model before the first turn, `← for agents` and a `⚠ 1 warning · f2 to view` item; NOTREcodex knows the model only after the first turn and has no agents key or warnings item (pairs 01, 03) (owner, ask `6pe10jmp`) ^nxcdft9z
- [x] Web shell against the Codex app as pack data (owner, ask `6pe10jmp`; priority change: "rly the web is so much more important than the TUI"): the `codex` theme on the system's light or dark, untinted own messages, a rail of Threads, Plugins, Automations and Skills only (`web.railKinds`, new; `web.panelNames` names `discover` Plugins and `triggers` Automations), no usage meter, context ring, context column or status row (`web.regions`), no turn summary line or tool time (`agent-loop.turnSummary`), no tabs, view header, row marks, model chip, share button, turn rail, date dividers, answer receipts, composer extras or status bar (`web.hiddenParts`, NOTREclaude's seam duplicated into this stack) and the context column folded to its toggle (`web.contextColumnStartsFolded`), a phone bar of Threads, New, Search, More; an empty context region no longer keeps a 320 px column (threads plugin); eighteen pairs `packs/notrecodex/artifacts/web-codex-vs-notrecodex-<screen>-<desktop|phone>.png` against the app's official screenshots (learn.chatgpt.com/docs/app and /docs/changelog, developers.openai.com/codex/app, cdn.openai.com/devhub/docs/codex-switch-model.png, all read 2026-12-31); the app itself was not run: its Linux build is a preview that needs a ChatGPT sign-in and this host has no display ^nxcdwb6h
- [x] Web difference: Codex has one sidebar of rows (New chat, Search, Plugins, Automations, Pinned, Projects, Chats, Settings); NOTREcodex kept an icon rail beside a threads panel; now `web.railPlace: sidebar` (docklayout, default `column`) draws the rail's kinds as named rows over the open sidebar's thread list with the foot icons under it, and the pack sets it; the phone keeps its bottom bar; proof 2026-12-31: `rail-place.test.ts` with the rail, sidebar-head and pack tests 11/11, pairs `web-codex-vs-notrecodex-sidebar-<desktop|phone>.png` (owner, ask `6pe10jmp`) ^nxwbrq2k
- [x] Web difference: the empty thread showed no centred "What should we build in <project>?" heading and the composer placeholder read "Ask anything  @ mention · / commands" instead of the app's "Ask … anything, @ to use plugins or use files"; now `threads.newPageQuestion` words the new page heading (`{project}` for the name) and `web.composerPlaceholder` words a new thread's empty box, and the pack sets both with `threads.newPageHeading` on; the app's suggestion rows under the box stay out, as they are tasks the app writes for the project and NOTREcode has no source of suggested tasks; proof 2026-12-31: `new-page-question.test.ts` 3/3, `composer.effect.test.ts` (new case), the pack test (owner, ask `6pe10jmp`) ^nxwbtt3m
- [x] Web difference: the app's thread header has Commit, which opens a dialog with the branch, the changes, a message and Commit, Commit and push or Commit and create PR; NOTREcodex had no commit button; now the workspace plugin's Commit chip (`workspace.commit` in `thread.header.actions`, island `@notrecode/workspace/ui/commit-dialog`) draws once a thread's workspace has changes and runs `workspaces.snapshot`, then `vcs.bookmarkSet` and `vcs.push`, then `threads.pullRequestOpen`, refusing a step with the reason (several repositories, no branch, no GitHub remote); it is on for every installation, not only the pack; the Side chat, Changes, Files and VCS launchers stay as the way to the diff and the files the app's header buttons lead to; proof 2026-12-31: `commit-dialog.effect.test.ts` 7/7, pairs `web-codex-vs-notrecodex-commit-<desktop|phone>.png` against the app's dialog (anomalyco/opencode #12348, openai/codex #71645 and #11356) (owner, ask `6pe10jmp`) ^nxwbcp4h
- [ ] Commit dialog look: the app draws it as a centred modal with the commit glyph over a large "Commit your changes" title, a blue switch for Include unstaged and the GitHub mark on Commit and create PR; NOTREcodex opens an anchored popover under the header chip (a bottom sheet on a phone) at the shell's flat scale, a checked box that cannot be turned off (NOTREcode commits the whole working copy) and the branch glyph; a centred modal needs a dialog placement in the kit's Popover, and the type scale and the GitHub mark go against the flat-scale rule and the no-logo rule; pair `web-codex-vs-notrecodex-commit-desktop.png` (owner, ask `6pe10jmp`) ^nxwbcm7d
- [x] Web difference: an approved call kept the "Approved by local" receipt where its buttons were, which the app does not draw; the runs plugin's receipt is now the `approval-receipts` page part (`data-part='approval-receipt'`) and the pack hides it with `web.hiddenParts`; proof 2026-12-31: `hidden-parts` and the pack test (owner, ask `6pe10jmp`) ^nxwbhd5s
- [x] Web difference: on a phone a panel drew its plugin's own title ("Discover", "Triggers") instead of the person's name from `web.panelNames` (Plugins, Automations); docklayout now marks the body of an untitled panel of a renamed kind with `data-wb-kind-name` and draws that name in place of the island's `[data-panel-title]` (group, phone and focus bodies); proof 2026-12-31: `renamed-kind-title.test.ts` fails before, 2/2 after (owner, ask `6pe10jmp`) ^nxwbph6t
- [x] Web difference: `timeline.turn.footer` items came through `slotItems`, which did not apply `web.regions`; the page's slot source now leaves out an item a slot's `web.regions` entry hides and redraws on a change (`SlotRegions`, `apps/web/src/web/shell/page-registry.ts`), so a region setting hides a turn footer item like a status item (the pack keeps `agent-loop.turnSummary.footer`, which also stops the line being written); proof 2026-12-31: `page-registry-titles` 3/3 (owner, ask `6pe10jmp`) ^nxwbsg7v
- [ ] Web difference: no official screenshot shows the app's approval, its Plugins directory at phone size or any phone layout (the app has none), so those pairs set our screen next to a fitted desktop image or a placeholder; recheck when OpenAI publishes one (owner, ask `6pe10jmp`) ^nxwbap8r
- [ ] Finish everything in PR #209, with no later PR: the Codex look (on `tui.look`), every remaining side-by-side difference, the web shell vs the Codex desktop app (^nxcdcmp6), the `config.toml` re-port, voice, `/copy` and `/clean`. Done when every pair is near-indistinguishable from Codex 0.180.0. The work is with one Opus 5.5 subagent (owner, ask `6pe10jmp`: "each PRs should rly be 1:1 mirrors of the original distribution; we dont want to do it with later PRs we want it now") ^nxcdfw6p
