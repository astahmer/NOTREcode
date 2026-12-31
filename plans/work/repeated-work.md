---
work: plan
id: r3pwrk24
workstream: rcjhw814
short: Repeats
audience: internal
---

# Work done again for nothing (2026-12-24)

Owner's ask em3p4h8g. Counts are the live server's own totals for the clock hour named (10 h is 10:00 to 11:00 on 2026-12-24); times are summed waiting, not CPU. `last: "1h"` is rounded down to the hour, so it covers one to two hours: ask with `since` and `until`.

- [x] Ask lookups that arrive together share their reads of the work files (WH39) ^r3ask5hr
- [x] A counter anyone can read (`analytics.repeats`): the same operation, input and caller with the same answer within 1, 10 and 60 s, with the time and bytes it cost; off by default (ask em3p4h8g) ^r3pct7wn
- [ ] The counter sees operation calls only: the same git or jj command, file read, test file or typecheck done twice on two machines is not counted yet (ask em3p4h8g) ^r3cmd5sx
- [x] `processes.watch` read the whole process table every 2 s to see whether it changed: 950 of 1,396 `processes.list` calls and 1,751 s at 10 h, 767 of 1,600 and 3,204 s at 11 h. The supervisor now marks each write and the watcher reads the table only then, or after 30 s. Scratch home, 30 quiet seconds: 15 → 1 reads, CPU 135 → 30 ms; an exit is still heard within 2 s. Needs a restarted supervisor (ask em3p4h8g) ^r3prw2dk
- [x] A chip asked the server for its id each time its message came back on screen, and "no such ask" was never kept: 233 of 243 lookups failed at 10 h and 17 of 18 at 11 h, 982 s waited in the two, each reading 111 files (6.1 MB, 35 ms idle). The page now keeps that answer 10 minutes, or until the ask is saved (`workstream.asks.watch`; the first version hid a newly saved ask for up to 10 minutes). (ask em3p4h8g) ^r3tem9qa
  - The ids were not plan items, as first guessed: at most 2 of 12 in two busy threads were. Lookups saved an hour: still to be measured live.
- [x] A chip asked for every eight-letter id in a message, and most are commits, mails and changes: 3,922 of 4,377 `workstream.asks.get` in twelve hours were refused (2026-12-25), 991 s waited in all, though a page kept each "no such ask" ten minutes. A page now asks only for the ids `workstream.asks.watch` names. Live from 18:00 to 20:05 that day: none, refused or not, with pages open (asks em3p4h8g, 006b5khx, p8eb2nw4) ^r3kn9wax
- [ ] A CLI start asks the disk the same thing again: 2,640 of 3,850 file calls in `doctor --json`, 718 of 1,703 in `threads list --json`; the time it costs is not measured (ask em3p4h8g) ^r3cfs6vb
- [x] The questions list read the whole `workstream.board` to draw its asks (162 of 348 board calls and 82 of 554 s at 10 h): it now asks for the asks and no changelog. On this repository, median of 4: 877 → 574 ms, CPU 159 → 98 ms, 1.27 → 0.28 MB (ask em3p4h8g) ^r3brd4xz
- [x] `fleet.hosts` reads the whole landing queue on each call, 1,130 calls and 359 s at 10 h, 1,034 and 432 s at 11 h, and 99.9 % of its time was that read: `fleet.watch` now carries the hosts, so the status bar draws them and asks nothing (ask em3p4h8g) ^r3fht8mc
- [x] Each turn of a CLI agent made the server find and read every instruction file, then dropped them all, because the CLI reads them itself: 122 turns waited 610 s for it at 10 h, 161 waited 761 s at 11 h. The turn now asks for what plugins add alone (`files: false`): 17 → 0 disk calls and 55 KB → 0.1 KB a turn; on an idle machine that is 1 ms. Live, 249 agent calls waited about 83 s from 17:00 to 18:00 (p95 2.5 s); 232 waited under 0.1 s in all from 19:00 to 20:00 (p95 0.02 ms) (ask em3p4h8g) ^r3cnf5gy
- [x] What `config.resolve` waits for (2,066 calls and 1,031 s at 10 h, each one needed): the server's one main thread. A 10 s sample at 12:04 has it 69 % in SQLite disk reads, 6.5 s at the longest, mostly the lookup of a message by its correlation id, fixed in the queued landing 3536. The rest is the database plan's row dbrdc5w1 (ask em3p4h8g) ^r3cfg8wt

