---
work: plan
id: wbthbrd2
workstream: rcjhw814
short: Threadboard
audience: internal
---

# Thread list: a board view (ask00060, b:v8fn)

> **Removed 2026-12-28** (ask 6j96hjjn, tbrowang: "remove the view too nobody use this shit"). The columns, the drag,
> `Display › Layout` and the `layout` address key are gone; an old board link opens the list. The state groups the list
> itself draws stay (`plugins/threads/src/ui/state-groups.ts`), and so does the column kit, which the Backlog board uses.
> Everything below is the record of what was built.

Second way to read the thread list, modelled on the Backlog panel's board (Linear's board, GitHub Projects, Notion's
board view: one lane of columns, a card per thread, a drag between columns, `Display › Layout`).

1. View option: `Display › Layout: List | Board`, kept in the address per panel (`p.threads.<panel>.layout`), so two
   panels of the kind keep their own view. Board draws the state grouping's columns whatever `group` says.
2. Columns, the list's own names: Needs you, Pinned, Running, Waiting, Earlier. Only the `Archived` view adds Archived
   (its only column there), exactly as its own section does today.
3. Every column always draws (a column is a drop target), with its count; an empty one says so in one line.
4. A card is the list's row: same title, state mark, age, `⋯` menu and keys (P/E), so nothing is drawn twice.
5. Drops run an existing command only: onto Pinned = pin, onto Earlier = unpin (a pinned card), onto Archived = archive,
   out of Archived = unarchive (`threads.mark`, `threads.archive`, `threads.unarchive`). Running, Waiting and Needs you
   are computed: no drop, and while dragging each says so in the column.
6. Keyboard and menu: the card's own keys and its `⋯` menu already run all four, and the drag is only a second path;
   a drop plays the same message the menu plays (`MarkThread`, `ArchiveThread`, `RestoreThread`).
7. Width: a column is 296 px; on a phone and in a narrow pane one column at a time (86 % of the lane, scroll snap) with
   44 px targets. The lane scrolls sideways, so a 340 px panel shows one column and the next one's head.
8. Reuse, never copy: the lane and column presentation moves to `@notrecode/web-plugin/board-lane` with its kit entry,
   and the Backlog board draws it from there; the list's shared `threads.list` page and sections stay the one source.
9. The board's drawing lives in the thread list's own island chunk; the page's first load (`bundle-size.ts`) is
   measured before and after on one host.

## Done, 2026-12-27

- The plan itself, in `plans/work/thread-board.md`. "One board lane and its columns in the kit" put the lane, the columns,
  their header, count and carried state in `@notrecode/web-plugin/board-lane`, with its kit entry, and the Backlog board
  draws it from there rather than a copy (`tooling/tree-rules/test/kit-reuse.test.ts` green).
- "The thread list as a board": `Display › Layout: List | Board`, the view kept per panel in `p.threads.<panel>.layout` so
  two panels keep their own; `thread-board.effect.test.ts` and `thread-list.effect.test.ts` green.
- "Carrying a card between the board's columns": the drop, its menu and its keys, one message for all three; a column that
  takes none accepts no drag at all, so the browser itself shows the no-drop cursor; an archived card dropped on Pinned is
  refused ("Unarchive it first", one drop is one command), and a column that would take the card says what the drop does
  in the command's own word (`thread-board.effect.test.ts` green, run `6f48e38b72952373`).
- "The list and its board as pictures": the Threads panel moved to the main area with its own menu, five columns side by
  side at 1920 px — Needs you 2, Pinned 3, Running 2, Waiting 2, Earlier 51 — then the same at 390 px and in dark; the
  Display menu open on its Layout row; and the lane scrolled to its end for the board's Show older. On today's main the
  same file shoots the list, which is the before picture (runs `b0e18ded59e9063d` there, `b7149a015a61f19d` here).
  Running's two cards are runs at work (a thread made in a folder whose shell command does not return for two minutes); the
  rest are ordinary threads, and 61 of them put a page of thirty behind the board's foot.
