---
work: plan
id: n3t3pkbz
short: NOTREt3
audience: internal
---

# NOTREt3: a NOTREcode distribution that works and looks as close as possible to t3code

Owner, 2026-12-30 (asks `aa4fegxm`, `tbmgrwn7`, `vjw1vjn4`): "make a pack that is basically a distribution of NOTREcode as
close as possible to t3code; ofc we might not have everything done right now for that so its fine to make custom plugins
for the themes & any other missing feature. the pack will be called NOTREt3. lets start with a plan and then delegate to
executors." Status tags as in [plans/README.md](../README.md).

**Resume here** — Phases 0–4 built (2026-12-31) and joined on bookmark `keep/notret3-integration`; no push until the
owner answers question fafcfa44. Next: phase 5 (visual review and council), then the remaining ✗ rows (^n3t3rx6v).

Reference: t3code `4ecc20bc` (2026-12-30), shallow clone in `.tmp/notret3/2026-12-30/t3code` (MIT; `~/.references/t3code`
is absent on this machine). User docs: `docs/user/*.md`; themes: `packages/shared/src/themePalettes.ts`.

## Decisions

| #   | Topic | Status | Direction |
| --- | ----- | ------ | --------- |
| N1 | Mechanism | `DECIDED` (_lead_) | A schema 2 pack `packs/notret3/notrecode.pack.json` (`PackDocument`, `plugins/plugin-manager/src/contracts.ts`): it enables the plugins t3code has an equivalent of, disables the NOTREcode-only extras, and sets their options. Same rule as zen (ZM6): a configuration, never a fork; no plugin asks "is this NOTREt3?". Every difference is a setting with a Schema whose default is today's behaviour. |
| N2 | Name | `DECIDED` (owner) | Shown as **NOTREt3**; the pack id is `notret3` (`PackName` is lowercase). |
| N3 | Branding | `DECIDED` (_lead_, from t3code `TRADEMARK.md`) | The MIT licence covers t3code's code, not its marks or trade dress. The pack copies behaviour, layout and palettes, never the T3 wordmark, logos, app icons or the names "T3 Code"/"T3 Chat". Theme ids drop the `t3-` prefix. The pack README says it is unofficial and not affiliated with T3 Tools Inc. Publishing it outside this repository is an owner call. |
| N4 | Missing features | `DECIDED` (owner) | Each gap gets a plugin `plugins/notret3-<topic>` (built-in, on the public API, off unless the pack turns it on), or a setting on the plugin that already owns the concept when one exists (AGENTS golden rule 15: one concern, one system). |
| N5 | Themes | `DECIDED` (_lead_) | `plugins/notret3-themes`: t3code's five built-in palettes (`t3-chat`, `grove`, `ocean`, `ember`, `iris`, light and dark) as `Theme` contributions like `plugins/themes`, ids `notret3-chat`, `notret3-grove`, `notret3-ocean`, `notret3-ember`, `notret3-iris` (plain `ember` is taken by `plugins/themes`). Provenance and MIT notice kept next to the port. The pack picks `notret3-chat`. |
| N6 | Custom theme editor, VS Code theme import, custom CSS | `OPEN` | Overlaps [themes-v2](themes-v2.md). Decide after Phase 0 whether it is a themes-v2 slice or a NOTREt3 plugin. |
| N7 | `t3.json` project actions | `CANDIDATE` | `plugins/project-scripts` reads a project's `t3.json` actions as a second source, behind a setting the pack turns on. Confirm against `docs/user/t3-json.md` in Phase 0. |
| N8 | Layout and shortcuts | `CANDIDATE` | t3code's shell (project/thread sidebar, chat, diff panel, terminal drawer) and its default keybindings (`docs/user/keybindings.md`) as `web`/`threads`/`docklayout` options the pack sets; a missing seam becomes an option, not a NOTREt3 special case. |
| N9 | A slim build | `DEFERRED` | A `packages/runtime/profiles/notret3.json` surface that ships only the pack's plugins. After the pack works; recorded in [31](../31-deferred.md). |