- [x] The sidebar counts were read again after every message of every thread: 1,999 counts and 2,516 s at 11 h, four `runs.list` each, while 14,645 messages were sent. Only a message that can turn its thread unread counts at once now; the others share one count per 10 s. Runs that start, park or settle still count at once. Counts saved an hour: still to be measured live (ask em3p4h8g) ^r3cnt8wd
- [x] `processes.list` for one thread asked every fleet machine, for an empty answer (170 processes listed, none on a machine). It asks only the machines that hold a process of that thread; one that stops answering has its running processes listed as `unknown` instead of left out. Machines were 19 of 75 s in 10 sampled calls, 8.5 of 45 s in the 5 empty ones; the rest is the busy server thread. Live saving not measured (ask em3p4h8g) ^r3prf4nw
- [x] A thread's process rows read `processes.list` every 2 s while a row ran and on every message. They now read it when `processes.watch` tells a change, and on a timer only while a row runs on another machine. Together with the running-work line this was 568 direct calls, 1,254 s at 11 h; the share of each and the live saving are not measured (ask em3p4h8g) ^r3prw6ck
- [x] The running-work line (`plugins/agent-loop/src/ui/live-work.ts`) is left as it is: it reads `delegation.threadBackgroundJobs` each time, and that had 8 direct calls between 11:00 and 12:00, so at most 8 of the 568 direct `processes.list` calls were its own (ask em3p4h8g) ^r3wkn7qd
- [x] The host reading (`host sample`) listed every process each time: 245 calls, 618 s of waiting between 11:00 and 12:00. What fits is an open Fleet panel, which read `host.metrics` for this machine and each worker every 5 s: 795 calls and 753 s in that hour, 1 call in the next. The panel draws no process, so it reads this machine through `host.status` now. Live saving not measured (ask em3p4h8g) ^r3hsm2pk
- [x] An open Fleet panel read the full `host.metrics` of each worker every 5 s, and each one listed that worker's processes, which the panel does not draw: about 550 of 795 calls between 11:00 and 12:00 (795 less the 245 of this machine, an estimate). `host.status { worker }` now asks a worker for the light reading. An older worker is still asked for the full one, cut to the same fields: it would close its session on an ask it cannot decode. The gain is not measured live yet (ask em3p4h8g) ^r3wkh5rt
- [x] A placed process started before a server restart, on a machine that is away since, was not listed at all until the machine was back. What was last seen running on each machine is now kept in `fleet/placed-processes.json` without its environment, listed as `unknown` until the machine answers, and dropped when a person forgets the machine (ask em3p4h8g) ^r3awy7hm
- [x] The Running number could stay at 1 after the last turn ended: a turn that ended while the page read its row's state was wanted again under the key of the read that just ended, so no second read started. Browser rounds on a scratch server: stuck in round 1, 7 and 8 of three runs before, none of 30 after, gone in 351 ms (median) (ask em3p4h8g) ^r3stk5wd
- [x] The board finds every landing line with one `jj log`, not one inspection a thread. From 22:00 to 23:00 on 2026-12-24 that was 1,669 inspections and 5,706 s waited, for 283 boards; at 17 h only 1 of 481 boards got that far, because the open thread had no linked work. On the Mac: 0.05 s for 194 workspaces, against 0.68 s for 6 inspections. The effect on the live server is not measured yet (ask em3p4h8g) ^r3frg8bd
- [ ] `runs.statusLines` counts every thread again each time a page reads it, beside the count `threads.countsWatch` already shares: 260 of 388 `threads.counts` calls, 44 of 78 s from 22:00 to 23:00 on 2026-12-24 (ask em3p4h8g) ^r3stc4nt
- [ ] A process on another machine that ends by itself reaches the Processes badge and status line only within 30 s, since `processes.watch` follows this machine's mark (^r3prw2dk brought it). Let the worker tell the host when a process ends; the 2 s timer of the thread rows can then go too (ask em3p4h8g) ^r3bdg9wt
- [ ] The `unknown` process status (word and dot in the Processes panel) has no desktop and phone screenshots (ask em3p4h8g) ^r3sht4vk
- [ ] `personWaits` is read twice per sidebar count, in `bulkRuns` and in `attentionCount` (`plugins/agent-loop/src/thread-facts.ts`); cost not measured (ask em3p4h8g) ^r3pwt9sx
- [ ] An open subagent thread read its row of `threads.facts` again for every message posted in it or its parent. Built: changes less than 150 ms apart are one read, which also serves the background jobs. Opening any thread costs one read as before: the connection already joined the two. Pages made 247 such calls in about 2 h on 2026-12-25 (32.5 s of waiting); the share of open subagent threads is not known. Left: land, then count again (ask em3p4h8g) ^r3fct2wc
- [x] The newest turn of a thread was read with one `runs.list` per turn kind, in the message queue and in the check a wake makes: arming wakes alone made 936 lists and 12 s from 17:00 to 18:00. One list over all kinds answers it. Generated data: 0.29 to 0.07 ms. Live saving not measured (ask em3p4h8g) ^r3knd6hq
- [x] Left as it is: the stalled-child sweep reads one `runs.list` per child, 587 lists but only 8 s from 17:00 to 18:00. One read by `threadIds` is not sent on to the server of a child on another machine, so that child would look as if it never started and be dropped (ask em3p4h8g) ^r3chd7rs
- [x] A thread's facts read the runs waiting on a person twice, alone and among the runs still going: one of four lists at each of 1,537 readings from 17:00 to 18:00. Live saving not measured (ask em3p4h8g) ^r3fcw4gn
- [x] `agent.children` looked for unread mail in up to 500 whole messages of each subagent, one after another: 30 reads and 5.0 s for one list at 07:59 on 2026-12-25, 110 reads and 37 s in that hour. A mail followed by 500 messages of one turn was never found read, nor any later one: 349 mails to one thread stood unread. Each turn's message now moves a mark per thread, and the count reads no message (ask em3p4h8g) ^r3mkd7rt
- [ ] After a server start the check for input left unread (`resumeUnread`) runs more than once and asks each of up to 200 threads: about 780 `messages.list` at the start of 07:53 on 2026-12-25, in two bursts of 7 s, mostly waiting; the server's own share is not measured. Run it once a start, for threads with something waiting; a message sent during a hand-over must still be found (ask em3p4h8g) ^r3rsm4nt
- [ ] No check stops a list operation from reading messages once per row. `delegation.activity` still does: it reads the whole messages of each working subagent to count its tool calls, up to 20 pages of 500; its cost is not measured. Put the rule into the existing guard against repeated reads (ask em3p4h8g) ^r3rwm9sg
- [ ] The sweep after an account limit lists runs of every state (2.6 s of `runs.list` from 07:00 to 08:00 on 2026-12-25), and each agent mail reads 50 runs of its recipient to find the newest turn (2.2 s). Ask for the runs that wait for a limit, and for one run (ask em3p4h8g) ^r3swp5md
- [x] Every short `notre` command swept all subagents at its start, for stalled ones and for account limits: from 11:48 on 2026-12-25, 62 commands in 5.8 minutes read runs for 13.4 s, beside a server whose six sweeps took 0.2 s. Only the server sweeps now, or a terminal that stays when no server runs (`sweep-owner.effect.test.ts`). Live saving still to be measured (ask em3p4h8g) ^r3sw7ntr
- [x] A list with one waiting run asked for every run kind to say its place in a line nobody stood in: 19,572 of 33,945 `runs.kinds` calls in the hour from 11:00 on 2026-12-25, 0.35 s together, so this is a count, not a time. The kinds are asked for only while a turn stands in line (`line-kinds.effect.test.ts`) (ask em3p4h8g) ^r3kdn6qv
- [ ] A mail handed to a CLI turn that is busy longer than 10 minutes shows as unread until the next turn answers: agent mail stops listening for its delivery after `followMillis`, and a restart ends it too. How often it happens is not measured (ask em3p4h8g) ^r3fwm6hx
- [x] Each message a CLI turn stores was first looked up by its key, though the write looks up the line it came from itself: 9,249 lookups and 153 s from 17:00 to 18:00. The lookup is gone where the write does it. Live on 2026-12-25: 13,243 lookups from 02:00 to 03:00; from 03:00 to 03:15, new build, not among the 12 callers listed, with 2,141 messages sent (ask em3p4h8g) ^r3pst8ch
- [ ] `analytics.operations` does not say which hours it answered for: `last: "1h"` at 11:57 covers 10:00 to 11:57, which doubled some figures here before they were corrected (ask em3p4h8g) ^r3wnd8hv
- [x] `packages/ui-scenes/test/discovery.test.ts` now scans the repository once in shared suite setup with a 30 s hook timeout. The original cold scan exceeded the 10 s test limit on a loaded worker (run `2b551cd55dd78e50`). Focused Vitest run passed all 5 tests locally. Loaded worker conditions unverified (ask em3p4h8g) ^r3scn7dt
- [x] A process started on a worker could drop off the list until the next read, when that machine was being read at the start. One read of a machine runs at a time now, and a record newer than the read stays (`placed-process-list.test.ts`: "a process started while the machine is being read stays on the list") (ask em3p4h8g) ^r3wpd7rc
- [ ] `landing.history` waited longer in the new build's hour: 1,015 calls and 238 s from 17:00 to 18:00, 307 calls and 598 s from 19:00 to 20:00. Cause, found by thread 7452629d: the call waits for a script that asks git whether main holds each refused line (31.3 of 31.6 s in one trace). Fixes 70baeec86836 and 361ef595641e (thread de2fce13) are not on main yet. Closes when that thread's count on a build with them shows no such waits (ask em3p4h8g) ^r3hst9wn
- [x] The board fix (^r3frg8bd) live, 03:00 to 04:00 on 2026-12-25 against 22:00 to 23:00 the day before: 306 boards against 287, median 1.76 against 11.9 s, total 627 against 2,932 s, inspections 0 against 1,669; 299 of the 306 did the full landing lookup. One restart, 03:36, on a build with the same fixes. Not the same load in both hours (ask em3p4h8g) ^r3brdhr5
- [x] `artifacts.list` searched the disk for every list and threw the result away: 195 lists made 1,961 `fs.glob` calls and took 432 s from 03:00 to 04:00 on 2026-12-25 (2.2 s each). With 8805c32f7163, live since 04:38, pages made 265 lists in 18 s until 05:00 (0.07 s each), and a traced list makes no search (19 before). From 05:00 to 06:00 none ran: see r3hft6vq (ask em3p4h8g) ^r3artg5b
- [x] The line under the message box asked `usage.thread` after every message of an agent: 28 calls a minute per page, in the paced minute of 2026-12-25. It now follows one stream that sends the figures when a call is recorded. Proof: `plugins/usage/test/thread-meter-told.effect.test.ts` counts what the line asks for. Live, 26 Dec 12:00 to 23:56: 137 calls in all, 8 of them asked by a page (the paced minute was not repeated) (ask em3p4h8g) ^r3wtch7m
- [ ] The 561 unnamed `processes.list` calls from 03:00 to 04:00 on 2026-12-25 (318 s) are not a view's: `threads.facts` (485 calls from pages) reads the whole list each time to add the job count to the thread rows. Traced: that read is 292 of about 303 ms, 240 of them the wait for the fleet that r3psw8qk removes. Next: measure the hour again once that is live; if 50 ms each still costs, count the jobs without the 105 kB list (ask em3p4h8g) ^r3pgv9wc
- [x] Four views read twice as they opened: once at once, and once more for the first word of their watch (process rows, Processes panel, reminders, model chip). They read once, after that word. A desktop opening: 114 to 115 calls instead of 116 to 117 (four openings, cascade, 91310425ad1d03bc). Landed in 6c48c96a9d26 ^r3wrd2nc
- [x] A read the page sends by name without `readOnly: true` counts as a write: never joined, and it drops every shared answer. 10 such reads (thread, Files, Changes, model chip) are marked; `read-marks` refuses new ones. One opening asked `threads.access` 4 times: 3 now that header, composer and thread view share an answer for 10 s (d3cd0fdfe4b480a5). Landed as efb782898fbd, checked by audience-reads.effect.test.ts. Writes: r3wrn4mt (ask em3p4h8g) ^r3rdq7nw
- [ ] A write that does not name what it changes (`invalidates`) makes every answer a page shares count as old. Opening a thread sends `threads.see` and `docklayout.set`, which name nothing, so `threads.access` is still asked 3 times although its answer may be 10 s old. Which of them ends it was not looked up. Fix: each names the reads it changes, with a test per write. Expected: 1 to 2 calls an opening, a guess (ask em3p4h8g) ^r3wrn4mt
- [ ] `landing.place` is waiting, not server work: it runs `git`, `jj` and `bash` as processes, one look at a time, and all landing waits share a look. 16:00 to 20:20 on 2026-12-25: 387 calls, p95 3.5 s; 373 were background waits, 14 a wake being set (0.64 s on average). No page asks it. Left in it: a look asks `jj` again, one after the other, for each wait whose branch is gone; how often was not counted. Not worth a slice now (ask em3p4h8g) ^r3pwt6jn
- [ ] 51 reads in 33 page files are still sent by name without `readOnly: true`, listed with their counts in `tooling/tree-rules/rules/read-marks.ts` (Usage panel 6, paired servers 4, inbox e-mail 3, Drop 3…). `problems.ts` also asks to keep its answer, which does nothing without the mark. Mark them file by file and lower the counts (ask em3p4h8g) ^r3rdm5rk
- [ ] A finished tool row whose call is in no recorded turn asked `turns.timing` six times, one after the other. It asks once more after 500 ms now, then stays empty. With answers 1 s late the last side answer of an opened thread came 9.0 s after opening instead of 13.5 and 13.2 s (cascade, 2 openings each, run 8f02b96bb801e302). Live, 2026-12-25: 163 such calls in at most 2 h, every answer with a known size was empty (ask em3p4h8g) ^r3tmg4rw
- [ ] Opening one thread asks some things a second time, but not always: `ui.contributions` and `questions.pending` once or twice, `runs.get` none or once, `agent.events` two or three times (four openings on 4e90c1728991, cascade, 2026-12-25). The browser test of the calls sits at its limit of 54 before the messages, so one of these can turn it red. Cause not looked up yet. Cost: a few small requests per opening (ask em3p4h8g) ^r3pn2dbw
- [x] Measured the settings replies on both viewports in fleet run 9cc448c42043f2cf (ask 3d8knvx3). Each opening received 3,878 B of settings frames before compression, including the watch acknowledgement. The page read installation values twice across the start of the watch and thread values once. The later `config.get` still says where the setting came from. ^r3stwrvs
- [ ] The time a `finalize` contribution takes is in no span and no total, and its calls name no caller: `threads.facts` is recorded at 6.5 ms while the caller waited about 303 ms (one trace, 2026-12-25 04:46). So the slow list and the totals miss it for every operation with finalizers. Next: let the operation's span and its totals cover the finalizers, and measure what that costs an operation without any. Read on 2026-12-31 (`packages/kernel/src/plan.ts`): the arounds wrap only the impl, the finalizers run after the chain, so the tracing span cannot hold them. Folding the finalizers into the chain changes what about sixty `outermost` arounds see: the federation and paired-server routers answer without calling `next`, so the local finalizers would stop running on routed calls. Needs a kernel decision first: a phase that wraps the finalizers too, or finalizers inside the chain (ask em3p4h8g) ^r3fnzt4m
- [x] `leftovers.list` ran 144 times after the clean-up card went live at 03:36 on 2026-12-25 (709 s added up, slowest 31 s), at each opening of a thread. From 05:00 to 06:00 it ran 0 times, with more openings (context cards 172 against 117, thread bands 231 against 106): thread f5a683ca's card (271dbc774284, live 05:24) no longer asks when a thread opens (ask em3p4h8g) ^r3hft6vq
- [x] A turn resolved the same six thread settings four times (`ThreadSettings.overrides`): 144 of about 2,040 calls in six bench turns. Its four readers use 1, 1, 3 and 3 of the six. Each caller now names the fields it reads: one scripted turn on a scratch home asked 18 thread settings before and 7 after. It saves calls, hardly time: 228 reads took 0.2 s from 02:00 to 03:00 on 2026-12-25. Verified by `plugins/agent-loop/test/thread-settings-reads.test.ts`, red before (ask em3p4h8g) ^r3tset6v
- [x] The thread list reads one job count per thread (`processes.running`) instead of every process. Before: one traced `threads.facts` waited about 303 ms, 292 ms of it for the whole list (51 ms here, 240 ms for the fleet machines), at 485 page reads per hour. The count is kept until the supervisor's mark moves, 30 s at most; other machines count from their last table, read again beside the answer. Landed as bcd83c150102. Live on 2026-12-31 (server up since 12-28 18:41, last 24 h): `processes.running` 2,295 calls, p50 78 ms, p95 1,048 ms; `threads.facts` 2,296 calls, p50 5.8 ms, p95 220 ms (`analytics.operations`). One hang of 1,615 s at 14:34 is the supervisor's, r3sph7gz (ask em3p4h8g) ^r3jcn4wt
- [ ] The process supervisor stalls whole reads: live on 2026-12-31, `processes.list` 5,391 calls in 24 h, p50 131 ms, p95 1.76 s, with hangs of 2,749 s (`processes.count` and `processes.watch`, 16:06) and 1,617 s (14:34), and one `SupervisorUnavailable` (`analytics.operations`). Cause not looked up; start from the traces of those two minutes (`notre traces list`) ^r3sph7gz
- [x] `processes.list` waited for the fleet machines: live on 2026-12-25 at 03:18, 8 whole lists took 477 ms each, 8 of one thread 44 ms. Now it waits 250 ms at most, and not at all for a machine whose last answer was empty. Live at 07:11, 3 min after a restart: 7 whole lists 54 ms each (35 to 71), 7 of one thread 41 ms; the first of each after the restart 295 and 656 ms. The machines are still asked, behind the answer (ask em3p4h8g) ^r3psw8qk
- [x] Two builds on one home (a CLI and the server) stopped each other's idle process supervisor on every read, and a process started in between died with it: 2 of 59 on a scratch home, 0 of 60 after. Reads and starts now use the one that is there; a start replaces it only when it says itself that nothing runs. Left: one from before this fix stays until it was idle 10 min (ask em3p4h8g) ^r3svb4wq
- [x] Slices 2 to 13, same page steps on `5eb9cf1bcda1` and `927e90c1553d`, cascade, one page, eight threads, median of three rounds. Idle for 45 s: 131 → 63 server calls, `processes.list` 50 → 8. Six scripted turns: `processes.list` 85 → 45, all calls 1,989 → 1,935, no clear change. The two runs overlapped on a loaded machine: compare calls, not times. Not covered: turns through an agent's own CLI, other machines, a landing queue (runs c23a30e716b3f63a, 4fefe168911502bf; ask em3p4h8g) ^r3bnch2t
- [x] The state of the same threads is read again for each open page: `threads.placementFacts` ran 1,619 times from 06:00 to about 06:45 on 2026-12-25 (5.8 s, half of the answers near 99 kB or more), 442 of them by the accounts watch. When one child moved, every child was read. Built: one watch per viewer, then only the children that moved, all of them every 30 s; the accounts watch reads once for all pages. Landed as 4d3d40fd9ac1 and d275301da6d5. Live on 2026-12-31, last 24 h: 34,623 calls, about 1,440 an hour against about 2,160 before; answers p50 8.5 kB, p95 8.8 kB; the accounts watch 6,404 (about 267 an hour against 589). Time is not lower: 279.6 s, about 11.6 s an hour against 7.7, on a busy machine with 5 s outliers. Most calls now come from the subagents watch (14,402) and the thread count sections (6,939) (`analytics.operations`; ask em3p4h8g) ^r3pfc6wd
- [ ] Sending a message takes two trips: the page waits for `messages.send` to answer before it asks `agent.run` (`plugins/threads/src/ui/thread-view-part.ts`). With every answer 3 s late the reply came after 6.7 s and the agent was asked to start at 3.1 s (cascade, 2026-12-25). One call would save about one answer (estimate); a failed start must still keep the message. Built: the page sends both as `agent.prompt`. Landed as 4b94c1c8f66f and fb1ce4d4c9d2; live on 2026-12-31, last 24 h: 12 `agent.prompt` from the page, p50 156 ms, slowest 7.3 s. Left: the late-answer measure again on cascade, which this machine cannot run (ask em3p4h8g) ^r3snd2wy
- [ ] `agent.prompt` tells a repeated send by comparing the message's time with the last turn's. For a thread another installation hosts the two come from two clocks: a host clock some minutes behind could make a new message look answered, and no turn would start (read in the code, not seen). The page keeps two calls there; other callers are not guarded. Compare order in the thread instead of times. Read on 2026-12-31 (`plugins/agent-loop/src/contributions/prompt.ts`): a run carries no message seq, and "agent messages after this message's seq" calls a fresh message answered while an earlier turn still writes; the fix needs the turn to record the seq it answered first (ask em3p4h8g) ^r3ckh7st
- [x] A thread's messages leave before the chips and badges around them: reads nobody waits for stand in one line until the text is shown, or 2 s, then leave a few at a time. Landed as 80a838a8e980 with four at a time; r3wtp4ce makes it twelve once the text is shown (orchestrator's yes, 2026-12-25) ^rspcnt4w
- [x] Side reads trickled in on a late server: `waiting-line.ts` let four out at a time. Built: four while a thread's text is missing after 2 s, twelve once it is shown. With answers 1 s late the last one came 13.6 instead of 17.0 s after opening; the text came no later on a prompt, a late or a half-busy server (cascade, 2 openings each). Landed as ca976147d251. Verified by waiting-line.test.ts (ask em3p4h8g) ^r3wtp4ce
- [ ] After a restart a page whose key was refused fetches a new one, then still sits out the retry pause: 3.2 s idle, also on a prompt server (cascade, 2026-12-25). From the code only a server bound to its own machine refuses the key; on others the pause, up to 5 s, is what is left. Built: 1 s at most for the first minute, then 5 s, with a random part; left: measure on a live restart (ask em3p4h8g) ^r3dbk7ey
- [ ] An open page nobody touches asks again: 517 calls in a minute, 429 with an operation and input asked before, while scripted agents ran 22 turns (m1, 2026-12-25; answers not compared). Most: `usage.thread` 70, `inbox.threadBadges` 63, `threads.facts` 45, `inbox.changes` 39, `inbox.counts` 30. By bytes: `messages.list`, 206 of 1,260 kB. Nobody waits for them, but a busy server answers them (ask em3p4h8g) ^r3mnt5rd
- [x] The trace of a whole-thread read does not say who asked: `ExternalThreadHistory.each` (`plugins/agent-runtimes/src/history.ts`) gave every reader the same reason. One such read took 2.6 s at the server start of 09:26 on 2026-12-25. Each of its five readers now passes its own `why`. Verified by `plugins/agent-runtimes/test/history-reader-why.test.ts`, red before (ask em3p4h8g) ^r3why6rd
- [ ] The leftovers list's count of unlanded work per workspace (`unlandedCount` in the workspace plugin) is kept under the repository's operation heads, which any workspace's `jj` write moves, so with agents at work every workspace is probably counted again on each listing (from the code, cost not measured). It records nothing, so a key of the thread's own revisions needs a read first; count the processes per listing before building. Thread f5a683ca holds the leftovers (ask em3p4h8g) ^r3vnc4wt

