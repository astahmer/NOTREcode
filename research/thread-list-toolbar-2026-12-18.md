# How should the thread list's toolbar be laid out in a narrow sidebar and on a phone? (2026-12-18)

Owner, 2026-12-18: "maybe we can reorder this properly and make it take the whole space". The row above the thread
search read `[≡ work] [Display] [Select] [📁+ Project] [New]`, five same-weight bordered boxes pushed to the right.
Ran `ask-rephrased` (neutral need, nothing of ours shown) with fresh CLI seats (Claude Opus 5.5, GPT 6.3 Astra,
DeepSeek 4.1 Flash), then `replicate-best` on the agreed default, then visual councils on the built result. The seats'
answers stay outside the repository; this note keeps the claims.

## Round 1, the neutral question

A narrow sidebar (280–360 px, a phone's whole 390 px screen) lists AI-agent conversations, with one row of controls
over a full-width search: a view picker (filters and saved views, shows the current view's name; daily), Display
options (rare), Select mode (occasional), Add project (rare), New thread (constant). Which products solve it, what to
copy, the usual layout, what changes on a phone.

1. All three named **Linear** first: the view name is a text button with a chevron that takes the free width, Display
   is one icon opening a popover, one filled create button on the right. Also named: Apple Mail and Notes (Select as
   an explicit action, compose where the thumb reaches), Things 3 (one strong create, an almost empty header), Notion
   databases (view name doubles as picker), GitHub issues (select mode swaps the row for batch actions).
2. Agreed: the picker is left-aligned, borderless, takes the free width and truncates only its name, never the
   chevron; New is the one filled control at the right edge, never truncated, icon-only when the row is too narrow;
   the boxes go (flat until hover); Add project is rare and leaves the row.
3. Split: all three would have moved Display, Select or Add project into the panel header's `⋯`.

## Round 2, the proposed default with our constraints

Constraints given: the header's `⋯` belongs to the docking system (shared by every panel, so entries there are hard to
find); the owner wants Select visible in the row; a phone already floats New at the bottom right.

1. All three kept the default `[view ▾ ── free width] [Display] [Select] [+ New]` and dropped their own `⋯` advice.
2. Drop the `≡` glyph before the name: it reads as a navigation drawer and costs width (Opus, Astra).
3. The hover fill hugs the name and chevron, not the whole free width (Opus).
4. No count on the picker: it competes for the scarcest pixels and its width jumps; counts stay on the menu's rows
   (all three).
5. At 280 px: the picker keeps about 96 px before New drops its word (Opus, Flash); the chevron sits outside the
   truncating name; tooltips carry the full name.
6. Add project… goes at the end of the picker's Projects part (all three).

## What was built (replicate-best)

1. Desktop: `[All threads ⌄]` borderless title taking the free width (min 96 px), Display and Select as boxless icons,
   `+ New` in the app's filled ink primary; under 15rem of toolbar New keeps only its plus.
2. Phone: the title and the two icons at 44 px; New stays the floating button.
3. Add project… is a row after More projects; it closes the View menu and opens the same folder picker under the search
   field (bottom sheet on a phone). Focus returns to the view title when the picker closes.
4. The View menu keeps opening beside the sidebar, top-aligned with the toolbar (owner's earlier decision), so it never
   covers the list it filters.

## Visual councils (same three seats, screenshots from Chromium at 1280 × 800 and 390 × 844)

Each round also scored the saved views' `⋯` (Rename / Remove), the compact phone rename sheet and the Remove toast.

1. Round 4: toolbar and actions Opus 7, Astra 8, Flash 7 (median 7). Fixed after it: the picker sliced across the
   search field; Remove sits after a divider in the danger ink; Undo emphasised. All three chose a small popover
   over a second sheet for a phone's `⋯`; it keeps the sheet unblurred and highlights the row that owns it.
2. Round 5: Opus 7, Astra 8.5, Flash 7.5 (median 7.5). Fixed after it: the phone title was 13 px (the `md` token)
   and below its section heads, now 18 px semibold; phone icons in the full text ink; the picker hung 20 px below the
   search (its trigger's line box), now 4 px; the phone `⋯` popover keeps 12 px off the screen edge; the phone rename
   field lines up with the row text. The focus rings the seats saw came from the capture's Escape presses (keyboard
   modality), not pointer use.
3. Round 6: Opus 7, Astra 9, Flash 8 (median 8, the bar). Taken: the toast reads `Removed “name”`.
4. Built after round 6: a phone's section heads ("EARLIER") are 13 px semibold muted labels, no larger than the rows,
   under the 18 px title (Opus, Astra); a toast that offers Undo stays 8 s, holds while the pointer or focus is on it
   and gets its whole time again when they leave, and Ctrl/Cmd+Z outside a text field runs its Undo (Opus, Flash).
5. Round 7: Opus 8, Astra 9, Flash 7 (median 8).

## Left open

1. Hide the greyed "Save current view" until there is something to save (Opus, Flash, round 6): not taken; the owner
   decided earlier that Save stays greyed with its reason.
2. Fold the panel's "Threads" header into the toolbar row (Opus, round 6): the header belongs to the docking system,
   shared by every panel.
3. A folder icon instead of a second magnifier in the picker's field (Astra); no divider in the two-item popover
   (Opus, Astra).
4. Round 7: three ways to start a thread on desktop (title bar compose, tab `+`, New) (Opus); the toast's left edge
   matches nothing and could show its shortcut (Opus); folder paths truncate their tail (Opus); a phone's icons end
   short of the search field's edge (Opus); Display and Select need tooltips and 40 px targets (Flash).

## Revised by the owner (2026-12-19)

The owner found the left-hand View trigger odd, since its menu opens right of the pane, and disliked the filled New
and Add project buried in the menu. The toolbar now reads `[+ New] ── [Add project] [Display] [Select] [All threads ⌄]`:
New is a ghost button, Add project a folder-plus icon opening the same picker, and the view's name sits last beside its
menu. The View menu no longer lists Add project…. Checked in Chromium at 1280 × 800; no council round.
