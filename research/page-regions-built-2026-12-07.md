# Page regions, built (r85 forms round, 2026-12-07)

The owner's third complaint: Layout › Page regions was a record keyed by region id (`statusbar.items`), each region three
token lists of raw item ids (`host-monitor.cpu`): Hidden, Order, Shown. Design and references:
[settings-forms-2026-12-07.md](settings-forms-2026-12-07.md) (§ Layout › Page regions).

## What it is now

One card per region, titled for a person with its technical id as the caption, and the region's items split into two
zones:

| Before                                              | Now                                                                                  | Reference                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| A row per region id, its three lists as token boxes | A card per region: `Status bar` / `statusbar.items`, the items under their own names | iOS Control Center (Included / More), Android quick settings |
| Raw ids in every list                               | `Memory host-monitor.memory`, the id quiet beside the name                           | VS Code status bar menu                                      |
| Three lists per region, no way to see the region    | `Shown (6)` in draw order, then `Available`, one `Hide` / `Add` per item             | iOS Control Center's +/−                                     |
| Only a mouse could reorder                          | Drag a shown item (a mouse) or Alt+↑/↓ on its row (a keyboard); Hide/Add by click    | VS Code, Linear's list rows                                  |
| An id whose plugin is off stayed a dead string      | Kept in its zone, so a plugin turned off loses no preference                         | —                                                            |

## How the page declares itself

The names are the page's own data, not a settings view's:

1. `plugins/web-preferences/src/regions-page.ts` lists every arrangeable region: its slot and the person's name for the region
   itself. Item names are not copied there (an earlier draft did, breaking rules 15 and 16): the form reads them from the
   registry the shell draws from, `ui.contributions`, in the same `LoadConfig` read that already pulls in themes, plus
   `plugins.list` for each plugin's own name.
2. That declaration rides on `web.regions`' own schema as the `x-regions` annotation
   (`plugins/web-preferences/src/builtin.ts`), and `plugins/config/src/registry.ts` passes `x-regions` through to the form
   beside `x-unit` and `x-source` (the only annotations the registry sends).
3. `packages/web-plugin/src/settings-form/shape.ts` reads `x-regions` into the record's shape; `setting-controls.ts` draws a
   record with regions as cards and every other record as before.

An item a plugin adds later reads by its id until `regions-page.ts` names it: declared as data, generic when
undeclared (golden rule 16).

## Captures

`apps/web/artifacts/improve-r85/regions-page-{desktop,phone}.png`, one scratch instance, `web.regions` seeded with a
status bar layout (three shown in order, two hidden) and a thread-header layout. The General page is long, so the
captures apply Settings' own search (`regions`) to bring the card on screen; that is the same card the General topic
draws.

## Council

References: VS Code's Customize Layout docs (<https://code.visualstudio.com/docs/configure/custom-layout>, its
drag-and-drop GIF's frame 120, saved in `.tmp/refs/`); macOS menu bar settings has no capturable public screenshot.
Seats: Flash (mathias), Flash (alex), Sol, one scored pair a round (`a` ours, `b` VS Code).

| Round | Seats | Our side, by seat | Median | Changes                                                           |
| ----- | ----- | ----------------- | ------ | ----------------------------------------------------------------- |
| 1     | 3     | 4.6 · 5.2 · 5.2   | 5      | drop the long description from beside the cards, tighten the card |
| 2     | 3     | 5.8 · 6.0 · 5.4   | 6      | the raw `statusbar.items` key leaves the card head (tooltip only) |
| 3     | 3     | 6.4 · 5.6 · 6.0   | **6**  | stop at round 3 under the bar: the scores go to the lead          |

Every round's remaining ask is the same in all three seats: **reorder by dragging the item where it is drawn** (VS Code's
arrange in place), where we drag inside the card. That is a design-direction call beyond this slice's scope, recorded
here for the owner.

## Left

1. A region's own name (`Status bar`) is kept in `regions-page.ts`: nothing declares a region's name, so this file is
   its declaration (the lead's call, 2026-12-08). An item a plugin adds, renames or removes follows the registry with no
   edit here; an item nobody declares reads by its id.
2. Reordering a shown item across the hidden ones (Insert Before / After like VS Code) is only drag and Alt+↑/↓ now.
3. No council round for this screen in this session (round budget), stated as a gap.