Rules: prefer removing the caller over adding a cache; a cache needs its invalidation tested; a reused test pass needs
identical inputs. Other threads own git and jj polling, the page's network, database statements and test selection.

Live hour 19:00 to 20:00 against 17:00 to 18:00. Builds: f8b58b96 then 7e86533d from 17:39:19, both without the slices; 833ce699 then dfdc204b from 19:15:16, both with slices 2 to 13. Agent turns (`agent.run`) 133 and 123; runs going at once 6.0 and 5.6 on average (`runs.start` seconds over 3,600).

| Read | 17 h, calls | 19 h, calls | 17 h, a turn | 19 h, a turn |
| --- | --- | --- | --- | --- |
| All calls | 136,420 | 66,022 | 1,026 | 537 |
| Calls not made as the owner | 49,013 | 45,819 | 369 | 373 |
| `messages.list` | 55,928 | 14,660 | 421 | 119 |
| `runs.list` | 16,791 | 7,165 | 126 | 58 |
| `processes.list` | 939 | 12 | 7.1 | 0.1 |
| `landing.queue` | 748 | 81 | 5.6 | 0.7 |
| `fleet.hosts` | 687 | 1 | 5.2 | 0 |
| `threads.counts` | 125 | 18 | 0.9 | 0.1 |

