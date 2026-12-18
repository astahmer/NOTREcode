# @notrecode/views

Several live workspaces side by side, each with a name, a colour, its projects and its own dock layout, switched from a
bar on top of the page (Arc's Spaces). Off by default; plans/work/views-and-projects.md holds the decisions (VP1–VP12).

## Model

- A **view** is a dock layout plus a name, a colour, a list of projects and whether its layout shows project scope. Its
  open tabs are the panels in its layout.
- The **workspace** is every view of the installation (one row in `views_workspace`), which one shows, and whether
  views are on. With views off there is one implicit view, today's single layout; the others wait in `parked`.

## How the layout follows the view

The shell keeps reading and writing its layout through `docklayout.get` and `docklayout.set`. While views are on, two
`around` contributions answer them from the active view's layout and write into it; with views off, or this plugin
off, they pass through and docklayout behaves as it does without views. Docklayout learns nothing about views.

- Turning views on: the active view takes the layout the next device reads (the arrangement a person had).
- Turning views off (`views.disable`): the active view's layout becomes each device's single layout and the other
  views are parked, not deleted; `views.enable` brings them back unchanged, in their order.
- Switching from the page (the bar, or `page.layout.reload` with `operation: views.switch`) saves the arrangement shown
  into the view it leaves first. A change from another channel reaches the page through `views.watch`: its `revision`
  moves whenever a views change replaces the layout a device reads (a switch, a preset applied even when it keeps the
  same active view, views on or off, a device's switch), never on a layout save, and the page then shows the layout the
  server answers.
- Per device (VP3): the switch is the installation's, and one device can turn views off for itself
  (`notre views devices set <device> off`, the device id `docklayout.get` takes). That device reads and writes its own
  layout as without the plugin and shows no view bar; turning views off for everyone leaves its layout alone.
  `installation` lets it follow the switch again. A device cannot turn views on while the installation has them off:
  the other views are parked then, so there would be nothing to show.

## Operations

| Operation            | What it does                                                         |
| -------------------- | -------------------------------------------------------------------- |
| `views.list`         | The workspace: views, the active one, on or off, the parked ones     |
| `views.watch`        | The workspace now, then after every change from any channel          |
| `views.create`       | Add a view (a copy of the active layout unless one is given)         |
| `views.update`       | Rename, recolour, change its projects or project scope               |
| `views.switch`       | Show another view                                                    |
| `views.remove`       | Delete a view; without `confirm: true` it only previews              |
| `views.enable`       | Turn views on: the parked views come back                            |
| `views.disable`      | Turn views off: the active layout is the single one, the rest parked |
| `views.devices.list` | The devices that turned views off for themselves                     |
| `views.devices.set`  | Turn views off on one device, or let it follow the installation      |

Every operation is served to a full interactive client (`@ui`: the web app, the TUI) only; a `@default` token or a
guest is refused by the transport. Workspace presets (`views.presets.*`) are declared in `contracts.ts` and not served
yet.

## Web

`shell.view-bar` holds the bar (`src/ui/view-bar.ts`): the active tab filled with the view colour over a stripe of it,
the others a colour dot, a `+`, and a right-click menu (Rename, the colours, Delete). Every action is a page command
(`page.views.*`, `page.layout.reload`), so the palette and WebMCP reach them too. A phone draws no bar.

## Later

- A page command or Settings row for "views off on this device" (today: the CLI, an agent or the MCP tool).
- The phone's views live in the drawer (V6).
