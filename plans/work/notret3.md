---
work: plan
id: n3t3pkbz
workstream: rcjhw814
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
- [x] Strict 1:1 pass: the pack names all 160 built-ins, 55 on with a README row naming the t3code feature and its docs/user page, 105 off; proof `pnpm exec vitest run plugins/plugin-manager/test/notret3-pack.test.ts` 2 passed and the preview capture. ^n3t3st1k
- [ ] Side-by-side pictures for the PR: real t3code v0.1.18 next to NOTREt3 (new thread, thread with tool call, settings, sidebar), desktop 1280×800 and phone 390×844; one line per difference; then rebase on main@upstream before push (waits n3t3pr8w). ^n3t3cm4p
- [x] Full 1:1 pass in this PR: header crumb, three panel toggles, composer hint, rail-less dock foot, regions and page looks; 12 pairs retaken in `.tmp/notret3/2026-12-31/compare/pairs/`, every remaining difference has its reason in `compare/gaps.md`; large gaps continue in n3t3gp5v. ^n3t3fw7k
- [x] NOTREt3 manual drag order of threads in the sidebar rows, stored as data: drag, Alt+Arrow and phone Arrange move buttons write `orderAt` (`threads.mark`, migration 038); proof 12 passed. ^n3t3dr9q
- [x] NOTREt3 t3code key bindings with typed commands (`page.threads.startmenu`, `page.usage.show`, `page.tab.step`, composer/terminal chords) and the web keymap's Enter, bare letter and focus fixes; proof 18 passed. ^n3t3kb4c
- [x] NOTREt3 Keybindings section in Settings: lists the active preset's actions, records/unsets/resets keys, a person's binding replaces the preset's; proof 22 passed. ^n3t3kr7s
- [x] NOTREt3 large gaps after the 1:1 pass: two-line rows with snooze/settle footers, floating details card, t3 settings sections, phone header and terminal drawer, fold wording and reply meta; generic seams in docklayout/web plus notret3-sidebar/header; proof typecheck and scoped tests. ^n3t3gp5v
- [ ] TUI seams for the shared data: theme palettes' `syntax` colours projected onto the TUI, and `keymaps` presets with `surface: 'tui'` read by the TUI; waits on the web keymap and theme loaders (phases 2, 3c); starts when those land (ask `aa4fegxm`, NOTREcodex lead asked) ^n3t3tq9k
- [x] `node --run check` runs the whole unit project locally when test-select picks a Full run (a new package is enough): tooling/check-changed should send a Full run to `test:remote` when fleet workers are configured; taken by thread 47d1f9fc, which refuses a local Full run when fleet workers exist (supervisor mail fd90eff0) ^n3t3fc2w
- [x] Owner ask: anything that does not fit should not be there, a 1:1 matching distribution people can build on top ^sxmhdz8f state:built rev:ec57b60b owner:person
- [x] Owner ask: each PR should be a 1:1 mirror of the original distribution now, not in later PRs ^6pe10jmp state:built rev:9fb956c6,f92dd531 owner:person
- [ ] 1:1 polish round (orchestrator 31c47741): desktop 7 (icons), 8 (Worked for), 9 (header), 11 (tabular digits) by the NOTREt3 worker; answer-row pictures (web.answerActions, rmqmsvzl) and the next picture set; starts again from .tmp/notret3/2027-01-01 with a fresh scratch ^n3t3dk7q
- [ ] Join helper A (thread 88572b88: phone 3, 4, desktop 5, 6, 10) and helper B (thread 3e76d9d2: git button on otkkwmkt/toxuvnpu duplicates) revisions onto notret3/pack, add their pack values, shoot them; waits on their mails (orchestrator e435cc77) ^n3t3jh2v
