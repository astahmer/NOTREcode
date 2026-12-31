# bubblify

Project bubbles in the web rail (views-and-projects V2, V3; Discord's server column): All, then one bubble per known
project (`projects.list`), the lit one with Discord's pill. Under them, on the lit project's tint, its name and the views
that follow the project (`PanelKind.project: 'follows'`, today Threads and VCS history); a press opens or shows that view
through the page's own `panel.open`.

Off by default (VP2): `notre plugins enable bubblify` enables it (its entry is `plugins.builtin.bubblify`; it has no
settings of its own yet). Enabled, each layout says whether its bubbles choose the project (VP4): the palette's "Toggle
project scope" (`page.layout.projectscope`) sets `projectScope` on the layout shown, so a layout carries it.
Screenshots of the bubbles, a project and the opens-filtered views, desktop and phone, sit in `artifacts/` (refresh with
`NOTRECODE_SCREENSHOTS=1`); the visual council and phone-hardware checks are still open (plans/17 PB1–PB4).

## Bubbles live in the layout (VP18)

Which projects the bubbles show, and their order, is part of the layout too: `projects` on the layout document, the
project paths in the bubbles' order (absent: every known project, in the rail's own order). Dragging a bubble, Alt with an
arrow, the `+` at the end of the bubbles and a bubble's Remove from bubbles write it through the shell's
`page.layout.projects`, saved with the layout (`docklayout.set`). A saved layout (`docklayout.presets.save`, the layout
chip's Save as…) keeps it, and applying that layout (`docklayout.presets.apply`, the layout chip's list) brings the
bubbles back: a "view" is a saved layout. There is no views plugin and no tab bar (owner, 2026-12-18).

## How it plugs in

1. The bubbles are one `SlotItem` in `shell.rail-projects` (`src/ui-metadata.ts`), an Effect UI island
   (`src/ui/bubbles.ts`). It requires `projects.list`: with the threads plugin off it does not draw.
2. The island is the one writer of `<html data-scoped-project>` (`@notrecode/web-plugin/scoped-project`): a project path,
   `''` for All, absent while the layout keeps scope off, the plugin is off or the island unmounts. A view that follows
   the project reads it through `ScopedProject`, hides its own picker while it is present, and behaves as before without it.
3. The shell writes what the island reads: `data-layout-project-scope` and `data-layout-projects` from the layout, in one
   pass so a layout applied changes both together, and the focused tab
   (`data-focused-thread`, `data-focused-draft-project` for a new-thread tab's folder).

## Views that open on the chosen project (VP21)

A view with its own project picker declares `project: 'opens'` on its `PanelKind` and reads `params.project`. While the
bubbles choose one project, opening such a view from anywhere (the palette, `page.panel.open`, the new tab's launcher, a
rail or More sheet row, a plugin's open command) opens it filtered on that project: the layout fills `params.project`. All and scope off fill nothing. Its own picker then changes that panel only and
writes the pick back to its params, so two panels keep their own project. Today: Workstreams (`workstream.work`) and
Secrets (`secrets`). Threads and VCS history `follow` the bubble live instead. Proof:
`plugins/docklayout/test/opens-on-scoped-project.test.ts`, `plugins/workstream/test/work-ui.effect.test.ts`,
`plugins/secret-stores/test/secrets.effect.test.ts`.

## On a phone (VP11, VP20)

A phone draws no second column: the project's apps (`shell.rail-project-apps`) are a desktop part only, and the More
sheet does not list them either. The project chip over the shown panel (`shell.phone-lead`) names the scoped project and
opens the More sheet, whose first row is the bubbles, as Slack's phone app puts its workspaces behind the workspace avatar
and Discord's its servers in its drawer. A view opens from the bottom bar or the More sheet's list as everywhere else.

Zen mode turns the whole plugin off, because its Projects page chooses projects; leaving zen puts it back as it was.

## Projects dragged from another plugin

Bubbles take any project dragged under `@notrecode/web-plugin/project-drag`, the one contract for dragging projects, and
offer the same act without a drag as `page.bubblify.add`. Bubblify names no plugin that drags projects and none names
Bubblify: a new view that uses the contract works with the bubbles without a change here.

## Juggling (VP9, VP10)

Focusing a tab moves the bubble to that tab's project (a thread tab's through `threads.get`, read once per thread; a
new-thread tab's folder); a tab with no project leaves it. A bubble press changes the project the side views show and, on the rail, opens or
shows Threads (VP25); it never touches another tab. The active tab's project then keeps a ring in its colour until a press on it or the next tab change
realigns everything (VP10). A layout applied whose bubbles leave out the project the side views follow brings them to
the active tab's project when it has a bubble there, else to All. Many projects scroll inside the rail's top half, so its
launchers and foot stay in view.

## The project's apps keep their order in the layout (VP26)

The apps in the second column (the panels that follow the project) reorder by drag, before or after by the half they land
on, or with Alt and an arrow on a focused app. The order is part of the layout: `apps` on the layout document, panel kinds
in order (absent: the registry's order; a kind not named follows, a kind no longer registered is skipped), written
through the shell's `page.layout.apps` and kept by a saved layout. Proof: `test/apps.effect.test.ts`,
`plugins/docklayout/test/project-scope-layout.test.ts`.

It adds no operation and no table. Proof: `test/bubbles.effect.test.ts`; the followers'
`plugins/threads/test/thread-list-project-scope.effect.test.ts` and
`plugins/workspace/test/vcs-history-project-scope.effect.test.ts`.