## Gap audit (phase 0, 2026-12-30)

`.tmp/notret3/2026-12-30/gap-audit.md`: 210 rows over the 50 `docs/user` pages, each with its evidence. **✓ 62 · ◐ 88 ·
✗ 55 · ? 5.** Ranked gaps: default shell layout (M), keybindings with t3code defaults and a settings page (L), themes
(N5, M), prompt links (M), `t3.json` (N7, M), theme editor / VS Code import / custom CSS (N6, L), sidebar groups, drag
order, snooze presets (M), managed policy (L), TS workflow scripts (L), draft stash `mod+s` (S), MCP OAuth and
per-project MCP (M), provider adapters: an ACP client, Grok, Kiro, Muse, fx (M each), voice (L).

Corrections the lead made to the audit: `plugins/acp` serves NOTREcode as an ACP agent, the opposite of t3code's ACP
client, so the client is a new adapter; `prompt-stash` is a snippet library, not t3code's draft stash, and the names
must not be mapped onto each other. The pack disables about 70 NOTREcode-only plugins (audit §3). None stops boot:
`packages/runtime/src/builtins.ts` drops dependents of a disabled built-in.

## Phases

| # | Work | Who | State |
| - | ---- | --- | ----- |
| 0 | Gap audit: every `docs/user/*.md` page of the reference against NOTREcode on main, one row per user-visible feature with the owning plugin or operation, ✓/◐/✗/? and a file:line or command as evidence; the list of NOTREcode plugins t3code has no equivalent of (the pack disables them); reference screenshots from `docs/user/images`. Output: `.tmp/notret3/2026-12-30/gap-audit.md`, then folded into this plan. | executor | done 2026-12-30 |
| 1 | Pack skeleton: `packs/notret3/notrecode.pack.json` + README (unofficial notice, what it changes, how to leave it), a test that the pack decodes and plans on a scratch home (`packs.plan`), and that installing then removing it puts settings back. | executor | done 2026-12-31 |
| 2 | `plugins/notret3-themes` (N5) with its test, `features.json`, screenshots desktop and phone; the pack enables it and picks `notret3-chat`. | executor | done 2026-12-31 |
| 3 | `t3.json` actions (N7), prompt links, layout and keybindings (N8), from the audit. | executors | done 2026-12-31 (built-in `t3code` layout and keymap presets; TUI side ^n3t3tq9k) |
| 4 | The ✗ rows the audit ranks highest (prompt links, theme editor N6, …), one plugin or setting each. | executors | first slice done 2026-12-31: prompt stash `mod+s` (`plugins/notret3-stash`), snooze presets and project pin/archive (`threads`); rest ^n3t3rx6v |
| 5 | Visual review: the same screens in NOTREt3 and t3code side by side, desktop and phone, through `questions.ask` `review` (AGENTS baseline 16) and the `replicate-best` visual council. | lead | waits on 2–4 |

## Open work

