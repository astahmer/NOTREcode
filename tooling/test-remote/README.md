# `test:remote`: the workspace a run sends, and what it sends it over

`node --run test:remote -- <unit|system|acceptance> [--typecheck] [--changed] [--allow-local] [file filters]` runs a test
project (and the typecheck) on other machines. This directory is
that harness; [verification/README.md](../../verification/README.md#run-heavy-tests-on-a-remote-worker) is what a user
runs. With no worker answering, the run refuses and names the workers it tried and how to retry; a `unit` batch or
`typecheck` runs on this machine only with explicit `--allow-local` (or `NOTRECODE_TEST_REMOTE_ALLOW_LOCAL=1`),
while `system`, `acceptance` and `preflight` never run here. `node --run test:remote -- preflight` runs `node --run preflight` (every static landing check at once, each red step
named, the steps the lander regenerates reported apart) as one job on the roomiest worker, and never on this machine.
Beside it, the gate's test plan runs sharded over every worker: the unit files `checks.select` picks since
`fork_point(@ | main@origin)` plus every tree guard (`tooling/preflight/stamp.ts`). When both are green it writes
`.notrecode/preflight/<merged tree>.json` (keyed by `@` merged onto main@origin), the stamp `notre landing enqueue` asks for (`LANDQ_PREFLIGHT_STAMP=0` skips that check:
the lead's bypass; see [the integration-queue README](../../plugins/integration-queue/README.md#the-fleet-queues-preflight-stamp)).

| File           | What it owns                                                                                                                                                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`      | the run: inventory the workspace, enroll each configured worker, queue the planned shards (and typecheck/preflight job), stream every attempt, merge one report, write the partial state, exit with the first failure                                                                                           |
| `bootstrap.ts` | the script ssh runs on a worker: it unpacks the fleet worker bundle, points the worker at the host's shared blob cache (`$XDG_CACHE_HOME/notrecode/test-remote/blobs`) and stops that worker when the sender's stdin closes                                                                                     |
| `route.ts`     | what a run asks for (`unit --changed` through `checks.select`, `--typecheck`, `--allow-local`), and where it runs when no worker answers: refuses by default naming the workers tried; local opt-in runs only a unit batch or typecheck, `system`/`acceptance`/`preflight` never                                |
| `worker.ts`    | the worker list from the env vars, else workspace `.notrecode/test-workers.json`, else user `$NOTRECODE_HOME/test-workers.json`, and each worker's join timeout (60 s default, `joinTimeoutSeconds` in the file, `NOTRECODE_TEST_REMOTE_JOIN_TIMEOUT_SECONDS` overrides); no machine is named in the repository |
| `shards.ts`    | the split (`--shard=i/n`), the line prefixer and the merged report shape                                                                                                                                                                                                                                        |
| `plan.ts`      | `--shards auto` sizing (recorded durations, else file count; about 15 minutes of wall per shard) and the duration parser                                                                                                                                                                                        |
| `queue.ts`     | the shared shard work queue: workers' slots pull shards as they free up, a busy worker cools, a wall/host failure retries once on another worker                                                                                                                                                                |
| `state.ts`     | the baseline partial result (`total`, `missing`, `red`): only the missing shards resume next tick, and reds.txt waits for every shard's summary                                                                                                                                                                 |
| `runner.ts`    | one shard on one worker through `fleet.exec`, keeping the tail of each channel                                                                                                                                                                                                                                  |
| `snapshot.ts`  | a workspace's tracked files as one `ustar` archive, the payload a paired server receives instead of an SSH bootstrap                                                                                                                                                                                            |
| `worker.sh`    | what runs on the worker: its `node_modules` cache keyed by lockfile, toolchain and manifests, one scratch commit of the snapshot (so a test that reads the VCS has a repository), then one vitest shard (or the typecheck) in one of the host's slots, under its sleep inhibitor                                |
| `test/`        | the unit tests for those pieces                                                                                                                                                                                                                                                                                 |

## The snapshot has no history, so the worker commits it

`.git` and `.jj` are denied names in every fleet snapshot, and rightly so: a workspace's history carries refs, remotes and
whatever a `.git/config` holds. But a test that asks the VCS for the tree it runs in (`tooling/cache` reads `git ls-files`,
`git status` and `git rev-parse HEAD`; `apps/cli` completions asks for a key) then answered `fatal: not a git repository`
on the worker and went red only there — phantom reds every full run (2026-12-14).

So `worker.sh` makes one commit of exactly the files it was sent, as the run's own repository: no sender history, refs or
remotes travel with it, and `.git/info/exclude` names `node_modules` so the installed tree never enters the commit even
in a workspace whose `.gitignore` does not. The cost is one `git add` of the snapshot (22 s for 13.8k files on the
2026-12-14 host), paid once per shard. A machine without `git`, or a workspace that could not be committed, says so on
stderr and still runs the shard: the report carries the line, and only the VCS-reading tests are affected.

## Repeat syncs send only new content

`bootstrap.ts` gives the one-shot worker the host's shared content-addressed blob cache
(`$XDG_CACHE_HOME/notrecode/test-remote/blobs`, entries untouched for 14 days dropped at startup) instead of a fresh
cache under the run's temporary home. A later run's `Prepare` names only the hashes the host still lacks, so unchanged
files cost a manifest check and a local materialize instead of another transfer of the whole workspace. The worker writes
each new blob through a temporary neighbour and renames it into place, and does not prune a shared cache, so concurrent
runs on one host can reuse it safely.

## A shard's wall clock

By default a run plans one shard per worker **slot**; `--shards N` plans many small shards and `--shards auto` sizes
them to about 15 minutes of wall each from recorded durations (a Vitest results.json or `path<TAB>ms` lines), the file
count when none are recorded. Shards are pulled from one shared work queue as worker slots free up, so a busy host takes
fewer; `worker.sh` answers `[remote] busy` (exit 75) instead of waiting when `NOTRECODE_TEST_REMOTE_TRY_SLOT=1` and its
host has no free slot, or while its lander holds its landing lock (`/tmp/land-git.lock`, `NOTRECODE_TEST_REMOTE_LANDER_LOCK`
in tests): a gating host takes no run from anyone. Each shard's wall starts at the `[remote] started` line `worker.sh` writes once it holds its slot
lock, never when the run was queued: a shard that spent 31 minutes waiting behind another on its host used to spend its
whole wall waiting. A wall or host failure is retried once on another worker. With `--state <file>`, the run writes the
partial result (reds of finished shards, shards not run) and the next tick runs only the missing shards. The worker's
own kill is only a backstop an hour past that wall.

`unit` and `typecheck` shards are killed after 30 minutes; `system` and `acceptance` get 90 minutes, because they drive
real browsers, served processes and CLIs (2026-12-14: both `system` shards of the baseline run were killed at 30, then the
outer 60-minute `timeout` in `main-system.ts` killed the 60-minute retry one second before its shards' own wall, with both
still going after 59 minutes, so `main-system/reds.txt` was never written and every gate counted main's system reds as
new). One call that needs another wall sets `NOTRECODE_TEST_REMOTE_SHARD_TIMEOUT_SECONDS=<s>`; empty, zero or junk keeps
the project's default.

## Keeping the worker awake

A shard can outlast its worker's idle timer, and a machine that suspends mid-shard loses the run. So `worker.sh` runs the
shard under the sleep inhibitor the host already has: `systemd-inhibit --what=sleep:idle --why="notrecode test shard"` on
Linux, `caffeinate -i` on macOS. The hold is the shard's own process — no timer, no watched pid — so it ends when the
shard does, and the cancel that kills the shard's process group takes the inhibitor with it; nothing is ever hunted down
by name afterwards. A host with neither tool runs the shard directly, and so does a host whose `systemd-inhibit` refuses
the lock (polkit answers "Access denied" to an SSH login with no session, and a refused inhibitor exits without running
the shard, so `worker.sh` asks for the lock once first). The shard's stderr carries one `[remote]` line saying which
happened, so the merged report names it. The argv is built by `worker.ts` (shape copied from
`plugins/keep-awake`, not imported: tooling never loads a plugin) and read by `worker.sh` NUL-separated.

## The snapshot packer

`packSnapshot` packs the paths the caller's inventory named (`jj file list`, `git ls-files`) and nothing else: it never
walks the directory, so an ignored `.env` or a `node_modules` tree cannot enter by accident. The deny-list
`plugins/fleet/src/snapshot.ts` applies to every fleet snapshot is applied here too — a caller that names `.env`,
`node_modules/…`, `.jj/…`, a key or a SQLite database by hand gets it in `skipped`, never in the archive.

The bytes are deterministic: paths sorted, mode and owner fixed, no mtime. The same workspace packs to the same archive,
and a test unpacks it with GNU `tar` rather than with its own reader. It refuses rather than guesses — a path outside the
root, a directory or link the inventory should not have named, a file that changed while the archive was written, or a
size over `maxBytes` / `maxFileBytes`.

Nothing submits that archive yet: `node --run test:remote --` takes no `--server`, and the SSH bootstrap above is the only
path a run has today. Sending a local snapshot to a paired server needs one operation on the server side (a fleet
operation that receives an archive and runs the shards from it) — it belongs in `plugins/fleet`, not here — so the
packer is the half that already landed. `VISION.md` 13.31 is the line that stays open for it.
