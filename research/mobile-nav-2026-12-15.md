# How should a phone find a thread and reach every view?

Owner, 2026-12-15: "the mobile version feels unusable right now, finding a thread is awful and we lack options to
navigate through the app."

## What a phone showed (390 × 844, 29 threads)

Captures were taken on a scratch instance and stay out of the repo.

1. The top was the desktop's strip of open panels: a "New thread" tab, then unlabelled icons (Threads, VCS), a `+`
   and a chevron. Most views (Usage, Storage, Inbox…) were only behind the `+`, whose name is "Add to the sidebar".
2. The bottom was the desktop's status bar: Layout, Upstream · 633, Update · 633 and a gear, 44 px tall, under the
   thumb, none of it a way around the app.
3. The Menu drawer held New thread, Command palette, the eight newest threads (no search), Pair WebMCP, Theme and
   Settings: no views, no inbox.
4. Each thread row carried two icons (Done and ⋯) that cost the title its width, and a thumb aiming at ⋯ hit Done.

## Ask (rephrased, three seats, no default named)

The prompt and verbatim answers stay out of the repo. Opus 5.5,
GPT 6.3 Astra and DeepSeek 4.1 Flash answered the same way without being led:

| Element               | Best reference (seats)                       | Verdict                                                      |
| --------------------- | -------------------------------------------- | ------------------------------------------------------------ |
| Navigation            | Slack, Linear, GitHub bottom bars (3/3)      | Copy: a fixed bar, 4–5 slots, icon + label; no drawer        |
| Plugin destinations   | Slack's You/More, GitHub Home shortcuts      | Copy: More lists every view from the registry, never the bar |
| Thread list           | Linear's state groups, GitHub's "reason"     | Already ours (Needs you, Active, Failed, Idle…); rows adapt  |
| Row                   | Telegram/Linear 56–64 px, whole row a target | Adapt: one action (⋯), the title gets the width              |
| Quick switch          | Slack "Jump to", header-title sheet (Opus)   | Next slice                                                   |
| Desktop chrome        | none of them draws tabs or a status bar      | Skip on a phone                                              |
| Triage "Next waiting" | Opus, Astra and Flash each proposed it       | Later slice                                                  |

## Round 2 (our default shown)

Round 2: Opus 7, Astra 8, Flash 6.5. First three to ship, in
order (3/3): the Threads list, the bottom bar with the desktop chrome gone, the More sheet. Changes taken:

1. **One search** (Opus): Search opens the palette, which already searches threads, views and commands; More drops its
   Command palette row. Flash wanted no Search slot at all; two seats kept it.
2. **A visible ⋯ on rows** (Astra, Flash): long-press alone is undiscoverable and iOS takes it for link previews, so
   rows keep ⋯ and lose Done.
3. **More must not bury the app** (Astra): the app's own rows (Notifications, Theme, Settings) come before the long
   list of views to add; the search filters the open panels and views.
4. Hiding the bar while the keyboard is up: Opus and Astra yes, Flash no; kept (Slack, Linear).

Left for the next slice: the header-title quick switcher, per-tab history and the iOS PWA back chevron (Opus, Astra:
blockers for a full score), one "needs you" count shared by the bar, the list and the switcher, "Next waiting".

## Change (slice 1)

1. `apps/web/src/web/shell/phone-nav.ts`: the bar, region `shell.phone-nav`. Threads and Inbox are places
   (`aria-current`, the inbox's badge); New, Search and More are actions. An absent plugin drops its slot.
2. The More sheet (`sidebar.ts`): a bottom sheet with the search, the open panels (each with its close), the rail's
   views, the app's rows, the projects, the other views and Organize rail…, then the status bar's items. The layout's
   rows live in docklayout's lazy rail-popovers chunk (`phoneMore`), drawn while the sheet is open.
3. docklayout `phoneSwitcher: false` drops the strip; the status bar and the thread header's Menu button are not drawn
   on a phone. The row's Done is hidden on a phone (it stays the row menu's first entry).