- "The board with a pointer": a real pointer drag from Earlier to Pinned lands, a drag onto Running changes nothing, the
  columns' words are read mid-drag, a card's top does not move while one is carried, a board just opened stands at Needs
  you, a narrow pane keeps one column at a time at 86 % of the lane, and a panel whose Group is Project still draws its
  columns from Display's Board (runs `2b74bb60f8fe6f82`, `f755547d438c0b2e`).
- First load, one host (eve): entry 1 677 → 1 680 B gz, initial 415 599 → 415 691 B gz, budgets 92 400 / 421 900
  (measured on main and on this line before the review rounds; the board's own drawing is in the thread list's island
  chunk, which loads when the panel draws).

## Second review, 2026-12-27 (r3)

Four faults, each fixed with a test red first (`thread-board.effect.test.ts` red `2a3a5dd14ae593e2`, green
`78debd5e719ca024`; no gate at all, the fold test is red `204c3db053ed20ea`).

1. One derived grouping. `readGroup(model)` answers `state` while the board is drawn, and everything that branches on the
   grouping reads it — the sections, the rows, the subagent rows, the folds, the footer's reading line and the page
   request (`aboutProjects`). `model.group` keeps the person's own choice, so List draws the grouping they left, and the
   address keeps naming it. Board picked while Group was Project drew five empty columns before this.
