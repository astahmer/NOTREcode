---
work: plan
id: dragse17
workstream: rcjhw814
short: Dragselect
audience: internal
---

# Drag selection and the fold (ask00076, backlog `web-ui-1` `b:cbbm`)

Owner ask00076: a mouse drag selects the rows it passes, archiving the selection folds them into one stack and raises one
toast, no phone gesture, no new table, setting or operation. Built in `plugins/threads/src/ui/thread-list.ts` and
`plugins/threads/src/ui/drag-select.ts`; the archive runs the existing `ArchiveSelected` (`threads.archive`, one id per
call), and its notice rides the page's one toast.

## What we took, and from where

| Reference                            | What it does                                                                                                                                              | What we took                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Finder (macOS)                       | A rubber band across icons replaces the selection; Cmd or Shift adds to it; Escape cancels the drag; reaching the window's edge auto-scrolls the view.     | The band's four rules: replace, Cmd/Shift add, Escape restores, auto-scroll near the edge.                 |
| Linear (issue list)                  | Dragging down the list grows the selection; a selection bar counts it ("3 selected") and one action runs over the whole thing.                            | The band grows into the list's own selection, and the bar that already counts it is what runs the archive. |
| Gmail (bulk archive)                 | The bulk action leaves one notice naming the count ("3 conversations archived") with one Undo, never one notice per row.                                   | One toast with the count and one Undo instead of a per-row receipt.                                       |
| Apple Mail                           | Archiving several rows collapses them into a short stack, then the list closes the gap.                                                                   | The fold: the archived rows pile onto the first one's place over 200 ms (`--fold-index`), then they leave. |
| WCAG 2.3.3 / Apple's Reduce Motion   | A decorative transition is dropped when the person asked for less motion.                                                                                 | No fold at all under `prefers-reduced-motion: reduce`; the toast is raised at once.                        |

## Where a selecting drag may start

A plain press and drag on a row already means something today: `pressedRow` emits `IslandEvents.PressedSource`, which
drags that thread into the layout (a tab or a split). That stays as it is, so the selecting drag starts where that press
means nothing: **inside selection mode** (`Select threads`, `model.selecting`), where `pressedRow` already refuses and a
drag across rows does nothing. A press on a button, a text field, a checkbox's label or a drag handle keeps its present
meaning everywhere, in the mode or not.

## The rules the code keeps

1. Mouse and pen only; a press of the primary button. A finger keeps the list's scroll, its long press and its swipe:
   no new phone gesture.
2. Past 6 px the press becomes a band (`DragBand.slop`): the inclusive range between the row it started on and the row
   the pointer is over (`DragBand.between`), over **the drawn list itself** — `DragBand.drawn()` reads the rows the
   island paints (`#threads li[data-thread]` with a pick label; a subagent's nested row and an archived row out), so a
   folded section, another grouping and another sort need no second copy of the view's arithmetic. The model's order
   (`renderedThreads`) is project order, not screen order: a band taken from it reached rows drawn elsewhere or folded
   away. A row that leaves the drawn list mid-drag is out.
3. Without a modifier the band replaces the selection; with Shift or Cmd it is added to what was selected when the press
   started, never past `maxSelected` (50). Pressing or letting go of the modifier while the pointer rests on a row
   follows at once: the band is measured again where it is, without waiting for the next row.
4. Within 28 px of the scroller's top or bottom edge the list scrolls 12 px a frame and the band grows with it.
5. Escape puts back the selection the press started with (`model.band.base`). The press stays held, so the release is
   the one that would have clicked and nothing more is drawn: the row it began on never opens.
6. That release is not a click on the row (`DragBand.swallowClick`), armed at the release only and dropped in the next
   task, so an Escape held past a second still swallows its one click while the next real press (Archive selected) is
   not eaten. `data-banding` turns the row's text selection off for the length of the drag.
7. Archiving: the toast "N threads archived" with Undo goes up **with the answer**, not with the fold, so a list closed
   during the fold still says what went and keeps its Undo (a refusal is named in the same toast, `DragBand.notice`);
   only the rows wait, piling into one stack for 200 ms (`data-folding`, `--fold-index`), then `RowsFolded` takes them
   out and reads the page again. `prefers-reduced-motion: reduce` leaves the fold out (`DragBand.foldMillis` 0), not the
   notice. Nothing offers a permanent delete.
8. The page's one `#toast` (`role="status"`, polite, atomic) says the count once; its Undo runs the existing page action
   `thread.unarchive`, which takes the ids a batch restored (`threadIds`). No new table, setting, operation or stored
   state: the band's start and its base live in the island's model for the gesture, and `DragBand` is one class of rules
   plus the pointer stream, so the rules are unit-tested on their own.

## Left for later

- [ ] Record the feature in VISION.md as its own `◐` line with a `missing:` clause (plans rule 2, an owner-asked
      change); waits because this plan's lines and the ask row are the record of the work for now; starts with the next
      edit to VISION.md ^drgvsn01

## Lists a person puts in order

- [ ] Drag the accounts of a model's "Paid by" list into order: its rows are drawn in the accounts' own order with a rank number beside each, so the list has to be drawn in the chosen order first; starts when that list is next changed ^payrank7
- [ ] Drag the account chips of the status bar into order, next to their Move left and Move right: the chips sit side by side and the shared drag only knows rows under each other; starts when it learns a horizontal list ^acctchp4
- [ ] Lists that drag with a mouse but not with a finger (ordered lists in Settings, AI accounts, the integration queue, Workstreams, the context column, the rail's organize view, the backlog board, project bubbles): they use the browser's own drag, which touch screens do not start; each moves to the shared row drag when it is next changed, unless its rows can also be dropped outside the list ^htmdrag5
- [x] Scroll a long list while a row is held at its edge: on a phone a row cannot reach the far end of a list longer than the screen by drag, only by its menu or the keyboard; comes with the account cards of the usage popover, whose thread adds it to `row-drag.ts` for every list (a51bd7992adfe377, 7456ad2a194d8ccc, ef4106ce8e98a85c, 691eafb7b1455b6c, cd8b13ff6eba2ea5, fd5f35a37037bbef). ^edgescr6
- [x] Reorder an agent’s models and title models by dragging a row (f94007b4cdae). ^3fv08dnm
