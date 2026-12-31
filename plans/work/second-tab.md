---
work: plan
id: eejkfv8t
workstream: rcjhw814
short: Second-tab
audience: internal
---

# Opening a thread in a second tab

The brief of 2026-12-24 asks where the seconds go. Measured on eve with the page served over a local proxy and a shared machine under load
9 to 15, on the disk stack's build; the disk fixes themselves change nothing here.

- **The server is not the wait.** It answers most calls in under 50 ms. The page is connected after 0.7 to 1.6 s (2.3 s once), and its
  first thread row shows 1 to 3.5 s after that.
- **The page is busy.** It runs its own code 60 to 85 % of the time for the first 2.2 s, in many short tasks: about 60 redraws of the whole
  shell, each caused by one answer or one event.
- **The thread list waits its turn.** Its view first runs at about 1.2 s and its first row is drawn about 0.5 s later. The rows' data
  costs the server 4 ms; the page's fiber queue is first in, first out, so the list waits behind every other island that starts.
- **A long thread reads all its turns.** `threads.turns` answers with 678 KB of JSON (133 ms) when a long thread opens.

Largest expected effect first, none of them tried yet:

- [ ] The thread list and the open conversation start before the other islands of the page, so a second tab shows its rows as soon as their data is there ^t7mq2vxa #web
- [ ] Answers that arrive together while the page starts cause one redraw of the shell, not one each (about 60 redraws today) ^k3zr8wpd #web
- [x] Opening a long thread reads the turns it shows, not all of them (`threads.turns`, 678 KB) ^n6yb4hcs #web
  Built as the marks first, the words after (below). Measured 31 Dec on a 2 500-turn thread (the rail-turns bench with `turnsFilled: false`,
  linux-x64, load 21): 909 766 bytes for the whole read, 513 931 for the marks alone, 44 % less; a warm read takes 43 to 52 ms either way.
  Proof: `plugins/threads/test/turns.test.ts` "reads the marks without the words when asked, and the same rows otherwise" and
  `plugins/threads/test/thread-view-part.test.ts` "opens on the marks alone and reads the words once something shows them", both red
  before the change.

## The turns read, marks first (DECIDED, 2026-12-31, megacook)

The rail draws a mark for every turn, so a read of the shown turns alone would leave it blank; the words (`label`, `preview`, the work's
last words) are what weighs and what only the Messages list, the rail's card and its search need. So the page opens on
`threads.turns { words: false }`, which the database already reads without those columns, and reads the words with the next read: when the
Messages list opens, when a hand reaches the rail, or 2 s after the marks at the latest. Until then the list says "Reading your messages…".
A read label is never `''`, so an empty one means the words are not read; a failed words read keeps the marks and the next want tries
again. Every other caller gets the words as before.

Seats: Opus 5.6 and DeepSeek 4.1 Flash, two rounds (`.tmp/megacook/2026-12-31/turns-read/`). Round 1 both proposed this shape; round 2
scored it 8 (Opus) and 7.5 (Flash). Folded in: the hover trigger, columns skipped in SQL rather than on the wire, the not-read marker,
the retry after a failure. Declined: reading the person's own words first (the list also shows the answers' starts and last words),
a marker field in the answer (the page tracks each read it asked for), a read per hovered turn, a binary or columnar answer, a local copy
(rspdev7f), a search on the server, and an idle callback instead of the 2 s cap (the cap is from the timings above).

Known limit: the Thread statistics popover opened within those 2 s shows its turns without titles until the words arrive.

- [ ] Thread statistics, opened before the words of the turns are read, asks for them as the Messages list does (owner ask pkqzsgs5, drain d04b) ^2ks034y5 #web
