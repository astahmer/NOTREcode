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

- [ ] The thread list and the open conversation start before the other islands of the page, so a second tab shows its rows as soon as their data is there ^t7mq2vxa #web waits:rspstrt4
      Measure first: on a scratch home the list shows in about 250 ms (`verification/bench/tti`), so the before and after need a home shaped like the owner's under load, the start case of the load check. The seam is there: the page's `HtmlScheduler` runs fiber work by priority (`Effect.yieldNowWith(-1)` runs first, above 0 runs only when nothing else waits), so the list and the conversation can start ahead, or the slot islands behind, without a scheduler of our own. A fiber an answer resumes joins the queue at 0, so this moves the list's first request, not its answer's turn (read in `@effect/ui` `HtmlScheduler.ts`, 31 Dec).
- [ ] Answers that arrive together while the page starts cause one redraw of the shell, not one each (about 60 redraws today) ^k3zr8wpd #web waits:rspstrt4
      Measure first, on the same start case. `@effect/ui` already draws once per microtask (`kernel.js` `wake`); each answer is its own browser task, so each draws. Its `mount` takes a `schedule` option, so the page could gather the redraws of the first seconds into one per frame without a fork (read 31 Dec, not tried).
- [ ] Opening a long thread reads the turns it shows, not all of them (`threads.turns`, 678 KB) ^n6yb4hcs #web
      Measured 31 Dec, `node verification/bench/rail-turns/turns.ts --messages 5000` (linux-x64, load 99): 2 500 turns weigh 909 766 bytes, 364 a turn, with the message ids already gone; `work` is 331 393 of it, `label` and `preview` 136 945 each. Cold read 497 to 621 ms. Needs a decision first (megacook): the Messages list filters every turn by its words on the page (`MessageRows.matching`) and the rail's card shows them, so a read of the shown turns alone moves that search to the server, or the words come in a second read after the marks.
