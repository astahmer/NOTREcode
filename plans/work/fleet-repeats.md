---
work: plan
id: f7wst3aq
workstream: rcjhw814
short: Fleetrepeats
audience: internal
---

# Programs the fleet starts again for nothing (2026-12-24)

Owner's ask k440whh8. Two 15-second samples of every program started on cachyos and m1, and one day of ended test runs.
"Calculated" and "read" say where a number was not measured. The server's own repeats are in [repeated-work.md](repeated-work.md).

- [x] The list of a host's runs (`test:remote -- ls`) is one program instead of about nine for each run ^f7sts2kd
- [x] A checkout that has not rebased is answered by main's newest host script: old versions were 45 % of the starts on cachyos and 35 % on m1. Scripts already on a host lack it, so today's old ones go only as their checkouts rebase ^f7hnd4vr
- [x] The process that serves a queue goes through the kept runs once a look, not six times ^f7drn5xe
- [x] A `sleep` in a shipped shell script is red until it is counted with its reason (`shellSleeps`) ^f7grd6mz

Left, largest first (ask k440whh8). A host is one of cachyos and m1.

- [ ] Runs wait far longer than they run. 23 Dec 15:00 to 24 Dec 15:00: 505 h waited by runs that started, 54 h run; another 419 h by runs stopped or replaced before they started. The split is below; no fix is chosen, and a replay needs f7rdg5nq first ^f7qwt7hb
- [x] The queue notes, while runs wait, the idle cores, the spare memory and why the next run is held, so that a day can be replayed under another rule (ask k440whh8): `waits.tsv` on each host, a line only when one of them changes, at most every 10 s, at most 20,000 lines, no new process. Live only after the landing plan is on main (orchestrator, 24 Dec) ^f7rdg5nq
- [ ] A start and an end record for each landing gate, with its rule version and the load (ask k440whh8): thread 494b32fb builds it in `land-git.sh`; 49 gates of the day had no record ^f7gate5r
- [ ] m1 has slow spells in which its tests take five to ten times as long: on 24 Dec five of 16 recorded runs of `detached.test.ts` there had parts cut at 60 s or within a second of it; on cachyos one of 24 came as near and none was cut. The load does not tell them apart; a gate ran beside one of the five, the others were not looked at (ask k440whh8) ^f7mspe3w
- [ ] From the files being there to the first test file: 2.5 h a day for unit runs, 2 h for system runs; p50 2 to 8 s, the worst system run 186 s ^f7fst8jc
- [ ] A slow test start in three files: `claude-live` 1.4 h, `web-traffic-budget` 0.7 h, `serve-takeover` 0.6 h of host time a day ^f7srw9nd
- [ ] Two typechecks in one lane wait for each other: 85 of 489 waited, about 0.9 h a day (calculated) ^f7typ2qe
- [ ] Each keeper on the Mac lists every process with its start time at most once a second: 34 keepers, 0.05 to 0.2 of a core (calculated) ^f7kpr3wf
- [ ] A gate's own loops (`land-git.sh`, `give-way.sh`, `gate-clock.sh`) start 1 to 5 programs a second while it runs (read, not measured) ^f7gat4xg
- [ ] A fleet job that waits (`fj wait`) starts two programs a second; one job ran when it was looked at ^f7fjw5yh
- [ ] In `land-git.sh` (ask k440whh8): a gate stopped twice in a row keeps no logs, because `gate_killed` drops its trap before it copies; it should ignore the second TERM, with a two-TERM case in `gate-killed-stub.sh`. And the repair of generated files should write step files like any step. The queue covers both from outside for now. Waits for the ten counted gates of thread a01e41c2 ^f7twk3rm
- [ ] Search every place where a page, a list or an agent's turn waits for something it does not need first (another machine, a program, a disk scan, one slow item of many): a table with place, what it waits for, measured wait, how often and who fixes it, the worst five first, and a guard that finds new ones. The orchestrator sees the table before anything is fixed (its mail ab6b3f9d, the owner's words of 24 Dec 18:23, after ask k440whh8) ^f7wfrst2
- [ ] Copy the pictures a mail names after it is posted (row 5 of f7wfrst2, ask k440whh8). A missing file no longer holds a mail (`missing-picture-at-once`); one that exists is still copied first: 8 copies in 57 min took 0.1 to 5.9 s, and the 119 s one had no file. A posted message cannot change, so the copy needs a place of its own, or a file deleted before anyone looks is lost. Count a day of copies first ^f7mapst5
- [x] A test of the fleet queue could leave its own private queue running for hours (ask k440whh8): on 24 Dec three on m1, about 140 program starts a second together, 15 % of all there, and three on the Mac. The test now ends them itself ^f7tstq5v
- [x] The queue of a host ended when a client took a run back at the moment the queue read it; the waiting runs then waited until some client asked again (ask k440whh8). 27 times in the queue log of cachyos, begun on 23 Dec 05:46, none in that of m1 ^f7vnsh5r
- [ ] Read `workstream.asks.get` again once `waste-ask-misses` is live (row 3 of f7wfrst2, ask k440whh8): 206 of 206 lookups between 17:00 and 18:54 CET on 24 Dec found no ask, 642 s in all. Nothing else to build unless lookups that do find one stay slow ^f7askmss
- [ ] The finished commits of lines stopped since 23 December that are not on main (ask k440whh8). Thread de2fce13 owns the list until each is on main or dropped with a reason: `.tmp/lost-lines/2026-12-25/LIST.md` in its workspace has title, commit, thread, last word and every drop. Found 28 stopped and nine never queued; four are dropped, so 24 and nine are open on 25 December, 02:15 ^f7hst9wd
- [x] A stopped line stays open in the queue until its commits are on main, a later line that carries them lands, or somebody drops it with a written reason (ask k440whh8, approved by the orchestrator on 25 December). The queue status, `landing.queue` and the Work board show it ^f7qpn4sd
- [ ] The landing queue writes under its own name: main-check's notices (`tooling/land-queue/lead-notice.ts`) are stored as the owner's words, because `notre agents send` outside a thread speaks as the owner. The CLI should take an agent name alone as the sender, with a test that is red without it. Then the reminder to the thread of an open line (first after two hours, then daily) comes back. Waits for the landing lead's yes ^f7qsn4dr
- [x] A refused landing line shows once in the Landing queue (ask k440whh8, asked by the orchestrator on 25 December): while its work is not on main it stands under "Stopped, not on main" with its failing check, Log, Requeue and Drop…, and not again under "Needs attention". "Drop…" is the one word for giving up work and always asks why; Discard is gone, and a waiting line's button is Stop ^f7qdr2pw
- [ ] Once the open list is live: load the lines stopped since 23 December into it (`backfill.sh … write` beside the list) and note the drops made on purpose (ask k440whh8) ^f7bkf2wr
- [ ] A second look for changes that were called ready and never queued: the handover mails to the lead since 23 December against main (ask k440whh8). First find, by title only: nine code commits of `l-1278-small1-ready` (24 December, never queued) are on no newer branch, among them `38837d2f0261` (a new workspace writes its files outside the repository lock); table D of the list. The handover mails are still to be read ^f7hnd8vr
- [x] The guess `main red?` compares what a red test said, not only its name (ask k440whh8, asked by the landing lead on 25 December): 3784 and 3801 each had their own red in one shared test and were put back unchanged. The refusal carries `said=<hash>` of each new red and its message; a test without one is not excused. Replayed on the kept gate logs: those two differ, the shared reds of 21 and 24 December still match ^f7msgr8d

