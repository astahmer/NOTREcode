# @notrecode/launcher

The new tab's launcher: a tab strip's `+` opens a list of the views this page can open, DSH's "Choose a view" without its per-thread group, and the pick opens in that tab's place. Disable the plugin and `+` opens a new thread again.

## What it provides

| Entry                             | What                                                                                               |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `@notrecode/launcher`             | `launcherPlugin()`: contributes one `PanelKind` (`launcher`, `newTab: true`) to `ui.contributions` |
| `@notrecode/launcher/ui/launcher` | The view: a search, then each view's glyph, name and description                                   |

It has no operation. The list comes from the page (`@notrecode/web-plugin/page-panels`): the shell's views and every enabled plugin's `PanelKind`, less views of one thread (`params` naming `threadId`) and views whose plugin `plugins.list` says is off.

## Offering a view to it

Declare a `PanelKind`; give it a `description` for the line under its name. Nothing names the launcher.

## Behavior

1. `+` runs the page command `page.tab.new { group }`: the first registered kind with `newTab: true`, else the new-thread page.
2. A click on a view, or Enter in the search (the first view it keeps), emits `IslandEvents.OpenPanel { replace: true }`: the layout opens the view in the launcher's group and closes the launcher. A view already open elsewhere (one instance at most) is focused there instead.
3. Enter before the list has loaded opens the first match once it arrives.
