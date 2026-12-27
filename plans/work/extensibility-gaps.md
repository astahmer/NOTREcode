# Extensibility gaps: the last seams between a built-in and a third-party plugin

Owner, 2026-12-06: "does notrecode feel 100% configurable/extensible (operations, contributions, UI slots)?" The blind
three-seat review scored extensibility 7 / 6 / 7: operations with six phases, `explain`, the slot catalog and declared
contributions are strong; what is left is where a third-party plugin still cannot do what a built-in does. No existing plan
covers these together: [plans/31](../31-deferred.md) covers the folded plugin UI rows: the contribution kinds, and
config-defined hooks and UI belong to [config-operations-plan](config-operations-plan.md) and
[config-islands-plan](config-islands-plan.md) (another developer's; not touched here). This plan links them and holds
the rest.

## 1. Review claims, verified (main `vsqqklou`, 2026-12-06)

| # | Claim (seat) | Verdict | Evidence |
| - | ------------ | ------- | -------- |
| 1 | Operations with phases, `explain` and a slot catalog of ~40 named slots plus open families (Opus, Flash) | ✓ | `packages/kernel/src/plan.ts`; `packages/runtime-contracts/src/slot-catalog.ts` (38 named entries; `<area>.<part>`, `timeline.card:<type>`, `markdown.code:<language>` families :13-21) |
| 2 | Web shell regions are not slots; nothing can replace or reorder core regions (Opus) | ✗ for the web | `apps/web/src/web/shell/regions.ts:18-24`: every shell region is a slot whose own content is one core item, so a plugin replaces (`replace`) or reorders (`before`/`after`) it; `shell.*` entries in `slotCatalog` (`ui.ts:38-47`). VISION 1.30 lags the code (edited by this review) |
| 3 | The shell decides where regions render (Sol) | ✓ | region placement is fixed in `apps/web/src/web/shell/shell-view.ts` / `shell-layout.ts`; a plugin fills a region, it cannot add or move one |
| 4 | TUI regions are not slots; pane geometry is hard-coded (all) | ✓ | `apps/tui/src/app/layout.ts:9-16` (`PanePolicy.resolve`, fixed starter and composer rows); screens come from `apps/tui/src/app/screens.gen.ts` |
| 5 | First-party UI uses `Builtin`/`Island` from generated maps; third parties get `Module` or `Frame` only (Opus) | ✓ partly | `ui.ts:121-124`; `Module` does work for panels and slot items (`packages/docklayout/src/ui/sources.ts:543-553`, read through `ui.module` and imported with the shared API), but it is not accepted for theme decorations (`theme-painter.ts:70-75`), TUI screens or CLI command handlers, gets no prefetch or shared chunks, and loads source text per open |
| 6 | Slots are plain strings with no per-slot contract type (Flash) | ✓ partly | `SlotName` is a pattern string (`ui.ts:22`); the catalog declares each slot's `params` names (`ui.ts:26-30`) but not their Schema, nor what events an item may emit |
| 7 | A third-party package must enter the distribution and regen tables (Flash) | ✓ for CLI/TUI/web maps | the five `.gen.ts` maps, generated from the distribution |
| 8 | Settings panels are declarative only, no custom control (Flash) | ✗ | `ui.ts:616-617`: a setting control slot hands a plugin `{ setting, label, value }` and takes `IslandEvents.SettingChanged` |
| 9 | Config-only hooks and UI buttons are missing (Opus) | ✓ | VISION 2.24, 2.25 ○; owned by config-operations-plan and config-islands-plan |
| 10 | Bad slot items are debugged by reading generated tables; ordering diagnostics never shown (Flash; kit plan §1.1.5) | ✓ | `packages/docklayout/src/order.ts:50-51`; kit plan S8 owns `ui.slots` and visible diagnostics |

## 2. Decisions

| #   | Decision | Status |
| --- | -------- | ------ |
| X1  | **Region placement is a slot too.** The shell's frame becomes a small layout declaration (rail, sidebar, main, status, notices, overlays) that a `shell.frame` contribution may replace or extend with a new region; one replacement at a time, resolved like `impl` (strength or `overrides`), and safe mode always draws the default frame. | `PREFERRED` |
| X2  | **TUI regions as slots.** The TUI's panes (sidebar, thread, composer, status bar, overlays) become named slots with core items, resolved by the same `resolveSlot` order rules (`packages/docklayout/src/order.ts` is pure and portable); an item is a declared text/rows view the TUI paints (golden rule 16), with replace and reorder. Pane geometry stays the TUI's (`PanePolicy`), regions inside it become slots. | `PREFERRED` |
| X3  | **`Module` parity.** A `Module` source is accepted everywhere a `Builtin`/`Island` is: theme decorations (themes-v2 T6, landed), TUI screens (an installed plugin's declared screen module), CLI command handlers (cli-core-split packs). First-party code keeps the bundled fast path; a `Module` gets cached by content hash and prefetched on intent like a chunk. | `PREFERRED` |
| X4  | **Typed per-slot contracts.** Each `slotCatalog` entry carries a params Schema and the events an item may emit (`IslandEvents` subset), exported from `@notrecode/runtime-contracts`; a `SlotItem` naming a catalogued slot is checked at contribution time, and a plugin declaring its own slot declares its Schema too. Unknown slots stay allowed (open families) but are reported by kit plan S8's `ui.slots`. | `PREFERRED` |
| X5  | **One proof per seam.** A fixture third-party plugin outside the workspace (`verification/fixtures/third-party-plugin/`) installs from a directory and contributes a panel, a slot item that replaces a core item, a theme with a decoration, a TUI screen and a CLI command, all through `Module` sources; a system test asserts each renders. This is the regression test for golden rule 1's "same public API as third-party code". | `PREFERRED` |
| X6  | Language-host (Python, Go) plugins contributing UI | `DEFERRED` ([31](../31-deferred.md)): they reach `Frame` through a served file today; a native island needs config-islands-plan U7's scripted islands first |

## 3. Performance gates

Floor in [tooling/composition](../../tooling/composition/README.md#the-floor-a-change-is-held-to). X1 and X2 add one slot
resolution per frame region: the cached thread switch (25.9 ms floor, budget 50 ms) and the TUI frame
(`verification/bench/tui-frame`, 15.8 ms at 5 000 messages) must not move; resolution is memoised per generation. X3 must not add a
fetch for first-party code (bundled map first).

## 4. Slices (failing-first)

| Slice | What | Fails first | Depends | State |
| ----- | ---- | ----------- | ------- | ----- |
| X4 | Params Schemas in `slotCatalog` | `apps/web/test/slot-catalog.test.ts`: a `SlotItem` on `thread.header.actions` whose island reads an undeclared param fails | — | open (new case in existing test) |
| X3a | `Module` decorations | shared with themes-v2 T6 | — | landed (`packages/web-plugin/src/theme-painter.ts`) |
| X5 | Third-party fixture plugin and its system test (panel and slot item first) | `verification/test/third-party-parity.system.test.ts` (cachyos) | — | open |
| X1 | `shell.frame` declaration and replacement | `apps/web/test/shell-frame.test.ts`: a fixture frame adds a region; safe mode ignores it | r40 design (landed 2026-12-06) | open |
| X2 | TUI region slots | `apps/tui/test/regions.test.ts`: a plugin item replaces the status bar's core item; `verification/bench/tui-frame` unchanged | X4 | open (new case in existing test) |
| X3b | `Module` TUI screens and CLI handlers | the X5 fixture's screen and command | X5 | open |

Resume here (checked on main `ruxnxxtu`, 2026-12-06): nothing built then; X4 and X5 are independent. X3a landed
since with themes-v2 T6.

## 5. Blind council 2026-12-06: every hard-wired shell piece → its seam

Q2 of the per-question council (blind council 2026-12-06): Sol 7, Opus 6.5
(axes: operations 9, settings 7, web 7, CLI 5, TUI 3), Flash failed. Each row is checked on main `wntxnksu`; ✓ read in the
code, ⚠ named by a seat and not traced here. "Order" is the build order inside this plan: 1 first. Rows 1–12 waited on the
r40 design and kit landing (they reshape the same shell files, [web-ui-quality](web-ui-quality.md)); it landed on
2026-12-06 (`tztytswy`, `qnoltkkl`), so they may start; rows 13–17 (TUI) and 18–21 (CLI, compositions) never waited.

| # | Hard-wired piece | Current file | Seam (slot / region / contribution) | Order | ✓/⚠ |
| - | ---------------- | ------------ | ------------------------------------ | ----- | --- |
| 1 | Shell regions' **placement** (rail, sidebar, main, status, notices, overlays) | `apps/web/src/web/shell/shell-view.ts`, `shell/shell-layout.ts` | `shell.frame` declaration, one replacement at a time (X1) | 11 | ✓ |
| 2 | Shell panel kinds drawn by `if` branches: thread, rail-organize, settings, settings-section, draft | `apps/web/src/web/shell/shell-view.ts:420-462`, registered `shell/shell-layout.ts:82-98` | each a `PanelKind` with a `Builtin` source through the island path; `panelView` keeps only the lookup and the "No view" fallback | 1 | ✓ |
| 3 | Settings sections General, Setup, Plugins (+ file versions) as branches; group a closed `'harness' \| 'plugins'` union | `shell-view.ts:360-385`, `shell/settings-sections-part.ts:155-178`, `apps/web/src/web/settings-groups.ts:15` | core items in a `shell.settings` slot; group and category read from the contribution | 2 | ✓ |
| 4 | Palette / page actions hand-written; theme rows from the fixed `themeNames` | `apps/web/src/web/shell-actions.ts` (2 327 lines), theme rows `:222`, `apps/web/src/web/theme.ts:13` | page-command contributions from a `core` plugin; theme rows built from `ui.contributions` `Theme` entries (themes-v2 T7) | 3 | ✓ |
| 5 | Tab menu rows (pin, rename, split, float, zen, move) | `apps/web/src/web/shell/tab-menu-view.ts:125-150` | `tab.menu` slot: rows are page commands with `when`, core rows as items a plugin can hide or reorder | 4 | ✓ |
| 6 | Composer internals: model chip with built-in picker, ⋯ menu, dock toggle, onboarding card, one `core:*` item each | `apps/web/src/web/shell/thread/thread-panel-part.ts`, `thread-regions.ts:16-55` | sub-slots `thread.composer.model`, `thread.composer.menu`, `thread.composer.onboarding`; the popover slot (`thread.composer.popover`, `nnwmwwok`) already landed | 5 | ✓ slots / ⚠ items |
| 7 | Key bindings and `g` sequences; no user keymap | `apps/web/src/web/ui-control/key-bindings.ts:20-30`, `shell/key-sequence.ts:28` (plugins may add second keys via `seconds`) | `web.keys` setting overriding a binding by command id; bindings declared on page commands | 6 | ✓ / ⚠ keymap setting |
| 8 | Page routes `?setup`, login, pair, replay, gallery, error | `apps/web/src/web/entry.ts:183-186` (setup branch), `login/`, `replay/`, `gallery-page.ts` | `shell.routes` contribution (query key → module), core items for each | 7 | ✓ setup / ⚠ others |
| 9 | Initial layout: 240 px thread column, 320 px right dock, rail Threads | `apps/web/src/web/shell/shell-layout.ts:117-119` | a docklayout preset contributed as data (themes-v2 T8 "look") | 8 | ✓ |
| 10 | Brand text "notrecode" in the drawer head | `apps/web/src/web/shell/sidebar.ts:55` | `shell.brand` slot item | 9 | ✓ |
| 11 | Timeline base rows (message kinds), jump/skip, file-drop mask, column resize | `apps/web/src/web/shell/thread/thread-view-part.ts` (2 343 lines) | `timeline.row:<kind>` family like `timeline.card:<tool>`; drop mask and resize as `thread.body` items | 10 | ⚠ |
| 12 | Send → run sequenced three times (CLI, web, TUI) | `apps/cli/src/turn.ts`, `thread-view-part.ts`, `apps/tui/src/app/commands.ts` | one `threads.submit` operation every surface calls | 12 | ⚠ |
| 13 | TUI regions with no contribution source | `apps/tui/src/app/regions.ts:8-9` | X2: regions as slots with core items | 1 (TUI) | ✓ |
| 14 | TUI mention kinds fixed to file, thread, agent | `apps/tui/src/app/mentions.ts:23` | mention-provider contribution shared with the web's mention chips (golden rule 16) | 2 (TUI) | ✓ |
| 15 | TUI core screens Health, Plugins, Portals, Accounts, Elsewhere | `apps/tui/src/app/screens/index.ts:47` | each moves to its owning plugin's `notrecode.tui` row | 3 (TUI) | ✓ |
| 16 | TUI keymap, slash routing, key help, cards hand-written | `apps/tui/src/app/update.ts` (2 062 lines), `slash.ts`, `key-help.ts` | key bindings declared on commands (one table with the web's); cards from `timeline.card:<tool>` declarations | 4 (TUI) | ✓ size / ⚠ detail |
| 17 | TUI mouse read by its own bootstrap reader | `apps/tui/src/mouse-setting.ts:6-10` | one bootstrap config projection shared by TUI and CLI first frame | 5 (TUI) | ✓ |
| 18 | CLI special cases: bare prompt refusal, `op` → `ops` | `apps/cli/src/cli.ts:972`, `:1032` | `op` as a declared alias row; bare prompt as the `cli.barePrompt` setting's own command | 1 (CLI) | ✓ |
| 19 | 21 hand-written CLI command files | `apps/cli/src/commands/` | move into owning plugins ([tooling/composition](../../tooling/composition/README.md#one-plugin-anatomy)) | 2 (CLI) | ✓ |
| 20 | Installed plugins' CLI handlers and TUI screens only from build-time tables | `tooling/plugin-surfaces/generate.ts`, `apps/cli/src/contributed-index.ts` | X3b: cached manifest rows of installed plugins merged at boot | 3 (CLI) | ✓ |
| 21 | Compositions' YAML `use` instantiates admit/prepare/finalize/observe only | `plugins/compositions/src/format.ts:44` | approved `around`/`impl` blocks: owned by [config-operations-plan](config-operations-plan.md), linked not changed | — | ✓ |

Alias letters cannot be removed, only repointed (`apps/cli/src/command-aliases.ts:300-301`): by design, kept.

| Slice | What | Fails first | Depends | State |
| ----- | ---- | ----------- | ------- | ----- |
| X7 | Rows 2–3: shell panel kinds and settings sections as registrations | `apps/web/test/shell-kinds.test.ts`: disabling the core item for `settings` leaves a "No view" panel, a plugin kind with the same id draws instead | r40 kit (landed) | open |
| X8 | Rows 4–5: page actions and tab menu rows as contributions | `apps/web/test/tab-menu-slot.test.ts`: a plugin hides `Zen mode` and adds a row | X7 | open |
| X9 | Rows 14–15: TUI mention providers and core screens in plugins | `apps/tui/test/core-screens.test.ts` list shrinks to 0; a fixture plugin adds a `@ticket:` kind | X2 | open (core-screens list not shrunk yet) |
| X10 | Row 18: CLI special cases as declared rows | `apps/cli/test/command-aliases.test.ts`: `op` resolves through the alias table | — | open (new case in existing test) |