The fall is not the slices' saving: almost no page was open from 19:00 to 20:00. Reads only a page makes, which no slice touched, fell to nothing too (`delegation.pageTurnChildren` 304 to 0, `threads.list` 489 to 8), and the calls not made as the owner stayed the same for each turn. The one saving this hour proves is ^r3cnf5gy. 18:00 to 19:00 had a page, but ran the old build until 18:26:38 and the totals are hourly.

Live hour 22:00 to 23:00 on 2026-12-24, with a page open, against 17:00 to 18:00. Builds: 0e221955 then 6f57a7a2 from 22:37:56, both with slices 2 to 13. Agent turns 133 and 125; runs going at once 6.0 and 7.0.

| Read | 17 h, calls | 22 h, calls | 17 h, a turn | 22 h, a turn |
| --- | --- | --- | --- | --- |
| `ui.contributions` (page use) | 1,302 | 1,518 | 9.8 | 12.1 |
| `delegation.pageTurnChildren` (page use) | 304 | 1,335 | 2.3 | 10.7 |
| `messages.list` | 55,928 | 31,828 | 421 | 255 |
| `landing.queue` | 748 | 422 | 5.6 | 3.4 |
| `fleet.hosts` | 687 | not in the top 200 by time | 5.2 | unknown, small |
| `processes.list` | 939 | 902 | 7.1 | 7.2 |
| `runs.list` | 16,791 | 28,652 | 126 | 229 |
| `threads.counts` | 125 | 388 | 0.9 | 3.1 |

