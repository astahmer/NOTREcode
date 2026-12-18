# How should a saved view be renamed in a filter menu, on desktop and on a phone? (2026-12-18)

Owner, 2026-12-18: "the way we rename it's clunky to reuse the search bar". Rename this view put a field over the
thread search, away from the view's row, and closed the menu. Ran `ask-rephrased` (neutral need, nothing of ours shown)
with fresh CLI seats (Claude Opus 5.5, GPT 6.3 Astra, DeepSeek 4.1 Flash), then `replicate-best` on the agreed default,
then a visual council on the built result. The seats' answers stay outside the repository; this note keeps the claims.

## The neutral question (round 1)

A sidebar list of conversations has a filter menu where states and projects combine and save as a named view. Views
are listed in the same menu, one ticked when drawn; the name is generated at save time ("Unread · By title"). Views are
few (about ten), names short, renaming rare. How should renaming work on desktop (mouse, keyboard) and a phone (touch,
bottom sheet)? Which products do it well, what to copy and skip, the usual steps from trigger to saved name (empty
names, duplicates, focus afterwards), and one unexpected idea.

## Round 1, as the seats answered

1. All three seats: the name becomes a field **in the item's own place**, with the whole name selected; Enter keeps,
   Escape leaves, a press elsewhere keeps a valid name. No modal, no separate screen, no second sheet on a phone.
2. References named: VS Code explorer (F2, row becomes a field, error under it, focus kept), Chrome tab groups (bubble
   on the chip, name selected), Google Sheets tabs (double-click to field, duplicate blocked), Notion views (Rename in
   the view's menu), iOS Files (row becomes editable, Return saves). Gmail's Edit label dialog was the counter-example.
3. Steps they agree on: renaming never applies the view; trim, compare case-insensitively against the _other_ views;
   an empty or taken name keeps the field open with an inline message tied to the field; an unchanged name just
   closes; afterwards focus returns to the renamed row and the menu stays open, so the tick and neighbours stay seen.
4. Astra: inline editing has to suspend the menu's own type-to-select and dismissal while the field has focus.
5. Unexpected ideas: an empty name falls back to the generated one (Flash); rename the active view from the toolbar
   button that shows its name (Astra).

## Round 2 (the popover alternative)

A second round judged a small popover beside the toolbar button. Opus and Astra both said an in-place field is
worse _only_ when it fights the menu's arrow keys and type-to-select; with that solved, the row is the better place.
Kept from round 2: Enter that ends an input method composition must not submit; cap names (the toolbar button cuts long
ones); tie the error to the field for screen readers.

## References checked

1. GitHub Projects: Rename view lives in the view's own menu; the name edits in place and Return saves.
   https://docs.github.com/en/issues/planning-and-tracking-with-projects/customizing-views-in-your-project/managing-your-views
2. Notion: views are renamed from the view's own menu, next to its filters and sorts.
   https://www.notion.com/help/views-filters-and-sorts
3. VS Code explorer rename (F2, inline field, inline validation): _recall, not re-checked._
4. Chrome tab group rename (name selected, Enter or outside press saves): _recall, not re-checked._

## What we built

1. Each saved view's row has its own `⋯` with Rename and Remove, for any view, not only the one drawn; Rename turns
   that row into a field, in the menu that stays open, with the name selected. The `⋯` shows on hover or keyboard
   reach with a mouse and always on a touch screen. Save this view opens the new row the same way, so naming happens
   where the view lands.
2. The field is the menu's own input part, so hovering other rows no longer takes focus or picks a row by type-ahead;
   the other rows are disabled and dimmed while it is open, Clear filters waits unseen in its place, and the search box
   stays where it is.
3. Enter keeps the name and focus goes back to the view's row, with a keyboard ring apart from the picked tint. Escape
   leaves it and keeps the menu open: the menu's own Escape asks to close it, and that request is turned into leaving
   the name, since closing keeps a valid name and so saved the typing Escape meant to drop.
4. A press elsewhere keeps a valid changed name and leaves an invalid one in the field with its reason; closing the
   whole menu keeps a valid name and drops an invalid one.
5. A taken name (trimmed, case-insensitive, the view's own name excluded) says so as it is typed; an empty one only once
   Enter, Done or a press elsewhere asks to keep it. The reason takes the hint's line ("Enter to save · Esc to cancel"),
   at the same height, tied to the field with `aria-describedby`.
6. Names stop at 40 characters; from 30 a count shows beside the hint. Enter during an input method composition does
   nothing. The row's tip shows only when its name is cut.
7. Phone: while a name is typed the sheet is titled "Rename view", holds only its head and the field (short enough to
   sit above the keyboard), and its Cancel and Done leave or keep the name.
8. Not taken: falling back to the generated name on empty (an error that explains is clearer for a rare action),
   renaming from the toolbar button, and double-click to rename. The per-row `⋯` (Flash, Astra) and the compact phone
   sheet (Astra, Opus round 3) were added after round 3 at the owner's word; no council round has scored them yet.

## Visual council

1. Round 1: Opus 7 (it did not open the images: the prompt did not say to read them), Astra 8, Flash 7; median 7.
2. Round 2, after the hint wording, phone Cancel, inert rows dimmed, invalid names kept on a press elsewhere, the tip
   only when cut, one message line and the count: Opus 7, Astra 8.5, Flash 7; median 7.
3. Round 3, after the Rename view sheet head, the focus ring, Clear filters waiting, actions in the normal colour and the
   empty name shown on asking: Opus 8, Astra 8, Flash 7; median 8. Its layout-shift note (Clear filters, the error
   line) was taken after the round.