4. The sheet closes only for a row picked in it (`PickedSheetRow`): a panel the page opens at boot (a rail offer) no
   longer puts away a sheet opened in the first second. Opening it clears a layout popover's text (a folder's name), so
   the sheet never opens already filtered. Its loading placeholders are keyed, so the redraw as plugins register keeps
   the chunk fetch going. Zen mode hides the bar. A press on a form's button in the thread (Send, a comment's Add) keeps
   the bar hidden, so the bar coming back cannot move the button from under the press.

Proof: `apps/web/test/phone-nav.system.test.ts` (no `#phone-nav`, a strip and a status bar before; the bar's slots,
the sheet's sections, a view picked, a panel closed, the bar stepping aside for the keyboard after).

## Visual council (ours against shipping apps, sides shuffled each round)

Screens: our Threads list and More sheet against Slack's list and GitHub's Home, from their App Store listings
(the seats' prompts and answers stay out of the repo). Each seat scores the four sides; the table lists our two.

| Round | Opus list / More | Astra list / More | Flash list / More | Seat medians    | Folder       |
| ----- | ---------------- | ----------------- | ----------------- | --------------- | ------------ |
| 1     | 5 / 4            | 5 / 4             | 8 / 4             | 6.5 · 6.5 · 7   | `council-1/` |
| 2     | 6 / 5            | 7 / 5             | 7 / 8             | 7 · 7.5 · 7     | `council-2/` |
| 3     | 7 / 6            | 6 / 5             | 8 / 8             | 7.5 · 7 · 7.5   | `council-3/` |
| 4     | 7 / 6            | 7 / 6             | 8 / 6             | 7 · 7.5 · 7     | `council-4/` |
| 5     | 7 / 5            | 7 / 6             | 8 / 6             | 7.5 · 7.5 · 6.5 | `council-5/` |
| 6     | 7 / 7            | 7 / 6             | 8 / 8             | 7.5 · 8 · 7.5   | `council-6/` |
| 7     | 6 / 5            | 7 / 6             | 7 / 6             | 6.5 · 8 · 7     | `council-7/` |

After round 1: group headings on the sheet, one 48 px row shape and one icon column, 14 px rows, the list's own New
thread row removed (the bar's New is the one), the bar's current item in the accent, no hover tip on a touch screen,
the connection dot hidden in the sheet.

After round 2 (all three seats asked for grouped surfaces and chevrons; two for actions apart from destinations):

1. The sheet's groups are cards (raised surface, large radius), headings 13 px semibold.
2. A row that goes somewhere (a view, Notifications, Settings) ends in a chevron; Theme, Copy URL and the pairings act
   in place and carry none. The App card lists Notifications and Settings first, a hairline, then the actions.
3. The current open panel reads as the current row (semibold, the text colour), no longer as a link.
4. The sheet rises to 92 dvh, so the list's own search field no longer shows above it.
5. The list on a phone: 16 px titles, 13 px section heads in semibold, an 18 px state mark with a filled dot for a
   thread that waits, the unread count filled in the accent.

Not taken: the summary cards over the list (Opus; Astra advised against them for a 200-thread list) and a floating
compose button in place of the bar's New. The Inbox badge counts unread notices and "Needs you" counts waiting threads,
so they can differ (Opus): one shared count stays in the next slice above.

Round 3 closes the budget of three rounds under 8: the owner decides what comes next. What the seats still ask for:

1. The More sheet (Opus 6, Astra 5, Flash 8): the actions (Theme, Copy URL, the pairings) inside Settings, not on the
   sheet; coloured icon tiles; headings outside the cards; a Favorites (pinned threads and views) group first; no
   rows that repeat the bar (Threads, Notifications).
2. The list (Opus 7, Astra 6, Flash 8): one status colour (the waiting dot and the unread count both say "look"),
   larger bar icons, the row's ⋯ behind a long press or swipe, the action a waiting thread asks for instead of "Waiting
   for you". Opus would add summary cards; Astra would not.

## Rounds 4–7 (the owner: "keep polishing and make the ui/ux fast")

After round 4: the sheet is a full page with a large title; the views are one list; the App card comes last; a lone
open page is not listed; 52 px rows with 16 px labels and 18 px headings; New is a round button over the bar (hidden
while a thread is shown, where the composer is); a waiting row says what it waits for ("Approve shell.run", "Answer its
question").

After round 5 (all three seats: one flat list hid where the pinned views end):

1. The sheet: Pinned (the rail's views) on one card, All views on the next; Organize rail… reads Edit pinned… on a phone.
2. The list and the sheet on iOS's 16 px margins; 72 px under the last row, so the round New covers no row at the end.
3. A waiting row's one mark is its dot: the inbox's count is not drawn again in Needs you.

After round 6: section headings 18 px on the list. Solid tiles (round 7) scored lower than the pastel ones: the seats
read tints cycled by position as noise, so every tile is now one neutral tone, as the App card's are.

Round 7 ends the polishing loop at seat medians 6.5 · 8 · 7 (our list 6–7, our sheet 5–6). What the seats still ask for
needs a decision, not polish:

1. All views grouped by job (Work, Code, Account), not A–Z: a view declares no category today (`PanelKind`).
2. The row's ⋯ behind a long press: the row menu is anchored on the ⋯ button.
3. Summary cards over the list (Opus) against density for 200 threads (Astra, Flash).
4. Distinct glyphs for Agents, Clients and Access requests (one people mark today).

Speed on a phone (390 × 844, Playwright, `perf.mjs`; ms, tap to drawn; 4× CPU throttle / none):

| Action           | Before (4×) | After (4×) | After (1×) |
| ---------------- | ----------- | ---------- | ---------- |
| More, first open | 1231        | 6–59       | 1          |
| More, again      | 276         | 92–110     | 58         |
| New thread       | –           | 124–141    | 71         |
| Search (palette) | ~400        | 337–390    | 106        |
| Open a thread    | 300–550     | 551–930    | 338        |

The sheet's rows draw behind the closed sheet once the plugins have loaded, and the slide is 200 ms. Opening a thread
is the thread view's own render (the first row is a thread waiting on an approval); not changed here.

## Rounds 8–10 (the owner approved the three decisions above)

1. A view declares its job (`PanelKind.category`: `agents`, `work`, `code`, `system`, `people`; Other without one). A
   phone's sheet draws a card per job under Pinned, each with its heading over the card (iOS's inset groups), and each
   tile takes its job's tint, in Pinned too. Round 9 found Work too long (ten rows): the agents' own views moved to an
   Agents card.
2. A row's ✓ and ⋯ are gone on a phone: a long press (the shell's `row-press.ts`, 500 ms) asks the row for its own menu
   (`data-press-menu`) instead of opening the generic sheet, so the row menu opens under the finger.
3. Summary cards (Needs you, Working, Done) lead the list when two of them hold threads; a tap unfolds the section and
   scrolls to it. A card's section does not count itself again in its heading (round 9).
4. Views that shared a glyph each have their own: Agents, Subagents, Compositions, Operations, Clients, Access requests,
   Pools, AI accounts (round 8). Cards are rounded 12 px, with hairlines inset to the words between rows (round 9).

| Round | Opus | Astra | Flash | Median | Our list | Our sheet |
| ----- | ---- | ----- | ----- | ------ | -------- | --------- |
| 8     | 7.5  | 7.5   | 7     | 7.5    | 7/7/7    | 6.5/6/7   |
| 9     | 7    | 7.5   | 7.5   | 7.5    | 6/7/8    | 6/7/7     |
| 10    | 7    | 8     | 7.25  | 7.25   | 6/7/8    | 6/6/7.5   |

Round 10 holds at a median of 7.25: the polish loop has stopped moving the medians (7 to 7.5 since round 5). Still
asked, not done: saturated tiles (solid ones scored lower in round 7), a roomier filter row over the list, icons on the
summary cards, one search instead of the list's field and the bar's Search (Opus); live counts on a view's row
(Runs · 3 running); "Approve shell.run" in words a person reads (a tool declares no label for its wait).
