---
work: plan
id: c0nmkbgg
workstream: rcjhw814
short: Responsive
audience: internal
---

# Every page stays useful on a busy machine

Owner ask `xmatct9e` (2026-12-24): the AI accounts page still said "Loading accounts…" after more than a minute; make sure this is solved for good.
The owner asked for agents and a council to decide. Order agreed by two council seats on 2026-12-24 (Opus 8/10, Astra 8/10) and by the orchestrator; the
owner may veto. The decision is in [09-decisions](../09-decisions.md), the sources in [the research note](../../research/responsive-under-load-2026-12-24.md).

## What "solved" means

- A page seen before in the same browser tab draws what it last held at once, and says that it is refreshing or not up to date. The tab keeps the last
  128 answers, so a page not opened for a long time can still start empty.
- A sent message is kept and shown as accepted within 1 s, on the page. The agent's answer still takes as long as the agent takes.
- Work in the background can no longer stop the server for seconds: the longest stop is 2 s, and an answer that needs no database comes within 300 ms
  for 95 of 100 calls and 1 s for 99 of 100.
- A check fails when one of these is lost.

It does not mean that nothing is ever slow. A first visit still waits for the server. A Mac that has no processor time or memory left slows every program
on it. The numbers above are targets; none is met or proven yet.

## What was measured

Read only, on the owner's server, 2026-12-24.

| What                                                    | Figure                                                                             |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The account list, once the server runs it               | 1 to 12 ms                                                                         |
| The same call, slowest of that hour, waiting included   | 16.2 s                                                                             |
| Time the server answered nobody                         | not known. 403 s of 15.3 min and 32.8 s of each minute were reported, and withdrawn |
| Likely stops in the first 196 s after a start (15:21)   | `runs.list` one call of 4.5 s, run recovery 3.1 to 6.0 s, `messages.list` 0.4 to 1.8 s each, dozens |
| Share of the server's one thread spent in the database  | 12 to 79 % in five samples, median 55 %; 4 and 32 % in two after the 15:21 restart |
| A page of 100 messages from disk holds the server       | 12.8 ms; 0.9 ms when another thread reads it (script trial by thread 7452629d)     |

The withdrawn figures counted every gap of 0.25 s without a finished call as a stop, and an idle server has such gaps too. The council saw them when it
chose the order. The likely stops above are gaps that ended together with a call, so that call probably held the server; it is not proven. The watchdog
and the load check measure stops directly and replace all of these.

The page was empty for two reasons. The server probably stopped for seconds at a time: every database call runs on the one thread that also answers pages.
And the page made it worse: it drew nothing until two calls had both answered, and started both again at each account change. Which call waited at 14:14 is
not known: the traces kept start at 14:26.

## Installed server response times

- [x] The first page of the installed server recovered after the message lookup by correlation ID began using its index. At one request per second, 483 of 2,464 responses took over a second on 24 December 2026. On 25 December, builds containing `3681ffe9d6fc` saw 2 of 1,779 over a second in a quiet half hour and 2 of 1,775 in a busy half hour. These observations do not isolate the effect of the lookup change. Orchestrator mail `a763ed1b` ^s1wpages
- [x] Workspace removal now deletes the folder in a separate process so the server’s file reads can continue (`d6fb918148a5`). During deletion of 21,000 entries on an Apple M4, the longest file check in two runs fell from 874 and 1,801 ms to 2 and 9 ms. Orchestrator mail `bb606cbb` ^wsrmp00a

## Order

Step 1 is built: the AI accounts page draws the accounts the tab already holds, reads the list alone, finishes a read before it starts the next, and offers
"Try again" when the first read fails. It lands alone. The steps left, in order; 5 and 6 do not wait for 4:

- [ ] Step 2, watchdog: the server records each stop of its main thread in a small store of its own, with what was running when the stop began, its own time apart from its waiting time, and the machine's load. The trace store keeps about 16 minutes, too short to look back. It names a database statement by its text, never its values, with a switch and a measured cost (from xmatct9e) ^rspwdg2a #internal
- [ ] After step 2, a stop that never ends: the watchdog writes a stop once it is over, so a server stopped while held leaves nothing. Another thread or process has to see it. Decide once the watchdog has recorded a week on the owner's server (from xmatct9e) ^rspend8h #internal
- [ ] Step 2, load check: extend `verification/bench/interactive-under-load` into a check with limits, run on a fleet host with a scratch home, never on the owner's server. See "The load check" below. Record the "before" first (from xmatct9e) ^rspchk2b #internal
- [ ] Step 2, the first minutes after a start: a second case of the load check, on a home shaped like the owner's. See "The start case" below (from xmatct9e) ^rspstrt4 #internal
- [ ] Step 3, file work, only if measured: file reads and deletes share four threads by default (`UV_THREADPOOL_SIZE`), and deleting a workspace may fill them all. Measure on the fleet, then decide (from xmatct9e) ^rspfsq3c #internal
- [ ] Step 5, sending: keep the message, its key and its attachments on the page before anything is uploaded, and show queued, accepted and started apart. ^rspsnd5d
      A message that was accepted stays accepted when the agent fails to start (from xmatct9e). Also measure, on desktop and at phone size, the time from the press to the visible waiting card when a message is sent while a command runs, and name what the page waits for: one reading each on the live server on 24 Dec (version 5dede4fbf048) gave 5.5 s on desktop (9.5 s before) and 16.2 s at phone size (13.4 s before), while the server accepted the message in 14 ms; the cause is unknown. That measurement and its cause are with thread b544419f since 24 Dec, which times every action from press to result
