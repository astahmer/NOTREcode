# land-shard

`shard-unit.ts` runs the `unit` Vitest project of one checkout split across the fleet hosts in parallel, and merges the
answer. The lander's gates use it for a file list worth splitting. The full run of main after every push, which used it too,
is gone since 2026-12-31 (the owner wants no whole-project run on any host), and so is its `--record`.

```sh
node tooling/land-shard/shard-unit.ts <tree> <out-dir> [--tag <name>] [--prepare | --stored]
```

Why: on 2026-12-07 almost every line fell back to the whole unit project, which ran on cascade alone: 13–23 min per
line at load 30–60, OOM-killed twice in a row on main-check, so two or three lines landed per hour while ten waited.

## How it splits

1. **Hosts** come from `$SHARD_HOSTS_FILE` (or `LANDER_SHARD_HOSTS` of the `LANDER_CONFIG` file `setup-lander.ts` writes; no default), one per line:
   `<name> <ssh-target|local> <port> <cores> <max-workers> <speed> [threads|forks]`. Each is probed first (load, free memory, free disk):
   `workers = min(max, cores − load1, free GB / 1.5)`, read on a Linux or a Mac host; under two it is skipped, and so is a host with under 10 GB of free disk or no answer. The
   lander itself (`local`) always keeps two workers, because the other gates run beside its shard. When the hosts left
   offer fewer than `SHARD_MIN_CAPACITY` (8) workers, the reachable skipped ones are taken back at two workers, except a
   host gating its own landing: it is left alone and the run goes smaller (`<host> left alone (landing, <n>w left)`).
   With no other host at all, the run waits for that gate to end, re-probing every `SHARD_LANDING_POLL` (15) s for up to
   `SHARD_LANDING_WAIT` (300) s, then exits 75 (a host failure, never a red).
   The last column names the Vitest pool of the host's batches in a gate: `forks` starts worker processes, which run a
   many-core Linux host's files 11 to 19 % sooner at 3 workers for about 0.4 GB more, and gain nothing at one (eve,
   102 files, three rounds each, 2026-12-23). Without it the project's own pool stays.
   `SHARD_EXCLUDE=<regex>` leaves hosts out (`test/capacity-stub.sh [<shard-unit.ts>]`).
