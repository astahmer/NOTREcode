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

**Resume here** — Phase 0 (audit) and Phase 1 (pack skeleton) delegated 2026-12-30; Phase 2 (themes) runs beside them.
Phases 3+ start from the audit's gap matrix.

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
| 1 | Pack skeleton: `packs/notret3/notrecode.pack.json` + README (unofficial notice, what it changes, how to leave it), a test that the pack decodes and plans on a scratch home (`packs.plan`), and that installing then removing it puts settings back. | executor | delegated |
| 2 | `plugins/notret3-themes` (N5) with its test, `features.json`, screenshots desktop and phone; the pack enables it and picks `notret3-chat`. | executor | delegated |
| 3 | `t3.json` actions (N7), prompt links, layout and keybindings (N8), from the audit. | executors | delegated |
| 4 | The ✗ rows the audit ranks highest (prompt links, theme editor N6, …), one plugin or setting each. | executors | waits on 0 |
| 5 | Visual review: the same screens in NOTREt3 and t3code side by side, desktop and phone, through `questions.ask` `review` (AGENTS baseline 16) and the `replicate-best` visual council. | lead | waits on 2–4 |

## Open work

- [ ] Phase 3: `t3.json` actions (N7), layout and keybindings (N8); waits on the gap audit; starts when phase 0 reports (ask `aa4fegxm`) ^n3t3jx7k
- [ ] Phase 4: the highest-ranked ✗ rows, one plugin or setting each; waits on the gap audit (ask `aa4fegxm`) ^n3t3gp4q
- [ ] Phase 5: side-by-side visual review with t3code, desktop and phone; waits on phases 2–4 (ask `aa4fegxm`) ^n3t3vr5w