- [ ] Step 6, the other pages: use the pattern of step 1 wherever a view says "Loading…", starting with the status bar's accounts and the account settings and rules. Correct the outdated comment on remembered answers in `packages/transport/src/client.ts` (from xmatct9e) ^rspvws6e
- [x] First of all (orchestrator, 24 Dec, ahead of the AI accounts page): the thread list draws its rows as soon as `threads.list` answered, 7 to 65 ms in the stored traces, and fills in what each thread is doing when `threads.facts` comes. ^rsprws2n
      Until then a row stands in the section this device last saw it in, or in Earlier when it never saw it, with a ring that says "Not checked yet"; after 300 ms the foot of the list says "Checking status…". On main since 24 Dec, `e3084a51058f`; not measured again on the owner's server (ask xmatct9e)
- [ ] The "Not checked yet" mark of the thread list: at 8 px and normal density its dashed ring reads like small crop corners and is hard to tell from the normal ring (both reviewers and the orchestrator, 24 Dec). Look at it on a high-density screen first, then decide whether it needs another shape (ask xmatct9e) ^rspmrk2f
- [ ] The AI accounts page says how old the shown accounts and quotas are while it waits, e.g. "Waiting for the server… last read 3 min ago" (both reviewers, 24 Dec, scores 8 and 9; ask xmatct9e) ^rspagt4k
- [ ] No page read waits for another machine: the thread list draws its sections only once `threads.facts` answered, and that read asks every fleet machine for its whole process table to fill in a job count. ^rspfct3a
      Measured in the stored traces of 24 Dec, 16:54:46 to 16:55:31, four facts reads of one page took 16.4, 4.4, 2.5 and 2.8 s, 20.7 of 26.2 s of it in `processes.list`; the first waited 14.6 s for one machine while the other answered in 0.1 s. A machine already read answers from its last table and is read again beside it; one never read gets a short wait, then its processes show as unknown. Built on the held table of `waste-placed-file` (ask xmatct9e)
- [ ] What else kept the thread list grey at 16:55:25 and 16:55:33, after its first facts read had answered at 16:55:03, is not known: the server side shows no single read that long. Find it in the browser, with the load check's page probe (ask xmatct9e) ^rspgry7b
- [ ] The cards beside a thread draw as soon as each is ready; a slow or failed one holds back none of the others. ^rspcrd6s
      Measured in the stored trace of 24 Dec, 16:55:40: twelve of fifteen cards were ready within 0.2 s and the page got its answer after 5.3 s, when the slowest ones ran past their limit; their reads went on behind it for up to 23.6 s, 22.3 s of that waiting for `jj`. Built, not landed. The work board read twice at once is solved by `f637e2e9e0e9` of the repeated-work stack: the questions list no longer reads the board. The context meter is not part of it, thread 7f7b315b has it (ask xmatct9e)
