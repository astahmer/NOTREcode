# `test:remote`: the workspace a run sends, and what it sends it over

`node --run test:remote -- <unit|system|acceptance> [--typecheck] [--changed] [--allow-local] [file filters]` runs a test
project (and the typecheck) on other machines. This directory is
that harness; [verification/README.md](../../verification/README.md#run-heavy-tests-on-a-remote-worker) is what a user
runs. With no worker answering, the run refuses and names the workers it tried and how to retry; nothing runs
on this machine without an explicit `--allow-local` (or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`), and `preflight` never
does. A `system` run drives browsers and served processes, so allow it here only for a file you name. `node --run test:remote -- preflight` runs `node --run preflight` (every static landing check at once, each red step
named, the steps the lander regenerates reported apart) in the hosts' queue ([below](#a-run-that-outlives-its-caller)), and never on this machine.
Beside it runs the gate's test plan: the unit files `checks.select` picks since
`fork_point(@ | main@origin)` plus every tree guard (`tooling/preflight/stamp.ts`). When both are green it writes
`.notrecode/preflight/<merged tree>.json` (keyed by `@` merged onto main@origin), the stamp `notre landing enqueue` asks for (`LANDQ_PREFLIGHT_STAMP=0` skips that check:
the lead's bypass; see [the integration-queue README](../../plugins/integration-queue/README.md#the-fleet-queues-preflight-stamp)).
Both run on that merged tree, not on the workspace's own: a line that is green alone and red on today's main gets no stamp. The output
names the line and the main@origin it was merged onto. A line that conflicts with main stops before anything is sent, with the files and the
rebase to run, and when the line changed meanwhile no stamp is written. When only main moved, the run still exits 0 without a stamp: its
last line says the checks were green, on which main, and that it need not run again. The typecheck
covers the packages the line can reach, as the landing gate's does.

| File                   | What it owns                                                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`              | what a command asks for, its test plan, and the local opt-in when no host takes it                                                                                                                                                 |
| `route.ts`             | the options (`unit --changed`, `--typecheck`, `--allow-local`), how many files one run takes, and what happens when no worker answers: refuses by default naming the workers tried; the local opt-in runs anything but `preflight` |
| `changed.ts`           | the unit files a change needs, for `unit --changed` and the preflight: what `checks.select` picked, or the landing gate's cut when the record cannot answer                                                                        |
| `worker.ts`            | the worker list from the env vars, else workspace `.notrecode/test-workers.json`, else user `$NOTRECODE_HOME/test-workers.json`, and which of them are paused; no machine is named in the repository                               |
| `detached-main.ts`     | the client: the snapshot as one commit, submit, wait, log, stop, ls, recordings brought back                                                                                                                                       |
| `connection.ts`        | the ssh options of every call to a host: one shared connection per host, kept for ten idle minutes                                                                                                                                 |
| `detached.ts`          | the split of a run over the hosts, what a host answers, and the verdict                                                                                                                                                            |
| `host.sh`              | what runs on a host: the queue, its lanes, the time limit and the kept results                                                                                                                                                     |
| `detached-reporter.ts` | the line each finished file writes                                                                                                                                                                                                 |
| `nightly.ts`           | the report of the nightly system run on main ([below](#every-system-file-on-main))                                                                                                                                                 |
| `durations.ts`         | recorded seconds per file from a Vitest `results.json`, for `tooling/land-shard`                                                                                                                                                   |
| `inventory.ts`         | the files a workspace holds, from jj or git, for the old-name rule                                                                                                                                                                 |
| `snapshot.ts`          | a workspace's tracked files as one `ustar` archive, the payload a paired server receives instead of an SSH run; its deny-list also holds for the queue                                                                             |
| `test/`                | the tests for those pieces                                                                                                                                                                                                         |

## A run that outlives its caller

`unit`, `system` and `acceptance` with files, `unit --changed`, `typecheck` and `preflight` all run this way: the command submits, waits
until every run has ended and exits with the first red. If it is cut, the same command again joins the runs it left. A
batch of unit files over 400 recorded seconds, or of more than 12 system files (36 s each on average), becomes several runs, so none meets
the time limit; a file with no recorded time counts 8 s. A shorter batch stays one run, which never waits for its own second half. A single
system file that needs over 10 minutes ends `Incomplete`.

`submit unit <files>` answers with an id in seconds and the run stays on the hosts; `wait <id>` collects it, now or
later, from any workspace: exit 0 green, 1 red, 75 still running. `run` does both. An agent whose command is cut, or
whose session ends, loses nothing. `submit typecheck` does the same for the whole repository's typecheck.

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
- **A short run does not wait behind long ones.** A run of at most 240 seconds, by the times the host recorded
  (`NOTRECODE_TEST_DETACHED_SHORT_SECONDS`), goes before longer ones that are not landing runs, until one of those has waited 5 minutes
  (`NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS`): that one is next. On a host with no room, one short unit run at a time still starts,
  with one worker, beside the long ones but not beside a gate, and only while its memory is free. The nightly run never uses the 5 minutes.
- **A run starts only in memory that is free for it.** A worker counts as 900 MB (`NOTRECODE_TEST_DETACHED_WORKER_MB`), a typecheck, a preflight
  and a system or acceptance run as at least 3 GB (`NOTRECODE_TEST_DETACHED_HEAVY_MB`), and 1.5 GB always stay free
  (`NOTRECODE_TEST_DETACHED_RESERVE_MB`). In a run's first 60 s (`NOTRECODE_TEST_DETACHED_GROW_SECONDS`) the memory it has not taken yet is
  kept for it. When only other programs' memory is in the way, unit runs go on past a heavy one that waits.
- **At most N heavy runs at a time**, on a host that cannot carry more: `echo 2 > ~/.cache/notrecode/test-remote/detached/heavy-limit`
  there. Heavy is a typecheck, a preflight, a system or an acceptance run; unit files still run beside them. Without the file only
  the memory and the lanes decide. The queue reads it each time it picks a run, so no restart is needed, and `rm` ends it.
  A file that holds no whole number from 1 counts as 1. On `emi` (20 GB, shared with Windows) it is 1 since 2026-12-24.
- **A host that stops answering keeps what it was given**, because it may have started it. New runs leave it out. `run` asks it
  again every 5 s, and moves its part only when the host says that the part still waits. The same files sent again are not started
  elsewhere either, unless you say `--fresh`.
- **A run goes where it starts first.** Each host says how many seconds a short run and any run would wait there, by the times it
  recorded. While a run waits, `run` and the older verbs look again after 3, 5, 10, 20 and then every 30 s, and send it to a host that would start it at
  least 5 s sooner. The first host gives it back with the same rename that starts a run, so it never runs twice. A run sent with
  `submit` stays where it was sent: nobody is there to look.
- **The output arrives while the run runs**, each line with its host's name when several are configured. A typecheck and a preflight still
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
  or its parent when `@` is empty), and every file of the older run asked for again. `wait` on the replaced id names the new one and
  exits 2. A run that has started, that asked for other files or that may be running on a host that did not answer stays;
  `--keep-older` on `submit` and `run` keeps both, for a proof on two versions.
- **Landing runs go first**, in the order they were sent, and are not counted. A workspace is the landing one when it holds the
  untracked file `.notrecode/landing-runs`; `ls` ends their lines with `landing`. How many runs a host does at once does not change.
  `submit` and `run` with `--main-red` put one command among them, for the fix of a test that is red on main.
- **Then runs named urgent**, with `--urgent` on `submit` or `run`, in the order they were sent; they count as waiting like any
  other. The flag is for a run that whoever leads the work named: nothing checks that, and `ls --all` shows each one with its
  workspace. Sending the same words again with either flag moves up the run that still waits.
- **The version on main serves every host's queue**, whoever submits. A command from a workspace whose `host.sh` is main's writes
  its name to the host's `newest` file; every start takes that one, and a process of another version gives its place to it with no
  run lost. So an older workspace does not bring an older order back, and an edited `host.sh` serves no shared queue before it
  has landed. A workspace from before this rule (2026-12-24) can still start its own version on an empty queue: the next
  `submit` or `wait` from a newer one replaces it.
- **The same files on the same tree run once**: the id is their hash, so a second request joins the first, unless that one
  can give no whole answer (stopped, cut, failed to install, or a host lost its part): then it is replaced. `--fresh`
  repeats an ended run, and the line of a red verdict is that command for its red files. It replaces the earlier result.
- **A landing gate comes first.** While its lock is held, or a gate elsewhere has a shard here:
  - Runs that had started before go on and are never paused: a stopped test hits its time limits. On a Linux host they are in
    `fj.slice` of the user's own systemd (`NOTRECODE_TEST_DETACHED_SLICE`; empty: none) at the idle CPU weight, main-check's
    helper with them. Weights count only between neighbours, so the gate has to be in a user slice too, `gate.slice`:
    `land-shard/host-slice.ts` puts its shards there. A Mac has no such weights: there a run has the lowest priority.
  - No new run starts, with two exceptions, each only while no other run is there. One is a gate whose every part is in
    `gate.slice`: one run with one worker beside it, ended as a whole at 3 GB without swap (`NOTRECODE_TEST_DETACHED_BESIDE_MB`),
    and only while 1.5 GB more are free for the gate. The other: after each gate that ended while runs waited, one of them
    starts, also when the next gate is already there, so gates back to back do not hold a run for ever.
  - A run a gate has kept waiting for 10 minutes goes to another allowed host without one, and says so. `run` and `wait` move
    it, `wait` only from the workspace that sent it. With one allowed host it stays, and `wait` says why.
  - A red run whose every red is a time limit, beside a gate, says so in one line. It stays red: run it again.
- **The host stays awake** while its queue has work (`systemd-inhibit` or `caffeinate`; without either it runs anyway).
- **The sent commits are packed again** once there are more than 20 packs (`NOTRECODE_TEST_DETACHED_MAX_PACKS`) and nothing
  runs. `test:remote -- ls` says how big they are. Only the stub test has exercised this so far: it has not yet run on a real host.
- **`ls` lists your own runs** and whatever runs now, and counts the rest; `ls --all` names every run. The queue of all
  workspaces was 232 lines when this was measured (2026-12-24).
- **Recordings come back as a patch.** `NOTRECODE_SCREENSHOTS` and `NOTRE_COMMAND_BUDGET` travel with a run, which then stays on
  one host and is never joined by a run without them. What it rewrote (ignored files aside) is applied to the workspace that
  waits, whether the tests were green or red. If a file changed there since, nothing is written: the patch is kept in
  `.tmp/test-remote/`, the exit code is 1 and the message names the command that merges it.
- A host a person paused in the fleet roster takes no new run; `wait` still collects what it already holds.
- A host needs `flock`; one without it is left out by name, with what to install.
- **Green is counted, not believed**: every requested file has to report its tests, over all hosts. A host that does not
  answer makes the verdict `Incomplete`, and so does one that lost the file list, a run in which no test ran, or a host that
  has no result: its checkout or install failed, its process was lost twice, or its disk was full when the result was to be
  written. A line `No verdict from <host>: …` says which.
  A change that needs no test sends nothing and says `nothing to run`.
- A run ends after 10 minutes (`NOTRECODE_TEST_DETACHED_CAP_SECONDS`), results go after 3 days
  (`NOTRECODE_TEST_DETACHED_KEEP_DAYS`), one wait lasts 240 s (`NOTRECODE_TEST_DETACHED_WAIT_SECONDS`), and nothing starts under 10 GB of free disk
  (`NOTRECODE_TEST_DETACHED_MIN_DISK_MB`). A refused submit, and `ls`, name the largest folders under `~/fleet/scratch` with the thread
  in each one's `.owner` file. Runs that already wait stay in the queue until there is room.

### The job runner of a host

`job-runner.sh` is `~/fleet/scratch/fjbin` on each host: jobs that wait their turn and outlive the shell that started them. It reads
`disk.sh` next to itself, so install both (a job that runs keeps the old file, which `mv` leaves alone):

```sh
scp tooling/test-remote/disk.sh <host>:fleet/scratch/disk.sh
scp tooling/test-remote/job-runner.sh <host>:fleet/scratch/fjbin.next && ssh <host> 'cd fleet/scratch && chmod 755 fjbin.next && mv fjbin.next fjbin'
```

- **Under 10 GB of free disk no job starts** (`FJ_MIN_DISK_MB`): `run` ends with 75 and the same list of folders, and a job that waited
  while the disk filled ends the same way.
- **Beside a landing gate no job starts**, with two exceptions: one that waited while a gate ended, and on Linux one job, with at most
  3000 MB of memory, beside a gate in `gate.slice`. Jobs there have the idle CPU weight; beside a gate outside that slice they keep to 4 of 12 CPUs.
- **`fjbin checkout <thread> <revision>` instead of a copy.** It moves a free checkout the thread already has on that host (a third argument names which one), or makes its first: a
  git worktree of one shared repository, with packages that are second names of the pnpm store's files. `--more` adds another. It refuses to
  move a checkout with unsaved edits, or one a job uses. An older folder joins with `echo thread:<id> > <folder>/.owner`.
- These are hard links because cachyos runs ext4, which cannot clone files. A tool that writes into `node_modules` in place would change
  the store for every checkout, so nothing there is edited by hand.

### A narrowed run

`unit --changed` and the preflight first copy main's test map from a host, at most once an hour
(`tooling/test-select/fleet-map.ts`), so `checks.select` can say which files a change reaches. An agent waits for the answer
of `unit --changed`, so of those files it runs:

- the tree rules, once (`tooling/tree-rules/test/tree-rules.test.ts`, the verdicts of `node --run tree:check`);
- the tree guards the change touches: a guard recorded to read or import a changed file, an edited guard, and a guard with no recorded
  input when the change is in its own package;
- the touched test files, then the closest tests, up to 60 recorded seconds, and no single file over 30.

The last lines name every file left out and why, and the landing gate still runs every guard. **A guard that reads the tree in a
child process has no recorded input: outside its own package only the gate runs it.** The preflight answers for the gate, so it
keeps every guard and takes the gate's 900 recorded seconds.

`checks.select` can still only say "everything" when the change touches the toolchain, or when no host gave a map and the
workspace's own record knows few files. Then `changed.ts` makes the landing gate's cut (900 recorded seconds): the touched test files, a new one always, the tree
guards, the tests of a touched package and the tests that import a changed module by name. Unlike the gate it does not
fill the budget with files nothing connects to the change. **A test that reaches the change only through other modules, in
another package, is left to the unit run on main.** The verdict says so: `Green (narrowed)`, then a last line with the
files that ran, the files left and why. `wait <id>` prints that line too. The 40 changes landed before 2026-12-23 need 66
to 292 of 3,104 unit files this way.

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
