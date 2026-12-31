# @notrecode/branch-map

The Branch map panel and `branchMap.read`: every agent's branch in the repository on one picture, coloured by what it
needs. Main runs along the time axis; each bookmark or workspace is a ray that leaves main at 45° from the revision it
forked at, then rises perpendicular. A branch stacked on another hangs off that branch's joint. Live stacks sit on one
side of main, inactive ones on the other. Main's newest end carries a filled `main` badge and, when the repository has a
remote trunk, where local main stands against it (`↑1 ↓3 main@origin`, `= main@origin` in sync). The tip glyph says the state: waiting on you, conflict, landing, working, idle or
landed.

## Operations

| Operation        | Kind  | What it does                                                                                                                                                                                               |
| ---------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branchMap.read` | query | Reads the JJ graph (`vcs.log`), joins who works (`runs.list`), who waits on the person (`questions.list`) and which bookmark lands (`landing.queue`), and returns branches with their state and revisions. |

A source the caller's grant does not cover, or whose owner is off, is reported `unavailable` and its branches are never
read as idle: the panel names it. A git repository is refused with the next step. `windowDays` (1–90, default
`branch-map.windowDays`, 14) drops inactive branches whose tip is older; live branches and the stacks they stand on stay.

## States

Priority, highest first: an open question on the branch's thread, a conflicted revision, a queued integration, a running
run of its thread or of a subagent without a workspace of its own (`delegation.running`), landed (an integration settled at or after the tip), idle.

## Panel

1. Pan with the wheel or a drag, zoom with ctrl/⌘+wheel, +/− or `[` `]`; 0 fits, F zooms to the focused branch.
2. Arrows move spatially, Alt+arrows walk the stack (parent, child, siblings), Enter opens the details drawer, O opens
   the branch's thread, N jumps to the next branch waiting on you (cheapest to unblock first).
3. The bar is the state counts (each narrows the map to its state), Find, the zoom group and a ⋯ menu for orientation,
   day markers, keys and Refresh; in a panel under 42rem the count labels and the zoom steps fold away. The minimap
   shows and moves the view.
4. ⌘K finds branches and revisions by name, thread title, change id or commit id, in lanes, with a time range chip or
   `after:` / `before:` in the query.
5. Auto by default: portrait in a panel taller than it is wide (the sidebar, a phone), landscape otherwise, turning again on resize; Landscape or Portrait in ⋯ pins it. The choice, the picked branch and the finder live in the panel's URL state.
6. Days read as a ruler at the edge and as notches on main; ⋯ switches each on or off, kept in the panel's URL
   state. Dragging or clicking the canvas never selects text.
7. Idle and landed branches fold into one inactive count in the bar; the count, opening an inactive branch, or the "Show N
   inactive" action of an empty map unfolds them, kept in the panel's URL state.
8. The map reloads when threads, runs or the inbox change, and after each turn step; the landing queue has no feed, so a verdict shows on the next of those or on Refresh.

## Limits

1. There is no JJ change stream: a revision made outside a turn shows on the next reload. The map reads what jj recorded
   and never records the working copy itself, so an edit shows once any jj command has recorded it.
2. `vcs.log` has no files, so the finder has no files lane.
3. Not built yet: drag-and-drop rebase, file-overlap arcs, "since you looked", folding copies, older
   history on demand.
