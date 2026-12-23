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
| `detached-main.ts`     | the client: the snapshot as one commit, submit, wait, stop, recordings brought back                                                                                                                                                |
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

- **No service to install.** `host.sh` travels with each call. A run is a folder under
  `$XDG_CACHE_HOME/notrecode/test-remote/detached/runs`; one `drain` process per host starts runs while there are any, and
  ends with the last. A run whose process died with the host goes back to the queue once.
- **Never "no free slot".** A busy host queues. Each start takes as many workers as its files can use and the
  host has room for at that moment: the idle CPU of the last five seconds and the free memory (both kept in the run's `measured`; a second not measured yet counts as 30 %);
  next comes the owner (the workspace) with the fewest running workers, then the one served longest ago. A run that waited
  20 s on a host that never gets idle starts with one worker at low priority.
- **A short run does not wait behind long ones.** A run of at most 240 seconds, by the times the host recorded
  (`NOTRECODE_TEST_DETACHED_SHORT_SECONDS`), goes before longer ones, until one of those has waited 5 minutes
  (`NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS`): that one is next. On a host with no room, one short unit run at a time still starts,
  with one worker, beside the long ones or a gate, and only while its memory is free. The nightly run never uses the 5 minutes.
- **Only the difference travels**: a git pack from the newest commit the host has. Commits of this repository are sent, so
  name only hosts of your own. Files `snapshot.ts`'s rules deny are left out. A lane (a checkout with its packages) stays
  on the host, and installs again only when a manifest or the lockfile changed. With under 15 GB of free disk
  (`NOTRECODE_TEST_DETACHED_SPARE_DISK_MB`) the next queue start removes each lane but the first that nobody used for 4 hours
  (`NOTRECODE_TEST_DETACHED_LANE_IDLE_MINUTES`). A host nobody sends a run to removes nothing. One
  process serves the runs of every checkout; each run is run by the `host.sh` it came with, so an older checkout's process
  does not break a newer verb. A host that refuses the connection is asked with a 2 s limit for the next 10 minutes.
- **The same files on the same tree run once**: the id is their hash, so a second request joins the first, unless that one
  can give no whole answer (stopped, cut, failed to install, or a host lost its part): then it is replaced. `--fresh`
  repeats an ended run, and the line of a red verdict is that command for its red files. It replaces the earlier result.
- **A landing gate comes first.** While its lock is held, or a gate elsewhere has a shard here, a host runs one worker, plus one for a short run, or starts none when memory is short.
  Runs that had started before keep their workers.
- **The host stays awake** while its queue has work (`systemd-inhibit` or `caffeinate`; without either it runs anyway).
- **The sent commits are packed again** once there are more than 20 packs (`NOTRECODE_TEST_DETACHED_MAX_PACKS`) and nothing
  runs. `test:remote -- ls` says how big they are. Only the stub test has exercised this so far: it has not yet run on a real host.
- **Recordings come back as a patch.** `NOTRECODE_SCREENSHOTS` and `NOTRE_COMMAND_BUDGET` travel with a run, which then stays on
  one host and is never joined by a run without them. What it rewrote (ignored files aside) is applied to the workspace that
  waits, whether the tests were green or red. If a file changed there since, nothing is written: the patch is kept in
  `.notrecode/`, the exit code is 1 and the message names the command that merges it.
- A host a person paused in the fleet roster takes no new run; `wait` still collects what it already holds.
- A host needs `flock`; one without it is left out by name, with what to install.
- **Green is counted, not believed**: every requested file has to report its tests, over all hosts. A host that does not
  answer makes the verdict `Incomplete`.
- A run ends after 10 minutes (`NOTRECODE_TEST_DETACHED_CAP_SECONDS`), results go after 3 days
  (`NOTRECODE_TEST_DETACHED_KEEP_DAYS`), one wait lasts 240 s (`NOTRECODE_TEST_DETACHED_WAIT_SECONDS`), and nothing starts under 3 GB of free disk (`NOTRECODE_TEST_DETACHED_MIN_DISK_MB`).

### A narrowed run

`unit --changed` first copies main's test map from a host, at most once an hour (`tooling/test-select/fleet-map.ts`), so
`checks.select` can say which files a change reaches. An agent waits for the answer, so of those files it runs:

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
