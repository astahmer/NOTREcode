# `test:remote`: the workspace a run sends, and what it sends it over

`node --run test:remote -- <unit|system|acceptance> [--typecheck] [--changed] [--allow-local] [file filters]` runs a test
project (and the typecheck) on other machines. This directory is
that harness; [verification/README.md](../../verification/README.md#run-heavy-tests-on-a-remote-worker) is what a user
runs. With no worker answering, the run refuses and names the workers it tried and how to retry; nothing runs
on this machine without an explicit `--allow-local` (or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`), and `preflight` and
`handover` never do. A `system` run drives browsers and served processes, so allow it here only for a file you name.

`node --run test:remote -- handover` is the one check of a line with code before its handover
([the rule](../../AGENTS.md#before-you-push-or-open-a-pull-request)): the typecheck of what the line can reach, oxlint on its changed files, the
unused exports and the tree rules, side by side in one run on one host, on the line merged onto main@origin (`tooling/preflight/handover.ts`). A red
step runs once more on main in the same checkout, compared as the landing gate compares (`tooling/land-queue/static-diff.ts`): only what main does
not have refuses, and main's own reds are named. A line that changes `pnpm-lock.yaml` or `pnpm-workspace.yaml` is not compared, because the packages
installed there are not main's: all its reds count, and the output says so. Exit 0 green, 1 red, 2 not checked. It leaves no stamp.

`node --run test:remote -- preflight` is the small check
for a line that changes a registration, an operation, a flag, a setting, a feature entry or a generated file, one run on one host's queue ([below](#a-run-that-outlives-its-caller)) and never on this machine: the typecheck, the lint of the changed
files, the source-rule tests every landing gate starts with (`treeGuards` in `plugins/project-checks/src/tree-guards.ts`, read by both; the slow ones stay with the gate and are named), and at most ten unit files, the ones the change touches, then the ones beside it (`tooling/preflight/nearby.ts`; the output names
the ones it leaves out). A change that writes a registration, an operation, a flag, a setting, a feature entry or a generated file also runs the
other recorded lists it reaches (`recordedLists` in the same file, chosen by `tooling/preflight/recorded-lists.ts`); any other change skips them. It is red when an operation table the change can move (`packages/sdk`, `cli-exposed`) is outdated, naming the
file and `node --run regen`, and when a change to a package turns one of the three tests of what the web page downloads red (bundle size,
chunks of the first screen, package entries a browser may load). Its last lines say how many recorded seconds the related tests take and how long that is on each lander the
host knows; for a line too long for one, which areas of the change bring the most. That is advice, never a red. The landing gate runs its whole selection whatever this check says. Green writes
`.notrecode/preflight/<merged tree>.json` (keyed by `@` merged onto main@origin), the stamp `notre landing enqueue` asks for (`LANDQ_PREFLIGHT_STAMP=0` skips that check:
the lead's bypass; see [the integration-queue README](../../plugins/integration-queue/README.md#the-fleet-queues-preflight-stamp)).
`preflight --full`, only by name, runs `node --run preflight` (every static landing check at once, each red step named, the steps the
lander regenerates reported apart) and beside it the gate's test plan: the unit files `checks.select` picks since
`fork_point(@ | main@origin)` plus every tree guard (`tooling/preflight/stamp.ts`). That is hundreds of files on every host, and the gate runs them again.
Two rules keep the queue short: a new preflight or handover check of a workspace replaces its older one that still waits, and files that a run on its way
already holds for the same tree are not sent again to any host (between the commands of one machine).
Either check runs on that merged tree, not on the workspace's own: a line that is green alone and red on today's main gets no stamp. The output
names the line and the main@origin it was merged onto. A line that conflicts with main stops before anything is sent, with the files and the
rebase to run, and when the line changed meanwhile no stamp is written. When only main moved, the run still exits 0 without a stamp: its
last line says the checks were green, on which main, and that it need not run again. The typecheck
covers the packages the line can reach, as the landing gate's does.

| File                   | What it owns                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`              | what a command asks for, its test plan, and the local opt-in when no host takes it                                                                                                                                                                |
| `route.ts`             | the options (`unit --changed`, `--typecheck`, `--allow-local`), how many files one run takes, and what happens when no worker answers: refuses by default naming the workers tried; the local opt-in runs anything but `preflight` and `handover` |
| `changed.ts`           | the unit files a change needs, for `unit --changed` and the preflight: what `checks.select` picked, or the landing gate's cut when the record cannot answer                                                                                       |
| `worker.ts`            | the worker list from the env vars, else workspace `.notrecode/test-workers.json`, else user `$NOTRECODE_HOME/test-workers.json`, and which of them are paused; no machine is named in the repository                                              |
| `detached-main.ts`     | the client: the snapshot as one commit, submit, wait, log, stop, ls, recordings brought back                                                                                                                                                      |
| `hold.pl`              | the small program that stands in for a `wait` while there is nothing to do                                                                                                                                                                        |
| `again.ts`             | starts the client again after `hold.pl`                                                                                                                                                                                                           |
| `connection.ts`        | the ssh options of every call to a host: one shared connection per host, kept for ten idle minutes                                                                                                                                                |
| `detached.ts`          | the split of a run over the hosts, what a host answers, and the verdict                                                                                                                                                                           |
| `host.sh`              | what runs on a host: the queue, its lanes, the time limit and the kept results                                                                                                                                                                    |
| `detached-reporter.ts` | the line each finished file writes                                                                                                                                                                                                                |
| `nightly.ts`           | the report of the nightly system run on main ([below](#every-system-file-on-main))                                                                                                                                                                |
| `durations.ts`         | recorded seconds per file from a Vitest `results.json`, for `tooling/land-shard`                                                                                                                                                                  |
| `inventory.ts`         | the files a workspace holds, from jj or git, for the old-name rule                                                                                                                                                                                |
| `snapshot.ts`          | a workspace's tracked files as one `ustar` archive, the payload a paired server receives instead of an SSH run; its deny-list also holds for the queue                                                                                            |
| `test/`                | the tests for those pieces                                                                                                                                                                                                                        |

## A run that outlives its caller

`unit`, `system` and `acceptance` with files, `unit --changed`, `typecheck`, `handover` and `preflight` all run this way: the command submits, waits
until every run has ended and exits with the first red. If it is cut, the same command again joins the runs it left. A
batch of unit files over 400 recorded seconds, or of more than 12 system files (36 s each on average), becomes several runs, so none meets
the time limit; a file with no recorded time counts 8 s. A shorter batch stays one run, which never waits for its own second half. A single
system file that needs over 10 minutes ends `Incomplete`.

`submit unit <files>` answers with an id in seconds and the run stays on the hosts; `wait <id>` collects it, now or
later, from any workspace, and ends with the run: exit 0 green, 1 red, 75 when a host stayed silent. `run` does both. An agent starts
either as a background command and goes on, because its end wakes the agent; `wait <id> <seconds>` answers after that time, 75 while it
still runs. An agent whose command is cut, or whose session ends, loses nothing.
`submit typecheck` does the same for the whole repository's typecheck.

While a background command waits on one host, `hold.pl` takes the Node client's place under the same process id.
This applies to `wait <id>`, `run`, `unit`, `system`, `acceptance`, `typecheck`, `handover` and `preflight`.
The helper streams output with the same host labels. It restarts the client through `again.ts` when the run ends,
the connection breaks, or a queued run needs another look at available hosts (every five minutes).
The client reads the remaining run ids, previous exit codes and final actions from `NOTRECODE_TEST_REMOTE_AFTER`.
It collects recordings, prints the final verdict and writes a preflight stamp only for a successful check of the same tree.

Terminals keep Node so Ctrl-C can still stop the run on the hosts. Split runs keep it to track each host's output.
Windows, machines without `/usr/bin/perl` and callers that need the reports in memory (such as `t.ts`) also keep Node.

On the Mac on 2026-12-28, a background wait for `route.test.ts` used at least 171 MB before the change and 25.5 MB
with the helper. The first reading included the 15 MB `node --run` wrapper and the 156 MB client, excluding ssh.
The second included the wrapper, `hold.pl` and ssh. Both readings used the individual process ids.

Two reads answer what an agent otherwise opens an ssh session for:

- `ls`: per host the load, cores, free memory, disk and room for workers; per run its state, owner, project, files finished,
  reds, exit code and how long it has been in that state.
- `log <id> [lines] [--grep <regex>]`: the last lines a run wrote (40, at most 2000), while it runs and after it ended,
  green or red. The pattern is an extended regular expression and the host applies it, so only the matching lines travel. Exit 0 when a
  host holds the run, 2 when none does, 75 when one did not answer.

- **No service to install.** `host.sh` travels with each call. A run is a folder under
  `$XDG_CACHE_HOME/notrecode/test-remote/detached/runs`; one `drain` process per host starts runs while there are any, and
  ends with the last. A run whose process died with the host goes back to the queue once, also when its state file came back empty.
- **Never "no free slot".** A busy host queues. Each start takes as many workers as its files can use and the
  host has room for at that moment: the idle CPU of the last five seconds and the free memory (both kept in the run's `measured`, with whether a landing gate was running; a second not measured yet counts as 30 %);
  next comes the owner (the workspace) with the fewest running workers, then the one served longest ago; one never served there counts from when its
  run was sent, so a new owner name does not go first. A run that waited
  20 s on a host that never gets idle, and has no landing gate, starts with one worker at low priority.
- **A short run does not wait behind long ones.** A run of at most 60 seconds, by the times the host recorded
  (`NOTRECODE_TEST_DETACHED_SHORT_SECONDS`), goes before longer ones that are not landing runs, and any run that has waited 15 minutes
  goes before both, the oldest first. `echo 1800 > ~/.cache/notrecode/test-remote/detached/overtake-seconds` on a host makes that 30 there, at the next pick. On a host with no room, one unit run of at most 240 seconds
  (`NOTRECODE_TEST_DETACHED_SEAT_SECONDS`) at a time still starts,
  with one worker, beside the long ones but not beside a gate, and only while its memory is free. The nightly run never goes ahead this way.
  With the file `~/.cache/notrecode/test-remote/detached/seat-behind-long` (`touch` to switch it on, `rm` to switch it off), such a run also
  takes that seat when a longer run is first in line and cannot start. That one is held up by one short run at most: the seat is given
  only while a long run is going on, and not in the 6 seconds after a run in it has ended.
- **A landing run waits for one old run at most.** Landing runs and urgent ones go first, but a run that has waited 45 minutes
  (`NOTRECODE_TEST_DETACHED_PATIENCE_SECONDS`) goes before them, the oldest first, while no other unranked run is going on and
  none of the landing or urgent runs that wait was passed this way before. The nightly run is left out here too.
- **A run starts only in memory that is free for it.** A worker counts as 900 MB (`NOTRECODE_TEST_DETACHED_WORKER_MB`), a typecheck, a handover check, a preflight
  and a system or acceptance run as at least 3 GB (`NOTRECODE_TEST_DETACHED_HEAVY_MB`), and 1.5 GB always stay free
  (`NOTRECODE_TEST_DETACHED_RESERVE_MB`). In a run's first 60 s (`NOTRECODE_TEST_DETACHED_GROW_SECONDS`) the memory it has not taken yet is
  kept for it. When only other programs' memory is in the way, unit runs go on past a heavy one that waits.
- **At most N heavy runs at a time**, on a host that cannot carry more: `echo 2 > ~/.cache/notrecode/test-remote/detached/heavy-limit`
  there. Heavy is a preflight, a system or an acceptance run. Typechecks and handover checks are counted apart, up to N of them beside those, and unit files
  still run beside both. Without the file only the memory and the lanes decide. The queue reads it each time it picks a run, so no restart is needed, and `rm` ends it.
  The wait a host reports leaves out runs this limit holds back, so unit files are still sent to it.
  A file that holds no whole number from 1 counts as 1. On `emi` (20 GB, shared with Windows) it is 1 since 2026-12-24.
- **At most N workers for all runs and `fj` jobs together**, on a host that gets too hot: `echo 'workers 2' > ~/.cache/notrecode/test-remote/detached/host-limits`
  there. Every kind of run counts, typechecks too. A run that asks for more starts with what is left and keeps that to its end; with nothing
  left the line waits, and `waits.tsv` gives the reason `limit`. The queue reads the file each time it picks a run and `rm` ends it; it stops
  nothing that runs. A line `workers` with no whole number from 1 counts as 1. A worker is one test process, not one core: a browser test
  starts more. Landing gates are not counted.
  A job of the job runner counts with the number in its folder's file `workers`, and anything else with a file in `other-workers`
  named by its pid; without a number it is a full place, the cores divided by three (two on a Mac). `taken_workers` in `disk.sh` counts
  all of it, and whoever starts work holds `workers.lock` meanwhile. A left-over system file of main-check counts as one worker there.
- **A closed host** starts nothing: no run and no job of the job runner. Four kinds of lines in the same `host-limits` close it, each by itself,
  and what already runs goes on to its end:
  - `boot ID`, on a host that may have gone down for a reason, names the start of the machine it was opened for. After a restart the ids differ,
    however the machine came back, until somebody opens it:
    `f=~/.cache/notrecode/test-remote/detached/host-limits; { grep -v '^boot ' $f; echo "boot $(cat /proc/sys/kernel/random/boot_id)"; } >$f.next; mv $f.next $f`
    (the same command asks for this rule the first time).
  - `hours 08:00 20:00` opens it between those times only, by its own clock; `hours 22:00 06:00` goes past midnight.
  - `free-disk 20480 /mnt/c` closes it while the disk of that path has fewer MB free, for a disk the lanes are not on (theirs has its own floor):
    under WSL the Linux disk is a file that grows on the Windows one. It opens again by itself.
  - `quiet FILE MINUTES`, for a PC someone plays on (section "A PC someone plays on"): it closes the host while FILE says `yes`, and
    until FILE has said `no` for MINUTES. FILE is written by `play-watch.sh`; a FILE that is older than 120 s, or cannot be read, closes it too.

  A line of these that nobody can read, or a disk that does not answer within 5 s, closes the host as well. What waits starts within seconds of the opening.
  Until then `ls`, `submit` and `wait` say why it is closed, `waits.tsv` gives the reason `closed`, new runs go to an open host, and one that waits moves
  when its `wait` is asked and an open host starts it at once, without the time it waited here, so it passes nobody there; a landing run moves
  to any open host. The rest stays. A host without such a line is never closed. The hours of `notre fleet hours` are something else: with those a sender
  leaves the host out altogether, also while it is open.

- **A host that stops answering keeps what it was given**, because it may have started it. New runs leave it out. `run` asks it
  again every 5 s, and moves its part only when the host says that the part still waits. The same files sent again are not started
  elsewhere either, unless you say `--fresh`.
- **A run goes where it starts first.** Each host says how many seconds a short run and any run would wait there, by the times it
  recorded. Under `workers N` the waiting runs count as sharing those N workers, whatever each asks for. While a run waits, `run` and the older verbs look again after 3, 5, 10, 20 and then every 30 s, and send it to a host that would start it at
  least 5 s sooner and save at least 5% of the current estimated wait.
  The first host gives it back with the same rename that starts a run, so it never runs twice. A run sent with
  `submit` stays where it was sent: nobody is there to look.
- **The output arrives while the run runs**, each line with its host's name when several are configured. A typecheck, a handover check and a preflight still
  print theirs at the end.
- **Ctrl-C at a terminal stops the run on the hosts too.** A command without a terminal, such as an agent's, that is cut leaves its run
  to be collected.
- **Two ssh connections per host**, shared by every workspace of this machine and closed after ten idle minutes: one for the short calls
  (`~/.ssh/notrecode-test-*`), one for the calls that stay open while a run waits or runs (`~/.ssh/notrecode-wait-*`). sshd takes ten sessions
  per connection by default (`MaxSessions`); a call past the tenth opens a connection of its own, which takes 0.2 to 1 s more.
- **Only the difference travels**: a git pack from the newest commit the host has. Commits of this repository are sent, so
  name only hosts of your own. Files `snapshot.ts`'s rules deny are left out. A lane (a checkout with its packages) stays
  on the host, and installs again only when a manifest or the lockfile changed. With under 15 GB of free disk
  (`NOTRECODE_TEST_DETACHED_SPARE_DISK_MB`) the next queue start removes each lane but the first that nobody used for 4 hours
  (`NOTRECODE_TEST_DETACHED_LANE_IDLE_MINUTES`). A host nobody sends a run to removes nothing. After a restart
  of the host every lane is made anew by its next run, because a crash can leave packages empty. The modules Vitest compiled
  stay too, in `node_modules/.notrecode-module-cache`: one folder for each installed lockfile and Node version, the four used last,
  or only the one in use under those 15 GB. Vitest alone empties its folder whenever a branch with another lockfile ran. One
  process serves the runs of every checkout; each run is run by the `host.sh` it came with, so an older checkout's process
  does not break a newer verb. A host that refuses the connection is asked with a 2 s limit for the next 10 minutes.
- **Two commands of one workspace may wait on a host.** A third goes to a host with a place left, or is refused with the ids of
  those that wait: put its files into one run with theirs. A long batch or a preflight that is sent as several runs is one
  command, a run asked for again joins as ever, and a run that moves keeps its place.
- **A newer version replaces the older one that has not started.** Same workspace, same project, same jj change (the one of `@`,
  or its parent when `@` is empty), and every file of the older run asked for again. The older one may wait on any configured
  host, also when `NOTRECODE_TEST_REMOTE_WORKERS` limits the new one to another. `wait` on the replaced id names the new one and
  exits 2. A run that has started, that asked for other files or that may be running on a host that did not answer stays;
  `--keep-older` on `submit` and `run` keeps both, for a proof on two versions.
- **A waiting run leaves the queue once its workspace folder is gone.** Only proof counts: the folder the run was sent from is
  missing while its parent is there, seen on the machine that sent it. Silence, a dropped connection or a sleeping laptop prove
  nothing, a landing run never leaves, and a run another workspace joined stays. `wait` on one that left says so and exits 2, never a red. On: `touch ~/.cache/notrecode/test-remote/detached/leave-when-gone`
  on each host; off: `rm` it. The switch is on the host (`host.sh`, `gone`); the sender side is `sendAlone`, `detached-main.ts`.
- **A typecheck or a preflight says first that `handover` is the check before a handover**, in one line, a preflight with the lines it is
  for (the final version of a change to a registration, operation, flag, setting, feature entry or generated file), and then runs as asked. A landing run is not told (`wholeTreeNotice`, `detached.ts`).
- **Landing runs go first**, in the order they were sent, and are not counted. A workspace is the landing one when it holds the
  untracked file `.notrecode/landing-runs`; `ls` ends their lines with `landing`. How many runs a host does at once does not change.
  `submit` and `run` with `--main-red` put one command among them, for the fix of a test that is red on main.
- **Then runs named urgent**, with `--urgent` on `submit` or `run`, in the order they were sent; they count as waiting like any
  other. The flag is for a run that whoever leads the work named: nothing checks that, and `ls --all` shows each one with its
  workspace. Sending the same words again with either flag moves up the run that still waits. A run that moves to another host keeps
  the rank it has by then.
- **The version on main serves every host's queue**, whoever submits. A command from a workspace whose `host.sh` is main's writes
  its name to the host's `newest` file; every start takes that one, and a process of another version gives its place to it with no
  run lost. So an older workspace does not bring an older order back, and an edited `host.sh` serves no shared queue before it
  has landed. A workspace from before this rule (2026-12-24) can still start its own version on an empty queue: the next
  `submit` or `wait` from a newer one replaces it.
- **It also answers the questions of earlier versions of main** (`status`, `started`, `wait`, `log`, `ls`), so a cheaper answer reaches
  every checkout when it lands, not when each one rebases. The host's `of-main` file names the versions main has had; a version that
  is not in it, of a branch or a test, answers for itself, and so does an earlier one when the newest is gone.
- **The queue notes why its next run waits**, in the host's `waits.tsv`: time, reason (`disk`, `gate`, `lanes`, `heavy`, `memory`, `closed`,
  `cpu`), run, project, idle cores, spare memory, runs that wait, runs that run, their workers and the script. A line comes when
  one of these changes, at most every 10 seconds, and the file keeps at most 20,000 lines. It is there to replay a day under
  another rule (`plans/work/fleet-repeats.md`).
- **The same files on the same tree run once**: the id is their hash, so a second request joins the first, unless that one
  can give no whole answer (stopped, cut, failed to install, or a host lost its part): then it is replaced. `--fresh`
  repeats an ended run, and the line of a red verdict is that command for its red files. It replaces the earlier result.
- **Nothing of a run stays when it ends**, by itself, at the time limit or stopped. A typecheck starts a session of its own, which the
  end of the run's process group does not reach, so each run has a mark in its environment, and what still has it is ended too.
- **A landing gate comes first.** While its lock is held, or a gate elsewhere has a shard here:
  - Runs that had started before go on and are never paused: a stopped test hits its time limits. On a Linux host they are in
    `fj.slice` of the user's own systemd (`NOTRECODE_TEST_DETACHED_SLICE`; empty: none) at the idle CPU weight, main-check's
    helper with them. Weights count only between neighbours, so the gate has to be in a user slice too, `gate.slice`:
    `land-shard/host-slice.ts` puts its shards there. A Mac has no such weights: there a run has the lowest priority.
  - No new run starts, with three exceptions, each only while no other run is there. One is a gate whose every part is in
    `gate.slice`: one run with one worker beside it, ended as a whole at 3 GB without swap (`NOTRECODE_TEST_DETACHED_BESIDE_MB`),
    a typecheck or a handover check at 4 GB (`NOTRECODE_TEST_DETACHED_BESIDE_TYPECHECK_MB`), and only while 1.5 GB more are free for the gate. A run
    at that limit that reads its own dropped file pages again, 10,000 a second for 30 s (`NOTRECODE_TEST_DETACHED_CRAWL_PAGES`,
    `NOTRECODE_TEST_DETACHED_CRAWL_SECONDS`), is ended and says that it needs more. A run
    that cannot be put under its limit does not start. The other: after each gate that ended while runs waited, one of them
    starts, also when the next gate is already there, so gates back to back do not hold a run for ever. The third is a switch
    for a host that cannot fence a gate, a Mac: `echo 4500 > ~/.cache/notrecode/test-remote/detached/beside-gate` there lets one
    unit or system run start beside a gate, with one worker, while 4,500 MB are free past the 1.5 GB that always stay free, and
    only when that host has a recorded time for each of its files, under 5 minutes together. While the switch is on nothing else
    starts beside a gate, also not after one that ended: longer runs, a run with a file never timed there, typechecks, preflights
    and acceptance runs are passed over until no gate runs, or go to another host after 10 minutes. The queue reads
    the file each time it picks a run, and `rm` ends it; a file with no whole number from 1 is off, and so is one nobody touched
    for more than 60 seconds: whoever turns it on keeps a process that touches it.
    It starts nothing more and stops nothing that runs.
  - A run a gate has kept waiting for 10 minutes goes to another allowed host without one, and says so. `run` and `wait` move
    it, `wait` only from the workspace that sent it. With one allowed host it stays, and `wait` says why.
  - A red run whose every red is a time limit, beside a gate, says so in one line. It stays red: run it again.
- **A shortage of memory is never a red test.** On Linux each run is one group that the kernel ends as a whole, and before the
  desktop, the server or a gate (`run_kill_score` in `disk.sh`). A run that is killed goes back in the queue once, by itself, and
  shows no red of its first try; its log and the line `wait` prints say `repeated once`. Killed again it ends `Incomplete` and
  says why. A run that is red by its own tests, cut at its time limit, stopped by its client or replaced by a newer commit is
  never repeated.
  - Also repeated once, with the reason in the log: a run that never started because its memory limit could not be set, and one
    whose process vanished, as after a restart of the host.
  - Outside its memory limit the queue sees that something killed a run, not who: one killed by hand is repeated once too. End a
    run with `test:remote -- stop <id>` instead.
  - One that its limit beside a gate ended is repeated only when no gate runs, so without that limit. It stays on its host. If the
    gates leave no moment for it in 30 minutes, it ends and says so: send it again.
- **The host stays awake** while its queue has work (`systemd-inhibit` or `caffeinate`; without either it runs anyway).
- **The sent commits are packed again** once there are more than 20 packs (`NOTRECODE_TEST_DETACHED_MAX_PACKS`) and nothing
  runs. `test:remote -- ls` says how big they are. Only the stub test has exercised this so far: it has not yet run on a real host.
- **`ls` lists your own runs** and whatever runs now, and counts the rest; `ls --all` names every run. The queue of all
  workspaces was 232 lines when this was measured (2026-12-24).
- **Recordings come back as a patch.** `NOTRECODE_SCREENSHOTS`, `NOTRE_COMMAND_BUDGET` and `NOTRECODE_RENDER_BASELINE` travel with a run,
  which then stays on one host and is never joined by a run without them. A value holding a comma is refused by the runner (the list
  cannot travel whole); record one name per run. What it rewrote (ignored files aside) is applied to the workspace that
  waits, whether the tests were green or red. If a file changed there since, nothing is written: the patch is kept in
  `.tmp/test-remote/`, the exit code is 1 and the message names the command that merges it.
- A host a person paused in the fleet roster takes no new run; `wait` still collects what it already holds.
- A host needs `flock`; one without it is left out by name, with what to install.
- **A host with another version of `jj` than yours gets no test file that runs it**: a test of a jj fault stayed green on such a
  host with the repair taken out. One line says which host, both versions and how many files; they go to a host with your
  version, wait on a closed one that has it, or are refused with the versions. A file counts when it, or a test helper it names,
  holds the word `jj`; one that reaches jj only through product code is not found. The programs compared are the list in
  `tools.ts` and the `tool` line of `status` in `host.sh`.
- **Green is counted, not believed**: every requested file has to report its tests, over all hosts. A host that does not
  answer makes the verdict `Incomplete`, and so does one that lost the file list, a run in which no test ran, or a host that
  has no result: its checkout or install failed, its process was lost twice, or its disk was full when the result was to be
  written. A line `No verdict from <host>: …` says which.
  A change that needs no test sends nothing and says `nothing to run`.
- A run ends after 10 minutes (`NOTRECODE_TEST_DETACHED_CAP_SECONDS`). The time a typecheck waits for another one on the
  host is no part of them: it ends after 20 (`NOTRECODE_TEST_DETACHED_LOCK_WAIT_SECONDS`) and names what it waited for. Results go after 3 days
  (`NOTRECODE_TEST_DETACHED_KEEP_DAYS`), a wait looks again every 240 s (`NOTRECODE_TEST_DETACHED_WAIT_SECONDS`), and nothing starts under 10 GB of free disk
  (`NOTRECODE_TEST_DETACHED_MIN_DISK_MB`). A refused submit, and `ls`, name the largest folders under `~/fleet/scratch` with the thread
  in each one's `.owner` file. Runs that already wait stay in the queue until there is room.

### The job runner of a host

`job-runner.sh` is `~/fleet/scratch/fjbin` on each host: jobs that wait their turn and outlive the shell that started them. It reads
`disk.sh` next to itself, so install both (a job that runs keeps the old file, which `mv` leaves alone):

```sh
scp tooling/test-remote/disk.sh <host>:fleet/scratch/disk.sh
scp tooling/test-remote/job-runner.sh <host>:fleet/scratch/fjbin.next && ssh <host> 'cd fleet/scratch && chmod 755 fjbin.next && mv fjbin.next fjbin'
```

- **`fjbin wait <id>` ends with the job**, when its caller is gone, or after an hour at most: exit 0 ended (the job's own exit code is in its first line), 75 still going,
  1 its process is gone, 2 no such job. Start it as a background command and go on, as above.
- **Under 10 GB of free disk no job starts** (`FJ_MIN_DISK_MB`): `run` ends with 75 and the same list of folders, and a job that waited
  while the disk filled ends the same way.
- **Beside a landing gate no job starts**, with two exceptions: one that waited while a gate ended, and on Linux one job, with at most
  3000 MB of memory, beside a gate in `gate.slice`. Jobs there have the idle CPU weight; beside a gate outside that slice they keep to 4 of 12 CPUs.
- **A job counts in the host's `workers N`** with `fjbin run --workers N`, else with the largest `--maxWorkers` in its command, else as a full
  place (4 on cachyos, 5 on m1). It starts with what is left, from one worker up, and waits while nothing is left; Vitest and the
  typecheck are told the smaller number. After 5 minutes of waiting (`FJ_KEEP_AFTER`, in seconds) the next free worker is kept for it. Say `--workers 1` for a job that runs one process, or it takes the place of a whole test run.
  On a Linux host with a `workers N` line a job gets two cores per worker it counts and no more, whatever it starts (`CPUQuota`): a program
  with threads of its own runs slower there, so give it as many threads as it has cores, and `--max` for the longer time. A Mac has no such means.
- **Under 3000 MB of free memory no job starts on Linux**, also between two gates (`free_memory_mb` in `disk.sh`, 4500 MB beside a gate).
  A shortage ends a job as a whole, before the desktop, the server or a gate. Its state then says that it was killed from outside. It
  is not repeated by itself, because a job is any command and may have changed something.
- **A job that is stopped or cut at its limit leaves nothing running**, also not what it started in a session of its own. A job that ends by
  itself keeps what it left running, such as a server for the next jobs: stop that yourself.
- **`fjbin checkout <thread> <revision>` instead of a copy.** It moves a free checkout the thread already has on that host (a third argument names which one), or makes its first: a
  git worktree of one shared repository, with packages that are second names of the pnpm store's files on Linux and clones of them on a Mac. `--more` adds another. It refuses to
  move a checkout with unsaved edits, or one a job uses. An older folder joins with `echo thread:<id> > <folder>/.owner`.
- On Linux these are hard links because cachyos runs ext4, which cannot clone files. A tool that writes into `node_modules` in place would
  change the store for every checkout, so nothing there is edited by hand. On a Mac they are clones: APFS makes them faster than links.

### A narrowed run

`unit --changed` and the preflight first copy main's test map from a host, at most once an hour
(`tooling/test-select/fleet-map.ts`), so `checks.select` can say which files a change reaches. An agent waits for the answer
of `unit --changed`, so of those files it runs:

- the tree rules, once (`tooling/tree-rules/test/tree-rules.test.ts`, the verdicts of `node --run tree:check`);
- the tree guards the change touches: a guard recorded to read or import a changed file, an edited guard, and a guard with no recorded
  input when the change is in its own package;
- the touched test files, then the closest tests, up to 60 recorded seconds, and no single file over 30.

An answer runs at most 300 files (`mostRun` in `changed.ts`). Past that cap the files are ranked: the tree rules, the touched
test files, the touched tree guards, the closest tests (one, two, then three steps away from a changed file), the tests of a
changed package, then the rest; recorded before unrecorded, shorter before longer, then by name. `guards: 'all'` keeps its old
answer and is not capped.

The last lines name every file left out and why, and the landing gate still runs every guard. **A guard that reads the tree in a
child process has no recorded input: outside its own package only the gate runs it.** The preflight answers for the gate, so it
keeps every guard and takes the gate's 900 recorded seconds.

`checks.select` can still only say "everything" when the change touches the toolchain, or when no host gave a map and the
workspace's own record knows few files. Then `changed.ts` makes the landing gate's cut (900 recorded seconds): the touched test files, a new one always, the tree
guards, the tests of a touched package and the tests that import a changed module by name. Unlike the gate it does not
fill the budget with files nothing connects to the change. **A test that reaches the change only through other modules, in
another package, is left to the unit run on main.** The verdict says so: `Green (narrowed)`, then a last line with the
files that ran, the files left and why. `wait <id>` prints that line too. The 40 changes landed before 2026-12-23 need 66
to 292 of 3,104 unit files this way. The last line has the form `Narrowed: <run> unit files in this run, <left> left to main`
(or `to gate`), with `run + left` equal to the files selected.

### A PC someone plays on

A test host can also be a Windows PC used for games, with the runs in its Linux side (WSL). It closes to test runs while someone plays,
and opens by itself after 15 quiet minutes. `play-watch.sh FILE QUEUE` is the watcher, a systemd user service on that PC;
`play-watch.sh unit FILE QUEUE` prints the unit and installs nothing.

- **What it reads**, every 10 s, through `play-watch.ps1`: whether a program fills the screen (yes or no), the graphics load in percent, how much of
  it is the PC's own Linux side, and the seconds since the last key, mouse or controller input. It tells programs apart by process number only and
  never reads the name of one or anything of a window. The one program it looks up is the WSL machine (`vmmemWSL`), once at its start.
- **What it stores**: one line in FILE, `yes SINCE` or `no SINCE`, each time in place of the one before. The four numbers are not stored,
  and no history is kept, in the journal neither.
- **What counts as playing**: a full screen or a load of at least `NOTRECODE_PLAY_LOAD` (10), unless there was no input for 2 hours.
  Measured: 18 to 31 in a game, 0 to 1 on the empty desktop. A video may count too, which only keeps the host closed.
  The load of the Linux side is left out, so a graphics job there does not close the host. When that load cannot be told apart, all of it counts.
  Unknown counts as playing: a FILE older than `NOTRECODE_PLAY_STALE_SECONDS` (120) closes the host too.

**A Linux PC used for games** (not WSL) runs the same watcher with `play-watch-linux.sh` as its probe: `play-watch.sh probe` says
which one a machine uses. It counts as playing while a Steam game runs: Steam starts every game, Proton ones too, under its launcher
`reaper SteamLaunch AppId=<number>`. It reads the arguments of each process only to find those three words, and prints neither them nor which game it is. It reads no graphics load and no input, so a game left running counts as played,
and a game Steam did not start (Bottles, Lutris) is not seen. On such a PC the systemd user service comes from the machine's Home
Manager configuration; the `quiet` line is written once in `host-limits`, as on the Windows PC.

Another program asks with `play-watch.sh answer FILE`: it prints `yes SINCE`, `no SINCE` or `unknown`, and succeeds only for `no`.
A graphics job of the PC's own Linux side asks it every few seconds and ends on anything but `no`. A job that fills the card can push the load of a
light game in a window under the limit: it has to rest now and then for 20 s, so that one whole reading shows that game. Not measured yet: whether
Windows gives such a job's load to `vmmemWSL`. If not, its load counts as playing and ends the job.

While the answer is `yes`, the slice `fj.slice` has one processor thread (`CPUQuota=100%`) and the watcher touches `QUEUE/slowed`. The limit
lifts itself: after a `no`, when the watcher ends for any reason (`ExecStopPost` covers a kill), and when nothing readable came for 120 s. A run or
a job that had the limit and did not end green ends with code 76 and says in its log that it is not finished and can be sent again; a green one stays green.

Known limit: Windows itself does not know that WSL should go last: lowering the whole WSL machine there needs admin rights and is not done.

## Every system file on main

`system --nightly-main --report <file>` runs every system file of the commit checked out here. `tooling/land-queue/main-system.ts`
is its only caller ([how to switch it on](../../verification/README.md#the-nightly-system-run-on-main)). It sends runs of at most 12 files
and 400 recorded seconds, four at a time, as the owner `nightly-main`: on a busy host it takes its turn after agents with
fewer workers, and it waits for gates like any other run.

- `<file>` is a JSON report, saved after each run: a result per finished file (`passed`, `failed` with its red tests, or `cut`), the runs still to do,
  and the time each file took. The same command on the same commit goes on with the runs still to do; `--fresh` starts over.
- A run cut at the 10-minute limit keeps the answers it has, and each file it left gets a run of its own. A file cut alone is `cut`: it
  **needs splitting**, has no verdict and is never counted as passed. The next commit gives it its own run from the start.
- A run that ends red without naming a file is not believed: each of its files runs alone, so the red gets a name.
- The exit code is 0 only when every file passed.

## The snapshot packer

`packSnapshot` packs the paths the caller's inventory named (`jj file list`, `git ls-files`) and nothing else: it never
walks the directory, so an ignored `.env` or a `node_modules` tree cannot enter by accident. The deny-list
`plugins/fleet/src/snapshot.ts` applies to every fleet snapshot is applied here too — a caller that names `.env`,
`node_modules/…`, `.jj/…`, a key or a SQLite database by hand gets it in `skipped`, never in the archive.

The bytes are deterministic: paths sorted, mode and owner fixed, no mtime. The same workspace packs to the same archive,
and a test unpacks it with GNU `tar` rather than with its own reader. It refuses rather than guesses — a path outside the
root, a directory or link the inventory should not have named, a file that changed while the archive was written, or a
size over `maxBytes` / `maxFileBytes`.

Nothing submits that archive yet: `node --run test:remote --` takes no `--server`, and the hosts' queue over SSH is the only
path a run has today. Sending a local snapshot to a paired server needs one operation on the server side (a fleet
operation that receives an archive and runs the tests from it) — it belongs in `plugins/fleet`, not here — so the
packer is the half that already landed. `VISION.md` 13.31 is the line that stays open for it.