## Where the 505 hours go (f7qwt7hb)

Rebuilt from run times, gate times and the idle CPU noted at each start; no record says why a run was held. Summed over runs.

| Cause | cachyos | m1 | both |
| --- | --- | --- | --- |
| A landing gate has the host | 135 h | 116 h | 251 h |
| CPU full: under one idle core | 38 h | 83 h | 121 h |
| All three checkouts taken, a core idle | 37 h | 11 h | 48 h |
| A place and a core free, a heavy run was next | 15 h | 18 h | 33 h |
| A place and a core free, a unit run was next | 15 h | 16 h | 32 h |
| Nothing ran and no gate is known | 2 h | 18 h | 21 h |

- "A core idle" is one reading of one second before the next start, so the three rows with it are an estimate.
- On cachyos most of the gate hours come from what runs noted, not from a gate's own record.
- By the clock, at least one run waited for 19.1 h of the day. Landing runs waited 4.2 h.
- The hours from 00:00 to 02:00 hold about 340 of all 923 h, with up to 128 runs waiting on one host.

## Would another gate rule save hours? Not known yet (f7qwt7hb)

- A replay of the day under today's rules did not reproduce it, so no other rule was replayed. Its best total is 507 h against 505 h, but by luck: cachyos 299 h against 242 h, m1 208 h against 263 h. The mark, set before the first result, was 15 % for each host.
- Why: the hosts note their idle CPU only when a run starts, never while runs wait, and running workers explain about 5 % of how busy a host is.
- Gates on one host only would make landings wait (calculated, each gate sent at its recorded time): 5.9 h a day with all on m1, 97 h with all on cachyos, where gates take 1.39 times as long. Today two gates overlap for 1.9 h a day. 49 gates left no record and are not counted.
- Does a run beside a gate slow it? Unknown. cachyos has no green gate without one. m1: median 212 s without (7 gates), 226 s with one for half the gate or more (32 gates); the files and the load differ too, and the 7 are too few.
- 00:00 to 02:00: 740 runs of 559 commands from 76 senders; the largest sent 52. One run repeated the same check on the same files. 489 never started, of 1,672 in the day.

- One host for all gates is dropped (orchestrator, 24 Dec). A unit run beside a gate when two cores are idle stays open until a recorded day replays.
- A run sent again after a stop gets a new submit time (`submit` in host.sh). That rarely costs a turn: the queue serves the sender served longest ago, and a new run does not reset that. Of 606 such pairs in the day, 486 lost only their order among the sender's own runs. Keeping the old time would touch at most 120 pairs that had waited about 10 h together, and would move others back, with no extra room created. Rejected in the full and the narrow form (orchestrator, 24 Dec).

## What the note costs (f7rdg5nq)

Measured on m1 on 24 Dec on a copy of its records (3,014 runs, 50 waiting, load 36), three times five looks each, by turns: 2.20, 2.10 and 1.90 s CPU without it, 1.82, 2.00 and 1.94 s with it, so whole looks show no difference. Alone, 200 notes took 0.22 s CPU with nothing to write and 0.24 s when each wrote its line: 1.1 to 1.2 ms a look, about 0.1 % of a core. Not measured: the live queue, and cachyos.

Resume here: once f7rdg5nq and f7gate5r are live for a normal day, replay it before any gate rule changes.
