---
work: plan
id: b67n4yj3
workstream: rcjhw814
short: Customize
audience: internal
---

# Customize a part of the page

Ask 7g85ky5w. A person can leave Full access and Auto-retry on while hiding their controls. No permission, retry, folder or agent setting changes. The owner's personal preference implies no new installation default.

## Decisions

| ID  | Status  | Contract                                                                                                                                                                                                                                                                                                                  |
| --- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UC1 | DECIDED | Extend SlotItem in packages/runtime-contracts/src/ui-contribution.ts and core items in plugins/threads/src/ui/thread-regions.ts with optional customization data. Declare hide eligibility, permitted destination slots and view ids with labels. Omission grants no new actions.                                         |
| UC2 | DECIDED | Keep web.regions in installation/profile config, visible in export and the Settings diff. Reuse RegionPrefs hidden/shown/order, StatusItems visibility resolution and the existing save path. Preserve unrelated and unavailable plugin entries. inspect.hide already edits a region. Share its semantics with the shell. |
| UC3 | DECIDED | Bind right click, phone long press and Context Menu or Shift+F10 to one menu. Preserve existing actions. Offer Hide and Show for hidden siblings, with Settings → Hidden items available even when all are gone. Use 44 px phone targets at 390 px, Escape and focus return.                                              |
| UC4 | DECIDED | Schema page command ui.part.hide takes region, item and hidden boolean. Read effective state and capabilities before filtering through page.state. Validate declarations on execution. Undo with hidden false. Surface write failures and restore saved state. No synthetic input.                                        |
| UC8 | DECIDED | Follow VS Code Move View for explicit destinations and reset. Folder, Auto-retry and approval mode reuse the paired composer placements. An explicit move takes priority over automatic folding. Thread statistics moves with its panel identity.                                                                         |
| UC9 | DECIDED | Following Linear display options, the thread statistics list offers Compact locally. Keep both buttons, their accessible names and their full popovers. Restore default view brings the readings back.                                                                                                                    |

## Delivery and proof

1. Composer. Resolve both placements of each control together in one config write. Wide threads use thread.composer.meter, phones use thread.composer.start. core:folder and core:quota keep their ids. tools-core.approval-mode-meter and tools-core.approval-mode are paired in plugins/tools-core/src/ui-metadata.ts. Keep the existing when rules. Test hide, reload, restore, unchanged behavior and the all-hidden case. Capture menu and footer before and after at 1440 and 390.
2. Generalize the same path to every declared part via data-ui-region and data-ui-item. Reuse the web-preferences region catalog and Settings form. Test a third-party declaration, disabled plugin, undeclared sibling and keyboard and touch access.
3. Move. ui.part.move takes the same identity and a declared destination. Validate both ends, preserve slot ordering constraints, show current placement and allow reset.
4. View. ui.part.view accepts a declared mode for that identity. Expose active mode and reset in the same menu. Test invalid modes and removed destinations before enabling either capability.

## Reference notes

- [VS Code](https://code.visualstudio.com/docs/configure/custom-layout) supplies the local visibility menu and explicit destinations. [Its status bar implementation](https://github.com/microsoft/vscode/tree/main/src/vs/workbench/browser/parts/statusbar) separates item identity from placement.
- [Mac toolbars](https://support.apple.com/guide/mac-help/mchlb294260e/mac) keep a way to customize after removing an item. Use Settings for that recovery, skip drag-only interaction.
- [Arc](https://resources.arc.net/hc/en-us/articles/20498293324823-Arc-for-macOS-2024-2026-Release-Notes) keeps toolbar visibility reachable in View. [Linear](https://linear.app/docs/display-options) groups display choices by context. [Raycast](https://manual.raycast.com/settings) makes controls discoverable in Settings. Keep the local menu short.
- Follow the [ARIA menu pattern](https://www.w3.org/WAI/ARIA/apg/patterns/menubar/) for focus and dismissal.

## Progress

- Composer controls. Fleet run e9bd4a2e2d7949f0 verifies both enabled controls, hiding, and recovery in Settings. Desktop and phone pictures are in apps/web/artifacts/u5-*.webp.
- Declared parts. apps/web/test/shell-regions.effect.test.ts covers a plugin item, an undeclared sibling, unrelated ownership and removal. The page exposes page.ui.part.menu and page.ui.part.hide, with parts in page.state.

DECIDED UC6. The original slot and item identify a moved contribution. A destination must be a named region declared by the plugin. When a destination disappears or has a conflicting id, use the original placement. Move back clears the override.

DECIDED UC7. A declared mode sets the viewMode input of the plugin body and data-ui-view on its wrapper. Restore default view removes the preference. A mode no longer declared falls back to the original view.

Resume here with owner review of the built-in Move and View pictures before handover. Review 5bfdeaab approved Hide and Show.

### Review 76830dba

DECIDED UC5. Show is the inverse of Hide. A hidden control keeps its explicitly supplied display label. Settings lists paired hidden placements once and names both locations. Phone evidence includes the closed composer before and after hiding both controls. Pictures pending under owner order 416mw5f0.

- [ ] after batches 5 and 6 land: rebase, rerun phone-header and delegation time-limit on the fleet, take the new pictures under new names, owner review, then handover (ask 7g85ky5w) ^7v3k9m2x
- [x] Real built-in items declare Move to destinations and View as modes, so right click offers them. Ask 7g85ky5w. Fleet unit 8b51b93a3cda804c and browser 981c8426f8e8830f cover placement, compact statistics and reset. ^9r4k6m2w
- [x] Keep the final timeline line readable when phone thread statistics are open in either view. From ask 7g85ky5w. Fleet thread-regions 76bd597582f4a053 passed. Capture 4be4e54f59e76501 shows both views below the composer at 390 × 844. ^8x2r6n4p
