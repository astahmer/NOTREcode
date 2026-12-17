# project-scope

Project bubbles in the web rail (views-and-projects V2, V3; Discord's server column): All, then one bubble per known
project (`projects.list`), the lit one with Discord's pill. Under them, on the lit project's tint, its name and the views
that follow the project (`PanelKind.project: 'follows'`, today Threads and VCS history); a press opens or shows that view
through the page's own `panel.open`.

Off by default (VP2). Turned on, each layout says whether its bubbles choose the project (VP4): the palette's "Toggle
project scope" (`page.layout.projectscope`) sets `projectScope` on the layout shown, so a layout preset carries it.

## How it plugs in

1. The bubbles are one `SlotItem` in `shell.rail-projects` (`src/ui-metadata.ts`), an Effect UI island
   (`src/ui/bubbles.ts`). It requires `projects.list`: with the threads plugin off it does not draw.
2. The island is the one writer of `<html data-scoped-project>` (`@notrecode/web-plugin/scoped-project`): a project path,
   `''` for All, absent while the layout keeps scope off, the plugin is off or the island unmounts. A view that follows
   the project reads it through `ScopedProject`, hides its own picker while it is present, and behaves as before without it.
3. The shell writes what the island reads: `data-layout-project-scope` from the layout, and the focused tab
   (`data-focused-thread`, `data-focused-draft-project` for a new-thread tab's folder).

## Juggling (VP9, VP10)

Focusing a tab moves the bubble to that tab's project (a thread tab's through `threads.get`, read once per thread; a
new-thread tab's folder); a tab with no project leaves it. A bubble press changes only the project the side views show,
never a tab. The active tab's project then keeps a ring in its colour, and the apps column says "Active tab: <project> ·
Back"; Back, or the next tab change, realigns everything.

It adds no operation and no table. Proof: `test/bubbles.effect.test.ts`; the followers'
`plugins/threads/test/thread-list-project-scope.effect.test.ts` and
`plugins/workspace/test/vcs-history-project-scope.effect.test.ts`.