- [ ] The Branch map's counts are read once per repository, not once per thread: every thread's folder is its own key today, so each opened thread runs the same `jj log` reads. After `fdbb2c69e658` (reads the history without recording the working copy), which changes the same lines (ask xmatct9e) ^rspbrc7n
- [ ] The bands above the composer show each as it is ready. Asking the cards beside the bands is live, yet `ui.threadBands` stays slow: on a busy server the line often waited the whole 5 s cut-off, and the cards were the last part. One band may take 5 s before it is left out (ask xmatct9e) ^rspbnd4s
      Decided (orchestrator's decision, 2026-12-28): the bands and the context cards are two parts of `ui.threadBands` (`part`: `bands` or `cards`; omitted, both), and the page draws each as it answers. A card still reading is a quiet count, `<title>: still reading`, the first of the line's counts and the first to leave it, so the queue stays the last count the line keeps. A card that needs you leads the line, and the bands keep their order among themselves, so the line's own button keeps its place when a card joins. A band change re-reads the bands only: a card refreshes on its 30 s clock or at turn end. Next: count again once this is live.
- [x] Show each count whole or leave it out whole beside a request. At 390 px, “2 automations” needed about 84 px in an 80 px box (cascade 610f4c51003071bf). The open phone list should name a card still reading in place of “Thread context”. (ask xmatct9e) ^rspcnt7k
      DECIDED (28 Dec, orchestrator) The last count gets its own width. Earlier counts wrap out of sight and the request can shorten with an ellipsis.
      Proof: a7e15ecaa4634c36 showed “Thread context” and a173abbdb3fe8787 clipped 4 px. The fixes passed the strip and line tests (521e1afe8a637840) and all ten desktop and phone cases (a4b280a81eedb3e3), including the open list.
      Resume here for rspbnd4s after the orchestrator reviews the matching pictures. Hand over only after approval. Measure again once live and allowed.
- [ ] The Changes card waits at most one second in all, not one second per repository: a project of several repositories reads them one after another, so with `jj` busy in each, three take three seconds (read in the code, not measured; ask xmatct9e) ^rspbsy2r
- [ ] The box test of a thread to land (`apps/web/test/view-boxes.system.test.ts`) does not wait for a timed re-read: it takes 50 to 53 s on cascade, and on 27 Dec it was red once on m1 under load (run 0249928a1fe9f590): the Landing card was not in the phone's sheet within 45 s. Probably the card comes only with the page's 30 s re-read, and one lost read passes the limit; not proven, main alone not timed ^rspbx7wt
- [x] The Land button of a thread's Changes card shows a readable arrow: beside the title it drew the icon in the grey of plain icons on its black fill, so it looked disabled while it was not. An icon-only main verb now takes its button's own ink, and sits in the middle of a phone's wider target. ^rsparw3k
      Proof: `apps/web/test/view-boxes.system.test.ts`, light and dark, at rest, under the mouse and focused
- [ ] A thread's branch state, changes and diff answer without the long wait. `workspaces.changes` live: seconds on average before its repair (`b5d9438f51de`: other workspaces' writes no longer drop its kept answer). On 27 Dec two traces showed it: a wait behind another `jj` recording. That wait is now 1 s (landed). Next: count once live; `workspaces.status` and `reviews.threadDiff` keep nothing (ask xmatct9e) ^rspwsc6h
- [ ] Six places wait for another machine, the network or a program before they show anything, although their main part could show first (found by thread de2fce13 by reading code, none measured): ^rspsx6pt
      `harnesses.ts:185` and `:397` (this machine's CLI rows wait for the fleet), chat-bridge `channels.ts:116` (the chat platform's channel names), `review.ts:260` (the diff and its comments wait for each other), `settings-accounts.ts:186` (the accounts wait for login detection), ai-accounts `status.ts:199` (only on a refresh). Measure each first, fix only where a person really waits, and send the orchestrator one table: place, wait before, wait after or why it was left. After `^rspbnd4s` and `^rspwsc6h` (orchestrator, 24 Dec; ask xmatct9e)
- [ ] After step 6, a copy on the device, so a page opened in a new tab is not empty either: only listed fields, never secrets, with limits on size and age. t3code's are the model: 256 rows, 32 MB, 30 days (from xmatct9e) ^rspdev7f

Step 4, the database off the server's main thread, is paused (orchestrator, 2026-12-24) and may not come: faster queries took most of the database's
share of that thread, 2 to 33 % in five samples after them, with unequal work. Thread 7452629d holds it as `^dbrdc5w1` in
[database-speed](database-speed.md) and decides on ten samples a side; the watchdog and the load check give numbers for it. If it is built, the council
asks four things of it: room kept free for a person's reads, writes of a person ahead of background writes, background queues with a limit, and short background transactions.

Two causes found on the way have their own lines and owners: a setting read live no longer rebuilds the plugins (`^6pd9k1dg`), and stops not
traced yet (`^w4kz7mqr`, sized by the withdrawn method), to measure again once the stall fix `2825dd15d823` is live.

## The load check

- Three probes under the same load: a call without database work, a small read from a cold file, and a message accepted on the page. One more case holds
  a query that never ends.
- Limits: the call without database work answers within 300 ms (95 of 100) and 1 s (99 of 100); no stop over 2 s; the message shown as accepted
  within 1 s. The first measured "before" may change a limit, with its reason written here.
- It reports the main thread's stops (median, slowest 1 %, longest, seconds per minute), reads and writes apart, with the machine load beside each run.
- Database thread off and on, on the same data, in alternating order. An answer already in memory may take at most 0.5 ms longer.
- A cold run reports the bytes read from disk and is refused when the file was not cold.
- What moves next: if the call without database work still misses its limits once the database is off the thread, background work is reduced while a
  person waits. If only the cold read misses, more reads move.
