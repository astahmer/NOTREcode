# test-leaks

The vitest global teardown that fails a unit or system run which leaves a test process or a temporary home behind. One
night of test runs left 39 orphaned `plugins/processes/src/supervisor/daemon.ts` processes (~3 GB) after their temporary
`NOTRECODE_HOME` directories were deleted; the supervisor fix stops that one daemon, and this check makes sure the next kind
of leak is named instead of accumulating.

## What it does

1. `setup` snapshots the live pids and every name under the temporary roots before the first test
   runs (`global.ts`).
2. `teardown` reads `ps -A -ww -o pid= -o command=` and keeps the processes whose `--home` names a temporary home this
   repo's test harnesses made. A process that appeared during the run and names one is a leak whether that home was
   deleted or is still there; one that predates the run is another session's, and one whose files sit in another checkout
   (`/home/…/wt/other/apps/web/src/dev.ts`) is that run's — several agents test in their own worktrees on this machine,
   and their web dev servers name `notrecode-web-…` homes of exactly the shape ours make. A command that names no checkout
   at all is this run's when its home is in the run's own temporary root (below). Anywhere else nobody can say who started
   it, so it is a warning.
3. It lists the temporary directories that appeared during the run and still exist, and fails on the ones in the run's own
   root, however young. One anywhere else is a warning once it is older than a minute: other runs and the gate's own steps
   make directories of the same names there. One that `tooling/gate-cache` was still using refused a green landing on
   2026-12-24. So a test that asks for a directory outside `TMPDIR` by name (two sandbox tests use `/var/tmp`) and leaves
   it is warned about, not failed.
4. It fails the run with every pid and path, why it matters, and the exact recovery: `ps -p <pid> -o command=` then
   `kill <pid>` for the pids you started. For each directory it names what it holds and the test files that make one,
   those this run ran first. It signals none of these, deletes nothing but the run's own root, and fails closed when
   `ps`, a temp root or a harness source cannot be read. A temp root the run can neither read nor write (a host whose
   sandbox keeps test runs to one folder) holds nothing of the run and counts as empty.
   A run of several projects is judged once, by the last teardown: vitest tears projects down in an order of its own, and an
   earlier one still sees the folder another project's setup made and has not removed yet.
5. It removes the run's own temporary root (below), however the run ended.

The prefixes come from the harness sources (`prefix: '…-'` in `*/test/**/*.ts` and `verification/src/**/*.ts`), read once at
teardown and only when a path outlived the run or a process names a temporary home: reading them takes 0.3 s on an idle
machine and 1 to 3 s on a busy one, and a run that left nothing does not need them. The first listing reads no source and
finishes before the first test: when it waited for them in the background, a home leaked in a run's first moments counted as
older than the run, and passed. A new test harness is covered without maintaining a list. Only a prefix ending with `-`
counts: `mkdtemp` appends its six random characters with no separator, so a prefix without that boundary would claim
unrelated directories (`prefix: 'm'` on a palette scope made every `/tmp/m…` directory this run's leftover), and the
other `prefix:` keys in a test are other settings. A pid present before the run
belongs to another session on the same machine: the check reports what this run leaked, not other runs' leftovers, and
names those as a warning instead.

## The run's temporary root

`setup` points TMPDIR at a fresh `mtr-…` directory (`run-root.ts`), so everything the run's tests and their children put in
a temporary directory is in one place. It goes with the run:

- **Green or red**: the last teardown reports what leaked, then removes the root with all it holds. Set
  `NOTRECODE_TEST_KEEP_TMP=1` to keep it and read what a test left.
- **Stopped** (SIGTERM, SIGINT, SIGHUP): the root is removed first, for 1.5 s at most, and the signal then ends the run.
- **Killed**: nothing can run, so the root stays. `.run-owner` in it holds the owner's pid and pid namespace, and the next
  run that starts in the same temporary directory removes it once that process is gone and the file is an hour old. A root
  in use, one from a sandbox with pids of its own and one without an owner file are never touched.

Before a root goes, whatever still has its working folder inside it is ended (`run-processes.ts`: SIGTERM, SIGKILL after
0.7 s) and a warning names it. The root is one run's alone, so nothing else can be hit. The report above cannot see these
processes, because they name no test home: on 2026-12-24 the fleet still ran 1Password daemons that a real `op whoami` had
started 5 to 18 hours before, shells waiting on a FIFO since the evening, and node children of tests cut days earlier.

Much of what a root holds is no test home, so the report does not name it: the profile and artifacts of a browser that ends
with its worker, the libraries Bun unpacks, Node's compile cache. When only an empty root was removed, those kept nearly
every root of a browser run: 384 of them held 4.4 GB of a host's memory disk (2026-12-23).

The compile cache is not shared between runs. Only a run that starts a tool which turns it on has one, a warm one saves 30
to 60 ms per start of vite's command, and a shared one would need its own pruning.

## Where it runs

`vitest.config.ts` sets `globalSetup: ['./tooling/test-leaks/global.ts']` on the `unit` and `system` projects. The
`acceptance` project is unchanged: it drives built bundles and its own processes, and a leak check there needs a separate
decision.

## Testing it

The pure parsing and classification live under `TestLeaks` (`leaks.ts`) and are covered by
`test/leaks.test.ts` (`leakedOf` with a run-created home, `temporaryHomes`, `homeReport`, `leakReport`). `test/run-root-removal.system.test.ts`
starts real runs that end green, red, stopped and killed, and looks at what is left. To prove the
teardown itself fails, add a throwaway test that spawns a detached child with `--home <a temp home you then delete>` (see
the probe described in the commit that added this check), run `pnpm exec vitest run --project unit <that test>`, and
confirm the run exits 1 naming the pid. A second throwaway test that creates a `notrecode-cli-…` directory, sleeps past the
grace period and leaves it proves the directory half the same way. Remove both and stop or delete exactly what they
created afterwards.
