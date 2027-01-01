# @notrecode/notret3-header

Three ghost icon buttons at the end of the thread header, as t3code draws them (`apps/web/src/components/chat/PanelLayoutControls.tsx`
at `4ecc20bc`, MIT; reimplemented, no code copied): **Toggle thread details
panel**, **Toggle terminal drawer** and **Toggle right panel**. Each is a binding to a page command the shell already
has, so the same action stays on its key and in the palette with the plugin off:

| Button                      | Page command                              | t3code icon       |
| --------------------------- | ----------------------------------------- | ----------------- |
| Toggle thread details panel | `page.context.toggle`                     | `SquareMenuIcon`  |
| Toggle terminal drawer      | `page.layout.bottom.toggle` (`Mod+J`)     | `PanelBottomIcon` |
| Toggle right panel          | `page.sidebar.collapse` `{ side: right }` | `PanelRightIcon`  |

Off by default: the NOTREt3 pack turns it on (`plugins.builtin.notret3-header.enabled: true`). It adds no operation and
stores nothing. The buttons hide on a phone, where the header has no room and the phone navigation reaches the same
places.

## What it provides

| Entry                                   | Exports                                             |
| --------------------------------------- | --------------------------------------------------- |
| `@notrecode/notret3-header`             | `headerPlugin`                                      |
| `@notrecode/notret3-header/ui-metadata` | the `thread.header` item (`notret3-header.toggles`) |
| `@notrecode/notret3-header/ui/toggles`  | the toggles island                                  |

## Settings

| Key                      | Default | Meaning                                        |
| ------------------------ | ------- | ---------------------------------------------- |
| `notret3-header.enabled` | `false` | Load the plugin. The NOTREt3 pack turns it on. |

Hide the item without turning the plugin off with `web.regions` (`thread.header` → `hidden: ["notret3-header.toggles"]`),
or move it with that region's `order`.

## Tests

`pnpm exec vitest run plugins/notret3-header`