2. The board reaches what the list reaches. Every column draws `groupItems` (Earlier keeps its Done sub-group), and a foot
   under the lane holds `listed.extras` (orphan and draft groups, drawn by the list's own `extraGroup`) and the page's end,
   drawn by the same `pageTail()` the list uses. Choice: the foot **presses**, never watches — it sits under the columns
   whatever the lane shows, so a sentinel there would read every page at once; a person presses the list's own "Show older"
   (`#threads-older`, one id, one read, every column fed). Before the first read no column says "Nothing here": the quiet
   skeleton holds each empty column's place and the lane carries `aria-busy`.
3. Folds are the list's. The board has no fold control, so `sectionFolded` answers false while the board is drawn: folding
   Running in the list used to take a working parent out of the drawn roots and put its subagent back as a card of its own.
4. The word of a drop stands in the header row, right of the count (`boardLane.says`), so nothing under it moves when a
   drag starts; the empty column's own line stays "Nothing here" at rest, and "A run sets this, not a drag" appears once,
   only while a card is carried.

## Owner's round, 2026-12-27 (question 03f0a537)

One change, in the owner's words: "we might want a quick icon somewhere in that panel to quickly switch it tho". The head
now carries it: one icon button just before Display, running the same `ChoseLayout` message and the same address key
(`p.threads.<panel>.layout`) Display › Layout writes, so the two ways are one setting and the menu entry stays. Its name
and tip say the press and not the state (`Show as board` / `Show as list`), it is the ui-kit button at the head's own
measurements (`headButton`/`headIcon`, 44 px on a phone through the list's `phoneTargets`), and it stands in the head's
one flex line at 390 px without pushing another control out. Its icon is lucide's `rows-3`, the pair of the `kanban` the
board already had. One test (`thread-board.effect.test.ts`, red `eee520109114aff1`, green `5e46ba1c93caa622`): grouped by
project, one press draws the board, the label says what the next press does, a second press returns the list with the
person's own grouping still there.

Also closed: a column's `aria-label` names the count its header shows (`entry.count`, not the rows drawn), which was the
line `^tb8nmbx3` from the review before the owner's.

Pictures of this round: `.tmp/thread-board/2026-12-27/r4/` — the head before the icon (today's main) and after it, the
board's head, list and board at 1280 px and on a 390 px phone.

The round before: `.tmp/thread-board/2026-12-27/r3/` — the five-column board, the phone, the drag in light and dark,
the Display menu on Layout, and the board with more threads than one page showing its Show older.

Not done: the in-flight drag picture still dispatches `dragstart`/`dragenter`/`dragover` with a `DataTransfer` (Chromium
starts a native drag only from a gesture it sees itself); the landings themselves are real pointer drags.

## The head's switch removed, 2026-12-28 (ask r70m6fgt)

"ok remove it, it's stink and alex aprove it" (tbrowang, who says astahmer agrees). The head's one-press icon and its
`rows-3` mask are gone; `Display › Layout` is the one way between List and Board. The head still keeps Select's width
before the first row arrives, so Display does not move under a press (`thread-list-head.system.test.ts`). The lost press
below is a fault of the removed button, so nobody needs to look for its cause.

## The press that does not switch, 2026-12-27 (bounded task from claude-code, reply 2869f434)

Five fleet runs on `plugins/threads/test/thread-layout-toggle.system.test.ts`, and the cause is not found. What each run
settles:

- The press works in the sidebar where the list opens: press, board, press, list, at 1280 and 390 px (`4b3f150a641c6776`).
- It works in a Threads panel moved to the main area with an empty list (`f126a411114cd2b2`), and with six invented
  threads after the panel's own two presses and one 400 ms read (`bafb9dee3c9c9ff9`); Display's rows open there too.
- Twice the same presses left the panel on the list: `57b1560364b24879` (no owner, six threads) and `fc9817e76eda7c78`
  (the same, opened as the owner). Both dumps read `layout:list`, `label:Show as board`, one island, one toggle, no
  board, nine rows in the list (`rows:0` there: the invented threads carry no message), island 449 px, no `[data-wb-panel]`
  above it, `search:?panel=p2&view=threads`, no page errors and no failed requests. The address carries no `p.threads.*`
  key, so `ChoseLayout` never ran: the press was accepted by the browser and reached no update.

The difference between the red and the green runs is timing alone: the reds pressed as soon as the head was on the page,
the greens read the panel once (400 ms) and pressed twice before. So the fault is a press lost in the window where the
head's button is on the page and the island has not yet taken it — being the panel in the main area is not what breaks
it, and no file or line is named because none is proven. What the next thread should do first: make the press land in
that window red on its own (a read that waits for the island, not a timeout), then read whether the button's node is
replaced by the island's first draw or the handler is bound later than the button is drawn.

## Work

- [ ] The title button in the thread list's head: its blue focus frame is cut off at the top when the keyboard reaches it. Seen 2026-12-28 at a 224 px sidebar, before and after the title repair (`1221566e51c`), so that repair did not cause it; other widths and the cause are unchecked. The lead put it off: "Record it as a work item, do not build it now". Starts with the next change to that head, or with slice U1 (shared focus styles) of [web-ui-quality](web-ui-quality.md) ^yan6w0j1
- [x] Dropped 2026-12-28, the switch is removed (ask r70m6fgt). Before that it opened the board with Tab and Enter and returned to the list with Tab and Space in the main area at 1280 px; `thread-layout-toggle.system.test.ts` passed both tests in run `71893fd58cb76035`, and goes with the switch. ^tbhdvrfy
- [x] Populated list before and after the icon, then board by the real button at 1440 and 390 px. Fleet 4e70589109e371ba and 76eca8fc88b85da0, .tmp/thread-board/2026-12-27/r6/. Before omits the switch on this line. ^tbhdsht2
- [x] Reserve Select's width so the first row cannot move Display under a press on Layout. thread-layout-toggle.system.test.ts red 3d1f89d33f160041 and 35729a5943fc7e5c, green 59aec01fd7621dde. ^tbpress2

- [x] ask00060 · Rebased onto batch 4 a2f0abe5ac5c. Keep archive folding and title status on both layouts and native card dragging on the board. Eve unit run 21704e5501325960 passed 28 tests. Browser run 3457a47839aef98a covers the toolbar, board and drag selection. ^tbb4rbs2
