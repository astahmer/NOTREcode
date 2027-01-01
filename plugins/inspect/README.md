# inspect

"Why is this here?" for any item of the web UI, shaped like the browser devtools' picker (Chrome's and Firefox's hover
box and breadcrumbs, Figma Dev Mode's grouped panel where selection follows clicks, VS Code's token inspector naming the
rule that set it). Box-model measurements and editing values in place are left out: a slot item is a contribution, not
a box, and its actions are operations with Undo. A first floating card at the pointer was replaced by this docked
pattern. Turn inspect mode on (palette "Inspect UI"): the item
under the pointer gets an outline and a small infobar naming its plugin and slot. Click it (or Alt+click with the mode
off) and the **Inspect panel** opens as a tab of the right dock, which pushes the page aside like docked DevTools (on a
phone the tab shows in place of the page, and still reads the item's provenance):

1. breadcrumbs up the slot tree (`core:thread › goals.row`), each one selectable;
2. the page's slot tree, only the selected path expanded; ↑/↓ move, ← goes to the parent, → to the first child. The
   regions only the shell fills (its drawer, scrim, notifications) stay out until **Show shell regions** is ticked;
3. sections **Plugin** (name, version and surface hash, on/off), **Contribution** (slot, the `ui.contributions`
   contribution that placed it, with the plan `operations.explain` shows), **Data** (what code it loads),
   **Settings layer** (which layer turned the plugin on and arranges the region) and **Actions** (Hide item with Undo,
   Disable plugin… through the Plugins page, Plugin settings).

Picking again retargets the one Inspect tab; Escape ends the mode, and the tab closes like any tab. Off by default (a proof of concept): `notre plugins enable inspect`.

| Desktop: hover outline and infobar                                      | Desktop: the Inspect tab in the right dock                              |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| ![](../../plugins/inspect/artifacts/inspect/after-desktop-01-hover.png) | ![](../../plugins/inspect/artifacts/inspect/after-desktop-02-panel.png) |

| Phone: the Inspect tab                                                |
| --------------------------------------------------------------------- |
| ![](../../plugins/inspect/artifacts/inspect/after-phone-01-sheet.png) |

## Every channel

Both reads answer a person's page, an agent over MCP, and the CLI from the same declaration, and neither needs the
browser: the registry and the config say what fills a place on the screen.

1. `ui.regions {}` — the way in: `notre ui regions`. Every region a plugin fills (`thread.composer.dock`,
   `statusbar.items`…, and `dock.panels` for the panel kinds the dock draws) with the plugins that fill it and its item
   ids, so a caller that was told a place on the screen but not what the page calls that region never stops at one.
2. `ui.provenance { regionId, itemId? }` — the query behind the panel: `notre ui provenance thread.composer.dock`, MCP,
   an agent tool. It prints the region, then one line per item: the plugin and its version, the item id and title, what
   it loads, the layer that turned the plugin on, and whether the region hides it. The shell's own items (`core:*`) are
   not plugins and are not listed.
3. `inspect.hide { regionId, itemId, hidden }` — hides or shows one item through `web.regions` (installation layer);
   the panel's Undo calls it with `hidden: false`.
4. the page command `page.inspect.mode { on }` (palette: "Inspect UI" / "Stop inspecting UI", the panel's picker
   button, Escape) — the mode is the page's own (a `notre:inspect-mode` event, no server call), so it turns on and off
   at once while the host is busy, and each open page has its own.

An agent told "make this panel narrower" starts at `ui.regions`, finds the region the panel is drawn in, then asks
`ui.provenance { regionId }` for the plugin that draws it, its version and what it loads. Recording:
`artifacts/inspect-provenance.txt`.

Disable plugin runs the page command `page.plugins.disable`: Settings › Plugins opens and disables the plugin the way
its switch does (the impact dialog when other plugins need it, then the page's notification and Undo), so there is one way to
disable a plugin.

## How it plugs in

One island in `shell.overlays` (`ui/inspector.ts`) listens on the whole page and reads the `data-ui-region` / `data-ui-item` wrappers the
shell already draws around every slot item, so no view knows about it; a pick runs `page.panel.open { kind: 'inspect' }`, and the `inspect` panel kind
(`ui/inspect-panel.ts`, `opensIn: 'right'`, one instance) draws the rest. Proof: `test/slot-tree.test.ts` (breadcrumbs,
rows, keys), `test/provenance.test.ts` (the goals plugin behind `thread.composer.dock`, and an agent caller served the
regions and the provenance a client token reaches) and
`plugins/inspect/test/inspect.system.test.ts` (hover, pin, keys, Escape, Hide/Undo, Disable/Undo, phone sheet).
