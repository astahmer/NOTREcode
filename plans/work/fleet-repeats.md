---
work: plan
id: f7wst3aq
workstream: rcjhw814
short: Fleetrepeats
audience: internal
---

# Programs the fleet starts again for nothing (2026-12-24)

Owner's ask k440whh8. Two 15-second samples of every program started on cascade and m1, and one day of ended test runs.
"Calculated" and "read" say where a number was not measured. The server's own repeats are in [repeated-work.md](repeated-work.md).

- [x] The list of a host's runs (`test:remote -- ls`) is one program instead of about nine for each run ^f7sts2kd
- [x] A checkout that has not rebased is answered by main's newest host script: old versions were 45 % of the starts on cascade and 35 % on m1. Scripts already on a host lack it, so today's old ones go only as their checkouts rebase ^f7hnd4vr
- [x] The process that serves a queue goes through the kept runs once a look, not six times ^f7drn5xe
- [x] A `sleep` in a shipped shell script is red until it is counted with its reason (`shellSleeps`) ^f7grd6mz

Left, largest first (ask k440whh8). A host is one of cascade and m1.

- [ ] Runs wait far longer than they run. 23 Dec 15:00 to 24 Dec 15:00: 505 h waited by runs that started, 54 h run; another 419 h by runs stopped or replaced before they started. The split is below; no fix is chosen, and a replay needs f7rdg5nq first ^f7qwt7hb
- [x] The queue notes, while runs wait, the idle cores, the spare memory and why the next run is held, so that a day can be replayed under another rule (ask k440whh8): `waits.tsv` on each host, a line only when one of them changes, at most every 10 s, at most 20,000 lines, no new process. Live only after the landing plan is on main (orchestrator, 24 Dec) ^f7rdg5nq
- [ ] A start and an end record for each landing gate, with its rule version and the load (ask k440whh8): thread 494b32fb builds it in `land-git.sh`; 49 gates of the day had no record ^f7gate5r
- [ ] m1 has slow spells in which its tests take five to ten times as long: on 24 Dec five of 16 recorded runs of `detached.test.ts` there had parts cut at 60 s or within a second of it. Thread 0f10766d looked at all five and found no single cause. Next: its 10 minutes after the Raycast change and `slow-m1.sh` (ask k440whh8) ^f7mspe3w
- [ ] From the files being there to the first test file: 2.5 h a day for unit runs, 2 h for system runs; p50 2 to 8 s, the worst system run 186 s ^f7fst8jc
- [ ] A slow test start in three files: `claude-live` 1.4 h, `web-traffic-budget` 0.7 h, `serve-takeover` 0.6 h of host time a day ^f7srw9nd
- [ ] Two typechecks in one lane wait for each other: 85 of 489 waited, about 0.9 h a day (calculated) ^f7typ2qe
- [ ] Each keeper on the Mac lists every process with its start time at most once a second: 34 keepers, 0.05 to 0.2 of a core (calculated) ^f7kpr3wf
- [x] The once-a-second look of `give-way.sh` and `gate-clock.sh` at the gate lock starts no program: it read the lock's pid with `$(cat …)`, a subshell and a `cat` beside each `sleep`. Counted on this Linux PC with a `cat` and a `sleep` that note their start: `gate-clock.sh` over 4 s under a held gate 22 `cat` and 22 `sleep` before, 0 and 22 after; `give-way.sh` over 3 s 4 `cat`, 3 `sleep` and one `ps` before, 0, 3 and one after. `gate-clock.test.ts` and `give-way.test.ts` fail before and pass after (ask k440whh8) ^f7gat4xg
- [ ] `land-git.sh`'s own waits still start programs while a gate runs: `triage_capped` asks `date +%s` once a second during a triage (`known_reds_wait` and the rerun loop), and the push wait runs `git fetch` every `LAND_PUSH_POLL` second. Not touched while threads a01e41c2 (f7twk3rm) and 494b32fb (f7gate5r) edit that file; next: count them in a gate stub like the two above, then use the shell's own clock (ask k440whh8) ^f7trg8cp
- [x] A fleet job that waits (`fj wait`) starts two programs a second; one job ran when it was looked at. `fj wait` is one Perl process that starts nothing per look, on main as `ef1b9eda0815` (24 Dec 14:15; the sample was of scripts from before it) ^f7fjw5yh
- [ ] In `land-git.sh` (ask k440whh8): a gate stopped twice in a row keeps no logs, because `gate_killed` drops its trap before it copies; it should ignore the second TERM, with a two-TERM case in `gate-killed-stub.sh`. And the repair of generated files should write step files like any step. The queue covers both from outside for now. Waits for the ten counted gates of thread a01e41c2 ^f7twk3rm
- [ ] Search every place where a page, a list or an agent's turn waits for something it does not need first (another machine, a program, a disk scan, one slow item of many): a table with place, what it waits for, measured wait, how often and who fixes it, the worst five first, and a guard that finds new ones. The orchestrator sees the table before anything is fixed (its mail ab6b3f9d, the owner's words of 24 Dec 18:23, after ask k440whh8) ^f7wfrst2
- [x] Not built: copying the pictures a mail names after it is posted (row 5 of f7wfrst2, ask k440whh8). At least 11 pictures in 8 mails were copied in 11 hours to 25 Dec 08:00, too few to be worth a second place for them; a missing file no longer holds a mail (decided with the orchestrator, 25 Dec) ^f7mapst5
- [x] A test of the fleet queue could leave its own private queue running for hours (ask k440whh8): on 24 Dec three on m1, about 140 program starts a second together, 15 % of all there, and three on the Mac. The test now ends them itself ^f7tstq5v
- [x] The queue of a host ended when a client took a run back at the moment the queue read it; the waiting runs then waited until some client asked again (ask k440whh8). 27 times in the queue log of cascade, begun on 23 Dec 05:46, and 30 times in that of m1 ^f7vnsh5r
- [x] The queue logs were read again for that crash on 25 Dec at 08:00 (ask k440whh8): still 27 and 30 lines, all from before the hosts got the repaired script on 24 Dec at 21:40 ^f7crsh2k
- [x] `workstream.asks.get` was read again with `waste-ask-misses` live (row 3 of f7wfrst2, ask k440whh8): 0.33 s a call from 22:00 to 07:00, 9.7 s before. 92 % still find no ask; nothing more is planned (orchestrator, 25 Dec) ^f7askmss
- [ ] The finished commits of lines stopped since 23 December that are not on main (ask k440whh8). Thread de2fce13 owns the list until each is on main or dropped with a reason: `.tmp/lost-lines/2026-12-25/LIST.md` in its workspace has title, commit, thread, last word and every drop. Found 28 stopped and nine never queued; four are dropped, so 24 and nine are open on 25 December, 02:15 ^f7hst9wd
- [ ] Mail thread e7ee1c59 when `e641f5a0371f` (deleting keeps pictures) is on main and live, and the owner has reviewed the pages of 25 December (ask k440whh8). They then check on made-up folders what `a7cd4b30b780` can delete, before any handover (their row tmp7scr8). Look at both at each count of the list ^f7tmp3wt
- [x] A stopped line stays open in the queue until its commits are on main, a later line that carries them lands, or somebody drops it with a written reason (ask k440whh8, approved by the orchestrator on 25 December). The queue status, `landing.queue` and the Work board show it ^f7qpn4sd
- [ ] The landing queue writes under its own name: main-check's notices (`tooling/land-queue/lead-notice.ts`) are stored as the owner's words, because `notre agents send` outside a thread speaks as the owner. The CLI should take an agent name alone as the sender, with a test that is red without it. Then the reminder to the thread of an open line (first after two hours, then daily) comes back. Waits for the landing lead's yes ^f7qsn4dr
- [x] A refused landing line shows once in the Landing queue (ask k440whh8, asked by the orchestrator on 25 December): while its work is not on main it stands under "Stopped, not on main" with its failing check, Log, Requeue and Drop…, and not again under "Needs attention". "Drop…" is the one word for giving up work and always asks why; Discard is gone, and a waiting line's button is Stop ^f7qdr2pw
- [x] The lines stopped since 23 December are in the open list (ask k440whh8): 66 commits given back to the queue, ten drops noted with their reason. On 26 December at 13:47, with main at `79146c15d2e1`, 14 lines hold 57 commits not on main ^f7bkf2wr
- [x] Three changes a person sees stopped on 26 December at 12:19 and stand in no queued line: `98c370fbce7d` ("N at work" opens a list), `db1e38d2e731` (narrow thread pane), `13e35581f86b` (question count). The landing lead was told; done when they are on main or dropped (ask k440whh8). All three are on main: `f56a61a2889d`, `fd726df9fc25`, `ad1cb34fcbf5` (`jj log -r '::main@upstream'`, 31 December) ^f7thr3nq
- [x] The small check before the queue runs the recorded-list tests a change reaches, plus the rule on growing tables; the handover rule names when to run it; the landing lead is told when it is live (k440whh8). On main as `2127904a30e2` and `1ad419ffccc3`, 25 December ^f7hstq4r
- [ ] Time the small check twice on m1, with and without the source-rule tests, on the same revision: 145.9 s before them and 297.1 s after were measured under different load. Only when the landing lead writes that logins work and m1 is quiet (k440whh8) ^f7tmr2sc
- [x] Replay on paper of the 134 red gates since 24 Dec (663 min): the extended small check names every red of 46 (135 min) and some reds of 37 more (219 min). Run on all 449 queued lines it would take about 37 fleet hours at 297 s each (calculated), so it does not win at the queue entrance (k440whh8) ^f7rpwr6d
- [x] Rejected (orchestrator, 2026-12-25): the small check for every line at the queue entrance. 449 lines at 297 s is about 37 fleet hours (calculated) to save at most 46 gates or 135 minutes. Not to be proposed again without new numbers. Instead unused exports and tree rules, red in 36 of the 134 gates (139 min), join the handover check (k440whh8) ^f7rjct2b
- [x] `node --run test:remote -- handover`, one short check for every line with code (typecheck, changed-file lint, unused exports, tree rules; main's own reds are named and refuse nothing), is on main with its rule in AGENTS.md. On main as `6c1c2080b9d8` and `2796095f6022`, 25 December (k440whh8) ^f7hnd4ck
- [x] Time the handover check on three real lines (k440whh8). Done 25 December on cascade, all green: 37.8 s and 30.6 s with two free workers, where lint and tree rules add nothing beside the typecheck, and 67.0 s with one, where they add about 27 s; accepted as it is. The wait for a place was 8.6, 1,055 and 52.5 s. No red run was timed; a test on the real lint and tree rules proves that a red ends red and names its step (bookmark `l-handover-red-proof`) ^f7hnd5tm
- [x] A killed host is known by how a gate step ended (137, 143, 71), never by a word in its output, and a check the host killed no longer reads as green, which `node --run` made of it (ask k440whh8; gate 3920, 25 December). On main as `734ed783bc77` ^f7hstk7d
- [ ] Report to Node that `node --run` exits 0 when a signal ends the script (row 6 of `plans/upstream-issues.md`; ask k440whh8): search nodejs/node for a duplicate and run the example on the latest Node. Waits because filing outside needs the owner's yes; the yes starts it ^f7nrn0sg
- [x] A second look for changes that were called ready and never queued: the handover mails to the lead since 23 December against main (ask k440whh8). Done 25 December, 06:15: of eight, three are handed over again (`2c32987f9fbd`), one is with the lead, three went back to their authors, one is replaced by main. Eleven more were accepted on 24 December and are in no line; the lead is asked. Tables D and E of the list; ids git does not know were not checked ^f7hnd8vr
- [x] The guess `main red?` compares what a red test said, not only its name (ask k440whh8, asked by the landing lead on 25 December): 3784 and 3801 each had their own red in one shared test and were put back unchanged. The refusal carries `said=<hash>` of each new red and its message; a test without one is not excused. Replayed on the kept gate logs: those two differ, the shared reds of 21 and 24 December still match ^f7msgr8d
- [ ] 23 reads wait for a program although they could show what was known a moment ago: `couldAnswerAtOnce` in `packages/runtime/test/reads-without-programs.test.ts` (guard 1, bookmark `reads-without-programs`). Take them by measured wait; the thread bands, the context cards and the host figures are on the page. The list only gets shorter (ask k440whh8) ^f7rdwtp5
- [x] The workstream board shows known stages while jj refreshes them. `workstream.asks.list` and `workstream.rows` left `couldAnswerAtOnce` together. Unit run 71cccd6dcf8de138 and board-cache run 3b14711549024456 passed before the rebase. Board-cache run 2437fe2ef3872db0 passed on 4041fd747913. ^kt8421e9
- [x] Check the board refresh after the rebase (kt8421e9, ask k440whh8). The three new cases failed on 4041fd747913 in 7987593cd65d5d7b. All 86 focused tests passed in 9bce944acb6f24ee with the original SDK budget, and all 11 board-cache system tests passed in c611f49a820e8b25. ^brd29vrf
- [x] Guard 2, a check that a view draws its main part before its slow parts, is not built (orchestrator, 24 Dec). Of the 33 places that wait for several reads, 8 need them all and 25 could draw the main part first, but only 6 wait for something slow; a check would be red mostly for places that cost nothing. Thread a5dae237 takes those 6 after rows 2 and 4 and measures each first (ask k440whh8) ^f7grdtw2
- [ ] Keep across a restart what git said about each commit of the landing queue (ask k440whh8): the first look after a restart judges every branch again, 15.9 s of git for 47 on 24 Dec, while the server catches up with all agents. What an older main lacked stays true, so only main's newer commits need reading. Chosen over waiting for a calm server: a wait that asks at once would still pay. Starts once `landing-reads-main-once` is on main ^f7keep4r
- [ ] Compare the two landing looks on the live server once `landing-reads-main-once` runs there (ask k440whh8). Before, 48 min to 22:00 on 24 Dec: `fleet landed among` 7 runs, 71 s, p50 4.3 s; `fleet change places` 42 runs, 272 s, p50 2.1 s ^f7vcmp3w

## More on four of these

- Slow spells of m1 (f7mspe3w): on cascade one of 24 runs came as near its limit and none was cut. The load does not tell the slow runs apart. In three of the five a gate started 33 to 81 s after the run, but two normal runs had that too; the processor was full before two of them, by a program nobody recorded.
- Pictures (f7mapst5): 8 copies in 57 min took 0.1 to 5.9 s, and the 119 s one had no file. A posted message cannot change, so the copy needs a place of its own, or a file deleted before anyone looks is lost. Agreed with thread 0d4615d0: the copy uses the author and the chain stored with the message, never the reader who triggers it, and new texts keep the words "does not exist on the server".
- Left queues (f7tstq5v): in the part `silent` of `detached-stub.sh` a run waits for ever, and the cleanup waited 10 s for it, so a test cut at its limit in that wait leaves the queue (read from the folders, not seen happening). The stub now ends its processes itself, and one watcher does it when the stub is killed. The three on m1 were stopped at 20:06. One count of 15 s after that: 725 starts a second there, 955 and 962 before. Other work ran on the host, so the difference is not the effect of this alone.
- The queue that ends (f7vnsh5r): a sum over the missing place of the run ends the loop. How long runs waited because of it is not known.

## Where the 505 hours go (f7qwt7hb)

Rebuilt from run times, gate times and the idle CPU noted at each start; no record says why a run was held. Summed over runs.

| Cause | cascade | m1 | both |
| --- | --- | --- | --- |
| A landing gate has the host | 135 h | 116 h | 251 h |
| CPU full: under one idle core | 38 h | 83 h | 121 h |
| All three checkouts taken, a core idle | 37 h | 11 h | 48 h |
| A place and a core free, a heavy run was next | 15 h | 18 h | 33 h |
| A place and a core free, a unit run was next | 15 h | 16 h | 32 h |
| Nothing ran and no gate is known | 2 h | 18 h | 21 h |

- "A core idle" is one reading of one second before the next start, so the three rows with it are an estimate.
- On cascade most of the gate hours come from what runs noted, not from a gate's own record.
- By the clock, at least one run waited for 19.1 h of the day. Landing runs waited 4.2 h.
- The hours from 00:00 to 02:00 hold about 340 of all 923 h, with up to 128 runs waiting on one host.

## Would another gate rule save hours? Not known yet (f7qwt7hb)

- A replay of the day under today's rules did not reproduce it, so no other rule was replayed. Its best total is 507 h against 505 h, but by luck: cascade 299 h against 242 h, m1 208 h against 263 h. The mark, set before the first result, was 15 % for each host.
- Why: the hosts note their idle CPU only when a run starts, never while runs wait, and running workers explain about 5 % of how busy a host is.
- Gates on one host only would make landings wait (calculated, each gate sent at its recorded time): 5.9 h a day with all on m1, 97 h with all on cascade, where gates take 1.39 times as long. Today two gates overlap for 1.9 h a day. 49 gates left no record and are not counted.
- Does a run beside a gate slow it? Unknown. cascade has no green gate without one. m1: median 212 s without (7 gates), 226 s with one for half the gate or more (32 gates); the files and the load differ too, and the 7 are too few.
- 00:00 to 02:00: 740 runs of 559 commands from 76 senders; the largest sent 52. One run repeated the same check on the same files. 489 never started, of 1,672 in the day.

- One host for all gates is dropped (orchestrator, 24 Dec). A unit run beside a gate when two cores are idle stays open until a recorded day replays.
- A run sent again after a stop gets a new submit time (`submit` in host.sh). That rarely costs a turn: the queue serves the sender served longest ago, and a new run does not reset that. Of 606 such pairs in the day, 486 lost only their order among the sender's own runs. Keeping the old time would touch at most 120 pairs that had waited about 10 h together, and would move others back, with no extra room created. Rejected in the full and the narrow form (orchestrator, 24 Dec).

## What the note costs (f7rdg5nq)

Measured on m1 on 24 Dec on a copy of its records (3,014 runs, 50 waiting, load 36), three times five looks each, by turns: 2.20, 2.10 and 1.90 s CPU without it, 1.82, 2.00 and 1.94 s with it, so whole looks show no difference. Alone, 200 notes took 0.22 s CPU with nothing to write and 0.24 s when each wrote its line: 1.1 to 1.2 ms a look, about 0.1 % of a core. Not measured: the live queue, and cascade.

Resume here: once f7rdg5nq and f7gate5r are live for a normal day, replay it before any gate rule changes.

A rule of the test queue changed on 25 December at 05:42:45 on m1 and 05:43:05 on cascade (5a809bdcb097, ca664793d7de). A replay must not mix records from before and after it. On cascade a typecheck beside a landing gate gets 4,000 MB (3,000 before), one at a time, and ends early when it rereads its own files from disk for 30 s. On both hosts the wait for another typecheck has its own limit of 1,200 s, outside the 600 s.

## Second look, 25 December, 08:00

Read from the live server's hourly call counts and the queue logs. The totals show times before and after; they do not isolate one change from the load of the hour.

- Queue crash (f7crsh2k): no new line. Still 27 in the log of cascade and 30 in that of m1, all from 24 Dec before 21:40, all from older scripts. Repaired scripts serve the queue on both hosts.
- Ask lookups (f7askmss), `workstream.asks.get`: up to 22:00 on 24 Dec 1,266 calls, 12,248 s, 9.7 s each, longest 121 s. From 22:00 to 07:00: 3,339 calls, 1,093 s, 0.33 s each, longest 6.1 s. 92 % still find no ask.
- Pictures a mail names (f7mapst5): at least 11 pictures in 8 mails from 20:53 to 08:00, all to one thread. Counted from the stored pictures, so one that was already stored is missing. How long each copy took is unknown, because single steps are kept only since 07:18.
- Process list, `processes.list`: 1.98 s each from 15:00 to 22:00 on 24 Dec (3,990 calls, longest 47.7 s), 0.61 s from 22:00 to 06:00 (6,192, longest 9.6 s), 0.15 s from 06:00 to 08:00 (1,031, longest 1.8 s). The change that stops waiting for a slow machine (`8e842d22dae7`) went live at 06:17.