What it shows: `fleet.hosts` left the top 200, `messages.list` and `landing.queue` fell, `processes.list` did not fall, and `runs.list` and `threads.counts` rose. The page was used differently (four times the subagent reads), so neither the falls nor the rises are the slices' alone. The same steps on both builds on a scratch server would tell. The hour's dearest repeated read was ^r3frg8bd.

Resume here: ^r3knd6hq once its input is on main. Also turn `tracing.repeats` on for an hour on the live server (the orchestrator's call), then the rows by cost, each with its own before and after.

## Sharing board reads (w5brdr7d, ask haar1et6)

1. The Work panel and unfiltered CLI and TUI need every row and the changelog.
2. Questions needs asks only, without the changelog.
3. The thread card and banner need only that thread's linked rows.
4. Members checks placement across rows and applies each caller's rights separately.
5. Share the project files, revision evidence and written times before projecting rows.
6. Use the kernel's makeSharedReads inside each workstream plugin instance.
7. Match the canonical root, jj mode and changelog cutoff, ignoring the cutoff when omitted from the read.
8. Keep the first read independent and give overlapping callers one fresh follow-up.
9. Keep no completed result because files can change outside the server.
10. Count reads of a scratch work file during a burst and check the next edit appears.

On cascade, one scratch file, one reader held across an edit and twenty arriving together.
The same 21 source requests made 21 file reads in 4.862 ms before (973834b543fd6ab2)
and 2 in 4.855 ms after (76813c95cb577f9b). The first reader got the original and the
others got the edit. Elapsed time was effectively unchanged. This measures the sharing
step alone. Board calls, bytes sent and live waiting time were not measured again.

## Open work from the December 7 list

- [x] Measure `vcs.log` alone for ngt4fn2d when a top-level trace or span timing is available. All 12 filtered traces on 2026-12-27 were enclosing `ui.contextCards` calls (1,520–4,543 ms, median 2,612 ms). Measured alone on 2026-12-31 (`analytics.operations`, last 24 h, server up since 12-28): 596 calls, p50 623 ms, p95 8.4 s, 8 failures (6 `VcsRepositoryNotFound`, 2 `JjCommandFailed`). 567 come from the branch map (2,768 s added up, slowest 267 s, 161 s and 152 s), 29 from the page directly; follow-up r3bmp7vk ^vcs7tm2d
- [ ] The branch map's `vcs.log` reads took 2,768 s in 24 h on 2026-12-31 (567 calls, three over 150 s); whether a page waits on them is not known. Next: read the traces of the slowest three, then find what asks the branch map that often and whether the jj lock or the log size makes it slow ^r3bmp7vk
- [x] Reads whose cost still grows with history. Last one, `runs.statusLines`, judged from the code on main f1760e23, not timed against history: it asks `runs.list` for the occupied states only, which `selectRuns` (`plugins/runs/src/journal.ts`) answers from the newest few of each state over the covering index `runs_listed`, stopped by the limit. Live on 2026-12-31, last 24 h: 1,396 calls, p50 110 ms, p95 741 ms, slowest 28 s on a busy machine (`analytics.operations`) — owner 2026-12-23 18:06 "search for them all properly and fix them all" ^a405ardp
  - [x] The session index resumes after the last stored message. Verified by `plugins/sessions/test/sessions.test.ts` (cursor and both search hits) and `store-growth.test.ts`.
  - `threads.search` is fixed by others on main (4555da09a0f6): it ranks on row numbers and reads only the text of the threads it shows
  - Done: the background jobs of a thread (b7d62d578935). Fixed by others, judged from the code on main 3a8d767d, not measured: `runs.storage`, the run queries at boot, the message count of `threads.tree`, the subagent rows
  - No fix needed, judged the same way: `turns.summary` reads only the turns it was asked for (a4a04a935de3); artifacts and members read only what is new; export, rewind, reviews and handoff run when a person starts them
- [x] Judge the timers and polls nobody has judged yet. All are judged; the one finding, the landing consumer's whole-ledger reads, is now its own line in plan database-speed, r3ldg5wk — owner 2026-12-23 18:06 "search for them all properly and fix them all" ^p8g0x02m
  - Judged from the code on 2026-12-26, no change: the 15 s sweep of `questions.ts` reads every question to find the open ones, but there are about 80 (0.5 ms, measured by its owner); an index on the open ones is due when there are thousands
  - Same day, no change: the shared server's 5 s tick reads memory unless a project is idle; its 200 ms wait runs only during a reload a person asked for; the landing queue's waits end with their gate or deploy
  - Finding: the landing consumer reads and parses the whole ledger (2.5 MB, 16,454 lines, it only grows) for each question and again for each line it writes; about 1,900 lines a day, so little today. The copy in memory of aae5ef0d5f9b covers the pages, not the consumer
  - Judged from the code, no fix needed: federation, relay host, team revoke, the message follow of the CLI, the fleet link of the page, the poll of the terminal app, the gate output of the landing queue (under 12 KB)
- [x] **DONE** First slice of shared project reads for `workstream.board` (repeated-work.md, 21 reads to 2 in 76813c95cb577f9b). Baseline: 1,358 calls and 731 s of waiting from 11:00 to 12:00 on 2026-12-27, 0.54 s each. Asked by the web 457, the asks of the questions list 376, context cards 335, the thread band 188 times. Overlapping readers share fresh evidence for ask haar1et6 — owner 2026-12-23 18:06 "search for them all properly and fix them all" ^w5brdr7d
- [x] **DONE** Repeated misses (ngt4fn2d, 2026-12-27). Failed `triggers.get` samples were watchtower-weekly; failed `runs.get` samples were HTTP on one thread, caller unknown. The run chip and a disabled weekly schedule each read twice, now once, and still find a new run or an enabled schedule (9fcbf1ef1c875aa9 red, a925593892fbaa32 green). Before: 201 run and 82 trigger failures per hour. Owner 2026-12-23 18:06 "search for them all properly and fix them all" ^ngt4fn2d

- [x] 37280c03e488971b and f2a3b97b479089d1 passed. Locate and repair the largest wait in `ui.contextCards` (12 enclosing traces, median 2.6 s). Measure on eve before and after, keeping each card independent. Owner em3p4h8g "search for them all properly and fix them all" ^crd7tm2d

- [x] One stream for late context cards (ask 3d8knvx3). Fleet run 9cc448c42043f2cf recorded one late stream on each viewport, after one initial read on desktop and two distinct reads on phone. In bdd99b731ab6d0f0 the second card appeared while the first was still pending. ^n7bcard5

### Sharing the process watch at thread opening (29 December)

`DECIDED` An explicit `watchSnapshot: true` lets a badge or status item join a watch
with its latest event. The process views use that event only to start their own
read. Each still gets its own rows. A watch that declares no snapshot behaviour
keeps its existing startup sequence.

In `thread-open-calls.system.test.ts` (9cc448c42043f2cf), each viewport opened one
process watch and asked for the accounts list once. A second turns read may be
necessary when the first reports missing history.

### How the page receives late cards (n7bcard5, 29 December)

`DECIDED` Keep the first `ui.contextCards` read conditional so an unchanged column can still
answer “not modified”. For the unread ids the page opens one `ui.contextCardsLate` stream.
Each card joins its existing query and arrives as soon as it answers. A new column read
replaces that stream. The strip still uses the column's answers.

The same run measured 54 calls before messages and 116 overall on desktop, 43 and 100
on phone. The limits remain 54 and 117. The tests use invented threads on a scratch server.

`DECIDED` Read the installation identity only when the welcome lists federation or
the client has no generation information. The page still skips this read for guests.

### What held the context cards (crd7tm2d, 27 December)

On eve the scratch server runtime had a fresh home, 12,000 invented commits on main,
350 topic branches and a workspace for a thread with 500 invented messages. The test
called the kernel directly. Times below include the server's wait for programs and
exclude network and browser time. One cold open and two warm reads per version,
so the numbers describe these runs only. The live traces did not name the slow card.

| Elapsed from the cold request | Before 4c93cbf5cac4bf60 | After e4584f38442cbdaf |
| --- | ---: | ---: |
| First answer | 419 ms | 52 ms |
| Where available to the caller | 419 ms | 106 ms |
| Changes available to the caller | 419 ms | 206 ms |
| Last answer (Branch map) | 888 ms | 620 ms |
| Calls to ui.contextCards | 2 | 5 |
| Both warm reads, through the last answer | 97 and 100 ms | 85 and 82 ms |

Branch map counts took 838 then 576 ms. Inside the first vcs.log, the repository
read took 540 then 380 ms. The trunk title scan took 346 then 378 ms, including
298 then 300 ms in one jj log. The scan now overlaps independent reads. The
Changes query took 183 ms before and 192 ms after. The first answer used to wait
for the 400 ms budget. Now the first visible card releases it and the column
follows each outstanding query separately. The two warm reads each made three
calls instead of one. A retry joining a running query consumes its answer once.
The age of a kept answer is on the card header's tooltip.
