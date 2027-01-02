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

## What we learned (for a replicate-harness-distribution skill)

References used: the t3code source checkout (read-only, dated), its `docs/user/*.md` pages, and pictures of the real
v0.1.18 app at 1280×800 and 390×844, shot with the same scripted fixture as ours.

What worked:

- **A pack and pack-only plugins, never a fork.** Every difference is a setting (`web.regions` hidden/order/shown/
  destinations, `web.hiddenParts`, `threads.phoneHeader`, layout and keymap presets) or a `plugins/notret3-*` plugin the
  pack turns on. The default NOTREcode look never moves; a layout attribute the pack's layout alone sets (the stripless
  header) scopes the CSS.
- **Read the reference's source, not its pictures.** Tailwind classes give exact numbers (`gap-3`, `size-8`,
  `data-pressed:bg-input/64`, `tabular-nums`); the pictures only show where to look. Then measure ours with a DOM probe
  (Playwright on the scratch) and compare pixels, not impressions.
- **Pairs at the same size from the same fixture**, retaken after each batch (`shoot.sh` + `pair.mjs`), and one line per
  remaining difference with its reason (fixture, missing feature, another worker's area).
- **Split the surface between workers** (composer and model picker to NOTREcodex, header and sidebar here) so no two
  change the same file; join helpers' work with `jj duplicate`.
- Icons from an open set (Lucide, ISC) that t3code also uses; marks and names stay ours.

What failed, and the check that catches it:

- **Settings that match nothing do nothing, silently.** The rail-foot lists named `plugin:item` where regions match the
  bare item id, and the pictures kept the extra buttons for a day. Probe the DOM after each settings change; a seam
  idea: `web.regions` could report ids no region holds.
- **Selectors keyed on parts the pack's layout never draws** (a `context-column` the floating card does not use), and a
  pressed colour equal to its background. Check each look on the real layout, in dark and light.
- **Same label, other meaning.** t3code's Settle is our mark done; its Done badge does not exist. Map the reference's
  actions by what they do, not by their words.
- **The fixture drifts.** A scratch without `--turns` has no reply; a thread in its own workspace shows `main` where
  t3code shows a feature branch in a local checkout. Name those as fixture differences instead of changing the product.
- Long mail chains between three agents hit the hop limit: report in the thread instead.

Generic seams this work added to NOTREcode (usable by any distribution): `web.regions` order/hidden/shown/destinations per
region, `shell.rail-foot` slot items from plugins, `web.hiddenParts`, the crumb phone header, the ruled Worked-for row,
`web.answerActions`, layout and keymap presets, and settings sections a pack can arrange.

Own view or only a style — the test used for each part:

- **Style** when the reference draws the same elements in the same order and nesting as ours, and only sizes, gaps,
  colours or icons differ: the pack's CSS keyed on `data-part` under the pack's layout attribute (header icons, Worked-for
  row, tabular digits, answer row).
- **Settings first** when the elements exist but sit elsewhere or too many show: `web.regions` (hide, order, move to
  another region), `web.hiddenParts`, a preset. Probe the DOM afterwards: a wrong id matches nothing and says nothing.
- **Own view** (a `plugins/notret3-*` plugin filling a region) when the structure differs: another element count,
  hierarchy or reading order (two-line sidebar rows with snooze/settle footers, the floating details card, the crumb
  header, the t3 settings sections). Restyling a structure that is not the reference's never converges; after two CSS
  passes on one part that still reads different, build the view. The owner allows restyling or remaking any plugin for
  the same feature when that is what matching takes.

How the match was measured: the reference's source for exact numbers (Tailwind classes), then the same scripted fixture
shot on both at 1280×800 and 390×844 (`shoot.sh`), joined side by side (`pair.mjs`), plus a Playwright DOM probe for
sizes, gaps and colours; every remaining difference gets a line and a reason in `gaps.md`, retaken after each batch.

What wasted time:

- **A stale scratch server.** Plugin server code does not hot-reload in a scratch and the web client may already carry the
  new schema, so a fix looks broken ("only Copy", "In the folder"). Rebuild the scratch after any server-side change
  before judging a picture.
- **Scratches dying under a wrapper.** `up` records its nearest caller as owner; run under `timeout` it is stopped when
  `timeout` exits. Start it as a background command of the agent itself.
- **Order of setup.** A pack install replaces each plugin's config unless merged, so seeding before the pack lost the
  project scripts (the Dev row). Install the pack first, then seed.
- **Scripted edits during a rebase.** A helper that applied a diff with string matching baked a diff block into a source
  file; a three-way merge per revision against the pre-rebase commit is slower to write and never wrong.
- **Chasing another stack's red.** Main's #247 red (approvals wrapped when not loaded) looked like ours for an hour. Run
  the red test on main first.

Seams found missing (and added or still open): the start options had no "branch the folder is on" (added `checkout`);
the approvals wrap assumed its operation was loaded (now `whenLoaded`); still open: `web.regions` does not report ids no
region holds, the scratch has no restart that reloads plugin server code, and a pack cannot say "merge" per plugin config.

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