- [x] Phase 3: `t3.json` actions (N7), layout and keybindings (N8); waits on the gap audit; starts when phase 0 reports (ask `aa4fegxm`); built on `keep/notret3-integration`, scoped tests and whole typecheck green 2026-12-31 ^n3t3jx7k
- [x] Phase 4: the highest-ranked ✗ rows, one plugin or setting each; waits on the gap audit (ask `aa4fegxm`); first slice (prompt stash, snooze presets, project pin/archive) on `keep/notret3-integration` suvtnqoy, 18 scoped test files and whole typecheck green 2026-12-31 ^n3t3gp4q
- [ ] Remaining ✗ rows of the audit: theme editor / VS Code import / custom CSS (N6), sidebar groups and drag order, managed policy, TS workflow scripts, MCP OAuth and per-project MCP, provider adapters (ACP client, Grok, Kiro, Muse, fx); waits on phase 5 and the owner's answer to question fafcfa44 (whether NOTREt3 lands); starts with one executor per row (ask `aa4fegxm`) ^n3t3rx6v
- [ ] Phase 5: side-by-side visual review with t3code, desktop and phone; waits on phases 2–4 (ask `aa4fegxm`) ^n3t3vr5w
- [ ] Land: rebase the NOTREt3 line on main@upstream after the NOTREcodex lead rebases its chain under mosrlplz (pack settings), preflight and scoped tests, push to the rls606 fork, open one PR stacked on theirs that names the visual review (owner answer fafcfa44: "PR per thread from rls606 fork"); starts when the NOTREcodex lead mails the rebased mosrlplz ^n3t3pr8w
- [x] Strict 1:1 pass (owner ask `sxmhdz8f`: "anything that doesnt fit shouldnt be there … 1:1 matching distributions that people can built on top of"): the pack names all 160 built-ins, 55 on with a README row naming the t3code feature and its docs/user page (quoted where the match is not obvious), 105 off (before: 19 on, 65 left at their default). Proof: `pnpm exec vitest run plugins/plugin-manager/test/notret3-pack.test.ts` 2 passed, red when a row is removed; `notre packs preview packs/notret3` on a scratch home in `.tmp/notret3/2026-12-31/packs-preview.txt` ^n3t3st1k
- [ ] Side-by-side pictures for the PR (owner asks `njc1gxe6`, `np5x6c0z`, `yc3zc7ew`: "comparison screenshots of our distribution … vs the one we adapted … showing that it really does match 1:1"): the real t3code (`npx t3@latest` on a scratch home, seeded with its own showcase environment) next to NOTREt3, same screen and size, desktop and phone: new thread, a thread with a reply and a tool call, settings, project sidebar; one line per difference left; then rebase the whole line on main@upstream right before the push (with ^n3t3pr8w); starts now, the push waits:n3t3pr8w ^n3t3cm4p
- [x] Full 1:1 pass in this PR (owner ask `6pe10jmp`: "each PRs should rly be 1:1 mirrors of the original distribution; we dont want to do it with later PRs we want it now"): fix every difference in `.tmp/notret3/2026-12-31/compare/gaps.md` (activity rail, status bar, tab strip, thread toolbar, sidebar rows, floating right card, settings left nav, default palette, composer wording, phone nav) until each pair (desktop 1280×800, phone 390×844: new thread, thread with a tool call, settings, sidebar) reads near-indistinguishable from t3code v0.1.18; done by one Opus 5.5 subagent on the linear line rebased on NOTREcodex 92cdb631 (`.tmp/notret3/2026-12-31/dup-map.txt`); the push waits:n3t3pr8w ^n3t3fw7k; done: the header crumb, three panel toggles, message box hint, rail-less dock foot and regions ship in this line, pairs retaken in `.tmp/notret3/2026-12-31/compare/pairs/` (12 shots, t3code v0.1.18 vs NOTREt3), every remaining difference has a reason in `compare/gaps.md`, the large ones continue in ^n3t3gp5v
- [x] NOTREt3 manual drag order of threads within a project in the notret3 sidebar rows, stored as data (t3code docs/user/thread-sidebar.md), with a test and 44 px phone targets, its own revision (lead, 2026-12-31: "phase 4b … left out t3code's manual drag ordering … add it to the sidebar rows you are reshaping"); starts after the visual pass of ^n3t3gp5v; done: drag, Alt+Arrow and the phone's Arrange (44 px Move buttons) write the reader's `orderAt` mark (`threads.mark`, migration 038), the sidebar is flat like t3code's default so the order is the list's; proof `pnpm exec vitest run plugins/notret3-sidebar plugins/threads/test/thread-facts-batch.test.ts` → 12 passed ^n3t3dr9q
- [x] NOTREt3 t3code key bindings with no typed command yet (composer, terminal and usage-page chords, t3code docs/user/keybindings.md): add the typed commands and bind them in t3codeKeymapPreset, its own revision with tests, web only (lead, 2026-12-31: "phase 3c (wxntlopk) left out two web pieces t3code has"); done: `page.threads.startmenu` (Mod+Shift+H/X/G open the message box start's Runs on, workspace and branch menus), `page.usage.show` (C, T, L and Mod+Shift+1…4 / Mod+Alt+3, 4 on the Usage page, with a 90 d range), `page.tab.step` (terminal tab next/previous), plus Mod+N/D/W in a terminal, Mod+Enter send now, Mod+Shift+Enter send all queued, Mod+Shift+E effort rows, Mod+Shift+A approval mode; the web keymap now reads Enter, a bare letter outside text fields (`!editableFocus`) and the focus at resolve time; the chords with no NOTREcode equivalent are lines in `compare/gaps.md`; proof `pnpm exec vitest run apps/web/test/layout-keymap.effect.test.ts packages/runtime-contracts/test/web-keymap.test.ts plugins/usage/test/ui-usage-keys.effect.test.ts plugins/threads/test/start-bar-menu-command.effect.test.ts` → 18 passed ^n3t3kb4c
- [x] NOTREt3 Keybindings section in Settings to rebind a key, writing web.keymapBindings, listed in the grouped settings nav, its own revision with tests (same lead message); done: Settings › Keybindings (config plugin, under General right after General) lists the active preset's actions by t3code's labels with their keys, Default or Custom, the actions sharing a key, and Record (press the chord, Escape cancels, a refused chord says why), Unassign (an empty key) and Reset to default per row plus Reset all; a person's binding now replaces the preset's bindings of the same command and input; proof `pnpm exec vitest run apps/web/test/settings-nav-order.test.ts plugins/config/test/keybindings-ui.effect.test.ts packages/runtime-contracts/test/web-keymap.test.ts apps/web/test/layout-keymap.effect.test.ts` → 22 passed ^n3t3kr7s
- [x] NOTREt3 large gaps left after the 1:1 pass (owner ask `6pe10jmp`): two-line thread rows with snooze and settle footers, a floating thread-details card instead of the docked context column, t3-style settings sections, a phone header with sidebar toggle and panel toggles instead of the bottom navbar, a phone terminal drawer, a terminal strip-off setting, the fold summary wording and the reply meta lines off; each is a new generic seam the pack then sets; restart from `.tmp/notret3/2026-12-31/compare/gaps.md`; done: generic seams `Dock.header` (docklayout), the `shell.sidebar-top` region (web), `web.contextPlacement: card` with the conversation kept clear of the card, `web.workSummary`, `web.replyMeta`, `web.composerStart`, the settings left nav, drag order (^n3t3dr9q), the keymap commands and Keybindings section; the t3code-only shapes live in `notret3-sidebar` and `notret3-header`; 12 pairs retaken in `.tmp/notret3/2026-12-31/compare/pairs/` and every remaining difference has its reason in `compare/gaps.md`; proof `GOMEMLIMIT=4GiB node --run typecheck` → exit 0 and the scoped vitest runs named in the stack ^n3t3gp5v
- [ ] TUI seams for the shared data: theme palettes' `syntax` colours projected onto the TUI, and `keymaps` presets with `surface: 'tui'` read by the TUI; waits on the web keymap and theme loaders (phases 2, 3c); starts when those land (ask `aa4fegxm`, NOTREcodex lead asked) ^n3t3tq9k
- [x] `node --run check` runs the whole unit project locally when test-select picks a Full run (a new package is enough): tooling/check-changed should send a Full run to `test:remote` when fleet workers are configured; taken by thread 47d1f9fc, which refuses a local Full run when fleet workers exist (supervisor mail fd90eff0) ^n3t3fc2w
