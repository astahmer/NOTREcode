# What still writes to the disk

Owner asks `76kk9r3v` and `c2gp1z5t` (2026-12-24): find everything that keeps writing, and fix it from the top. The decision is in
[09-decisions](../09-decisions.md), "Bookkeeping writes only what changed".

Figures: the owner's Mac over 75 s on 2026-12-24 at about 00:27, read only, before any fix, both servers together. A table's figure is
its share of the database log, which was 113.7 MB a minute in total. Figures from emi are one run each.

Fixed first, because they were the largest or the cheapest: stored spans, trigger positions, the cached board, the terminal's first-frame file
and how often the log is copied back. What is left, largest effect first:

- [ ] The terminal UI attaches to the `notre serve` already running on the same home instead of starting a second full server on the same database (`apps/cli/src/shared-server/attach.ts` never reads `served.json`; the second server wrote 56 MB a minute) ^xsfwpyvf state:open owner:agent #internal
- [ ] A stored message writes less: find which `messages` indexes and which whole-row rewrites cost the 12.8 MB a minute (76 MB in 30 s with 20 busy agents on emi) ^hz5zqj4r state:open owner:agent #internal
- [ ] A bus event writes less: find why `bus_events` costs 9.2 MB a minute (about 73 MB in 30 s with 20 busy agents on emi). A stored message's two events (message, thread) have different readers, so both stay, in one write instead of two ^wct7kryr state:open owner:agent #internal
- [ ] A thread or run row is rewritten only when a field a reader uses changed: `threads` 4.6 and `runs` 3.7 MB a minute ^9q2y0n2w state:open owner:agent #internal
- [ ] Tables with AUTOINCREMENT rewrite the `sqlite_sequence` page on every insert (5.4 MB a minute): keep it only where an id must never be reused ^yhk15nqm state:open owner:agent #internal
- [ ] The trace totals (`trace_hourly`, `trace_durations`, 3.3 MB a minute) are saved once per interval, not once per batch of spans ^gp3bmx1n state:open owner:agent #internal
- [ ] Find what writes the rest of the disk on the owner's Mac: 2.7 to 4.3 GB a minute in total, most of it from system processes that cannot be read without root ^hezab9hh state:open owner:agent #internal

- [ ] With two servers on one home, a queued message sent with Send now shows twice on the page of the server that does not drive the turn: in the thread, and still in the queue card as "1 queued", with a second Send now under its bubble. The page reads the queue again only on its own changes or when a turn starts or ends, so it misses that the other server took the message. Seen live on 2026-12-24 with `aa5b8c92a2c6`; the message itself is delivered once. Thread 02cc3173 fixes it ^qr0w2nhx state:open owner:agent #internal
- [x] One shared end for the loops a plugin's setup forks: a background scope on the kernel handle that closes when a newer generation takes over, the roughly 25 setup loops moved to it, and a tree rule against a bare `forkScoped` repeat. Running turns keep the generation's normal scope, so nothing changes for them. Stopping `handle.ready` instead is rejected: a running turn's own contributions call it. Test: turn an unrelated plugin on and off during a running turn and count each loop once. Delegation already ends its loops (`repeatWhileCurrent`). Until then each plugin change doubles the others' work while a run pins the old generation Done with `repeatWhileCurrent` instead of a scope: a pass that started finishes, only the wait ends. (from 76kk9r3v) ^gen7tmrs state:done owner:agent #internal
- [x] A new generation, or a second server, can send a queued message twice: `recover` in `plugins/agent-loop/src/queue.ts` puts every `sending` row back to `queued` when its post is not in the thread yet, also a row another live sender claimed a moment ago. Give the claim an owner and a lease, with a test that recovers during a send. Read in the code, not reproduced; ending the loops does not cover it (from 76kk9r3v) ^qsend2x7 state:done owner:agent #internal
- [x] Two email loops can send one mail twice: a pass in `plugins/inbox/src/email/plugin.ts` reads `queued` rows, sends, then settles, and its lock is per generation. Claim the rows before the send, which also covers two servers. Read in the code, not reproduced (from 76kk9r3v) ^mail2x7k state:done owner:agent #internal
- [x] Two process attention loops can record one terminal notification twice: the lock in `plugins/processes/src/attention.ts` is per generation and the inbox key is random. Make the key from the process name and the log position. Read in the code, not reproduced (from 76kk9r3v) ^prcn2x7k state:done owner:agent #internal
- [ ] Two servers on one home share `attention.json`, the log positions already read, and the later write can drop the other's entries; the inbox key keeps notifications single, so the cost is a log read again (from 76kk9r3v) ^attn2srv state:open owner:agent #internal
- [ ] Measure again once the owner agrees to restart the terminal's own server, which still runs the old code: at least three windows on each side, spread out, the two servers kept apart (from 76kk9r3v and c2gp1z5t) ^bth2wndw state:open owner:agent #internal
- [ ] A server that dies between claiming a subagent stopped by a usage limit and starting it leaves that subagent stopped, and no other server starts it: give the claim an end. Read in the code, not reproduced (from 76kk9r3v) ^cdm2stpx state:open owner:agent #internal
- [ ] A new thread folder writes less: one `pnpm install` there makes about 130,000 files in 8 s, and the disk then writes about 100 MB/s until that is flushed (from c2gp1z5t) ^nst4wrts state:open owner:agent #internal
- [ ] Steps of about 0 ms still stored as spans: attaching a posted message, and one per row in `accounts list`. Count them first, and drop them only if they are a visible share of the log (from c2gp1z5t) ^zms4spns state:open owner:agent #internal

After the first five fixes, on the same Mac, 60 s windows (one before was 45 s), MB a minute. Before: 02:28, 02:53, 03:13 with 16 to 20 running turns. After: 03:54 to 04:08, five windows close together, 13 to 21 turns. The terminal's own server still ran the old code in every window.

| | before, mean (range) | after, mean (range) |
| --- | --- | --- |
| server on :7340 | 132.5 (116.1 to 150.7) | 9.5 (5.4 to 15.8) |
| terminal's server, old code | 66.2 (9.5 to 129.1) | 91.6 (61.4 to 139.0) |
| both | 198.8 (125.6 to 279.8) | 101.1 (71.2 to 154.8) |
| database log | 83.4 (52.7 to 112.7) | 46.3 (32.9 to 70.2) |
| stored spans in that log | 35.7 (24.0 to 43.6) | 7.4 (5.6 to 10.7) |

The terminal's server may now copy back part of the log that :7340 copied before (not proven), so "both" is the fair figure.

Small and left alone: agents' session files and keepers (0.5 to 2 MB a minute each) and `jj` commands (1 to 9 while one runs).

Doubled messages, the same text by the same author in one thread within 10 minutes: none from 05:11:42, when :7340 restarted with the queue fix, to 06:16, among about 10,900 stored messages (texts over 60 characters).
