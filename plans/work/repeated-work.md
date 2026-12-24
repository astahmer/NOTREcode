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
- [ ] A CLI start asks the disk the same thing again: 2,640 of 3,850 file calls in `doctor --json`, 718 of 1,703 in `threads list --json`; the time it costs is not measured (ask em3p4h8g) ^r3cfs6vb
- [x] The questions list read the whole `workstream.board` to draw its asks (162 of 348 board calls and 82 of 554 s at 10 h): it now asks for the asks and no changelog. On this repository, median of 4: 877 → 574 ms, CPU 159 → 98 ms, 1.27 → 0.28 MB (ask em3p4h8g) ^r3brd4xz
- [x] `fleet.hosts` reads the whole landing queue on each call, 1,130 calls and 359 s at 10 h, 1,034 and 432 s at 11 h, and 99.9 % of its time was that read: `fleet.watch` now carries the hosts, so the status bar draws them and asks nothing (ask em3p4h8g) ^r3fht8mc
- [x] Each turn of a CLI agent made the server find and read every instruction file, then dropped them all, because the CLI reads them itself: 122 turns waited 610 s for it at 10 h, 161 waited 761 s at 11 h. The turn now asks for what plugins add alone (`files: false`): 17 → 0 disk calls and 55 KB → 0.1 KB a turn; on an idle machine that is 1 ms, so the wait saved on the busy server is still to be measured (ask em3p4h8g) ^r3cnf5gy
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
- [ ] The newest turn of a thread is read with one `runs.list` per turn kind in `agent-loop/src/queue.ts` and `triggers/src/plugin.ts`; one call with `kinds` answers it, once `perf/latest-turns-one-list` is on main (ask em3p4h8g) ^r3knd6hq
- [ ] `delegation.report` and its stalled-child sweep read one `runs.list` per child where one read for all exists (`TurnRuns.recentOf`); the cost is not measured (ask em3p4h8g) ^r3chd7rs
- [ ] `analytics.operations` does not say which hours it answered for: `last: "1h"` at 11:57 covers 10:00 to 11:57, which doubled some figures here before they were corrected (ask em3p4h8g) ^r3wnd8hv
- [ ] `packages/ui-scenes/test/discovery.test.ts` can time out on a cold, loaded host: its first scan of every scene passed the 10 s limit on m1 on 2026-12-24 (run `2b551cd55dd78e50`), a later scan in the same file took 0.6 s, and the file passed alone (`70c1272fb497b962`). The cold first import is the likely cause, not checked. Warm it once for the file or scan fewer scenes (ask em3p4h8g) ^r3scn7dt
- [ ] A process started on a worker can drop off the list until the next read: `readTable` (`plugins/fleet/src/remote-processes.ts`) clears the records when a list answers, also one asked before the start. Read from the code, not reproduced. One read per machine at a time, and keep records newer than the read's start; the responsive plan's item rspfct3a changes the same function (ask em3p4h8g) ^r3wpd7rc

Rules: prefer removing the caller over adding a cache; a cache needs its invalidation tested; a reused test pass needs
identical inputs. Other threads own git and jj polling, the page's network, database statements and test selection.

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