2. **One shared queue, planned again at every claim (2026-12-23).** `vitest list --filesOnly --project unit` names the
   files. Each file has its own time per host: the one recorded there (`host-durations.json`, last written by the
   full run and still read; nothing renews it), else its time on another
   host by the median ratio of the files both ran, else `$SHARD_DURATIONS` (Vitest's `results.json` of the last full run,
   in reference-host milliseconds; an unknown file counts as 3 s) by the table's speed. A free host plans every file left
   over all hosts, longest first, each to the host that would end it earliest, counting when each host is free and what a
   round costs there (1.5 s on this host, 12 s over ssh). It then runs the first part of its own share in ONE
   `vitest run`, about half of the time left (`SHARD_ROUNDS`, 2), corrects its times by what the batch really took, and
   plans again. So a slow host never takes a file that would end after a faster one could have run it, and gets nothing
   when the selection is small. A host with no share asks again while files are left or a batch runs.
   The only host left, from the start or once the others are lost, runs everything left in one Vitest run (2026-12-24):
   nobody else could take a file, and every extra run costs a start and a wait for its slowest worker. Only when that is
   planned at more than 5 minutes does it keep the rounds: a batch is ended after `SHARD_BATCH_TIMEOUT` (900 s), and a host
   can be slower than its record.
   A file that calls `skipIf` or `runIf` is not moved because it is cheap somewhere: a host that skips its cases records
   it as cheap. It goes to the host where it takes longest, while that host is present.
   `SHARD_AWAY_FILES` names files this host runs itself (the line's own test files in a gate): the host-bound ones among
   them also run on one other host that answers, and `away.note` says where, or that none did. A quarantined file is
   left out: the unit project runs it on no host.
   `SHARD_FIRST` names files the hosts claim before the others (a gate's direct tests). A host takes another file only
   once the hosts finish the first ones sooner without it. `SHARD_LIKELY_RED` names files that lead even those (a gate's
   likely reds), however short they are.
   A host whose run leaves no Vitest summary (OOM, ssh drop) stops claiming and its files go back to the queue; when every
   host dropped, each one that can start tries the rest once more. One Vitest per small chunk was the first design:
   11m19s against 9m06s for one share per host fixed at the start, because Vitest's startup was paid per chunk.
   Every other host lost this way, or while installing, gets a line in `lost.note` at once, and the gate's verdict leads
   with it, landed or refused: `helper lost: eve after 0 files (InputsFailed: git log … exited 128)`.
   A helper that is only slow is taken for lost too, once another host has nothing to claim and the batch is late by
   what its files cost there (`ShardPlan.late`): its run is ended, the free host runs the files, and the line says
   `helper lost: cascade after 0 files (0m41s late with 27 files, run again on m1)`. Before this, gate 3283 (2026-12-24)
   waited 104 s for 27 files on a host with a full disk queue, and the gate's deadline then left them untested.
   A file such a host ended red before it was cut stays red, though it passes in the second run: the log names it in a
   failure summary, and the gate triages it like any other red.
3. **Trees.** The lander runs its shard in `<tree>`. A remote host gets the tree by `rsync` (no `node_modules`, no
   `.git`) into `<SHARD_REMOTE_ROOT>/shard-<tag>`, the queue beside it in
   `<SHARD_REMOTE_ROOT>/shard-<tag>.queue`, and installs from the lockfile against its own pnpm store
   (`--frozen-lockfile --prefer-offline`, 4–30 s warm). Each round ships its claimed file list with the run, so a
   missing list can never fall back to `vitest run` with no filter.
   A gate does this ahead: `shard-unit.ts --prepare` ships, installs and lists as the tests step begins, beside the floor
   and the selection, and the run takes that over through `SHARD_PREPARED`. It uses a prepared host only while the id in
   `<SHARD_REMOTE_ROOT>/shard-<tag>.tree` is the id of the tree it runs (the commit's tree plus every uncommitted change),
   and ships as before otherwise, with the reason in `shards.note` (`shipped again (…)`). The step ends the preparation with it.
   A host that lacks `node`, `pnpm` or `git` is named with it in `shards.note` (and in the rerun's note).
4. **CPU class (2026-12-08).** On cascade, `ananicy-cpp` puts every ssh-started process, and every `node`, in
   `SCHED_IDLE`: the shard there shared the CPU evenly with every helper run and delivered 0.27 reference seconds per
   worker-second against 1.0 for the same host alone (queue rates 16:30: cascade 0.51 for 2 workers, m1 2.50). A remote
   run now promotes its own session (the shell, Vitest and every test child, re-applied every 5 s because ananicy
   re-idles each new exec) to `SCHED_OTHER` nice 0, which an unprivileged user may do there (`RLIMIT_NICE` 31), so the
   shard wins over the idle helper runs; the idle-class runnable threads also come off the host's load1, so a host busy
   with helpers still gives the shard its workers. `SHARD_PROMOTE=0` turns both off, and a host without `chrt` runs as
   before.
5. **Answer.** `tests.log` holds every shard's output under `=== shard <host>` (`=== batch N <host>` inside), so the
   lander's triage (known reds per file, rerun alone, flakes) reads it unchanged. `rc` is 0 green, 1 a test failed, 75 a
   file never completed (the lander turns 75 into `HOST_FAILED`, which requeues instead of refusing). `shards.note` is
   one line the lander prints in its VERDICT: `sharded 3m40s: m1 4w 803f i0s 2m31s; eve 8w 1189f i29s 3m38s;
   ends m1 2m31s eve 3m38s spread 1m07s; queue 2035 files, longest 86s, rounds m1 3 eve 2`.
   The ends count from one common start, so a host that started late shows it. It ends with the files whose tests a host
   skipped (`skipped tests: a.test.ts 5/5 on eve`): green there, but a missing tool or platform proved nothing. A line's own
   file is named so in `away.note`; the lander runs that file itself in every gate. Both notes then name the commands a
   host of the run lacks (`missing commands: jq on eve`), which refuses nothing. The list is `host-commands.ts`: a test
   that skips without a command adds it there, and `setup-lander.ts` names the missing ones too.
   Measured on 2026-12-07 (the lander m1-prime M1 Pro, eve-fixe Ryzen 7 3800X under WSL, cascade Ryzen 5 2600). These rows
   are from before the queue, with one share per host fixed at the start; the numbers of the queue are in [verification/bench/unit-speed](../../verification/bench/unit-speed/README.md):

| Run                          | Total  | m1 (lander)          | eve                      | cascade                      |
| ---------------------------- | ------ | -------------------- | ------------------------ | ---------------------------- |
| probe, uncalibrated          | 5m38s  | 4w 803 files 2m32s   | 8w 1 189 files 5m38s     | skipped, load 37             |
| landing l-r50-plan2, 01:41   | 4m30s  | 4w 1 301 files 4m05s | 8w 693 files 35s + 3m55s | skipped, load 12             |
| landing l-r50-plan2, 01:50   | 6m35s  | 2w 995 files 5m50s   | 6w 781 files 12s + 6m23s | 2w 218 files 72s + 2m09s     |
| main-check 3632777d, 01:48   | 8m40s  | 2w 797 files 5m51s   | 8w 838 files 58s + 6m11s | failed shipping, rerun on m1 |
| before: cascade alone, 01:28 | 11m02s | —                    | —                        | 10w, the whole project       |

The second landing ran beside the first sharded main-check, so both shared every host and the load-based share left
the lander two workers. Since then the lander always keeps its configured workers (its load is mostly its own gates),
and main-check ran with `SHARD_EXCLUDE=m1`, on eve and cascade only. The main-check row also found a race: `rsync`
shipped the tree while the lander's own shard was writing `apps/web/dist`, so the remote shards now ship first, the
ignored build folders stay home, and rsync's "files vanished" exit counts as shipped. Speeds in `shard-hosts.tsv` came
from the probe: m1 4.8, eve 1.2, cascade 1.0.

## The fleet scripts that call it

They live outside the repository (on the lander `~/fleet/bin`, on the lead's Mac the fleet folder); each change keeps
the previous version beside it as `<script>.bak-shard`.

| Script        | Change (2026-12-07)                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `land-git.sh` | The FULL lane runs `shard-unit.ts "$W" "$G/shards" --tag lander` instead of rsync + one `vitest run` on cascade; the   |
|               | shard note joins `SELECTNOTE`, so the VERDICT prints per-shard times; rc 75 writes `tests.host` (HOST_FAILED).         |
|               | A batch whose stacked lines both moved a size budget (a budget-file conflict, or two members touching one) takes the   |
|               | incoming side, then runs `set-budgets.ts` once on the integrated tree and commits `build: size budgets for the landing |
|               | batch …`with the`Budget-Raise:` trailers.                                                                              |

The same change made a conflict in the research index, the scene index, a `*.gen.json`, a `generated/` file or a capture
stamp count as generated in a batch (take the incoming side, regenerate once): every line regenerates
`research/README.md`, so two lines in one batch always conflicted there. `test/land-git-batch-stub.sh [<land-git.sh>]`
stages two such lines through the lander's own `stage` in a scratch repository (5/5 on the new script, 0/5 on
`land-git.sh.bak-shard`, which refuses the second line as CONFLICTS).

`tooling/land-line/set-budgets.ts` is the budget step both `landq.sh stage` (per line, against main) and `land-git.sh`
(once per batch) run; the lander keeps a copy in `~/fleet/bin`.

`SHARD_ONLY=<regex>` limits a run to the unit files matching it, for a probe of the script itself, never for a gate;
`SHARD_EXCLUDE=<regex>` leaves hosts out by name. `SHARD_FILES=<file>` runs only the unit files it lists: the lander
shards a selection whose work is over about 60 s on its host alone (that host's own seconds per file, and 2 to start each,
over its workers; `LAND_SHARD_ABOVE`), because 400-900 selected files took 180-520 s there against about 215 s for the
whole project sharded. m1 keeps its 4 workers for the lander's own shard. Since 2026-12-07 (`land-git.sh.bak-r67`) the
lander's gate folder is `~/fleet/land-git-gates` (was `/tmp`, which a reboot wipes), it restores
`reads.json` beside the map, and the VERDICT names every `fallback:` path the selector answered by owning package.

## Rerunning a new red alone, here then elsewhere

A failure this loaded lander alone sees refuses nothing: on 2026-12-07 lines bounced on files that pass alone (flows, media,
file-changed, composer-popover-slot). `land-git.sh`'s `triage` hands the tests gate's new reds to
`rerun-alone.ts <tree> <out-log> <file>…`, which runs them with one worker, up to two completed runs on two hosts. The
second runs only what the first left red, and a test is new red only when it failed on both.

The lander tries first, with the tree it already has. Meanwhile the script probes the other hosts of `shard-hosts.tsv`
(ranked by load1 / cores, skipping unreachable ones and those under 2 GB free), sends the tree to the least-loaded one
(rsync and install in `<SHARD_REMOTE_ROOT>/shard-lander`, the folder this gate's shard just used), and runs there what is
still red. A pass here
ends it without them. Until 2026-12-23 the other host tried first: in 38 gates its tree took 21 s at the median and 60 s at
p90 to arrive, before a run of 4 s. A host that gives no vitest summary does not count as a try, and when none completes
every failure stands (exit 75). The VERDICT says where: `tests: FLAKY n passed alone on m1 (…)` or
`… first new: <id>; reran alone on m1,cascade`.
The system gate still reruns on the lander (its bundle tests need the lander's build).

The callers name the red tests in `RERUN_RED_IDS`. A run in which one of them was skipped (`skipIf`, `runIf`) is no try for
its file: the next host gets it, and when every host that answered skips it, the file stays red and the note says so.

`test/rerun-alone-stub.sh [<land-git.sh>|-] [<part>...]` drives the script and the lander's own `triage` with stub `ssh`, `rsync` and
`pnpm`.