- It measures a server that has been running for a while. The first minutes after a start are heavier and need a case of their own, on a home with long
  threads.
- The numbers are checked once more on the owner's Mac, read only, because the fleet has other disks.

### The start case

Sizes to seed, read from the owner's live file on 2026-12-24 by thread 7452629d (counts and bytes only):

| What                                       | Half are under | 90 of 100 under | 99 of 100 under | Largest |
| ------------------------------------------ | -------------- | --------------- | --------------- | ------- |
| Runs per thread (809 threads, 21,499 runs) | 3              | 63              | 267             | 3,379   |
| Messages per thread (1,053 threads)        | 246            | 2,016           | 8,574           | 73,515  |
| Input of a run, bytes                      | 537            | 753             | 865             | 1,090   |
| Parts of a message, bytes                  | 774            | 4,379           | 19,913          | 47,687  |

- 200 children with 50 or more runs each, for the sweep that reads the newest runs of every stalled child.
- Threads with unread messages: one recovery pass read 363 message lists and 38.2 MB (replayed read only), and the 15:21 start made three passes.
- Compare the recovery fix `perf/recovery-pass-others-only` (9966b1e71714) with its parent `perf/thread-reads` (4f8f8bb35984), not with main, or the
  parent's own gain is measured too. Compare the sweep fix e132b97e4078 (on main) with its parent.
- The `runs.list` call of 4.5 s could not be read again; the largest found since are 0.5 to 1.3 s. These sizes alone may not reproduce it, because
  other work ran at the same time.

## Not now

| Idea                                        | Why                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A larger database cache                     | 2, 16 and 64 MB gave no difference that repeats                                                            |
| Mapping the database file into memory       | Slower on the real 3.9 GB file from a cold disk: 77 → 404 ms and 195 → 303 ms                              |
| A server only for pages                     | It still waits for the same database; look again if step 4 is built                                             |
| A full copy of the data in the browser      | Much larger than the problem; the device copy covers opening a page                                        |
| One process per plugin                      | Large change; the watchdog says first whether plugins cause the stops                                      |
| Lower priority for agents by `taskpolicy`   | It slows the agents all day; not measured                                                                  |

## Open work from the December 7 list

- [ ] **NOT STARTED** Read the chat while typing on a small screen with a tall stack above the composer (r17.13) — ⚠ never checked on notrecode; no plan row (§4) ^bbyj6vah
- [x] Phone replay as a video transport with a settings sheet (r39.2 follow-up). Verified on main `ada466b5` with `d0d6e1c48c56` in its history. All 9 tests in `apps/web/test/scrubber.effect.test.ts` passed. The existing 390 px check in `apps/web/test/multiplayer.system.test.ts` covers the single row and opening the sheet and Who picker. It was not rerun. ^0gxmz0f6
- [ ] **NOT STARTED** Look again at how the phone PIN is stored — agent follow-up 2026-12-23, not an owner ask; from the review of PR 113 ^pt6w40hr
- [ ] **NOT STARTED** On a phone the thread card has a visible way in, not only a long press — left from the owner's ask of 2026-12-23 ("i guess we can get rid of the tooltip?"), [plans/17](../17-verification-debt.md) TL4; council rounds 2 and 7 removed the row's visible button as noise, round 2 of 2026-12-24 asks for one, so settle that first; owner of the work: thread:12556da8-8b5a-4bc5-a9ba-f6092e1c816d ^ph7cardk
- [ ] **DEFERRED** On a phone, a page left over from an older build has no Threads button in its bottom bar until the reload. Waits because the reload brings it back (orchestrator, mail 42615014: record, do not build). Starts again when someone meets it, or with the next work on the phone's bottom bar ^phthrbtn
- [ ] **DEFERRED** On a phone the round New button (`fab` in `apps/web/src/web/shell/phone-nav.ts`) covers the ends of lines in every list under it. Compare hiding it while the list scrolls down, or a place in the bar, with Gmail and Slack, and check that the last line can be scrolled above it. Seen on What's new by three council seats, 2026-12-27. Waits because the orchestrator asked to record it only (mail bab2063b). Starts with the next work on the phone's bottom bar ^phnewfab
- [ ] **NOT STARTED** The 390 px scene layout probe from #207: fix the seven scenes over their frozen ceilings (backup-*, comments-*), then take it out of quarantine; revision on `keep/pr207-scene-probe` — ask 29xgrap4 ^sc4np7ke

### Earlier decisions

- OW10. Read the chat while typing on a small screen — r17.13 (2026-12-04), `DECIDED` (check notrecode first)
