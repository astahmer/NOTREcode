#!/usr/bin/env bash
# land-git.sh <branch>... — runs ON A FLEET LANDER (git, no jj; macOS or Linux). Stages fleet branches onto main in one
# batch: cherry-pick each branch's own commits (origin/main..origin/<b>) onto a staging worktree at origin/main, skip a
# branch that conflicts, gate the stack once, then leave the verified commit in this clone as branch `_lander` and print
# `LANDED <token> <sha>`. The queue host fetches that sha over ssh and pushes main fast-forward only: a lander never
# pushes main, so a sleeping or stale lander has nothing to push with. Prints exactly one VERDICT line per branch (the
# Mac's auto-fix reads them).
# A refusal also carries `repro=<sha> <command>`: the staged commit, and the exact command that reproduces the red step in
# a checkout of it (it installs first). The gate record keeps that command as `repro{sha,run}` and the failing log's last
# 40 lines as `tail`, so a helper fixes a refusal without an ssh roundtrip to read the log (2026-12-08,
# tooling/land-queue/README.md).
# A Linux lander cannot check the macOS-only TUI frames (the caffeinate snapshots under apps/tui/test/__screens__): its
# verdicts carry `frames=mac-only`, one word, so a Mac session knows the refresh is still owed.
set -uo pipefail
# Every path comes from the host's lander.conf (written by tooling/land-queue/setup-lander.ts), named by LANDER_CONFIG:
# the queue passes it on every run. Nothing is derived from a home directory; a missing file or key is a host failure
# that names the fix, never a guess. LAND_W / LAND_G still override the worktree and gate folder (gate replay, stubs).
LANDER_KEYS="LANDER_CLONE LANDER_WT LANDER_MAIN_WT LANDER_GATES LANDER_GATE_LOGS LANDER_TEST_MAP LANDER_KNOWN_REDS LANDER_FLAKES LANDER_GATES_FILE LANDER_SHARD_HOSTS"
host_failure() { # host_failure <why> <branch>...: one HOST_FAILED verdict per line, so the queue requeues them elsewhere
  local why=$1; shift
  echo "land-git: $why" >&2
  for b in "$@"; do echo "VERDICT agent-imp-$b HOST_FAILED $why"; done
}
config_error() { # config_error <why> <branch>...: a host that cannot run the gate at all, named with the fix
  host_failure "missing-config: $1" "${@:2}"
}
CONFIG_WHY=""
if [ -z "${LANDER_CONFIG:-}" ]; then CONFIG_WHY="LANDER_CONFIG is not set: write this host's lander.conf with tooling/land-queue/setup-lander.ts and pass LANDER_CONFIG=<path>"
elif [ ! -f "$LANDER_CONFIG" ]; then CONFIG_WHY="$LANDER_CONFIG does not exist: write it with tooling/land-queue/setup-lander.ts"
else
  . "$LANDER_CONFIG"
  for k in $LANDER_KEYS; do [ -n "${!k:-}" ] || { CONFIG_WHY="$LANDER_CONFIG has no $k: rerun tooling/land-queue/setup-lander.ts"; break; }; done
fi
if [ -n "$CONFIG_WHY" ]; then config_error "$CONFIG_WHY" "$@"; return 78 2>/dev/null || exit 78; fi
# Retried landings reuse signed gate results from the R2 result cache (2026-12-04); no LANDER_CACHE_ENV = no cache.
[ -n "${LANDER_CACHE_ENV:-}" ] && [ -f "$LANDER_CACHE_ENV" ] && set -a && . "$LANDER_CACHE_ENV" && set +a
[ -n "${LANDER_PATH:-}" ] && export PATH=$LANDER_PATH:$PATH
# A lander that shards nothing (the queue host as last resort): LANDER_NO_SHARD=1 runs every unit file here, on at most
# LANDER_MAX_WORKERS workers (4). The variables LAND_NO_SHARD / LAND_MAX_WORKERS override them.
NO_SHARD=${LAND_NO_SHARD:-${LANDER_NO_SHARD:-0}}; MAX_WORKERS=${LAND_MAX_WORKERS:-${LANDER_MAX_WORKERS:-4}}
# load_cap: a host whose load1 is over LANDER_LOAD_LIMIT (16) when a gate starts runs its unit workers, here and in its
# own shard, at LANDER_MAX_WORKERS_UNDER_LOAD (2026-12-07: m1 ran 4 workers at load 22-33 and 8 of 39 failures were
# 10 s timeouts). Unset key = no cap. LOADNOTE says so in the verdict.
LOADNOTE=""
load_cap() {
  local limit=${LANDER_LOAD_LIMIT:-16} cap=${LANDER_MAX_WORKERS_UNDER_LOAD:-} load
  [ -n "$cap" ] || return 0
  load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || LC_ALL=C sysctl -n vm.loadavg | awk '{print $2}') # LC_ALL: a French Mac says 9,5
  awk -v l="${load:-0}" -v m="$limit" 'BEGIN { exit !(l > m) }' || return 0
  [ "$cap" -lt "$MAX_WORKERS" ] && MAX_WORKERS=$cap
  export SHARD_LOCAL_MAX_WORKERS=$cap
  LOADNOTE="; load $load over $limit: $cap unit workers here"
}
# One persistent Vitest transform cache per host (shard-unit.ts passes --fsModuleCachePath); unset = off.
[ -n "${LANDER_VITEST_CACHE_DIR:-}" ] && export LAND_VITEST_CACHE_DIR=$LANDER_VITEST_CACHE_DIR
# A gate never waits in this user's queue for heavy runs (AGENTS.md, baseline rule 14: the landing gates never meet
# it). Nothing said so to vitest: under memory pressure that queue has one slot, so a system red's rerun on main waited
# 209 s for the rerun alone it was meant to run beside, and the triage of one file took 305 s (2026-12-23, m1).
export NOTRECODE_HEAVY_QUEUE=off
# The shard and rerun helpers read the same config; these name their keys explicitly for any helper version.
export LANDER_CONFIG SHARD_HOSTS_FILE=$LANDER_SHARD_HOSTS SHARD_DURATIONS=$LANDER_TEST_MAP/results.json
[ -n "${LANDER_SHARD_REMOTE_ROOT:-}" ] && export SHARD_REMOTE_ROOT=$LANDER_SHARD_REMOTE_ROOT
[ -n "${LANDER_SHARD_REMOTE_PATH:-}" ] && export SHARD_REMOTE_PATH=$LANDER_SHARD_REMOTE_PATH
[ -n "${LANDER_SHARD_REMOTE_TMP:-}" ] && export SHARD_REMOTE_TMP=$LANDER_SHARD_REMOTE_TMP
# A local run's scratch space: on a host whose /tmp is a tmpfs under fleet's own free-disk floor (cachyos: 7.8 GB against
# fleet.minFreeDiskMb's 8 GB) every local vitest run fails the fleet placement tests, and a gate that fills /tmp cannot
# write its reruns or its leak check (2026-12-08: 30 reds on main that pass on the gate volume, two refused lines).
# LANDER_LOCAL_TMP names a directory on that volume; unset keeps the host's own temp root.
[ -n "${LANDER_LOCAL_TMP:-}" ] && { mkdir -p "$LANDER_LOCAL_TMP" && export TMPDIR=$LANDER_LOCAL_TMP; }
# macOS ships no coreutils `timeout`, and a no-op in its place let a stuck step hold the m1 lane until somebody looked.
# The gate writes its own beside its state and puts it on PATH, so every caller below it has the limit too, bash children
# and shard-unit.ts included. perl comes with macOS. Same contract as GNU's: the command's own exit code, 124 on the
# limit, 126/127 for a command that does not start; the command runs in its own process group. Two things more: every
# group under the command ends with it (a nested timeout's, a detached child's), and what ignores TERM gets KILL after
# LAND_TIMEOUT_GRACE seconds (5). LAND_TIMEOUT=perl uses it on a host that has GNU's, for its test.
# own_timeout_keep <new> <file>: a file with the same text stays. macOS scans an executable it has not seen before it starts
# it, one at a time for the whole machine: a replaced one took 178-269 ms on its first call on the m1 lander against 9-24 ms
# (load 27), and up to 95 s behind a full queue of scans (2026-12-23).
own_timeout_keep() { if [ -x "$2" ] && cmp -s "$1" "$2"; then rm -f "$1"; else mv -f "$1" "$2"; fi; }
own_timeout() { # own_timeout <dir>: writes <dir>/timeout and puts <dir> first on PATH
  local dir=$1
  [ -x /usr/bin/perl ] || { echo "land-git: this host has neither timeout nor /usr/bin/perl: no step has a time limit; install GNU coreutils" >&2; timeout() { shift; "$@"; }; return 0; }
  mkdir -p "$dir" && cat >"$dir/timeout.$$" <<'PERL' && chmod +x "$dir/timeout.$$" && own_timeout_keep "$dir/timeout.$$" "$dir/timeout" && export PATH=$dir:$PATH
#!/usr/bin/perl
# timeout <seconds> <command> [args...], written by land-git.sh (own_timeout) on a host without GNU timeout.
use strict;
my $limit = shift @ARGV;
if (!defined $limit || $limit !~ /^\d+$/ || !@ARGV) { print STDERR "usage: timeout <seconds> <command> [args...]\n"; exit 125 }
my $grace = $ENV{LAND_TIMEOUT_GRACE} || 5;
my $mine = getpgrp(0);
my ($pid, %seen, %group);
sub look { # every group of the command's tree; a pid seen once stays a root, its children outlive it as init's
  my (%kids, %pgid);
  for (`ps -A -o pid=,ppid=,pgid=`) { my ($p, $pp, $g) = split; push @{$kids{$pp}}, $p; $pgid{$p} = $g }
  my @todo = keys %seen;
  while (defined(my $p = shift @todo)) {
    $group{$pgid{$p}} = 1 if $pgid{$p} && $pgid{$p} != $mine;
    for my $k (@{$kids{$p} || []}) { push @todo, $k unless $seen{$k}++ }
  }
}
sub finish {
  my $code = shift;
  exit $code unless $pid;
  $SIG{$_} = 'IGNORE' for qw(TERM INT HUP ALRM);
  $seen{$pid} = $group{$pid} = 1;
  look();
  kill 'TERM', map { -$_ } keys %group;
  for (1 .. $grace * 5) {
    waitpid $pid, 1;
    look();
    last unless grep { kill 0, -$_ } keys %group;
    select undef, undef, undef, 0.2;
  }
  kill 'KILL', map { -$_ } keys %group;
  look();
  kill 'KILL', map { -$_ } keys %group;
  waitpid $pid, 0;
  exit $code;
}
my %code = (TERM => 143, INT => 130, HUP => 129);
for my $s (keys %code) { $SIG{$s} = sub { finish($code{$s}) } unless ($SIG{$s} || '') eq 'IGNORE' }
$SIG{ALRM} = sub { finish(124) };
$pid = fork;
defined $pid or exit 125;
if (!$pid) {
  setpgrp 0, 0;
  { no warnings; exec { $ARGV[0] } @ARGV }
  my $missing = $!{ENOENT};
  print STDERR "timeout: $ARGV[0]: $!\n";
  exit($missing ? 127 : 126);
}
setpgrp $pid, $pid;
alarm $limit;
waitpid $pid, 0;
my $status = $?;
alarm 0;
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
PERL
}
{ [ "${LAND_TIMEOUT:-}" != perl ] && command -v timeout >/dev/null; } || own_timeout "${LANDER_KNOWN_REDS%/*}/land-timeout"
R=$LANDER_CLONE; W=${LAND_W:-$LANDER_WT}; G=${LAND_G:-$LANDER_GATES}
# helper <name> <tree dir>: a fleet helper deployed beside this script, else the gated tree's copy.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
helper() { if [ -f "$HERE/$1" ]; then echo "$HERE/$1"; else echo "$W/$2/$1"; fi; }
BASE=${LAND_BASE:-origin/main}  # what test-select reads the stack against; a replay of a landed line names its parent
# LAND_STACK_BASE (2026-12-24): the staged commit of the other lane's batch, which the queue put into this clone. The batch
# is then staged on it instead of on main (stack_base), so when that batch is pushed, main is the base this gate ran on.
STACK=${LAND_STACK_BASE:-}; MAINREF=origin/main
# 2026-12-06 (previous version: land-git.sh.bak-known-reds): the tests gate runs the WHOLE unit project. It used to run
# a fixed list plus the test files the branch changed, so a test that reads the tree instead of importing it
# (plugins/ui-kit/test/coverage.test.ts, apps/web/test/styles.test.ts) went red on main while every landing passed.
# A failure already red on main does not refuse a landing (LAND_STRICT_REDS=1 makes it refuse); a new one does, after
# one rerun alone (a load flake passes alone, and is written to flakes.txt). The bundled CLI (AGENTS.md toolchain rule
# 10) is the `system` gate, triaged the same way (2026-12-06 evening; previous version: land-git.sh.bak-system-triage).
SYSTEM_ALWAYS="apps/cli/test/bundle-pty.system.test.ts apps/cli/test/bundle-smoke.system.test.ts"
# Known reds: failing unit test ids at main's tip, so a refusal says "already red on main" or "new". Line 1 is
# `main <sha> <time>`, then `checked <file>` (run on that main; `checked *`: the whole unit project ran on it) and
# `red <file> > <test>`. land-remote.sh copies it to the Mac as notrecode-threads/known-reds.txt.
KR=$LANDER_KNOWN_REDS; MW=$LANDER_MAIN_WT
# M3 (refusal-drop): main-check publishes a sha's static diagnostics beside this lander's known reds
# (`<folder of LANDER_KNOWN_REDS>/base-status/<sha>.json`); the gate's shadow comparison reads that folder as its state.
# A record nobody wrote makes the decision `unknown`, never green.
STATE=${KR%/*}
# The lander's worktrees are registered in its clone. A directory left behind by a pruned registration, or moved there by
# hand, exists but answers every git command `fatal: not a git repository` (no .git) or `fatal: gitfile does not point to a
# valid repository` (a dangling one). Trusting `[ -d ]` skipped the add and the step then ran nothing: 2026-12-14, $MW was
# such a directory, the main rerun wrote no main-rerun.log, and two reds that main had already fixed were reported new on
# two different lines. So a worktree the clone cannot answer for is removed and added again, and the clone itself is never
# replaced.
worktree_usable() { git -C "$1" rev-parse --is-inside-work-tree >/dev/null 2>&1; }
ensure_worktree() { # ensure_worktree <dir> <ref> [<what>] → 0 when the directory is a usable checkout of that ref
  local dir=$1 ref=$2 what=${3:-worktree}
  if [ "$dir" = "$R" ]; then echo "land-git: refusing to replace the lander clone $dir as $what" >&2; return 1; fi
  if [ -d "$dir" ] && ! worktree_usable "$dir"; then
    echo "land-git: $what $dir is not a usable git checkout (its .git names a worktree $R no longer has): removing it and adding it back" >&2
    rm -rf -- "$dir" || return 1
    git -C "$R" worktree prune
  fi
  [ -d "$dir" ] || git -C "$R" worktree add -f -q --detach "$dir" "$ref"
  worktree_usable "$dir"
}
# Only `<file>.test.ts[ > <test>]` counts as an id (2026-12-06, previous version: land-git.sh.bak-oom): a verdict's
# "first new" named a stray log line (`[22:11:06.350] ERROR (#1): …`) when vitest died without a FAIL line.
# The vitest log parsers are plugins/integration-queue/src/lander-test-log.ts (one-landing-path P16): the gated tree's copy,
# else this checkout's (a stub test's W is a bare folder).
LANDER_CLI=plugins/integration-queue/src/lander-main.ts
lander() { if [ -f "$W/$LANDER_CLI" ]; then node "$W/$LANDER_CLI" "$@"; else node "$HERE/../../$LANDER_CLI" "$@"; fi; }
# A lander command that dies (the host kills it, 2026-12-23) answers nothing, and nothing reads as "no new red", "no step to
# retry" or "no file to run": the line is refused, or pushed with a check skipped. So where that would decide, the command
# is asked once more, and a second death ends the gate as the host's: the queue requeues the line, twice at most.
ask() { # ask <step> <lander command> <arg>...: its answer; dead twice → 1 and $G/<step>.host, which gates() reads
  local step=$1 out rc try; shift
  for try in 1 2; do
    out=$(lander "$@"); rc=$?
    [ "$rc" = 0 ] && { [ -z "$out" ] || printf '%s\n' "$out"; return 0; }
  done
  [ "$step" = floor ] && step=tests  # the floor is the tests step's first half
  mkdir -p "$G"
  echo "lander $1 died twice (exit $rc) on $(host_state): the gate has no answer to go on with, not a red of the line" >"$G/$step.host"
  return 1
}
failing_ids() { ask "$1" failing-ids "$2"; } # failing_ids <step> <log>
# A refusal a helper can act on without an ssh roundtrip (2026-12-08, tooling/land-queue/README.md):
# repro_command names the staged commit and the exact red step; log_tail keeps the last 40 lines of that step's log. The
# command installs first because a checkout of the sha is a fresh one (`pnpm install --frozen-lockfile`), then reruns only
# what the gate failed on (the failing test files, or the project's own command for a static step).
# A refusal with several red steps (REDS) reruns each of them, every one to its end: `install && { a; b; }`.
repro_command() { # repro_command <gate> → `<sha> <command>`, or nothing for a gate with no runnable step
  local sha
  sha=$(git -C "$R" rev-parse HEAD 2>/dev/null) || return 0
  lander repro "$1" "$G" "${REDS:-}" "$MAX_WORKERS" "$sha" $TESTS
}
# Several red steps share the 40 lines, each under a `== <step>` header, so the kept tail shows every one of them.
log_tail() { lander log-tail "$1" "$G" "${REDS:-}"; } # log_tail <gate> → the last 40 lines of its log (of each red step's)
# What no test read and what the line did to tests (2026-12-08, tooling/land-queue/README.md): advice in the
# verdict, never a refusal. `verdict-notes.ts` reads the gate's own file list and main-check's traced reads, so the clause
# names the changed files no selected unit file opened and the test files the line edited, deleted, added or newly skipped.
# A gate with no recorded file list says `untested unknown`, and a gated tree without the helper says nothing at all.
verdict_notes() { # → NOTESNOTE (`; untested …; test lock: …`), or empty
  NOTESNOTE=""
  local h; h=$(helper verdict-notes.ts tooling/land-queue)
  [ -f "$h" ] || return 0
  local sel=() common=() line
  [ -f "$G/selected.files" ] && sel=(--selected "$G/selected.files")
  common=(--base "$BASE" --reads "$READS" ${sel[@]+"${sel[@]}"})
  ( cd "$W" && timeout 60 node "$h" ${common[@]+"${common[@]}"} --json >"$G/verdict-notes.json" 2>"$G/verdict-notes.err" ) || return 0
  line=$( cd "$W" && timeout 60 node "$h" ${common[@]+"${common[@]}"} --line 2>/dev/null ) || line=""
  [ -n "$line" ] && NOTESNOTE="; $line"
}
# lost_note → `; helper lost: emi after 0 files (<why>)` per shard host this gate lost, or nothing. 2026-12-24: every
# helper of two gates ended before its first test and the verdicts read like any other's.
lost_note() { [ ! -s "$G/shards/lost.note" ] || printf '; %s' "$(paste -sd'|' - <"$G/shards/lost.note" | sed 's/|helper lost/; helper lost/g')"; }
# complete <log>: vitest printed its summary, so its FAIL lines are the whole answer.
complete() { lander complete "$1"; }
# ran_files <log>: the test files a vitest log shows ended (a ✓, ❯, × or ↓ file line, any project): one that skips itself
# too, or it is named "not run" in every verdict of a cut rest and nobody can ever clear it.
ran_files() { lander ended-files "$1"; }
# kr_drop_passed <log>...: a known red whose file ran in these logs without that test failing is green now: its row
# goes (2026-12-07: rows were only ever carried forward, the list reached 107 while main was green, and verdicts said
# "already red on main" for tests that pass). Called on a gate that lands and on a rerun of main itself, never on a
# refused gate: a line that fixes a red but is refused would otherwise drop a row main still fails.
kr_drop_passed() { lander kr-drop-passed "$KR" "$@"; }
# kr_reds: the red lines of the current known-reds whose file still exists (carried into a new main's file, see land()).
kr_reds() { lander kr-reds "$KR"; }

# Flakes: a test that failed in a gate and passed when rerun alone. It does not refuse the landing, but it is written down
# (`<date> <time> line=<branches> <file> > <test>`) so it is fixed or quarantined the same day, never passed silently.
# land-remote.sh copies it to the Mac as notrecode-threads/flakes.txt.
FLAKES=$LANDER_FLAKES
# The 3-minute gate (owner, 2026-12-06: "CI or local project checks before landing shouldn't take more than 3 minutes").
# Unit tests = test-select over the stack's diff against origin/main (Vitest's dependency map) plus the tree guards it
# always adds; the static checks and the unit files ask the signed result cache first. The map comes from main-check.sh
# (the full unit project on cachyos after every push) and is restored before each selection, because any vitest run in
# the lander worktree rewrites it with only the files it ran. When the selector refuses, the whole unit project runs on
# cachyos (12 cores) and the verdict says why. The full gate of the afternoon is land-git.sh.bak-3min.
MAP=$LANDER_TEST_MAP/dependencies.json
# 2026-12-07 (previous version: land-git.sh.bak-r67): main-check's traced run keeps reads.json beside the map (what each
# unit file read, listed and probed); the selector answers added, deleted and unrecorded paths from it, and names every
# data path no trace covered in `fallbacks`, which the verdict prints. A selection whose recorded work is over
# LAND_SHARD_ABOVE seconds on this host (host_times, and 2 more to start each file, over MAX_WORKERS)
# runs sharded like a full run,
# without the per-file cache (0 hits in 99 gates): 400-900 selected files took 180-520 s here alone, the sharded whole
# project about 215 s. Branch deletion after a push moved to the queue host with the push itself (2026-12-07).
READS=$LANDER_TEST_MAP/reads.json
# 2026-12-22: main-check's recording also keeps coverage.json (per unit file, the functions and top-level bindings its
# run executed, tooling/vitest/trace-coverage.ts); the selector drops a file only an import reached when everything it
# ran is unchanged at the gated tree, and lists it as `carried`.
COVERAGE=$LANDER_TEST_MAP/coverage.json
SHARD_ABOVE=${LAND_SHARD_ABOVE:-60}
# What a unit file costs is this host's own time for it (host_times): FILE_TIMES is the file every step below prices by. Until a
# gate has written its own, and when that fails, it is the shared record, another host's seconds.
FILE_TIMES=$LANDER_TEST_MAP/results.json; HOST_TIMES=$STATE/host-times
# 2026-12-08 (owner: "a landing (a batch of 4) must take 3–6 minutes at most; we don't need to run all these tests every
# time"): the selection is cut to LAND_TEST_BUDGET recorded seconds (900, results.json time), nearest files first, and no
# file over LAND_FILE_MAX recorded seconds (90) runs in a gate; the rest is `deferred` in select.json and the verdict, and
# main-check.sh runs it with the whole unit project after the push. Before: tests p50 418 s, selections p50 775 files
# (tooling/land-queue/README.md). LAND_TEST_BUDGET=off runs the whole selection.
# LANDER_TEST_BUDGET in lander.conf sizes it for one host: the seconds are its own, so a faster host needs fewer.
TEST_BUDGET=${LAND_TEST_BUDGET:-${LANDER_TEST_BUDGET:-900}}; FILE_MAX=${LAND_FILE_MAX:-90}
# Each budgeted file also costs LAND_FILE_OVERHEAD seconds (1): the recorded duration leaves out import, transform and
# setup, so the 900 s budget let 1,862 tiny files through and the first budgeted gate's tests step took 405 s (16:30,
# l-main-reds). Fitted on today's 2+2-worker gates, tests wall ≈ 0.06 s per recorded s + 0.18 s per file: at 1 s per file
# the same budget keeps about 700 files and about 140 s.
FILE_OVERHEAD=${LAND_FILE_OVERHEAD:-1}
# The gate leaves out the files that load a changed module and read nothing that moved in it (test-select --related);
# the verdict counts them as "not related", apart from what the budget deferred. Nothing takes their place.
# LAND_RELATED=off runs them.
RELATED=${LAND_RELATED:-on}
# The budget goes first to the files an earlier gate on this host refused a line for (`tests.new` under LANDER_GATE_LOGS),
# then in the usual order (test-select --red-before). LAND_RED_BEFORE=off keeps the usual order alone.
RED_BEFORE=${LAND_RED_BEFORE:-on}
# What is left of the budget stays unspent instead of going to files nothing connects to the change (test-select
# --no-refill); `deferred.refill` in select.json names those that would have fitted, and main-check runs them.
# LAND_REFILL=on fills it again; the queue passes it for `test_refill=on` in landq.conf.
REFILL=${LAND_REFILL:-off}
MAPDIR=node_modules/.vitest/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709
# Size budgets (2026-12-07): land-line sets them per line against main alone, so two stacked lines that both moved one
# conflict here, or pass alone and overflow together. Such a batch takes the incoming side, then set-budgets.ts measures
# the integrated tree once and moves what it must, in one `build:` commit with the Budget-Raise trailers.
BUDGET_FILES='apps/web/src/bundle-size.ts apps/cli/test/thin-import-graph.test.ts plugins/docklayout/test/bundle-size.ts packages/sdk/test/browser-bundle-size.test.ts'
CACHE="node tooling/cache/main.ts"
# Only a Mac can refresh or check the macOS-only TUI frames; a Linux lander leaves them alone and says so in one word.
FRAMESNOTE=""; [ "$(uname -s)" = Darwin ] || FRAMESNOTE=" frames=mac-only"
# Gate records (2026-12-07): the record is computed from the staged tree and printed as `GATE_RECORD <json>`. This host
# does not push, so the queue host appends it after its own push: a gate that never lands records nothing as pushed.
gate_record() { # gate_record <verdict line> [<extra gates-main args>] → prints `GATE_RECORD <json>` and the SLOW note, or nothing
  [ -f "$W/tooling/land-queue/gates-main.ts" ] || return 0
  local file=$G/gates.record.jsonl line=$1
  shift
  rm -f "$file"
  ( cd "$W" && timeout 60 node tooling/land-queue/gates-main.ts record --file "$file" --gates-dir "$G" \
      --members "$(IFS=,; echo "${MEMBERS[*]}")" --line "$line" ${@+"$@"} 2>>"$G/gates-record.err" ) || true
  [ -s "$file" ] && sed 's/^/GATE_RECORD /' "$file"
}
secs() { local t=$1; printf '%dm%02ds' $((t / 60)) $((t % 60)); }

cached() { # cached <task>: the signed cache first; a checkout whose cache has no such task runs the plain command
  local task=$1 rc; shift
  $CACHE run "$task" --trust signed >"$G/$task.cache.json" 2>&1; rc=$?
  [ "$rc" = 0 ] && { cat "$G/$task.cache.json"; return 0; }
  # Its own code, not a plain 1: 137 says the host killed the check (host_death).
  grep -q '"ok":false' "$G/$task.cache.json" && { cat "$G/$task.cache.json"; return "$rc"; }
  "$@"  # no such task, or the cache itself failed: never a verdict from an optimisation
}

# host_code <code>: the codes of a step the host ended, as plugins/integration-queue/src/lander-triage.ts reads them: 128 plus
# KILL or TERM, or 71 when it had no room to start a child (tooling/land/child-end.ts). Our own time limit answers 124.
host_code() { case $1 in 71 | 137 | 143) return 0 ;; esac; return 1; }
# run_script <package.json script> [-- <arg>...]: `node --run` answers 0 when a signal ends the script (Node 24.22.3, Linux
# and macOS, 2026-12-25), so a check the host killed read as green. The script's own text through sh answers 137. A script
# this package.json does not have on one plain line still goes through `node --run`.
run_script() {
  local name=$1 text; shift
  [ "${1:-}" = -- ] && shift
  text=$(sed -n "s/^ *\"$name\": \"\(.*\)\",\{0,1\}\$/\1/p" package.json 2>/dev/null | head -1)
  case $text in
    '' | *\\*) if [ $# = 0 ]; then timeout 1800 node --run "$name"; else timeout 1800 node --run "$name" -- "$@"; fi; return ;;
  esac
  PATH=$PWD/node_modules/.bin:$PATH timeout 1800 sh -c "$text \"\$@\"" "$name" ${@+"$@"}
}

# The scoped re-gate (land-10x R5, owner 2026-12-13: "a refused line must never pay for a full re-gate"). LAND_REGATE=1
# (off by default) records a refused batch of one: its tip and the steps it has to see again (red, ended early, untested).
# The next gate of that branch on this host asks plugins/integration-queue's planner what the fix is (the refused tip
# merged onto today's main, against the tree staged now) and runs the red steps plus the steps the fix can reach; the
# others are reused, lint and fmt run on the changed files when they were green, and the unit selection reads the fix
# instead of the whole stack. A requeue that only rebased reruns the red steps alone. The records live beside the gate
# folder, never in it (`gates` empties $G). Anything the planner cannot read answers a full gate.
REGATE_CLI=plugins/integration-queue/src/landing-regate-main.ts
REGATE_DIR=${LAND_REGATE_DIR:-${LANDER_GATES%/}-regate}
# The lint scope follows the line and main, never the run (2026-12-22: 2907 on main 6ff06c9d linted its changed files on
# cachyos and all 7833 files on m1, where main's own cast refused it). A regate, or a planner that failed or timed out,
# used to fall back to the whole lint; now a regate takes only the planner's lint scope, and a failed planner lints the
# changed code files with every whole-tree step. Only a toolchain root (or the oxlint config) lints everything, whichever
# way the plan was made. LINT_SCOPE says which scope ran and why, for the gate note.
GATE_ALL_LINT_STEPS=oxlint,cycles,unused,boundaries,toolchain-pin,dependency-pins,plans,commands
GATE_WHOLE_LINT='^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.node-version|tsconfig\.json|tsconfig\.base\.json|\.oxlintrc\.json|tooling/antislop/.*)$'
plan_gate_steps() { # → GATE_STEPS GATE_LINT_STEPS GATE_LINT_SCOPED GATE_SYSTEM_ALWAYS GATE_STEPS_NOTE LINT_SCOPE; $G/oxlint.files
  GATE_STEPS="typecheck lint fmt regen map features"; GATE_LINT_STEPS=""; GATE_LINT_SCOPED=0; GATE_SYSTEM_ALWAYS=1; GATE_STEPS_NOTE=""
  [ "${LAND_STEP_SELECT:-1}" = 1 ] || { LINT_SCOPE="whole tree (LAND_STEP_SELECT=0)"; return 0; }
  git diff --name-only --no-renames "$BASE" HEAD >"$G/changed.files" \
    && git diff --name-only --no-renames --diff-filter=D "$BASE" HEAD >"$G/deleted.files" \
    || { LINT_SCOPE="whole tree (no diff against the base)"; return 0; }
  [ -f tooling/land-queue/gate-steps-main.ts ] || { LINT_SCOPE="whole tree (no planner on this tree)"; return 0; }
  # A manifest or lockfile line that leaves oxlint alone lints the changed files; without the diff the planner takes the whole tree.
  local why="planner ok" toolchain=(--toolchain-diff "$G/toolchain.diff")
  git diff -U0 --no-color --no-ext-diff "$BASE" HEAD -- package.json pnpm-lock.yaml pnpm-workspace.yaml >"$G/toolchain.diff" || toolchain=()
  if ! timeout 60 node tooling/land-queue/gate-steps-main.ts --changed "$G/changed.files" --deleted "$G/deleted.files" \
    ${toolchain[@]+"${toolchain[@]}"} --oxlint-files "$G/oxlint.files" >"$G/steps.sh" 2>"$G/steps.err"; then why="planner failed: $(tail -1 "$G/steps.err" | cut -c1-80)"
  fi
  if [ "$why" = "planner ok" ] && [ "${REGATE_MODE:-full}" = full ]; then
    . "$G/steps.sh"
  elif [ "$why" = "planner ok" ]; then
    eval "$(grep '^GATE_LINT_' "$G/steps.sh")"; why="regate, planner ok"
  elif grep -qE "$GATE_WHOLE_LINT" "$G/changed.files"; then
    LINT_SCOPE="whole tree (toolchain change; $why)"; return 0
  else
    grep -E '\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$' "$G/changed.files" | grep -vxF -f "$G/deleted.files" >"$G/oxlint.files"
    # lint-all reads an empty --oxlint-files as the whole tree: no changed code file means no oxlint at all.
    GATE_LINT_STEPS=$GATE_ALL_LINT_STEPS; [ -s "$G/oxlint.files" ] || GATE_LINT_STEPS=${GATE_ALL_LINT_STEPS#oxlint,}
    GATE_LINT_SCOPED=1
  fi
  if [ "$GATE_LINT_SCOPED" = 1 ]; then LINT_SCOPE="$(grep -c . "$G/oxlint.files") changed file(s) ($why)"; else LINT_SCOPE="whole tree ($why)"; fi
}
regate_on() { [ "${LAND_REGATE:-0}" = 1 ] && [ -f "$W/$REGATE_CLI" ]; }
regate() { local c=$1; shift; node "$W/$REGATE_CLI" "$c" --dir "$REGATE_DIR" "$@"; }
regate_runs() { [ "${REGATE_MODE:-full}" = full ] && return 0; case " $REGATE_RUN " in *" $1 "*) return 0 ;; esac; return 1; }
regate_scoped() { [ "${REGATE_MODE:-full}" != full ] && case " $REGATE_SCOPED " in *" $1 "*) true ;; *) false ;; esac; }
regate_reuse() { # regate_reuse <step>: green on the refused tree and out of the fix's reach
  echo "regate: reused ($REGATE_WHY)" >"$G/$1.log"; echo 0 >"$G/$1.rc"; echo 0 >"$G/$1.secs"; : >"$G/$1.reused"
}
regate_lint() { # the lint a green lint step owes a fix: oxlint on its files, knip, and the plans index when it moved
  local rc=0 code
  # A finding refuses whatever else happened; with none, a part the host ended is the step's code.
  regate_part() { "$@"; code=$?; [ "$code" = 0 ] && return 0; if host_code "$code"; then [ "$rc" = 0 ] && rc=$code; else rc=1; fi; }
  [ -n "$REGATE_LINT_FILES" ] && regate_part pnpm exec oxlint $REGATE_LINT_FILES
  regate_part run_script lint:unused
  printf '%s\n' $REGATE_FIX | grep -q '^plans/' && regate_part run_script plans:check
  return $rc
}
regate_fmt() { [ -z "$REGATE_FMT_FILES" ] && { echo "regate: the fix changed no formatted file"; return 0; }; pnpm exec oxfmt --check --config .oxfmtrc.json $REGATE_FMT_FILES; }
regate_rerun_steps() { # the steps a refusal has to see again, comma-separated
  local n out=""
  for n in typecheck lint fmt regen map features tests system; do
    if [ -f "$G/$n.killed" ] || [ -f "$G/$n.untested" ] || [ "$(cat "$G/$n.rc" 2>/dev/null)" != 0 ]; then out="${out:+$out,}$n"; fi
  done
  # A gate the floor's red ended early never ran the rest of its files: `rest` is no step a re-gate knows, so the next gate is whole.
  [ -f "$G/tests.refused" ] && out="$out,rest"
  # The repair is a commit of the staged tree alone: the refused tip still holds the stale file, so a step it turned green proves nothing there.
  [ -n "${DERIVEDNOTE:-}" ] && out="$out,repaired"
  # The format commit is one too, but the next gate makes it again: only its format check has to run.
  [ -n "${FMTNOTE:-}" ] && case ",$out," in *,fmt,*) ;; *) out="${out:+$out,}fmt" ;; esac
  echo "$out"
}

# What still needs a run, before the gate sizes its work (2026-12-08): the per-file cache keys each test file by its
# recorded imports and traced reads, so an unchanged file is served even when the rest of the tree moved. A cache that
# cannot plan (no env on this host, an older tooling in the gated tree) prints the filters back: never less than before.
planned() { # planned <filter>... → $G/cache-plan.json, and the files with no pass, one per line
  local plan misses
  # A gated tree older than the plan itself would run the filters as an ordinary vitest call: ask only a tree that has it.
  grep -q 'missFiles' tooling/cache/cache.ts 2>/dev/null || { printf '%s\n' "$@"; return 0; }
  plan=$(LAND_TEST_RECORD=${RECORD:-} $CACHE vitest --project unit --trust signed --frozen-install --plan "$@" 2>"$G/cache-plan.err") || plan=""
  misses=$(node -e 'try{const l=process.argv[1].trim().split("\n").pop();console.log(JSON.parse(l).missFiles.join("\n"))}catch{process.exit(1)}' "$plan" 2>/dev/null) || { printf '%s\n' "$@"; return 0; }
  printf '%s\n' "$plan" >"$G/cache-plan.json"
  [ -z "$misses" ] || printf '%s\n' "$misses"
}

# drop_slow <file>...: the files whose recorded time (results.json) is at most FILE_MAX seconds, one per line; the others
# go to $G/slow.files as `<file> <seconds>`. A full gate runs no file over the cap either: main-check runs those after the
# push (2026-12-08: docs/test/catalog-projection.test.ts, two site builds, 296 s, was the floor of every FULL gate).
drop_slow() {
  : >"$G/slow.files"
  [ "$TEST_BUDGET" = off ] || [ "$FULL_BUDGET" = off ] && { printf '%s\n' "$@"; return 0; }
  lander budget-slow "$FILE_TIMES" "$FILE_MAX" "$G" "$@" || printf '%s\n' "$@"
}
slownote() { [ -s "$G/slow.files" ] && echo "; slow over ${FILE_MAX}s, not run: $(cut -d' ' -f1 "$G/slow.files" | head -3 | tr '\n' ',' | sed 's/,$//')"; }

# budget_full <file>... → the files a refused-selection gate runs. The gate NEVER runs the whole unit project (owner
# target, 2026-12-13: 3–6 min a batch): the line's own test files and the tree guards always run, then the shortest of the
# rest until LAND_FULL_BUDGET recorded seconds (180) and at most LAND_FULL_MAX files (60). Everything else goes to
# $G/deferred.full and $G/deferred.unknown, named in the verdict as `untested N`, and main-check runs it on main after the
# push (report-only, it opens a fix line). Before, this filled the selection's 900 s budget — about 700 files, and ~900 of
# them at 0 s each when the record was missing — which is what made a 25-min batch and the queue's 1 500 s kill.
# LAND_FULL_BUDGET=off keeps every file, for a replay that wants the old whole-project run.
FULL_BUDGET=${LAND_FULL_BUDGET:-180}; FULL_MAX=${LAND_FULL_MAX:-60}
#
# A file the record does not name has no seconds to spend from the budget (2026-12-13). Before, an absent or stale
# results.json — a lander whose test map was not written yet, or one from another sha — costed EVERY file 0 s, the 1 s
# overhead let ~900 of them through, and a gate promised a cut ran the whole project: ~25 min on m1-perso, past the
# queue's 1 500 s full budget, killed, requeued and killed again (17 batches, 71 line-attempts over 2026-12-11..12). Now
# a file the record does not name costs LAND_UNKNOWN_FILE_COST seconds (25), and a record that names nothing at all runs
# the line's own test files and the tree guards only, deferring the rest to main-check with one clause in the verdict.
UNKNOWN_FILE_COST=${LAND_UNKNOWN_FILE_COST:-25}
budget_full() {
  [ "$FULL_BUDGET" = off ] && { printf '%s\n' "$@"; return 0; }
  ask tests budget-full "$FILE_TIMES" "$G" "$G/guards.txt" "$FULL_BUDGET" "$FULL_MAX" \
    "$FILE_OVERHEAD" "$UNKNOWN_FILE_COST" "$(echo $TESTS)" "$@"
}
# full_budget_note: the deferred count of a whole-project gate, in the words the budgeted selection uses.
full_budget_note() { lander budget-note "$G" "$UNKNOWN_FILE_COST" "$FULL_BUDGET"; }

served() { # served <count>: every file a plan asked for has a pass; the gate passes with the plan as its log
  cp "$G/cache-plan.json" "$G/tests.log" 2>/dev/null || echo "every selected file served from the result cache" >"$G/tests.log"
  echo "${1:-1}" >"$G/tests.ran"
}

# The floor (2026-12-13): the tree guards and the line's own
# test files run first and always to completion; LAND_GATE_DEADLINE cuts only the rest of the selection (`untested N`).
# Before, the deadline ended the whole test step: a batch of 6 landed on cachyos at load ~30 with zero tests run and turned
# main red on apps/cli/test/core-commands.test.ts, which a 2-min gate had caught a minute earlier.
# The guards are the gated tree's own list. A host's copy beside it, of 2026-12-06 and written by nothing since, kept seven
# files in every floor that the list had dropped (2026-12-23: 50 of the floor's 116 recorded seconds). A dropped file
# still runs when a change reaches it, and on main after the push.
tree_guards() { # tree_guards → $G/guards.txt, one per line; red when the list does not load, never a floor without its guards
  : >"$G/guards.txt"
  # Only a stub's tree has no list on either side; a line that deletes or moves it fails the import below.
  [ -f plugins/project-checks/src/tree-guards.ts ] || git cat-file -e origin/main:plugins/project-checks/src/tree-guards.ts 2>/dev/null || return 0
  node --input-type=module -e 'const m = await import(process.cwd() + "/plugins/project-checks/src/tree-guards.ts"); console.log(m.treeGuardsIn(process.argv.slice(1)).join("\n"))' $(unit_files) >"$G/guards.txt" 2>"$G/guards.err"
}
unit_files() { git ls-files '*.test.ts' | grep -v '\.system\.test\.ts$'; }
floor_split() { # floor_split <file>... → $G/floor.files (the floor among them) and $G/extra.files (the rest), one per line
  ask tests floor-split "$G" "$(cat "$G/guards.txt")" "$(echo $TESTS)" "$@"
  red_first
  direct_first
}
# red_first (2026-12-23): the LAND_RED_FIRST_FILES (24, 0 is off) files most likely red run first: at the head of the
# rest beside an early floor (late_to_rest), of the floor without one. Scored from the line's paths and the reds of the gates
# kept under LANDER_GATE_LOGS. Replayed over 59 red gates with these files ahead of the whole floor (calculated, before
# floor_early): first red at p50 2 s instead of 77 s, and 7 reds instead of 15 past the 300 s deadline that hands the rest
# to main-check.
# A tree whose lander has no `red-first` keeps today's order.
red_first() {
  unset LAND_RED_FIRST
  [ "${LAND_RED_FIRST_FILES:-24}" -gt 0 ] || return 0
  LAND_RED_FIRST=$(lander red-first "$G" "$LANDER_GATE_LOGS" "$FILE_TIMES" "${LAND_RED_FIRST_FILES:-24}" 2>"$G/red-first.err" | tr '\n' ' ')
  export LAND_RED_FIRST
}
# direct_first: Vitest on this host starts the rest's files that failed an earlier gate, then its direct tests, nearest
# first, right after the likely reds.
direct_first() { LAND_RED_FIRST="${LAND_RED_FIRST:-} $(tr '\n' ' ' <"$G/direct.files" 2>/dev/null)"; export LAND_RED_FIRST; }

# late_to_rest (2026-12-24): a likely-red file the early floor does not hold starts the rest instead of a Vitest run of its
# own between the two. That third run held 0 to 16 short files and cost a median of 8 s a gate, 13 on cachyos (13 gates,
# calculated). A tree guard and the line's own test file stay in the floor, which the deadline never cuts; a moved file may
# be cut like the rest it leads, and its red waits for the rest: of 134 kept gates none had a new red in such a file. What
# moved → $G/floor.moved: a known flake there still reruns. Nothing moves without an early floor or without a rest.
late_to_rest() {
  local moved
  : >"$G/floor.moved"
  [ -s "$G/floor.early" ] && [ -s "$G/extra.files" ] || return 0
  moved=$(floor_late | grep -vFx -f <(cat "$G/guards.txt"; printf '%s\n' $TESTS))
  [ -n "$moved" ] || return 0
  printf '%s\n' "$moved" >"$G/floor.moved"
  grep -vFx -f "$G/floor.moved" "$G/floor.files" >"$G/floor.kept"; mv "$G/floor.kept" "$G/floor.files"
  cat "$G/floor.moved" "$G/extra.files" >"$G/extra.led"; mv "$G/extra.led" "$G/extra.files"
}
# cache_note: why a gate can hit nothing. A gate reads signed passes only, so a lander with no key, or one trusted-keys.json
# does not list, stores passes nothing reads (2026-12-12..22: 79 gates said `cache hits 0`, the env still had the old prefix).
cache_note() {
  local answer
  answer=$($CACHE signer 2>/dev/null | tail -1)
  case "$answer" in
    *'"trusted":true'* | '') ;;
    *'"signer":null'*) echo "; cache unsigned, no hit possible" ;;
    *) echo "; cache signer $(node -e 'console.log(JSON.parse(process.argv[1]).signer)' "$answer" 2>/dev/null) untrusted, no hit possible" ;;
  esac
}
# unseen_note: what it cost this gate that a file with a child process or a native module has no stored pass (nothing records
# what those read): the files and their own seconds, from the report lines of the runs here and on the shards.
unseen_note() {
  cat "$G"/*.cache.json "$G"/shards/*.log 2>/dev/null | grep -F '"unseen":[{' | node -e '
    const cost = new Map()
    for (const line of require("fs").readFileSync(0, "utf8").split("\n"))
      try { for (const { file, millis } of JSON.parse(line.slice(line.indexOf("{"))).unseen) cost.set(file, millis) } catch {}
    const seconds = Math.round([...cost.values()].reduce((sum, millis) => sum + millis, 0) / 1000)
    if (cost.size > 0) console.log(`; ${cost.size} file(s) ran with no pass to keep (child process or native module), ${seconds} s of test time`)'
}
# A run that did not finish leaves files nobody judged: triage may excuse the reds it names, never the step.
cut_off() { echo "$1: cut off: $2" | tee -a "$G/$1.log" >"$G/unit.cut"; }
# unit_run <name> <file>...: the signed per-file cache, then its failing files plainly so triage reads FAIL lines. Both
# runs share one budget (RUNTO). A run cut off there answered nothing, so its code is the step's and nothing runs again. A
# file red in the first run and green in the second is a flake the exit code hides: $G/unit.flaky names it for the note.
unit_run() {
  local n=$1 budget=${RUNTO:-1800} started rc failed="" left flaky; shift
  started=$(date +%s)
  timeout "$budget" $CACHE vitest --project unit --trust signed --frozen-install --maxWorkers="$MAX_WORKERS" "$@" >"$G/$n.cache.json" 2>"$G/$n.cache.err"; rc=$?
  [ "$rc" = 0 ] && { cp "$G/$n.cache.json" "$G/$n.log"; return 0; }
  # The host ended the run: its code is the answer, and host_retry runs the whole step once more.
  host_code "$rc" && { cat "$G/$n.cache.err" "$G/$n.cache.json" >"$G/$n.log" 2>/dev/null; return "$rc"; }
  if [ "$rc" = 124 ]; then
    cp "$G/$n.cache.err" "$G/$n.log"
    cut_off "$n" "the unit run of $# file(s) ended after $(( $(date +%s) - started ))s of its ${budget}s (rc $rc), nothing ran again"
    return "$rc"
  fi
  failed=$(node -e 'try{const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop();console.log(JSON.parse(l).failed.join(" "))}catch{process.exit(1)}' "$G/$n.cache.json") || failed=""
  left=$(( budget - ($(date +%s) - started) )); [ "$left" -ge 1 ] || left=1
  rm -f "$G/$n.vitest.json"
  timeout "$left" pnpm exec vitest run --project unit --maxWorkers="$MAX_WORKERS" --reporter=default --reporter=json "--outputFile.json=$G/$n.vitest.json" ${failed:-"$@"} >"$G/$n.log" 2>&1; rc=$?
  if [ "$rc" = 124 ]; then
    cut_off "$n" "the plain rerun of ${failed:-$# file(s)} did not end within the ${budget}s both runs share (rc $rc)"
  elif [ -n "$failed" ]; then
    flaky=$(node -e 'const [report,rc,...red]=process.argv.slice(1);let files;try{files=JSON.parse(require("fs").readFileSync(report,"utf8")).testResults}catch{}
      console.log(red.filter(f=>files===undefined?rc==="0":files.some(r=>r.name.endsWith("/"+f)&&r.status==="passed")).join("\n"))' "$G/$n.vitest.json" "$rc" $failed)
    [ -n "$flaky" ] && { printf '%s\n' "$flaky" >>"$G/unit.flaky"; echo "$n: flaky, red in the first run and green in the plain rerun:" $flaky >>"$G/$n.log"; }
  fi
  return "$rc"
}
# phase <name>: when each part of the unit step began → $G/phases.tsv (`<epoch> <name>`), kept with the gate's logs. The
# floor's Vitest output sits in floor.cache.json, so no log said when the first test ran (2026-12-23).
phase() { printf '%s\t%s\n' "$(date +%s)" "$1" >>"$G/phases.tsv"; }
# floor_early: starts the floor beside the selection instead of after it. The tree guards and the line's own test files are
# known before anything is selected, yet they waited for the selection and the cache plan (69 and 74 s in the two gates
# timed on 2026-12-23), and the rest waited for them. The files → $G/floor.early, their answer → $G/floor.early.rc. What
# it leaves out (a file over FILE_MAX, a host with no tree guard list, a re-gate, LAND_FLOOR_EARLY=0) floor_first still
# runs, uncut.
floor_early() {
  local known guards files; FLOOR_PID=""
  rm -f "$G/floor.early.rc" "$G/floor.done" "$G/tests.floor.rc" "$G/tests.extra.start" "$G/tests.ran" "$G/floor.late.log" "$G/floor.moved" "$G/moved.untested"
  : >"$G/floor.early"; : >"$G/floor.log"
  [ "${LAND_FLOOR_EARLY:-1}" = 1 ] && [ "${REGATE_MODE:-full}" = full ] || return 0
  known=$(unit_files)
  guards=$(grep -Fx -f <(printf '%s\n' "$known") "$G/guards.txt")
  [ -n "$guards" ] || return 0
  files=$({ printf '%s\n' "$guards"; printf '%s\n' $TESTS | grep -Fx -f <(printf '%s\n' "$known"); } | sort -u)
  if [ "$TEST_BUDGET" != off ]; then
    mkdir -p "$G/early"; files=$(lander budget-slow "$FILE_TIMES" "$FILE_MAX" "$G/early" $files) || files=""
  fi
  [ -n "$files" ] || return 0
  printf '%s\n' $files >"$G/floor.early"
  phase floor
  ( unit_run floor $files; echo $? >"$G/floor.early.rc"; phase floor-end ) &
  FLOOR_PID=$!
}
# floor_wait → the early floor's answer; 0 when none started, 1 when it left no answer.
floor_wait() { [ -n "${FLOOR_PID:-}" ] || return 0; wait "$FLOOR_PID"; return "$(cat "$G/floor.early.rc" 2>/dev/null || echo 1)"; }
floor_count() { cat "$G/floor.early" "$G/floor.files" 2>/dev/null | sort -u | grep -c .; }
# boundaries_owed <commit the floor ran on>: the guards the lint left to the floor (`--floor-runs-guards`) run here unless a
# floor that ended green on this very tree holds them, and their red is the lint's. A floor that was red or cut may have
# left a file unfinished, and a repair commit is a tree no floor saw, so both hold nothing. A gate its tests already
# refuse owes nothing: it lands nothing.
boundaries_owed() {
  local left owed rc
  left=$(sed -n 's/^lint: boundaries left to the unit floor: //p' "$G/lint.log" 2>/dev/null)
  [ -n "$left" ] && [ ! -f "$G/tests.killed" ] && [ "$(cat "$G/tests.rc" 2>/dev/null)" = 0 ] || return 0
  owed=$(printf '%s\n' $left)
  [ "$(cat "$G/tests.floor.rc" 2>/dev/null)" = 0 ] && [ "$(git rev-parse HEAD)" = "$1" ] \
    && owed=$(printf '%s\n' $left | grep -vxF -f <(cat "$G/floor.early" "$G/floor.files" 2>/dev/null))
  [ -n "$owed" ] || return 0
  echo "lint: no green unit floor holds them on this tree, so they run now:" $owed >>"$G/lint.log"
  RUNTO=${LAND_OWED_LIMIT:-300} unit_run lint-owed $owed; rc=$?
  cat "$G/lint-owed.log" >>"$G/lint.log" 2>/dev/null
  [ "$rc" = 0 ] || echo "$rc" >"$G/lint.rc"
}
floor_late() { grep -vFx -f "$G/floor.early" "$G/floor.files" 2>/dev/null; } # the floor files the early floor does not hold
# floor_first <runner>...: ends the floor, never deadline-cut → $G/tests.floor.rc: waits for the early floor, then runs with
# `<runner> <name> <files>` what it did not hold; the files count in $G/tests.ran, and $G/tests.extra.start is the point
# from which the deadline may end the step.
floor_first() {
  local rc late lrc=0
  floor_wait; rc=$?; late=$(floor_late)
  if [ -n "$late" ]; then
    phase floor-late
    "$@" floor.late $late; lrc=$?; cat "$G/floor.late.log" >>"$G/floor.log" 2>/dev/null; [ "$rc" = 0 ] && rc=$lrc
  fi
  echo "$rc" >"$G/tests.floor.rc"; floor_count >"$G/tests.ran"
  [ "$rc" = 0 ] && : >"$G/tests.extra.start"
  return "$rc"
}
# floor_alone: the step's answer when the selection leaves nothing else to run: the early floor's, its log in front.
floor_alone() {
  local rc n; away_start; floor_wait; rc=$?; n=$(grep -c . "$G/floor.early")
  cat "$G/floor.log" "$G/tests.log" >"$G/tests.log.all"; mv "$G/tests.log.all" "$G/tests.log"
  [ "$n" -gt "$(cat "$G/tests.ran" 2>/dev/null || echo 0)" ] && echo "$n" >"$G/tests.ran"
  away_end "$rc"
}
# away (2026-12-23): the line's own unit files whose tests may skip on this host (`skipIf`, `runIf`) ran here only, so a gate
# on m1 landed a changed case no gate had run. They also run on another host that answers: with the shards' own files, or
# alone beside the floor of an unsharded gate. Their red is the line's; no host for them is a clause of the verdict, not a
# red: main-check runs a host-bound file where its cases run.
away_files() { # → $G/away.files
  local own; own=$(printf '%s\n' $TESTS | grep -Fx -f <(unit_files))
  rm -f "$G/shards/away.note"; : >"$G/away.files"
  [ -z "$own" ] || grep -lE '\.(skipIf|runIf)\(' $own >"$G/away.files" 2>/dev/null
}
# prepare (2026-12-23): the other hosts got the tree and its packages only once the selection was known, 12 to 20 s in which
# they ran nothing. They now get both as the step begins, beside the floor and the selection. shard-unit.ts uses a prepared
# host only while it holds the gated tree's own id, and ships as before otherwise.
PREPARE_PID="" PREPARED=""
prepare_start() {
  local shard; shard=$(helper shard-unit.ts tooling/land-shard)
  [ "$NO_SHARD" != 1 ] && [ -f "${LANDER_SHARD_HOSTS:-}" ] && grep -q SHARD_PREPARED "$shard" 2>/dev/null || return 0
  PREPARED=$G/prepare; rm -rf "$PREPARED"; mkdir -p "$PREPARED"
  ( exec node "$shard" "$W" "$PREPARED" --tag lander --prepare ) >"$G/prepare.out" 2>&1 &
  PREPARE_PID=$!
  # `done` also when it died: a shard run waits for a host's answer or for this.
  ( while kill -0 "$PREPARE_PID" 2>/dev/null; do sleep 0.2; done; : >"$PREPARED/done" ) &
}
prepare_end() { # a step that needed no other host leaves no copy running
  [ -z "$PREPARE_PID" ] || { kill "$PREPARE_PID" 2>/dev/null; wait "$PREPARE_PID" 2>/dev/null; PREPARE_PID=""; }
}
tests_step() { local rc; prepare_start; unit_tests; rc=$?; prepare_end; return "$rc"; }
away_start() { # a gate without shards: $G/shards.none (a rerun of the early triage may ship to the fleet folders) waits for it
  AWAY_PID=""
  if [ -s "$G/away.files" ] && [ "$NO_SHARD" != 1 ]; then
    : >"$G/away.rest"
    SHARD_PREPARED=$PREPARED SHARD_FILES="$G/away.rest" SHARD_AWAY_FILES="$G/away.files" node "$(helper shard-unit.ts tooling/land-shard)" "$W" "$G/shards" --tag lander >"$G/shards.out" 2>&1 &
    AWAY_PID=$!
  else : >"$G/shards.none"; fi
}
away_end() { # away_end <rc> → 1 when only the other host was red, else <rc>
  local rc=$1 away=0
  if [ -n "$AWAY_PID" ]; then
    wait "$AWAY_PID"; away=$?; : >"$G/shards.none"
    cat "$G/shards/tests.log" >>"$G/tests.log" 2>/dev/null
  fi
  away_note
  [ "$rc" = 0 ] && [ "$away" = 1 ] && rc=1
  return "$rc"
}
away_note() {
  [ -s "$G/away.files" ] || return 0
  SELECTNOTE="$SELECTNOTE; $(cat "$G/shards/away.note" 2>/dev/null || echo "host-bound, $(echo $(cat "$G/away.files")) not run on another host")"
  echo "$SELECTNOTE" >"$G/select.note"
}
# extra_done <rc>: the floor's log goes in front of the rest's, so triage and the known-reds read both.
extra_done() {
  local rc=$1 n; n=$(grep -c . "$G/extra.files" 2>/dev/null)
  cat "$G/floor.log" "$G/tests.log" >"$G/tests.log.all" 2>/dev/null; mv "$G/tests.log.all" "$G/tests.log"
  echo $(( $(cat "$G/tests.ran" 2>/dev/null || echo 0) + ${n:-0} )) >"$G/tests.ran"
  return "$rc"
}
# floor_then_rest <runner>: the floor, then the rest of the selection whatever the floor answered; red when either part
# is, the rest's code first (a shard's 75 names the host). 2026-12-19 (#2044, test/floor-red-rest-stub.sh): a floor red
# only on a tree guard main already had red returned before the rest ran, triage excused the guard as "already red on
# main", and l-dock-sidebar-menu landed a red in a file the rest held.
floor_then_rest() {
  local floor rc=0
  away_start; late_to_rest
  floor_first "$1"; floor=$?
  if [ -s "$G/extra.files" ]; then
    phase rest
    "$1" tests $(cat "$G/extra.files"); extra_done $?; rc=$?
  else cp "$G/floor.log" "$G/tests.log"; fi
  [ "$rc" != 0 ] || rc=$floor
  away_end "$rc"
}
# record_copy: the record the selection and the cache plan read, in a folder no Vitest run writes: the early floor runs
# beside them and writes node_modules/.vitest when it ends. Vitest merges and renames there, but a merge whose read failed
# leaves the floor's files alone: every other file would count as unrecorded and spend the budget.
# Under node_modules, so it is no file of the line and the next gate replaces it.
RECORD=""
record_copy() {
  RECORD=node_modules/.land-record; rm -rf "$RECORD"; mkdir -p "$RECORD"
  cp -R node_modules/.vitest/vitest "$RECORD/" 2>/dev/null
  cp node_modules/.vitest/reads.json node_modules/.vitest/coverage.json "$RECORD/" 2>/dev/null
  return 0
}

# host_times: prices every unit file by its own runs on this host. keep_host_times stores them, one file per gate, for 7 days.
host_times() {
  FILE_TIMES=$LANDER_TEST_MAP/results.json
  rm -f "$G/host-times.json" "$G/host-slow.files"
  git ls-files -s -- '*.test.*' >"$G/test-blobs" 2>/dev/null
  mkdir -p "$HOST_TIMES" 2>/dev/null && find "$HOST_TIMES" -type f -mmin +10080 -exec rm -f {} + 2>/dev/null
  lander host-times "$G" "$FILE_TIMES" "$HOST_TIMES" "$FILE_MAX" 2>"$G/host-times.err" && [ -s "$G/host-times.json" ] && FILE_TIMES=$G/host-times.json
  return 0
}
# keep_host_times <verdict> <name>: a gate its host broke, or that was cut off or stopped, says nothing about how long a file
# takes. The rows are written aside and renamed, because two lanes can end together; a failure here is never the gate's.
keep_host_times() {
  local f tmp="$HOST_TIMES/.$2.$$"
  [ "$1" != host ] && [ -s "$G/test-blobs" ] || return 0
  for f in unit.cut tests.cut tests.untested tests.killed tests.host; do [ ! -e "$G/$f" ] || return 0; done
  { mkdir -p "$HOST_TIMES" && lander keep-times "$G" "$LANDER_SHARD_HOSTS" >"$tmp" && [ -s "$tmp" ] && mv "$tmp" "$HOST_TIMES/$2"; } 2>/dev/null
  rm -f "$tmp" "$G/test-blobs"
  return 0
}

# hand_back <file>...: the files the cache does not serve. The queue passes LAND_HANDBACK, a lander that is up and faster
# than this one, and LAND_HANDBACK_ABOVE, the most seconds the direct tests among them may need here. Over it the line is
# worth more there: $G/handback says why, and gates() ends every step.
hand_back() {
  local need
  [ -n "${LAND_HANDBACK:-}" ] && [ "${LAND_HANDBACK_ABOVE:-0}" -gt 0 ] && [ "${LAND_PRECHECK:-0}" != 1 ] && [ -s "$G/direct.files" ] || return 1
  need=$(lander direct-work "$G" "$FILE_TIMES" "$MAX_WORKERS" "$@" 2>>"$G/direct.err") || return 1
  [ "${need#* }" -gt "$LAND_HANDBACK_ABOVE" ] 2>/dev/null || return 1
  echo "handed back: $LAND_HANDBACK runs it sooner (${need% *} direct tests need about ${need#* }s here, the limit is ${LAND_HANDBACK_ABOVE}s); no retry used" >"$G/handback.new"
  mv "$G/handback.new" "$G/handback"
}

unit_tests() { # → tests.log; SELECTNOTE says what ran and why
  local sel files
  date +%s >"$G/tests.start"; rm -f "$G/unit.cut"
  mkdir -p "$MAPDIR" && [ -f "$MAP" ] && cp "$MAP" "$MAPDIR/dependencies.json"
  rm -rf node_modules/.vitest/reads node_modules/.vitest/reads.json; [ -f "$READS" ] && cp "$READS" node_modules/.vitest/reads.json
  rm -rf node_modules/.vitest/coverage node_modules/.vitest/coverage.json; [ -f "$COVERAGE" ] && cp "$COVERAGE" node_modules/.vitest/coverage.json
  record_copy
  : >"$G/phases.tsv"; phase start
  tree_guards || { { echo "plugins/project-checks/src/tree-guards.ts does not load, so no tree guard can run:"; cat "$G/guards.err"; } | tee "$G/tests.log" >&2; return 1; }
  away_files
  host_times
  floor_early
  local budget=() selector=(node)
  # A gated tree whose selector predates the budget answers --budget with a usage error: ask only one that has it.
  [ "$TEST_BUDGET" != off ] && grep -q -- "'--budget'" tooling/test-select/main.ts 2>/dev/null \
    && budget=(--budget "$TEST_BUDGET" --max-file "$FILE_MAX" --durations "$FILE_TIMES")
  [ ${#budget[@]} -gt 0 ] && grep -q -- "'--file-overhead'" tooling/test-select/main.ts 2>/dev/null && budget+=(--file-overhead "$FILE_OVERHEAD")
  [ "$RELATED" = on ] && [ ${#budget[@]} -gt 0 ] && grep -q -- "'--related'" tooling/test-select/main.ts 2>/dev/null \
    && { budget+=(--related); selector=(node --expose-gc); }  # the filter frees the parser's memory only with a collection
  if [ "$RED_BEFORE" = on ] && [ ${#budget[@]} -gt 0 ] && grep -q -- "'--red-before'" tooling/test-select/main.ts 2>/dev/null; then
    lander red-before "$LANDER_GATE_LOGS" >"$G/red-before.files" 2>"$G/red-before.err" && budget+=(--red-before "$G/red-before.files")
  fi
  [ "$REFILL" != on ] && [ ${#budget[@]} -gt 0 ] && grep -q -- "'--no-refill'" tooling/test-select/main.ts 2>/dev/null && budget+=(--no-refill)
  # 2026-12-13 (owner: a gate takes 5-10 min; nothing ever selects the whole project): the whole run is bounded to
  # LAND_TEST_WALL seconds (600) over the shard hosts, split by recorded duration, and a change the record cannot carry
  # answers a bounded selection (touched files and tree guards first) instead of `Full`; the rest is deferred, named.
  [ ${#budget[@]} -gt 0 ] && grep -q -- "'--hosts'" tooling/test-select/main.ts 2>/dev/null && [ -f "${LANDER_SHARD_HOSTS:-}" ] \
    && budget+=(--hosts "$LANDER_SHARD_HOSTS" --wall "${LAND_TEST_WALL:-600}")
  local selbase=$BASE; [ "${REGATE_MODE:-full}" != full ] && [ -n "${REGATE_BASE:-}" ] && selbase=$REGATE_BASE
  sel=$(LAND_TEST_RECORD=$RECORD "${selector[@]}" tooling/test-select/main.ts --base "$selbase" --json ${budget[@]+"${budget[@]}"} 2>"$G/select.err")
  if [ -z "$sel" ]; then sel='{"_tag":"Full","reason":"selector-failed","paths":[]}'; fi
  echo "$sel" >"$G/select.json"; phase selected
  local regate=(${PRIOR_RED:-})
  # A selection that names no tree guards gets the tree's own list;
  # the unit files the line's previous refusal saw fail run whatever the fix selects. lander-main writes select.note.
  if files=$(lander select-files "$G" "$FILE_MAX" "$G/guards.txt" ${regate[@]+"${regate[@]}"}); then
    files=$(echo $files)
    SELECTNOTE=$(cat "$G/select.note")
    [ -z "${files// /}" ] && { echo "nothing to run" >"$G/tests.log"; : >"$G/selected.files"; floor_alone; return; }
    # Ask the cache before sizing anything: only what moved decides the budget, and an all-served selection runs nothing.
    local misses; misses=$(planned $files | tr '\n' ' '); misses=$(echo $misses); phase planned
    if [ -z "${misses// /}" ]; then
      SELECTNOTE="$SELECTNOTE; every file served from the result cache"; echo "$SELECTNOTE" >"$G/select.note"
      served "$(echo $files | wc -w | tr -d ' ')"; floor_alone; return
    fi
    [ "$(echo $misses | wc -w | tr -d ' ')" != "$(echo $files | wc -w | tr -d ' ')" ] && SELECTNOTE="$SELECTNOTE; $(echo $files | wc -w | tr -d ' ') selected, $(echo $misses | wc -w | tr -d ' ') need a run"
    # The floor stays this step's child until gates() ends both.
    if hand_back $misses; then cat "$G/handback" >"$G/tests.log"; floor_wait; return 1; fi
    local work; work=$(lander shard-work "$FILE_TIMES" "$MAX_WORKERS" $misses)
    if [ "$NO_SHARD" != 1 ] && [ "${work:-0}" -gt "$SHARD_ABOVE" ]; then
      echo $misses | tr ' ' '\n' >"$G/selected.files"
      floor_split $misses
      [ -s "$G/extra.files" ] || { floor_then_rest unit_run; return; }
      # The other hosts take the rest while the floor still runs here; this host's own shard waits until the whole floor
      # answered (SHARD_LOCAL_AFTER), so it never holds two test runs. No early floor, or a gated tree whose shard-unit.ts
      # cannot wait, keeps the order floor, then rest.
      local floor="" shard after="" rc; shard=$(helper shard-unit.ts tooling/land-shard)
      [ -n "$FLOOR_PID" ] && grep -q SHARD_LOCAL_AFTER "$shard" && { after=$G/floor.done; late_to_rest; }
      [ -n "$after" ] || { floor_first unit_run; floor=$?; }
      # Sharded over the fleet within the one gate budget: there is no longer budget to switch to (owner, 2026-12-17);
      # a selection that cannot fit times out at this step and is split or refused by the queue.
      echo "$SELECTNOTE; ~${work}s here, sharding" >"$G/select.note"
      phase shards
      cat "$G/floor.moved" "$G/failed.files" >"$G/shard.red" 2>/dev/null || true # either may be missing
      SHARD_PREPARED=$PREPARED SHARD_LOCAL_AFTER=$after SHARD_FILES="$G/extra.files" SHARD_FIRST="$G/direct.files" SHARD_LIKELY_RED="$G/shard.red" SHARD_AWAY_FILES="$G/away.files" node "$shard" "$W" "$G/shards" --tag lander --stored >"$G/shards.out" 2>&1 &
      local shards=$!
      [ -z "$after" ] || { floor_first unit_run; floor=$?; : >"$after"; }
      wait "$shards"; rc=$?; phase shards-end
      cp "$G/shards/tests.log" "$G/tests.log" 2>/dev/null || cp "$G/shards.out" "$G/tests.log"
      SELECTNOTE="$SELECTNOTE; ~${work}s here, sharded: $(cat "$G/shards/shards.note" 2>/dev/null)"; echo "$SELECTNOTE" >"$G/select.note"; away_note
      [ "$rc" = 75 ] && echo "selected unit run: a shard never completed ($(cat "$G/shards/shards.note" 2>/dev/null))" >"$G/tests.host"
      extra_done $rc; rc=$?
      # A sharded run that ended green but left some of its rest unended lost that share: never count them as passed.
      if [ "$rc" = 0 ] && [ -f "$G/shards/rc" ] && [ "$(cat "$G/shards/rc")" = 0 ] && [ -s "$G/extra.files" ]; then
        local unended; ran_files "$G/tests.log" >"$G/rest.ran" 2>/dev/null || : >"$G/rest.ran"
        unended=$(awk -v ran="$G/rest.ran" 'BEGIN { while ((getline f < ran) > 0) done[f] = 1 } NF && !($0 in done)' "$G/extra.files" | grep -c .)
        [ "$unended" = 0 ] || echo $(( $(cat "$G/tests.ran" 2>/dev/null || echo 0) - unended )) >"$G/tests.ran"
      fi
      [ "$rc" != 0 ] && return "$rc"
      return "$floor"
    fi
    # Per-file cache: a file whose imports did not change since a signed pass is a hit and does not run; the cache names
    # failing files, not tests, so unit_run runs those again plainly. The file list the cache would have planned: a gate
    # that ran without one still lets the verdict say what no test read.
    echo $files | tr ' ' '\n' >"$G/selected.files"
    floor_split $files
    floor_then_rest unit_run; return
  fi
  local reason; reason=$(lander select-reason "$G")
  # The selector refused, so it could not name the readers. The gate still never runs the whole unit project (owner target,
  # 2026-12-13): the line's own test files and the tree guards always run, then the shortest fill up to LAND_FULL_BUDGET
  # recorded seconds and LAND_FULL_MAX files (budget_full), and the rest are `untested N`, main-check's. The list runs here,
  # unsharded: ≤60 files at ≤180 recorded seconds is a local run, and sharding it across hosts cost the minutes a small
  # list does not save (2026-12-13: shard 5m11s for a 224-file selection on cachyos). Before, this branch filled 900 s
  # (~700 files) or, at 0 s each when the record was missing, ~900 files — a 25-min gate killed by the queue's 1 500 s
  # full budget and requeued into the same run.
  local misses budgetnote="" floor_only=0
  misses=$(planned | tr '\n' ' '); misses=$(echo $misses)
  # The floor only runs what the candidate list holds, and a cache plan names the files that moved: a refused selection
  # adds the tree guards and the line's own tests here, or a guard no change touched never runs (2026-12-14: l-registries
  # landed a system test with no boot freeze while select.note said the tree guards always run; the plan named a few
  # changed files, none of them a guard, so `system-boots` never ran).
  misses=$(echo $misses $TESTS $(cat "$G/guards.txt") | tr ' ' '\n' | awk 'NF' | sort -u | tr '\n' ' ')
  misses=$(echo $misses)
  if [ -n "$misses" ]; then
    misses=$(drop_slow $misses | tr '\n' ' '); misses=$(echo $misses)
    misses=$(budget_full $misses | tr '\n' ' '); misses=$(echo $misses)
    budgetnote=$(full_budget_note)
  fi
  if [ -z "${misses// /}" ] && [ -s "$G/cache-plan.json" ]; then
    SELECTNOTE="bounded: every file served from the result cache (selection refused: $reason)"; echo "$SELECTNOTE" >"$G/select.note"
    served; floor_alone; return
  fi
  local fullnote=""; [ -n "$misses" ] && fullnote="; cache serves $(lander cache-hits "$G/cache-plan.json") file(s)"
  # A cache that cannot plan (no `--plan` in the gated tree, no cache env on this host) leaves `misses` empty without
  # writing cache-plan.json: take the project's own list, bounded the same way (2026-12-08: a missing selected.files made
  # every such gate refuse in 45 s as "shard plan failed").
  if [ -z "${misses// /}" ]; then
    ( cd "$W" && timeout 300 pnpm exec vitest list --filesOnly --project unit --json="$G/selected.list.json" >/dev/null 2>"$G/selected.list.err" ) \
      && lander listed-files "$G/selected.list.json" "$W" >"$G/selected.list" \
      && misses=$(budget_full $(drop_slow $(cat "$G/selected.list")) | tr '\n' ' ') && misses=$(echo $misses) \
      && budgetnote=$(full_budget_note) \
      || { misses=$(git ls-files '*.test.ts' | grep -v '\.system\.test\.ts$' | tr '\n' ' '); floor_only=1
           budgetnote="; no file list here: the floor only (tree guards and the line's test files)"; }
  fi
  # The floor only runs what the candidate list holds, and a cache plan names the files that moved: a refused selection
  # adds the tree guards and the line's own tests here, after the budgets so neither can defer or drop them, or a guard
  # no change touched never runs (2026-12-14: l-registries landed a system test with no boot freeze while select.note said
  # the tree guards always run; the plan named a few changed files, none of them a guard, so `system-boots` never ran).
  misses=$(echo $misses $TESTS $(cat "$G/guards.txt") | tr ' ' '\n' | awk 'NF' | sort -u | tr '\n' ' ')
  misses=$(echo $misses)
  echo $misses | tr ' ' '\n' >"$G/selected.files"
  SELECTNOTE="bounded, unsharded ($MAX_WORKERS workers): selection refused ($reason)$fullnote$(slownote)$budgetnote"; echo "$SELECTNOTE" >"$G/select.note"
  [ "$FULL_BUDGET" = off ] && RUNTO=${LAND_RUN_TIMEOUT:-1800} || RUNTO=$(( FULL_BUDGET + 300 ))
  floor_split $misses
  [ "$floor_only" = 1 ] && { cp "$G/floor.files" "$G/selected.files"; : >"$G/extra.files"; }
  floor_then_rest unit_run
}

# 2026-12-08 (tooling/land-queue/README.md): triage used to answer "is this test red on main?" by
# installing and rerunning the files in a worktree at origin/main — 4 minutes in one gate, and main has to be installed
# again for a question a full run already answered. main-check runs the whole unit project on main after every push and
# leaves results.json (a `failed` flag per file) beside the sha it ran: a file recorded green cannot be red on main, a
# file recorded red is. Which files the record still answers for on today's main is plugins/integration-queue's
# base-reds (2026-12-13: a record that trusted "the test file did not change" answered green for two tree guards main had
# turned red, and 15 of 22 refusals that evening were main's): only its own sha answers a tree guard, and an older one
# answers only a file whose imports, reads and listed folders main left alone.
record_answer() { ask "$step" record-answer "$LANDER_TEST_MAP" "$main" "$R" "$G" "$@"; } # record_answer <file>... → one `<green|red|unknown> <file>` line; reads the record for origin/main

# 2026-12-13: main-check stopped writing the map on Dec 8 (its git dir was a deleted thread folder) and no verdict said
# so; five days later 221 unit files had no record and every gate ran them. The verdict now names a map more than
# LAND_MAP_STALE commits (20) behind origin/main, or one whose sha is missing or unknown to the clone.
map_age_note() { lander map-age-note "$W" "$LANDER_TEST_MAP" "${LAND_MAP_STALE:-20}"; } # → `; test map …` or nothing

known_reds() { known_reds_start "$1"; known_reds_wait; known_reds_read tests; } # known_reds <ids> → $G/reds.main (ids red on origin/main)
known_reds_running() { [ -n "${MAIN_RERUN:-}" ] && kill -0 "$MAIN_RERUN" 2>/dev/null; }
known_reds_wait() { while known_reds_running && ! triage_over; do sleep 1; done; }
# triage_capped: the triages after the steps have used their LAND_TRIAGE_MAX seconds (180, 0 = no cap), all steps together:
# one file held a gate for 305 s (2026-12-23). A red nobody has answered by then refuses the line, as at the queue's deadline.
TRIAGE_MAX=${LAND_TRIAGE_MAX:-180}; TRIAGE_SPENT=0; TRIAGE_BY=""
triage_capped() { [ -n "$TRIAGE_BY" ] && [ "$(date +%s)" -ge "$TRIAGE_BY" ]; }
# triage_over: nothing waits for a rerun any more, at the queue's deadline, at the triage's own cap, or for the early triage
# (floor_triage) once a static red refuses the line anyway.
triage_over() { [ -f "$G/landq.deadline" ] || triage_capped || { [ -n "${FLOOR_TRIAGING:-}" ] && [ -f "$G/floor.stop" ]; }; }
triage_stopper() { [ -f "$G/landq.deadline" ] && echo "the queue's deadline" || echo "the ${TRIAGE_MAX}s cap on triage (LAND_TRIAGE_MAX)"; }
known_reds_read() { ask "$1" kr-main-reds "$KR" "$G/main-record.txt" >"$G/reds.main"; }
# known_reds_drop: nobody needs this rerun's answer, and a busy worktree would leave the next gate's reds unchecked. Its
# tests stop now; a checkout or install finishes first (a cut one leaves the worktree broken) and starts no test after it.
known_reds_drop() {
  known_reds_running || return 0
  echo "$MAIN_RERUN" >"$MW.rerun.drop"
  [ -f "$MW.rerun.testing" ] || return 0
  stop_rerun "$MAIN_RERUN"
  rm -f "$MW.rerun.pid" "$MW.rerun.testing" "$G/main-rerun.pid"
}
known_reds_start() { # known_reds_start <gates>/<step>.failing: main-check's record answers what it can; the rest starts on main in the background, MAIN_RERUN its pid; 1 when the lander died
  local ids=$1 main unchecked answered step=${1##*/}; step=${step%.failing}
  known_reds_wait  # this gate's other triaged step may still have one in the worktree
  MAIN_RERUN=""
  main=$(git rev-parse origin/main)
  # A new main keeps the reds already known (never an empty list, 2026-12-06): only what is checked on it is trusted.
  ask "$step" kr-for-main "$KR" "$main" "$(date '+%F %T')" || return 1
  unchecked=$(ask "$step" kr-unchecked "$KR" "$ids") || return 1
  # main-check's record first: it answers a green or red file on this main for the cost of reading one JSON (2 ms for
  # the 2 067-file record, against the 4 minutes the worktree rerun cost). Only what it cannot answer is rerun there.
  answered=$G/main-record.txt; : >"$answered"
  if [ -n "${unchecked// /}" ]; then
    record_answer $unchecked >"$answered"
    unchecked=$(ask "$step" kr-record "$KR" "$answered") || return 1
  fi
  unchecked=${unchecked//$'\n'/ }
  # A line already refused by a step no repair clears gets no rerun on main: what is not answered stays unchecked.
  [ -n "${TRIAGE_SKIP:-}" ] && unchecked=""
  # Past the queue's deadline main's record still answers, but nothing reruns on main (see triage).
  [ -f "$G/landq.deadline" ] && unchecked=""
  # 2026-12-22 (seq 2903): the queue's budget kill took the rerun on main with the gate, ten seconds before it ended red,
  # and the refusal called the test "not red on main". The rerun now runs in its own process group (`set -m`): the kill
  # of the gate's group leaves it to finish, its result still goes to the known reds of the main it ran on, and while it
  # runs `$G/main-rerun.pid` lets the refusal say so. A rerun still running from an earlier gate keeps the worktree. It
  # runs niced like the static steps: it may run beside the next gate.
  local busy; busy=$(cat "$MW.rerun.pid" 2>/dev/null)
  if [ -n "${unchecked// /}" ] && [ -n "$busy" ] && kill -0 "$busy" 2>/dev/null; then
    echo "; an earlier gate's rerun on main still runs in $MW (pid $busy): these reds stay unchecked, the next refusal retries"
    unchecked=""
  fi
  if [ -n "${unchecked// /}" ]; then
    ensure_worktree "$MW" origin/main 'main rerun worktree' || { echo "; the main rerun worktree $MW is not a usable git checkout: its reds stay unchecked, the next refusal retries" ; return 0; }
    rm -f "$MW.rerun.drop" "$MW.rerun.testing"
    set -m
    # Its own pid without $BASHPID, which macOS's /bin/bash 3.2 lacks (an empty pid file would read as no rerun).
    ( self=$(exec sh -c 'echo "$PPID"'); echo "$self" >"$MW.rerun.pid"; echo "$self" >"$G/main-rerun.pid"; trap 'rm -f "$MW.rerun.pid" "$MW.rerun.testing"' EXIT
      ( cd "$MW" && git checkout -q -f --detach "$main" && clean_checkout >/dev/null \
        && timeout 900 pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 \
        && : >"$MW.rerun.testing" && [ ! -f "$MW.rerun.drop" ] \
        && timeout 1800 nice -n "${LAND_STATIC_NICE:-10}" pnpm exec vitest run --maxWorkers=2 $unchecked >"$MW.rerun.log" 2>&1 )
      # Only a run that finished checks its files: a killed or broken one leaves them unchecked for the next refusal.
      # Another gate may have landed meanwhile: rows go only to the known reds of the main this run checked out.
      [ ! -f "$MW.rerun.drop" ] && [ "$(sed -n '1s/^main \([^ ]*\).*/\1/p' "$KR" 2>/dev/null)" = "$main" ] && lander kr-rerun "$KR" "$MW.rerun.log" $unchecked
      # The gate directory is still this gate's only while it holds this run's pid (the next gate empties it).
      [ "$(cat "$G/main-rerun.pid" 2>/dev/null)" = "$self" ] && cp "$MW.rerun.log" "$G/main-rerun.log" && rm -f "$G/main-rerun.pid"
    ) </dev/null >/dev/null 2>&1 &
    MAIN_RERUN=$!; set +m
    disown "$MAIN_RERUN"  # a bare `wait` later in the gate must not wait for one nobody needs
  fi
  return 0
}

RERUN_ALONE=${LAND_RERUN_ALONE:-}
# A known flake costs no rerun (2026-12-13, owner cut 9): the flake log already recorded this exact test id failing in a
# gate and passing alone, so a line that did not touch that test file meets the same test again without paying the 30-120 s
# rerun inside its gate (82 rerun events in three days; 14 refusals carried flaky>0). It is still written to flakes.txt
# again, naming today's line (`line=known:<line>`, which renews no excuse), so it keeps being fixed or quarantined; only an id whose file the LINE changed, a tree guard
# (the floor's guards read every file a line can change: agents-md's link check met lines dropping a linked README six times
# in three days and was waved through as "known" each time), or a row older than LAND_FLAKE_DAYS (7), still reruns.
# LAND_KNOWN_FLAKES=off restores the rerun-always behaviour.
FLAKE_DAYS=${LAND_FLAKE_DAYS:-7}
known_flaky() { # known_flaky <gate>: move the new reds already in flakes.txt (inside the window, file untouched) to flaky
  local cut
  [ "${LAND_KNOWN_FLAKES:-1}" = off ] && return 0
  [ -f "$FLAKES" ] || return 0
  cut=$(date -v-"${FLAKE_DAYS}"d '+%F' 2>/dev/null || date -d "${FLAKE_DAYS} days ago" '+%F' 2>/dev/null) || return 0
  lander known-flaky "$FLAKES" "$G" "$1" "$cut" $TESTS $(cat "$G/floor.files" "$G/floor.early" "$G/floor.moved" 2>/dev/null)
}

# F1's decision, shadow only (2026-12-14): the gate's own vitest run and its rerun each leave vitest's JSON report beside
# their log (`--reporter=json --outputFile.json`), and triage puts that pair to flake-decision-main.ts. The verdict is
# written down only: the gate's rc, its refusal and its record never read it until the wiring is proven. A run that left
# no report (sharded across hosts, served from the cache, or rerun alone) says so instead of guessing.
FLAKE_DECISION=${LAND_FLAKE_DECISION:-plugins/integration-queue/src/flake-decision-main.ts}
flake_shadow() { # flake_shadow <gate> <first report> [<retry report>] → one line: the verdict, or why there is none
  local n=$1 first=$2 retry=${3:-} out rc
  local -a args=(decide --kind "${n/#floor/tests}" --first "$first")
  [ -f "$first" ] || { echo "skipped: the $n run wrote no vitest JSON (sharded, served from the cache, or rerun alone)"; return 0; }
  [ -f "$retry" ] && args+=(--retry "$retry")
  args+=(--quarantine tooling/quarantine/quarantine.json --platform "$(uname -s | tr '[:upper:]' '[:lower:]')")
  out=$(timeout 60 node "$FLAKE_DECISION" "${args[@]}" 2>&1); rc=$?
  printf '%s' "${out:-node exited $rc}" | tr '\n' ' ' | cut -c1-400
}

triage_skip_step() { # → the first red step no repair clears (typecheck, lint), or nothing
  [ "${LAND_TRIAGE_SKIP:-1}" = off ] && return 0
  lander triage-skip "$G"
}

drop_main_reds() { # drop_main_reds <gate>: main's rerun answered, so its reds leave the new ones
  known_reds_read "$1"
  [ -s "$G/reds.main" ] || return 0
  grep -vxF -f "$G/reds.main" "$G/$1.new" >"$G/$1.new.left"; mv "$G/$1.new.left" "$G/$1.new"
}
stop_rerun() { # stop_rerun <pid>: the rerun alone and everything it started
  local t p=$1
  for t in $(proc_tree "$p"); do kill -TERM "$t" 2>/dev/null; done
  kill_group "$p"; wait "$p" 2>/dev/null
}
# restore_checkout: the gated commit's own files again, once nothing of this gate runs in the checkout. A test may edit a
# source file on purpose and put it back at its end; one that was stopped does not (2026-12-24, line 3280: the hot reload test
# left its edit in packages/runtime/src/hot-plugins.ts, the owed tree rules read it and refused a clean line). A repair would
# even commit it: derived_fix adds every change. Never from the early triage, which runs beside the steps.
restore_checkout() { # restore_checkout <what ran before>
  local left
  [ -z "${FLOOR_TRIAGING:-}" ] || return 0
  left=$(git status --porcelain 2>/dev/null)
  [ -n "$left" ] || return 0
  printf '%s left:\n%s\n' "$1" "$left" >>"$G/restored.log"
  git reset -q --hard HEAD && clean_checkout >/dev/null
  left=$(printf '%s\n' "$left" | cut -c4- | tr '\n' ' ')
  TESTNOTE="$TESTNOTE; restored what $1 left changed: ${left% }"
}
# own_test_files: the test files this line changed, and X.test.ts for a changed X-stub.sh. Not $TESTS, which also holds
# the reds of the line's earlier refusals: a host's red would refuse such a line for ever. No diff: $TESTS, the strict answer.
own_test_files() {
  local changed; changed=$(git diff --name-only --no-renames "$BASE" HEAD 2>/dev/null) || { printf '%s\n' $TESTS; return; }
  printf '%s\n' "$changed" | sed 's/-stub\.sh$/.test.ts/' | grep '\.test\.ts$' | sort -u
}
triage() { # triage <gate> (tests|system, or floor while the tests step still runs), after it failed: reds on main do not count; the rest reruns alone once — a pass
  # there is a flake (recorded, verdict says so), a second failure refuses. A new red flakes.txt already names for an
  # untouched test file is a flake without the rerun (known_flaky). Nothing new left → the gate passes.
  local n=$1 files="" rr
  failing_ids "$n" "$G/$n.log" >"$G/$n.failing" || return 0  # the gate ends as the host's
  [ -s "$G/$n.failing" ] || return 0  # vitest died without naming a test: stays a failure
  local triage_start; triage_start=$(date +%s); echo "$triage_start" >"$G/$n.triage.start"
  # The early triage runs beside the steps and its unanswered red would stop them: it has no cap of its own.
  TRIAGE_BY=""
  [ "$TRIAGE_MAX" -gt 0 ] && [ -z "${FLOOR_TRIAGING:-}" ] && TRIAGE_BY=$((triage_start + TRIAGE_MAX - TRIAGE_SPENT))
  known_reds_start "$G/$n.failing" || return 0  # the gate ends as the host's: no rerun can change it
  known_reds_read "$n" || { known_reds_drop; return 0; }
  # Strict reds refuse a red main already has, so there its answer is always needed.
  [ "${LAND_STRICT_REDS:-0}" = 1 ] && { known_reds_wait; known_reds_read "$n"; }
  # `grep -c` prints 0 and exits 1 on no match: `|| echo 0` made that "0\n0", which named 0 files in #2044's note.
  local answered reds; answered=$(grep -c . "$G/main-record.txt" 2>/dev/null); reds=$(grep -c '^red ' "$G/main-record.txt" 2>/dev/null)
  [ "${answered:-0}" = 0 ] || TESTNOTE="$TESTNOTE; $n: $answered file(s) triaged from main-check's record (${reds:-0} red on main)"
  ask "$n" triage-new "$G" "$n" || { known_reds_drop; return 0; }
  # What the early triage saw pass alone is answered and recorded: no second rerun, no second row.
  if [ "$n" = tests ] && [ -s "$G/floor.flaky" -o -s "$G/floor.hostred" ]; then
    grep -vxF -f <(cat "$G/floor.flaky" "$G/floor.hostred" 2>/dev/null) "$G/tests.new" >"$G/tests.new.left"; mv "$G/tests.new.left" "$G/tests.new"
  fi
  : >"$G/$n.flaky"; rm -f "$G/$n.hostred" "$G/$n.hostred.said" "$G/$n.known" "$G/$n.toolong" "$G/$n.held"
  known_flaky "$n"
  if [ -s "$G/$n.flaky" ]; then
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.flaky" | tr -d ' ') known flake(s) in flakes.txt, no rerun"
  fi
  if [ -s "$G/$n.new" ] && [ -n "${TRIAGE_SKIP:-}" ]; then
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.new" | tr -d ' ') red(s) not rerun alone, $TRIAGE_SKIP refuses the line anyway"
  elif [ -s "$G/$n.new" ] && triage_over; then
    # 2026-12-22: past the queue's deadline a rerun alone (up to 30 min) outlived the lane's wait, so the queue killed
    # gates whose every step had ended and requeued their lines. The deadline skips the rerun, never the red: what main's
    # record and flakes.txt did not excuse above stays red, and the refusal says it was not triaged.
    : >"$G/$n.untriaged"
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.new" | tr -d ' ') red(s) not triaged: out of time ($(triage_stopper)), not rerun alone: $(sed 's/ > .*//' "$G/$n.new" | sort -u | tr '\n' ' ')"
  elif [ -s "$G/$n.new" ]; then
    files=$(sed 's/ > .*//' "$G/$n.new" | sort -u | tr '\n' ' ')
    # Shortest first, so the deadline leaves the fewest files without an answer (3154, 2026-12-23). A file whose recorded time
    # is over what the cap leaves cannot answer: it is not started, its reds wait in $n.held and stay the line's (3280).
    if [ "$n" = system ]; then
      local within=0; [ -n "$TRIAGE_BY" ] && within=$((TRIAGE_BY - $(date +%s)))
      files=$({ timeout 60 node tooling/land-queue/system-plan-main.ts order --book "${SYSTEM_BOOK:-}" --within "$within" --too-long "$G/$n.toolong" -- $files 2>/dev/null || echo "$files"; } | tr '\n' ' ')
      if [ -s "$G/$n.toolong" ]; then
        : >"$G/$n.held"; : >"$G/$n.new.left"
        awk -F ' > ' -v held="$G/$n.held" -v left="$G/$n.new.left" 'NR == FNR { sub(/\t.*/, ""); long[$0]; next } { print >($1 in long ? held : left) }' "$G/$n.toolong" "$G/$n.new"
        mv "$G/$n.new.left" "$G/$n.new"
        TESTNOTE="$TESTNOTE; $n: not rerun, too long for the ${within}s left of the ${TRIAGE_MAX}s cap on triage (LAND_TRIAGE_MAX): $(awk -F '\t' '{ printf "%s%s (%ss)", (NR > 1 ? ", " : ""), $1, $2 }' "$G/$n.toolong")"
      fi
    fi
  fi
  if [ -n "${files// /}" ]; then
    echo "RERUN_ALONE $n $files"
    # 2026-12-07 (previous version: land-git.sh.bak-rerunhost): the unit rerun runs on the least-loaded shard host, up to
    # two tries, and a test is new red only when it failed on every try (rerun-alone.ts, versioned in
    # tooling/land-shard): rerun here, beside every gate at once, files that pass alone bounced lines.
    if [ "$n" != system ] && [ -f "$RERUN_ALONE" ]; then
      RERUN_RED_IDS=$G/$n.new node "$RERUN_ALONE" . "$G/$n-rerun.log" $files >"$G/$n.rerunwhere" 2>&1 &
    else
      echo "RERAN lander" >"$G/$n.rerunwhere"
      LAND_RED_FIRST=$files timeout 1800 pnpm exec vitest run --maxWorkers=1 --reporter=default --reporter=json "--outputFile.json=$G/$n-rerun.vitest.json" $files >"$G/$n-rerun.log" 2>&1 &
    fi
    # The queue's deadline can come while the rerun runs (a lander cut leaves a red to triage before the queue's budget
    # ends): the rerun stops then. A file it finished is answered; the others stay red, untriaged and named (orchestrator,
    # 2026-12-22), as when the deadline came first. It stays in the gate's process group, so the queue's kill takes it too.
    # The rerun on main goes beside it (2026-12-23: one waited for the other in 25 of 196 gates, 55 s after the slowest step
    # at the median). Whichever answers first ends the triage when it excuses every red; a refusal needs both answers.
    local rerun=$! main_asked=${MAIN_RERUN:-} excused=0
    while kill -0 "$rerun" 2>/dev/null && ! triage_over; do
      if [ -n "$main_asked" ] && ! known_reds_running; then
        main_asked=""; drop_main_reds "$n"
        [ -s "$G/$n.new" ] || { excused=1; break; }
      fi
      sleep 1
    done
    if [ "$excused" = 1 ]; then
      stop_rerun "$rerun"
      rm -f "$G/$n.rerunwhere"
    elif kill -0 "$rerun" 2>/dev/null; then
      stop_rerun "$rerun"
      drop_main_reds "$n"
      local unanswered; unanswered=$(ask "$n" triage-rerun "$G" "$n" cut | tr '\n' ' ')
      if [ -n "$unanswered" ]; then
        : >"$G/$n.untriaged"
        TESTNOTE="$TESTNOTE; $n: not triaged: out of time, $(triage_stopper) stopped the rerun alone before: $unanswered"
      fi
    else
      wait "$rerun"; rr=$?
      # Only what was rerun counts (a new id there is noise); a rerun that failed naming no test proves nothing passed.
      # A red that fails alone on this host too and passes on the next is this host's, not a flake (2026-12-23: a stub that
      # read the gate's own variables was excused for 7 days): named, never in flakes.txt, and it stays the red of a line
      # that changed its file.
      local own; own=$(ask "$n" triage-rerun "$G" "$n" "$rr" $(own_test_files))
      [ -z "$own" ] || TESTNOTE="$TESTNOTE; $own"
      cat "$G/$n.hostred.said" 2>/dev/null
      [ -s "$G/$n.new" ] && { known_reds_wait; drop_main_reds "$n"; }
    fi
  fi
  if [ -s "$G/$n.held" ]; then
    cat "$G/$n.held" >>"$G/$n.new"; drop_main_reds "$n"
  fi
  [ -z "${files// /}" ] || restore_checkout "the $n rerun"
  # Out of time, the rerun on main goes on: its answer reaches the known reds, so the next refusal or requeue has it.
  [ -f "$G/landq.deadline" ] || triage_capped || [ -s "$G/$n.held" ] || known_reds_drop
  # Every flake is written with today's line, whether the rerun proved it or flakes.txt already knew it. Only the first
  # kind excuses the next gates: a known one's row is marked, so a test that is always red reruns after the window.
  lander triage-flakes "$G" "$n" "$FLAKES" "$(date '+%F %T')" "$(IFS=,; echo "${MEMBERS[*]}")"
  # F1's shadow: the pair decides per failed test (a flake, a quarantine hit, already red on the base, this line's own
  # red) and its answer is logged beside the gate's own flaky=N — in this note, in the refusal line and in select.note.
  local shadow; shadow=$(flake_shadow "$n" "$G/$n.vitest.json" "$G/$n-rerun.vitest.json")
  if [ -n "$shadow" ]; then
    TESTNOTE="$TESTNOTE; $n: flake-shadow $shadow"
    printf '%s\n' "$shadow" >"$G/$n.shadow"
    printf '%s %s flake-shadow %s\n' "$(date '+%F %T')" "$n" "$shadow" >>"$G/select.note"
  fi
  local verdict note
  if [ "$n" = tests ] && [ -s "$G/unit.cut" ]; then
    TESTNOTE="$TESTNOTE; $(cat "$G/unit.cut")"
  elif verdict=$(lander triage-verdict "$G" "$n" "${LAND_STRICT_REDS:-0}"); then
    echo 0 >"$G/$n.rc"
    while IFS= read -r note; do [ -n "$note" ] && TESTNOTE="$TESTNOTE; $note"; done <<<"$verdict"
  fi
  local took=$(( $(date +%s) - triage_start )); echo "$took" >"$G/$n.triage.secs"
  TRIAGE_SPENT=$((TRIAGE_SPENT + took)); TRIAGE_BY=""
  return 0
}

# floor_triage: triages the red floor while the rest still runs. The floor holds 8 of 10 new unit reds (222 gates refused
# for one, 2026-12-19 to 2026-12-23), yet its red waited for the rest and only then for its reruns: 3156 knew it 131 s into
# the step and refused 150 s later. Only a red that is new to main, failed again alone on two hosts and is not the derived
# repair's ends the gate ($G/floor.refuses): one main already has, or one that passes alone, never stops the rest (#2044).
# It stays in the gate's own process group, so the queue's kill takes it like any triage. LAND_EARLY_TRIAGE=0 turns it off.
floor_triage() {
  local n rc
  [ "${LAND_EARLY_TRIAGE:-1}" = 1 ] && [ -z "$FLOOR_TRIAGE" ] && [ ! -f "$G/tests.rc" ] && [ ! -f "$G/landq.deadline" ] || return 0
  rc=$(cat "$G/tests.floor.rc" 2>/dev/null || cat "$G/floor.early.rc" 2>/dev/null)
  [ "${rc:-0}" != 0 ] || return 0
  floor_static_red && return 0
  FLOOR_TRIAGE=none; host_death floor && return 0
  set +m
  (
    TESTNOTE="" TRIAGE_SKIP="" MAIN_RERUN="" FLOOR_TRIAGING=1
    # A shard may be running in the folder a rerun elsewhere would ship its tree to: rerun-alone.ts waits for its install.
    export RERUN_SHARDS=$G/shards RERUN_SHARDS_OVER=$G/tests.rc:$G/shards.none
    triage floor
    printf '%s' "$TESTNOTE" >"$G/floor.note"
    lander triage-early "$G" >/dev/null 2>&1 && : >"$G/floor.refuses"
    : >"$G/floor.triaged"
  ) >"$G/floor-triage.log" 2>&1 &
  FLOOR_TRIAGE=$!
  set -m
}
floor_static_red() { # → 0 when a step no repair clears is red: the line is refused whatever the floor's reruns say
  local n
  for n in typecheck lint; do [ -f "$G/$n.rc" ] && [ "$(cat "$G/$n.rc")" != 0 ] && ! host_death "$n" && return 0; done
  return 1
}
# floor_refuse: ends the test steps a confirmed new red of the floor makes pointless; the static steps end on their own, so
# one refusal still names their reds.
floor_refuse() {
  local p; : >"$G/tests.refused"
  STOPNOTE="${STOPNOTE:-}; stopped at the floor's new red $(( $(date +%s) - $(cat "$G/tests.start") ))s after the tests started"
  [ -f "$G/tests.rc" ] || { p=$SP_tests; kill_group "$p"; }
  if [ ! -f "$G/system.rc" ] && [ ! -f "$G/system.untested" ]; then echo tests >"$G/system.killed"; p=$SP_system; kill_group "$p"; UNTESTEDNOTE="$UNTESTEDNOTE; the system files did not finish"; fi
}
# rest_logs → the output so far of the selection after the floor, one path per line. A run writes its log only when it ends,
# so a cut also reads what the running one has printed: tests.cache.json and .err of a run on this host, `<host>.log.batch`
# of a shard's round, which is the whole rest with one host left (seq 3562, 2026-12-24: 298 files ran for 145 s, unread).
rest_logs() {
  local f
  for f in "$G/tests.log" "$G/tests.cache.json" "$G/tests.cache.err" "$G"/shards/*.log "$G"/shards/*.log.batch; do [ ! -f "$f" ] || echo "$f"; done
}
# direct_waits: past the deadline, whether the rest still owes a direct test and has time for it (DIRECT_DEADLINE). Asked
# every 10 s: each answer starts a Node process.
direct_waits() {
  local now; now=$(date +%s)
  [ ! -f "$G/landq.deadline" ] && [ $((now - $(cat "$G/tests.start"))) -le "$DIRECT_DEADLINE" ] && [ -s "$G/direct.files" ] || return 1
  [ $((now - ${DIRECT_ASKED:-0})) -ge 10 ] || return 0
  DIRECT_ASKED=$now
  lander direct-waiting "$G" $(rest_logs) >"$G/direct.waiting" 2>"$G/direct.err" && [ -s "$G/direct.waiting" ]
}
# floor_refused_log: the step's log after floor_refuse, as after a deadline: the floor's, and the reds the rest had finished.
floor_refused_log() {
  [ -f "$G/tests.rc" ] && return 0
  lander deadline-cut "$G" tests $(rest_logs) >"$G/tests.cut" 2>"$G/tests.cut.err" || cp "$G/floor.log" "$G/tests.log"
  echo 1 >"$G/tests.rc"; echo $(( $(date +%s) - $(cat "$G/tests.start") )) >"$G/tests.secs"
  # First in the detail, which the ledger cuts at its end: an author who reads one red must not take it for the whole list.
  grep -vxF -f <(ran_files "$G/tests.log") "$G/extra.files" >"$G/tests.notrun"
  local n; n=$(grep -c . "$G/tests.notrun")
  UNTESTEDNOTE="$UNTESTEDNOTE; stopped early, NOT every red: $n unit file(s) did not run ($(head -5 "$G/tests.notrun" | tr '\n' ' ' | sed 's/ $//')$([ "$n" -gt 5 ] && echo " and $((n - 5)) more in tests.notrun"))"
}
# floor_refused_triage: sorts every red the step saw without a rerun; the floor's confirmed ones refuse, the others are named.
floor_refused_triage() {
  local other
  TRIAGE_SKIP="the floor's new red" triage tests
  other=$(grep -vxF -f "$G/floor.new" "$G/tests.new" | sed 's/ > .*//' | sort -u | tr '\n' ' ')
  [ -z "$other" ] || TESTNOTE="$TESTNOTE; tests: also red, not rerun: $other"
  cp "$G/floor.new" "$G/tests.new"; cat "$G/floor.flaky" >>"$G/tests.flaky"; cp "$G/floor.rerunwhere" "$G/tests.rerunwhere"
}

# A package directory the tree deleted keeps its ignored content behind: `git clean -fd` never removes a file git ignores,
# so a deleted package survives as a directory holding only its `node_modules`. A walk over the tree then reads a package
# that is not there (2026-12-08: `plugins/price-tag/` left one, and the notes' backticked `plugins/price-tag/test/quote.test.ts`
# became a live path with a missing file, refusing four lines across two landers). A directory under apps, packages or plugins
# that git tracks no file in is not part of the build: drop it before a check reads the tree. One step for every checkout
# (the gate's, the main rerun's, main-check's): seq 3020 deleted plugins/observability, the main rerun only ran git clean
# and kept its node_modules, feature-map.test.ts passed there, and main's red was blamed on 3004.
clean_checkout() { lander clean-checkout; } # run in the checkout, after git checkout

# Gitignored generated output survives `git clean` and leaked one line's build into the next line's gates (2026-12-06):
# wipe it, keeping only Vitest's dependency map (unit_tests restores main-check's copy over it anyway). `find` enters no
# link, where `rm -rf apps/*/dist` also deletes in a checkout that a linked `apps` leads to.
drop_generated() { # run in the checkout, after clean_checkout
  find apps -mindepth 2 -maxdepth 2 -name dist -prune -exec rm -rf {} + 2>/dev/null
  find docs -mindepth 3 -maxdepth 3 -path docs/site/src/generated -prune -exec rm -rf {} + 2>/dev/null
  [ -d node_modules/.vitest ] && [ ! -L node_modules ] || return 0
  find node_modules/.vitest -mindepth 1 \( -type f ! -name dependencies.json -o -type l \) -delete 2>/dev/null
  find node_modules/.vitest -mindepth 1 -type d -empty -delete 2>/dev/null
}

# carry_change_ids <base> <original-tip>: `git rebase` writes new commits without jj's `change-id` header, so a landed
# rewrite would come back to every workspace as a stranger and its original would linger (2026-12-17). Each commit the
# rebase wrote (base..HEAD) gets back the change id of the original it replays, matched by author, date and message (a
# rebase keeps all three); its children are rewritten onto it. Prints the tip to stage. A fast-forward wrote nothing.
# A third argument, the branch, also stamps `Work-Item:` from LAND_WORK_ITEMS (the queuing thread's work links, WH25) on
# each replayed commit that names no work.
carry_change_ids() { ask stage carry-change-ids "$1" "$2" "${3:-}"; }

# conflict_peers <branch> <file>... → "<file> (with <who>) …": each conflicted file named with the batch members staged
# before it that touch it, else the main commit that changed it since the branch forked. 2026-12-19: a bare file list
# left the line's agent guessing which landing it clashed with.
conflict_peers() {
  local b=$1 f who m fork
  shift
  [ $# = 0 ] && { head -1 /tmp/land-git-pick.log; return; }
  fork=$(git merge-base origin/main "origin/$b")
  for f in "$@"; do
    who=""
    for m in ${MEMBERS[@]+"${MEMBERS[@]}"}; do git diff --name-only "origin/main...origin/$m" -- "$f" | grep -q . && who="$who${who:+,}$m"; done
    [ -n "$who" ] || who="main $(git log -1 --format=%h "$fork..origin/main" -- "$f")"
    printf '%s (with %s) ' "$f" "$who"
  done
}

# stacked_on <branch> → the ref its own commits start after: the nearest line staged before it whose tip it contains (itself
# when a staged line already contains it, nothing is left to replay), else origin/main. 2026-12-23: 3201 contained 3200 and
# was replayed from main, so 3200's commits ran again over their own result. A file one of them touched came out empty; a
# file two of them touched conflicted, and the line was thrown out and gated a second time.
stacked_on() {
  local m n near=origin/main least=""
  for m in ${MEMBERS[@]+"${MEMBERS[@]}"}; do
    git merge-base --is-ancestor "origin/$1" "origin/$m" && { echo "origin/$1"; return; }
    git merge-base --is-ancestor "origin/$m" "origin/$1" || continue
    n=$(git rev-list --count "origin/$m..origin/$1")
    [ -n "$least" ] && [ "$n" -ge "$least" ] || { least=$n near=origin/$m; }
  done
  echo "$near"
}

# line_commits <range> → `<author time> <author> <subject>` per commit, sorted: what the replay, the change id and the work
# stamp all keep, so a commit and its staged copy give the same line.
line_commits() { git log --no-merges --format='%at %ae %s' "$1" | LC_ALL=C sort; }

# lines_in_tip: before a line is called landed, every commit it had when it was staged is in the tip the queue will push,
# or git dropped it at the replay because the tree already held it (DROPPED). 2026-12-23: a change-id step that died staged
# nothing, the next line was replayed without this one, and the gate printed READY for both. Whatever loses a commit, a tip
# that holds half a batch is not pushed: the gate ends as the host's, by the line's name, and the queue requeues.
lines_in_tip() {
  local i=0 b have lost
  have=$(line_commits "$STAGED_ON..HEAD") || have=""
  for b in "${MEMBERS[@]}"; do
    lost="(never recorded at staging)"
    # The merge line keeps its exact tip, including repairs above the resolution. A list of
    # non-merge subjects alone could accept a flattened copy that lost the resolution.
    if [ "$i" = 0 ] && [ -n "$STAGED_MERGE" ]; then
      if ! git merge-base --is-ancestor "$STAGED_MERGE" HEAD || ! git merge-base --is-ancestor "${WANTED[$i]}" HEAD; then
        FAILGATE=host
        FAILLINE="lost merge $STAGED_MERGE or its repairs from $b, nothing of this batch is pushed"
        return 1
      fi
      lost=""
    elif [ -n "${WANTED[$i]:-}" ]; then
      lost=$(LC_ALL=C comm -23 <(printf '%s\n' "${WANTED[$i]}") <(printf '%s\n' "$have" "$DROPPED" | LC_ALL=C sort)) || lost="(comm died)"
    fi
    if [ -n "$lost" ]; then
      FAILGATE=host
      FAILLINE="lost line: $(grep -c . <<<"$lost") commit(s) of $b are not in the staged tip $(git rev-parse --short HEAD), nothing of this batch is pushed: $(head -1 <<<"$lost" | cut -c1-120)"
      return 1
    fi
    i=$((i + 1))
  done
}

# stack_base → MAINREF: the other lane's staged commit while it stands on origin's main, else origin/main. The queue reads
# the answer from the output, `STACKED <token> <sha>` or `UNSTACKED <token> <why>`, whichever came last; a gate never stacks
# again after it dropped the base. The queue lets a lane stand only on a commit that stands on main itself.
unstack() { echo "UNSTACKED ${LANDQ_TOKEN:-direct} $1"; STACK=""; }
stack_base() {
  if [ -n "$STACK" ]; then
    if ! git cat-file -e "$STACK^{commit}" 2>/dev/null; then unstack "$STACK is not in this clone"
    elif git merge-base --is-ancestor "$STACK" origin/main; then unstack "$STACK is already on main"
    elif ! git merge-base --is-ancestor origin/main "$STACK"; then unstack "main moved past the base of $STACK"
    fi
  fi
  MAINREF=${STACK:-origin/main}; BASE=${LAND_BASE:-$MAINREF}
  [ -z "$STACK" ] || echo "STACKED ${LANDQ_TOKEN:-direct} $STACK"
}

stage() { # stage <branch>... → sets MEMBERS (and WANTED, each line's commits or exact merge-line tip), TESTS; prints CONFLICTS/NO_TIP verdicts for the ones it drops
  MEMBERS=()
  cd "$R" && git fetch -q origin
  ensure_worktree "$W" origin/main 'gate worktree' || { host_failure "the gate worktree $W is not a usable git checkout" "$@"; return 0; }
  cd "$W" && git rebase --abort >/dev/null 2>&1; stack_base; git checkout -q -f -B _lander "$MAINREF" && clean_checkout
  drop_generated
  MEMBERS=(); WANTED=(); STAGED_MERGE=""; DROPPED=""; STAGED_ON=$(git rev-parse "$MAINREF"); TESTS=""; REGEN=0; LOCKFILE=0; LOCKWHY=""; LTOUCH=0; BUDGETS=0; BTOUCH=0
  # A lockfile or a budget file the batch underneath changed counts as one more line that changed it.
  if [ -n "$STACK" ]; then
    git diff --name-only origin/main "$STACK" | grep -qx pnpm-lock.yaml && LTOUCH=1
    git diff --name-only origin/main "$STACK" | grep -qxF "$(echo $BUDGET_FILES | tr ' ' '\n')" && BTOUCH=1
  fi
  local base from tip commits own replayed merge parents at=0
  for b in "$@"; do
    at=$((at + 1))
    if ! tip=$(git rev-parse -q --verify "origin/$b"); then echo "VERDICT agent-imp-$b NOT_PUSHED no origin/$b"; continue; fi
    n=$(git rev-list --count "origin/main..origin/$b")
    if [ "$n" = 0 ]; then echo "VERDICT agent-imp-$b NO_TIP agent-imp-$b (already on main)"; continue; fi
    # A resolved merge is the unit of review. Neither rebase nor carry_change_ids keeps its parents.
    if ! merge=$(git rev-list --first-parent --merges -1 "origin/main..$tip"); then
      host_failure "cannot read the history of $b" "$b"
      continue
    fi
    if [ -n "$merge" ]; then
      if [ ${#MEMBERS[@]} -gt 0 ]; then
        echo "VERDICT agent-imp-$b PEER_CONFLICT merge $merge must stage first on main"
        continue
      fi
      if [ -n "$STACK" ]; then unstack "$b holds merge $merge"; stage "${@:$at}"; return; fi
      parents=$(git show -s --format=%P "$merge")
      if [[ ! $parents =~ ^$STAGED_ON[[:space:]][0-9a-f]+$ ]]; then
        echo "VERDICT agent-imp-$b CONFLICTS rebuild merge $merge with main $STAGED_ON first and the PR head second"
        continue
      fi
      from=$STAGED_ON
      if ! git checkout -q -B _lander "$tip"; then
        host_failure "cannot stage $b with merge $merge" "$b"
        continue
      fi
      STAGED_MERGE=$merge commits=$tip
    else
      ok=1 base=$(git rev-parse _lander) from=$(stacked_on "$b")
      git rebase -q --onto _lander "$from" "origin/$b" >/tmp/land-git-pick.log 2>&1 || ok=0
      # Routine conflicts resolve exactly as land-line resolves them: tooling/land-line/classify.ts is the one list (take
      # main's side, regenerate, take the line's side, word-level Markdown merge), so a plans/docs conflict where both sides
      # only added rows lands instead of stopping the queue. Anything classify calls unhandled stays a real conflict.
      classify=$W/tooling/land-line/classify.ts
      [ -f "$classify" ] || classify=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/classify.ts
      [ -f "$classify" ] || classify=$(cd "$(dirname "${BASH_SOURCE[0]}")/../land-line" 2>/dev/null && pwd)/classify.ts
      [ -f "$classify" ] || { echo "land-git: no classify.ts (looked in $W/tooling/land-line and beside $0); deploy it with land-git.sh" >&2; classify=""; }
      # classify.ts imports effect: a fresh gate worktree has no node_modules yet (the same retry the merge tool makes).
      [ "$classify" != "$W/tooling/land-line/classify.ts" ] || [ -d node_modules/effect ] || timeout 600 pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1
      while [ $ok = 0 ]; do
        out=$(lander rebase-resolve "$classify" "$W/tooling/land-line/merge-tool.ts" $BUDGET_FILES); rc=$?
        case $out in *REGEN=1*) REGEN=1 ;; esac
        case $out in *LOCKFILE=1*) LOCKFILE=1 LOCKWHY=conflicted ;; esac
        case $out in *BUDGETS=1*) BUDGETS=1 ;; esac
        [ "$rc" = 0 ] || break
        GIT_EDITOR=true git rebase --continue >>/tmp/land-git-pick.log 2>&1 && ok=1
      done
      if [ $ok = 0 ]; then
        files=$(git diff --name-only --diff-filter=U)
        git rebase --abort >/dev/null 2>&1; git checkout -q -f _lander
        # On top of the other lane's batch a conflict may be that batch's: only main decides whether this line conflicts.
        if [ -n "$STACK" ]; then unstack "$b conflicts on top of it"; stage ${MEMBERS[@]+"${MEMBERS[@]}"} "${@:$at}"; return; fi
        # Every file clashing only with lines staged before it: the queue requeues it to stage on main once they land.
        peers=$(conflict_peers "$b" $files) kind=CONFLICTS
        [ -n "$files" ] && [[ $peers != *"(with main "* ]] && kind=PEER_CONFLICT
        echo "VERDICT agent-imp-$b $kind $(cut -c1-300 <<<"$peers")"
        continue
      fi
      rm -f "$G/stage.host"
      if ! { commits=$(line_commits "$STAGED_ON..origin/$b") && own=$(line_commits "$from..origin/$b") && replayed=$(line_commits "$base..HEAD") \
        && tip=$(carry_change_ids "$base" "origin/$b" "$b") && git checkout -q -B _lander "$tip"; }; then
        git checkout -q -f _lander
        host_failure "$(cat "$G/stage.host" 2>/dev/null || echo "$b could not be staged on $(host_state): git failed after the replay")" "$b"
        continue
      fi
      DROPPED="$DROPPED"$'\n'"$(LC_ALL=C comm -23 <(printf '%s\n' "$own") <(printf '%s\n' "$replayed"))"
    fi
    MEMBERS+=("$b"); WANTED+=("$commits")
    git diff --name-only "$from...origin/$b" | grep -qxF "$(echo $BUDGET_FILES | tr ' ' '\n')" && BTOUCH=$((BTOUCH + 1))
    [ "$BTOUCH" -ge 2 ] && BUDGETS=1
    # Two lines that both change the lockfile can merge without a conflict into one that names a package neither tree
    # installs (2026-12-21: #2861's batch kept `@effect/platform-node@4.1.7` entries after the effect 4.2 bump, and the
    # frozen install refused it), so a lockfile two members touch is rebuilt like a conflicted one.
    git diff --name-only "$from...origin/$b" | grep -qx pnpm-lock.yaml && LTOUCH=$((LTOUCH + 1))
    [ "$LTOUCH" -ge 2 ] && { LOCKFILE=1; [ "$LOCKWHY" = conflicted ] || LOCKWHY="changed by $LTOUCH lines"; }
    for t in $(git diff --name-only "$from...origin/$b" | grep -E '\.test\.ts$'); do [ -f "$t" ] && TESTS="$TESTS $t"; done
  done
}

# Derived files never refuse a line (2026-12-07): a generated file comes from source, so a line that carries a stale
# copy of one (regen), an unformatted one (fmt) or a feature map whose registry columns moved (map) is repaired and
# committed here instead of being refused. The three checks then run once more; a TODO cell that needs a person, and
# every red a generator does not own, still refuses. Costs a green gate nothing: it runs only after a failure.
# Tests that only read a generated file: their red is the generator's too (2026-12-08: l-r70-ui's stale operations
# tables failed `regen --check` and these readers together, and the repair refused because a test was red).
# A features red beside a generator red is the generator's too (2026-12-13: two lines were refused at features for a
# web scene "in no declaration of packages/ui-scenes/index.json", a generated index regen rewrites): derived_fix
# regenerates, then checks features again, a green one too. A features red with every generator green still refuses.
derived_owned() { lander derived-owned "$G"; } # the only red steps are the ones derived_fix owns → 0
# The commit is code nobody typechecked when it changes a .ts file (2026-12-23, 3195: regen added one line to
# plugin-islands.gen.ts, TS2322 in view-tables.ts, and the gate pushed it red because its typecheck had passed on the
# tree before). The typecheck then runs again on the committed tree, beside the other checks; the result cache serves
# every unit that reads none of those files. A commit of only json, md or map files reruns nothing.
derived_typecheck() { # derived_typecheck <commit before the repair> → starts the rerun when the repair changed a .ts file
  local code; rm -f "$G/typecheck.derived"
  code=$(git diff --name-only --no-renames "$1" HEAD -- '*.ts' '*.tsx' '*.mts' '*.cts') || code="(git diff failed)"
  [ -n "$code" ] || return 0
  cp "$G/typecheck.secs" "$G/typecheck.before.secs" 2>/dev/null; printf '%s\n' "$code" >"$G/typecheck.derived"
  g typecheck cached typecheck run_script typecheck
}
derived_typecheck_end() { # after its wait: a run the host killed gets its one retry; the note says what it cost
  [ -f "$G/typecheck.derived" ] || return 0
  [ "$(cat "$G/typecheck.rc" 2>/dev/null)" != 0 ] && host_death typecheck && host_retry typecheck
  local again; again=$(cat "$G/typecheck.secs" 2>/dev/null || echo 0)
  DERIVEDNOTE="$DERIVEDNOTE; typecheck ran again in ${again}s, the regenerated $(head -3 "$G/typecheck.derived" | paste -sd, -) is code"
  echo $((again + $(cat "$G/typecheck.before.secs" 2>/dev/null || echo 0))) >"$G/typecheck.secs"
}
derived_fix() { # regenerate, format, write the map's registry columns, commit what changed, re-check the three and the types
  local t before; t=$(date +%s); before=$(git rev-parse HEAD)
  ( timeout 900 node --run regen >"$G/derived-regen.log" 2>&1
    timeout 600 node verification/src/scratch/main.ts map --fix >"$G/derived-map.log" 2>&1
    timeout 600 node --run fmt >"$G/derived-fmt.log" 2>&1 ) || true
  DERIVEDNOTE=$(ask fmt derived-commit "$t") || return 0  # an uncommitted repair would pass here and be missing from the push
  derived_typecheck "$before"
  g fmt cached fmt-check run_script fmt:check
  g regen cached regen-check run_script regen -- --check
  g map node verification/src/scratch/main.ts map --check
  # Always, also when it was green or skipped: that answer is about the tree before the repair, and the registries the
  # repair just wrote are what it reads (landing-refusals G1).
  g features run_script features:check
  # A test that only reads a generated file was red because the file was: rerun those files now that it is current.
  if [ "$(cat "$G/tests.rc" 2>/dev/null)" != 0 ] && [ -s "$G/tests.new" ]; then
    local files; files=$(ask tests derived-rerun-files "$G" | tr '\n' ' ')
    if [ -n "${files// /}" ]; then
      timeout 1800 pnpm exec vitest run --maxWorkers=1 $files >"$G/tests-derived.log" 2>&1
      echo $? >"$G/tests.rc"
      failing_ids tests "$G/tests-derived.log" >"$G/tests.failing"
    else  # vitest without a file is the whole project (2026-12-23): the red stays, or the host is named
      DERIVEDNOTE="$DERIVEDNOTE; no test file to rerun after the repair"
    fi
  fi
  wait
  derived_typecheck_end
}

# A child the kernel killed is the host's failure, not the line's (2026-12-10): the OOM killer takes tsrs or a vitest
# worker, the step ends with 137, and the gate used to file that as `gate=typecheck`
# and refuse a line nobody could fix (five of nine refusals between 02:30 and 08:10 tonight). host_death reads that code,
# host_state says what the host looked like, and the gate retries the step once before naming the host instead of the line.
# The wait beside the tests asks every pass, each time a Node start (114 for one red lint, 2026-12-23): the answer is kept
# in <step>.death until the step has run again (g_now). Only an answer is kept, 0 or 4 (no): on a host out of memory the
# question's own process dies too, so any other code blames no line, and the next pass asks again.
host_death() { # host_death <step> → 0 when that step's exit code says the host ended it (host_code), never its log
  local rc
  if [ ! -s "$G/$1.death" ]; then
    lander host-death "$1" "$G"; rc=$?
    case $rc in 0 | 4) echo "$rc" >"$G/$1.death" ;; *) return 0 ;; esac
  fi
  [ "$(cat "$G/$1.death")" = 0 ]
}
host_state() {
  local mem=""
  [ -r /proc/meminfo ] && mem=$(awk '/^MemAvailable/{printf "%d GiB available", $2/1048576}' /proc/meminfo)
  printf '%s%s' "$(hostname -s 2>/dev/null || echo this-host)" "${mem:+: $mem}"
}
g_now() { # g_now <name> <cmd...>: one step in the foreground, its log/rc/seconds, and the command a retry re-runs
  local n=$1; shift
  printf '%s\n' "$*" >"$G/$n.cmd"; printf '%s\n' "${STEP_NICE:-0}" >"$G/$n.nice"
  local t; t=$(date +%s)
  (
    [ "${STEP_NICE:-0}" != 0 ] && renice -n "$STEP_NICE" -p "$(sh -c 'echo $PPID')" >/dev/null 2>&1
    if declare -F "$1" >/dev/null; then "$@"; else timeout 1800 "$@"; fi >"$G/$n.log" 2>&1
  )
  local rc=$?; rm -f "$G/$n.death"
  echo "$rc" >"$G/$n.rc"; echo $(($(date +%s) - t)) >"$G/$n.secs"
}
host_retry() { # host_retry <step> → 0 when the retried step passes; writes <step>.host when the host killed it again
  local n=$1 why prev
  why=$(host_state)
  printf 'gate: %s was killed by the host (%s), not by the line: retrying %s once\n' "$n" "$why" "$n" | tee -a "$G/host.retries" >&2
  [ "$n" = tests ] && [ -f "$G/phases.tsv" ] && mv "$G/phases.tsv" "$G/phases.first.tsv"  # the second run starts its own
  prev=$(cat "$G/$n.secs" 2>/dev/null || echo 0)
  STEP_NICE=$(cat "$G/$n.nice" 2>/dev/null || echo 0) g_now "$n" $(cat "$G/$n.cmd")
  echo $(( $(cat "$G/$n.secs" 2>/dev/null || echo 0) + prev )) >"$G/$n.secs"
  lander host-verdict "$n" "$why" "$G"
}
# M3's shadow (refusal-drop, `research/lead-tools/refusal-2pct/briefs/static-new-diagnostics.md`): for each red static step, what the
# comparison decides beside the gate's own verdict. A pass excuses the step in gates(); rc 3 (unknown) keeps today's
# behaviour, exactly as the module documents, and the note says pass, refuse or unknown with its counts, so the day's
# refusals can be measured for flips. The base is origin/main's sha, whose diagnostics main-check wrote; the candidate is
# the step's own log (raw, or the result cache's wrapper, which the module unwraps).
static_shadow() { # static_shadow <step>...
  local n h base
  base=$(git -C "$R" rev-parse "${BASE:-origin/main}" 2>/dev/null) || base=""
  [ -n "$base" ] || base=$(git -C "$R" rev-parse origin/main 2>/dev/null) || base=""
  h=$(helper static-diff-main.ts tooling/land-queue)
  : >"$G/static-shadow.log"
  if [ ! -f "$h" ]; then
    echo "no m3 shadow: $h is not in the gated tree (deploy a main with tooling/land-queue/static-diff-main.ts)" >>"$G/static-shadow.log"
    return 0
  fi
  if [ -z "$base" ]; then
    echo "no m3 shadow: $BASE and origin/main cannot be resolved in $R" >>"$G/static-shadow.log"
    return 0
  fi
  # main-check records only the shas it finished, a push or more behind the tip: the nearest record on main's
  # first-parent chain decides (LAND_STATIC_CHAIN commits deep), and the answer names the sha it read.
  local chain
  chain=$(git -C "$R" rev-list --first-parent --max-count="${LAND_STATIC_CHAIN:-30}" "$base" 2>/dev/null | paste -sd, -)
  [ -n "$chain" ] || chain=$base
  for n in "$@"; do
    [ -f "$G/$n.log" ] || continue
    ( cd "$W" && timeout 120 node "$h" --step "$n" --output "$G/$n.log" --rc "$(cat "$G/$n.rc" 2>/dev/null || echo 1)" --base "$chain" --state "$STATE" --root "$W" ) >"$G/$n.m3.log" 2>&1
    ask "$n" static-shadow-record "$n" "$?" "$G" "$(date '+%F %T')"
  done
  return 0
}
# red_line <step> → the one line a refusal names that red step by: a test gate's failing id or triage counts (with F1's
# flake shadow), another step's first FAIL or error line (with M3's static answer). The flake shadow never changes the red.
red_line() { lander red-line "$1" "$G"; }
# What the line left unformatted is formatted before any step starts (2026-12-23): a red format check alone started derived_fix
# after the last step, 27 to 66 s on 10 of 213 gates. Only the line's own files that the tree's `fmt` script covers, by the
# tree's oxfmt; without an answer (no oxfmt, a file it cannot read) the tree stays as staged and the steps judge it.
format_line() { # → $FMTNOTE, and one commit when a file changed; never a refusal
  local list=$G/format.files roots n
  roots=$(sed -n 's/^ *"fmt": "oxfmt \(.*\) --config \.oxfmtrc\.json",\{0,1\}$/\1/p' package.json 2>/dev/null)
  [ -n "$roots" ] && [ -x node_modules/.bin/oxfmt ] || return 0
  git diff -z --name-only --no-renames --diff-filter=d "$BASE" HEAD -- $roots >"$list"
  [ -s "$list" ] || return 0  # GNU xargs runs its command without a file too: oxfmt would take the whole tree
  # A file that fails does not stop oxfmt from writing the others.
  xargs -0 timeout 120 node_modules/.bin/oxfmt --config .oxfmtrc.json --no-error-on-unmatched-pattern <"$list" >"$G/format.log" 2>&1 \
    && xargs -0 git add -u -- <"$list" && n=$(git diff --cached --name-only | grep -c .) \
    && git commit -q -m "chore(derived): format what the line left unformatted" -m "Formatting has one right answer. The landing gate formats the files the line changed on the staged tree and commits the result before its steps run, so every step reads the formatted files and a missed format never refuses a line." -m "Files: $(git diff --cached --name-only | tr '\n' ' ' | cut -c1-300)" \
    && { FMTNOTE="; formatted $n file(s) before the steps in $(git rev-parse --short=12 HEAD)"; return 0; }
  xargs -0 git checkout -q HEAD -- <"$list"
}
gates() { # gates → 0 when every gate passes; FAILGATE/FAILLINE/REDS set otherwise
  rm -rf "$G"; mkdir -p "$G"; GATESTART=$(date +%s); load_cap
  # The main this gate runs against: a refusal at the budget trusts known reds only when they are of this main.
  git -C "$R" rev-parse origin/main >"$G/main.sha" 2>/dev/null
  # The gate ends itself before the queue's budget can (owner target, 2026-12-13: a batch lands in ≤5 min, ≤10 on a busy
  # host). LAND_GATE_DEADLINE seconds after the unit test step STARTED (install, regen and the static steps never spend
  # it), the rest of the selection is stopped once the floor passed (floor_split: the tree guards and the line's own test
  # files, which always run to completion), and the batch lands with `untested N` in the verdict; main-check runs those
  # files on main after the push and opens a fix line. The system step (the bundle smoke and the line's own system files)
  # is floor too. Never a refusal for time, never a second identical job (before: 17 batches killed at the queue's 1 500 s
  # full budget and requeued into the same run, 71 line-attempts over 2026-12-11..12). The static steps keep no deadline
  # of their own: the queue's budget kill is their bound.
  DEADLINE=${LAND_GATE_DEADLINE:-300}
  # A direct test (one that imports a changed file, or a file that imports one), or one an earlier gate failed on, is worth more of the gate's 10 minutes than
  # a landing 5 minutes sooner (orchestrator, 2026-12-24; seq 3562 left 298 files unfinished at 300 s): while one has not
  # ended, the rest goes on until LAND_DIRECT_DEADLINE seconds after the step started, or the queue's own limit.
  DIRECT_DEADLINE=${LAND_DIRECT_DEADLINE:-600}
  local CUTAT=$DEADLINE DIRECT_ASKED=0
  # The system step's own deadline (2026-12-18, PR #36: the step had none, so a plan that ran long lost the whole gate to
  # the queue's 600 s kill, three gates per chunk): its floor (the always files and the line's own system files) runs to
  # completion, and the rest of its plan is stopped LAND_SYSTEM_DEADLINE seconds after the step started, goes to
  # the deferred run after the push (deferred_system_files) and is named `untested N system file(s)`.
  SYSTEM_DEADLINE=${LAND_SYSTEM_DEADLINE:-$DEADLINE}
  # The files the line only reaches have LAND_SYSTEM_REACHED seconds of their own inside that, from their own start
  # (orchestrator, 2026-12-26: landing 3947 left out all 29 system files that import what it changed).
  SYSTEM_REACHED_LIMIT=${LAND_SYSTEM_REACHED:-180}
  # The gate runs its helpers from the gated tree, never from hand-copied host files (2026-12-07: cachyos had a land-git
  # but no shard-unit.ts/rerun-alone.ts/set-budgets, so a failover batch died at 127 mid-gate). main supplies them.
  local tool f missing=""
  for tool in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do
    [ -f "$W/$tool" ] || missing="$missing $tool"
  done
  if [ -n "$missing" ]; then FAILGATE=host; FAILLINE="missing gate scripts in the gated tree:$missing"; return 1; fi
  RERUN_ALONE=${LAND_RERUN_ALONE:-$(helper rerun-alone.ts tooling/land-shard)}
  # A pnpm-lock.yaml conflict (classify.ts `lockfile`) or two members changing it (stage): rebuild main's lockfile from the
  # batch's merged manifests before the frozen install reads it, so two lines that both bump a dependency land without a
  # hand rebase (2026-12-21: the effect 4.2 bump was refused five times on this one file). A clean text merge can already
  # be broken, so the rebuild starts from main's copy.
  LOCKNOTE=""
  if [ "${LOCKFILE:-0}" = 1 ]; then
    git checkout -q "$MAINREF" -- pnpm-lock.yaml
    timeout 900 pnpm install --lockfile-only --prefer-offline >"$G/lockfile.log" 2>&1 || { FAILGATE=install; FAILLINE="pnpm install --lockfile-only: $(grep -m1 -E 'ERR|rror' "$G/lockfile.log" | cut -c1-180)"; return 1; }
    LOCKNOTE="; pnpm-lock.yaml $LOCKWHY: rebuild left it unchanged"
    [ -n "$(git status --porcelain -- pnpm-lock.yaml)" ] && git add -- pnpm-lock.yaml && git commit -q -m "build(deps): rebuild pnpm-lock.yaml from the batch's merged manifests" -m "The landing batch rebased lines whose lockfiles conflicted or both changed; the lockfile rebuilt from the merged package.json files and catalog is the deterministic resolution." \
      && LOCKNOTE="; pnpm-lock.yaml $LOCKWHY: rebuilt in $(git rev-parse --short=12 HEAD)"
  fi
  timeout 900 pnpm install --frozen-lockfile --prefer-offline >"$G/install.log" 2>&1; IRC=$?; echo $(($(date +%s) - GATESTART)) >"$G/install.secs"
  [ "$IRC" = 0 ] || { FAILGATE=install; FAILLINE=$(grep -m1 -E 'ERR|rror' "$G/install.log" | cut -c1-200); return 1; }
  if [ "${REGEN:-0}" = 1 ]; then
    timeout 900 node --run regen >"$G/regen-write.log" 2>&1
    [ -n "$(git status --porcelain)" ] && git add -A && git commit -q -m "chore(regen): regenerate the files the stacked branches both changed" -m "The landing batch rebased branches whose generated files conflicted; regenerating from the merged sources is the deterministic resolution."
  fi
  BUDGETNOTE=""
  if [ "${BUDGETS:-0}" = 1 ]; then
    local t raises; t=$(date +%s)
    raises=$(node "$(helper set-budgets.ts tooling/land-line)" 2>"$G/budgets.log")
    if [ -n "$raises" ] && [ -n "$(git status --porcelain -- $BUDGET_FILES)" ]; then
      git add -- $BUDGET_FILES && git commit -q -m "build: size budgets for the landing batch ${MEMBERS[*]}" -m "Each line set its budgets against main alone; the stacked tree was measured once." -m "$raises"
    fi
    BUDGETNOTE="; budgets set once for the batch in $(($(date +%s) - t))s ($(echo "$raises" | grep -c Budget-Raise) raised)"
  fi
  FMTNOTE=""; format_line
  # The commit the other lane may stand on while this gate runs; of a batch on top of another, once that one is on main.
  [ -z "${LANDQ_TOKEN:-}" ] || [ "${LAND_PRECHECK:-0}" = 1 ] || echo "STAGED $LANDQ_TOKEN $(git rev-parse HEAD) ${MEMBERS[*]}"
  # Timed: every gate writes its seconds; the verdict prints them, so a step over budget names itself.
  # A shell function (cached, unit_tests) cannot run under `timeout`: its own commands carry theirs.
  # A step running as its own background job: `$!` is kept so fail_fast can end it, and `set -m` gives each job its own
  # process group, so ending it takes its vitest workers with it (never a pkill pattern).
  g() { local n=$1; shift; ( g_now "$n" "$@" ) & printf '%s\n%s\n' "$!" "$(proc_start "$!")" >"$G/$n.pid"; }
  gm() { local n=$1; shift; g "$n" "$@"; eval "SP_$n=\$!"; }
  # gs: a static step (typecheck, lint, fmt, regen, map, features) at LAND_STATIC_NICE (10) below the test steps. They ran
  # at the unit shard's priority on its own cores: p90 typecheck 194 s, lint 202 s, regen 207 s against p50 67/76/69 s
  # (tooling/land-queue/README.md), while the tests step (405-643 s) is the gate's wall time. Lowered, they
  # still end before the tests and give way to the shard. LAND_STATIC_NICE=0 keeps them level.
  gs() { STEP_NICE=${LAND_STATIC_NICE:-10} gm "$@"; }
  # What this gate started and lost (golden rule 13): a test step ended by fail_fast, or a vitest run killed outright,
  # runs no finalizer, so the servers its tests started are reparented to init and stay — seven `apps/web/src/dev.ts
  # --port 0` processes under m1-perso's `~/wt/_lander` did that for days (2026-12-12). Only a process this gate orphaned
  # is swept: it names this gate's own tree, and its parent is gone (reparented to init). A detached leader's pid is its
  # group id, so its whole group goes with it (Vite, a supervisor); anything else gets its own pid and nothing else.
  # The selection is `orphan-sweep.ts`, shared with the periodic check (`lander/orphans`) so both answer the same
  # question; this gate's root is its worktree only, never the clone (a process started by hand in the clone is not ours).
  sweep_gate_children() { # sweep_gate_children: ends this gate's leftovers, writes $G/sweep.log, echoes what it ended
    local h p pgid pids=""
    h=$(helper orphan-sweep.ts tooling/land-queue)
    if [ ! -f "$h" ]; then
      echo "no sweep: orphan-sweep.ts is not beside land-git.sh (deploy tooling/land-queue/orphan-sweep.ts with it)" >"$G/sweep.log"
      echo "no sweep: the shared orphan rule is missing beside land-git.sh" >&2
      return 0
    fi
    for p in $(node "$h" --root "$W" --budget-seconds 0 --pids); do
      pids="$pids $p"
      pgid=$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')
      if [ -n "$pgid" ] && [ "$pgid" = "$p" ]; then kill -TERM -- "-$p" 2>/dev/null; else kill -TERM -- "$p" 2>/dev/null; fi
    done
    [ -z "$pids" ] && return 0
    sleep 2
    for p in $pids; do kill -KILL -- "-$p" 2>/dev/null || kill -KILL -- "$p" 2>/dev/null; done
    echo "swept the leftovers this gate started:$pids" >"$G/sweep.log"
    echo "swept the leftovers this gate started:$pids"
  }
  # Fail fast (2026-12-07): the unit and system runs are the slow steps (300-500 s), and every check runs at once, so a
  # line already red on a cheap step used to hold the whole lander for its test run too. As soon as typecheck, lint,
  # features (or a step a generator owns) is red for good, the slow steps are ended and the verdict names the cheap
  # step; a derived red is not acted on here because derived_fix repairs and re-checks it after this wait.
  # LAND_FAIL_FAST (2026-12-13, land-10x): `batch` (default) ends the slow steps only for a batch of several lines, where a
  # red must bisect anyway; a single line keeps its test run, so one refusal names its test reds beside its cheap ones
  # instead of a second round finding them (a refusal round cost a median 17 min of fix and restage on 2026-12-13, the
  # lander about 2 min). `always` is the old behaviour, `never` never ends them.
  fail_fast_now() {
    case ${LAND_FAIL_FAST:-batch} in
      always) return 0 ;;
      never) return 1 ;;
      *) [ "${#MEMBERS[@]}" -gt 1 ] ;;
    esac
  }
  system_vitest() { # system_vitest <report> <files...>: one vitest run of the system project, its JSON report beside the log
    local report=$1; shift
    timeout 1800 pnpm exec vitest run --project system "--maxWorkers=${LAND_SYSTEM_LANES:-4}" --reporter=default --reporter=json "--outputFile.json=$G/$report" "$@"
  }
  # The rest runs whatever the floor answered, as floor_then_rest does for the unit files; red when either part is. Landing
  # 3962 (2026-12-26): a floor test failed, its rerun alone passed, and the gate landed with 35 files never started or named.
  system_tests() { # the floor to completion, then the rest of the plan, which the deadline may stop (fast_wait)
    local f floor="" extra="" rc xrc first="$SYSTEM_ALWAYS $SYSTEM_OWN"
    printf '%s\n' $SYSTEM_RUN >"$G/system.files"
    [ -f "$G/system.floor.files" ] && first=$(tr '\n' ' ' <"$G/system.floor.files")
    date +%s >"$G/system.start"
    for f in $SYSTEM_RUN; do
      case " $first " in *" $f "*) floor="$floor $f" ;; *) extra="$extra $f" ;; esac
    done
    rc=0; [ -n "$floor" ] && { system_vitest system.floor.vitest.json $floor; rc=$?; }
    echo "$rc" >"$G/system.floor.rc"
    [ -n "$extra" ] || return "$rc"
    printf '%s\n' $extra >"$G/system.extra.files"; date +%s >"$G/system.extra.start.next" && mv "$G/system.extra.start.next" "$G/system.extra.start"
    # In the plan's order: Vitest's own runs the longest first, and the limit would cut the short ones.
    xrc=0; LAND_RED_FIRST=$extra system_vitest system.vitest.json $extra || xrc=$?
    [ "$rc" = 0 ] || return "$rc"
    return "$xrc"
  }
  fast_wait() {
    local n p pending red
    while :; do
      red=""
      for n in typecheck lint fmt regen map features; do
        fail_fast_now || break
        [ -f "$G/$n.rc" ] || continue
        [ "$(cat "$G/$n.rc")" = 0 ] && continue
        host_death "$n" && continue  # the host killed it, not the line: no fail-fast, and host_retry runs it again
        case $n in fmt | regen | map) continue ;; esac
        red=$n; break
      done
      if [ -n "$red" ]; then
        for n in tests system; do
          [ -f "$G/$n.rc" ] && continue
          echo "$red" >"$G/$n.killed"
          eval "p=\$SP_$n"
          kill_group "$p"
          STOPNOTE="${STOPNOTE:-}; stopped at $red after $(cat "$G/$red.secs" 2>/dev/null)s, $n not waited for"
        done
        : >"$G/floor.stop"
        break
      fi
      # A line whose floor is already red here is refused here, not handed back.
      if [ -s "$G/handback" ] && [ ! -f "$G/tests.refused" ]; then : >"$G/floor.stop"; stop_steps; break; fi
      floor_triage
      [ -n "$FLOOR_TRIAGE" ] && [ ! -f "$G/floor.stop" ] && floor_static_red && : >"$G/floor.stop"
      [ -f "$G/floor.triaged" ] && [ -f "$G/floor.refuses" ] && [ ! -f "$G/tests.refused" ] && floor_refuse
      # Out of time is not a refusal: what already passed counts and the rest is main-check's (see DEADLINE above).
      # The queue can ask for the same answer (it writes $G/landq.deadline before its own budget kill), so its kill never
      # becomes a requeue of the same job.
      if [ ! -f "$G/tests.rc" ] && [ ! -f "$G/tests.untested" ] && [ -f "$G/tests.extra.start" ] && [ "$(cat "$G/tests.floor.rc" 2>/dev/null)" = 0 ] \
        && { { [ "$DEADLINE" -gt 0 ] && [ $(( $(date +%s) - $(cat "$G/tests.start") )) -gt "$DEADLINE" ]; } || [ -f "$G/landq.deadline" ]; } && ! direct_waits; then
        [ "$DIRECT_ASKED" = 0 ] || CUTAT=$(( $(date +%s) - $(cat "$G/tests.start") ))
        echo "$CUTAT" >"$G/tests.untested"
        p=$SP_tests; kill_group "$p"  # kill_group reads the caller's p while it expands its locals
        UNTESTEDNOTE="$UNTESTEDNOTE; untested: the rest of the selection stopped ${CUTAT}s after the test step started (LAND_GATE_DEADLINE), the floor passed"
      fi
      if [ ! -f "$G/system.rc" ] && [ ! -f "$G/system.untested" ] && [ -f "$G/system.extra.start" ] \
        && { { [ "$SYSTEM_DEADLINE" -gt 0 ] && [ $(( $(date +%s) - $(cat "$G/system.start") )) -gt "$SYSTEM_DEADLINE" ]; } \
          || [ $(( $(date +%s) - $(cat "$G/system.extra.start") )) -gt "$SYSTEM_REACHED_LIMIT" ] || [ -f "$G/landq.deadline" ]; }; then
        echo $(( $(date +%s) - $(cat "$G/system.start") )) >"$G/system.untested"
        p=$SP_system; kill_group "$p"
      fi
      pending=""
      for n in typecheck lint fmt regen map features tests system; do
        [ -f "$G/$n.rc" ] || [ -f "$G/$n.untested" ] || { [ -f "$G/tests.refused" ] && case $n in tests | system) true ;; *) false ;; esac } || pending="$pending $n"
      done
      # The tests ended first: the triage under way still answers for the floor, and may still save the system step's rest.
      case ${FLOOR_TRIAGE:-none} in none) ;; *) [ -f "$G/floor.triaged" ] || ! kill -0 "$FLOOR_TRIAGE" 2>/dev/null || pending="$pending floor" ;; esac
      [ -z "$pending" ] && break
      sleep 1
    done
    wait
  }
  FLOOR_TRIAGE=""; TRIAGE_SPENT=0; TESTNOTE=""; SELECTNOTE=""; NOTESNOTE=""; STOPNOTE=""; UNTESTEDNOTE=""; MAPNOTE=$(map_age_note)
  rm -f "$G"/*.failing "$G"/*.new "$G"/*.flaky "$G"/*.hostred "$G"/*.hostred.said "$G"/*-rerun.log.* "$G"/*.known "$G"/*.killed "$G"/*.untested "$G"/*.reused "$G/shards.none" "$G/unit.cut"
  REGATE_MODE=full; REGATENOTE=""
  # The earlier refusal was judged on main: on top of the other lane's batch the whole gate runs.
  if regate_on && [ -z "$STACK" ] && [ ${#MEMBERS[@]} = 1 ]; then
    eval "$(regate plan --branch "${MEMBERS[0]}" --main origin/main 2>"$G/regate.err")"
    if [ "${REGATE_MODE:-full}" != full ]; then
      REGATENOTE="; regate $REGATE_MODE: ran ${REGATE_RUN// /,}${REGATE_SCOPED:+ (${REGATE_SCOPED// /,} on the changed files)}, reused ${REGATE_REUSE// /,}: $REGATE_WHY"
    fi
  fi
  # A line's previous refusal names the files it saw fail (bd84b1eb, 2026-12-22: 2871 was refused with 6 reds in its
  # deadline-cut rest, then landed as 2870 without running them). They join the floor of every later gate of that line on
  # this host, whatever the batch, so a deadline never cuts them again; a regate used to take them alone. A record that
  # is missing, expired or unreadable (or a reader that fails) adds nothing and never stops the gate: one log line says
  # what each member got. LAND_REGATE_DROP names the members whose record the queue saw go stale (pushed or cancelled
  # since that refusal): it is cleared first.
  PRIOR_RED=""
  if regate_on; then
    local b t files said prior_note=""
    for b in ${LAND_REGATE_DROP:-}; do regate clear --branch "$b" >/dev/null 2>&1; rm -f "$(deferred_kept "$b")"; done
    for b in "${MEMBERS[@]}"; do
      files=$(regate failing --branch "$b" 2>"$G/regate-failing.err") || files=""
      for t in $files; do [ -f "$t" ] && PRIOR_RED="$PRIOR_RED $t"; done
      said=$(tail -1 "$G/regate-failing.err" 2>/dev/null | cut -c1-160)
      prior_note="$prior_note; ${said:-$b: the record reader failed, none added}"
    done
    echo "regate floor: previous refusals' reds on this host${prior_note}"
    TESTS="$TESTS$PRIOR_RED"
  fi
  # Step selection (owner, 2026-12-17: "skip a check the change cannot affect, not only tests"): a static step no changed
  # path reaches is skipped, a lint that runs runs only the lint-all steps its paths reach (oxlint on the changed files),
  # and the system step drops the CLI bundle smoke when nothing bundled changed (tooling/land-queue/gate-steps.ts). A
  # regate keeps every step but takes the planner's lint scope, LAND_STEP_SELECT=0 runs every step whole, and a planner
  # that cannot answer runs every step with the lint on the changed files (plan_gate_steps); main's CI runs all after the push.
  plan_gate_steps
  STEPSNOTE="${GATE_STEPS_NOTE:+; steps: $GATE_STEPS_NOTE}; lint scope: $LINT_SCOPE"
  step_on() { case " $GATE_STEPS " in *" $1 "*) return 0 ;; esac; return 1; }
  step_skip() { echo "steps: skipped (${GATE_STEPS_NOTE:-no path it reads changed})" >"$G/$1.log"; echo 0 >"$G/$1.rc"; echo 0 >"$G/$1.secs"; }
  # The unit floor runs every tree guard beside this lint, so the lint's `boundaries` step leaves them to it (boundaries_owed).
  scoped_lint() {
    local floor=(); regate_runs tests && floor=(--floor-runs-guards)
    node tooling/lint-all/main.ts --steps "$GATE_LINT_STEPS" ${floor[@]+"${floor[@]}"} --oxlint-files "$G/oxlint.files"
  }
  # Everything at once: the static checks are mostly cache hits, the unit selection is small, and the system gate is
  # the bundle smoke plus the system files the stack changed.
  set -m  # each step is its own process group: fail_fast ends the slow ones as a group
  if ! regate_runs typecheck; then regate_reuse typecheck; elif ! step_on typecheck; then step_skip typecheck; else gs typecheck cached typecheck run_script typecheck; fi
  if ! regate_runs lint; then regate_reuse lint; elif regate_scoped lint; then gs lint regate_lint
  elif ! step_on lint || { [ "$GATE_LINT_SCOPED" = 1 ] && [ -z "$GATE_LINT_STEPS" ]; }; then step_skip lint
  elif [ "$GATE_LINT_SCOPED" = 1 ]; then gs lint scoped_lint; else gs lint cached lint run_script lint; fi
  if ! regate_runs fmt; then regate_reuse fmt; elif regate_scoped fmt; then gs fmt regate_fmt; elif ! step_on fmt; then step_skip fmt; else gs fmt cached fmt-check run_script fmt:check; fi
  if ! regate_runs regen; then regate_reuse regen; elif ! step_on regen; then step_skip regen; else gs regen cached regen-check run_script regen -- --check; fi
  if ! regate_runs map; then regate_reuse map; elif ! step_on map; then step_skip map; else gs map node verification/src/scratch/main.ts map --check; fi
  if ! regate_runs features; then regate_reuse features; elif ! step_on features; then step_skip features; else gs features run_script features:check; fi
  if regate_runs tests; then gm tests tests_step; else regate_reuse tests; fi
  # The system step runs what fits its wall (plan item 51, tooling/land-queue/system-plan.ts): the always files and the
  # line's own changed files, then for LAND_SYSTEM_REACHED seconds the ones it only reaches (last red first, then the
  # cheapest), over LAND_SYSTEM_LANES workers inside LAND_SYSTEM_WALL,
  # each priced at its slowest kept run times LAND_SYSTEM_CONTENTION (2026-12-18, PR #36: 300 s planned ran 432 s beside
  # the other steps); a file over LAND_SYSTEM_MAX_FILE or past the wall goes to the deferred run after the push
  # (deferred_system_files) and is named in the gate note. Today's whole selection runs when the planner cannot answer. (2026-12-17: 31 reached files, 816 s
  # on two workers, timed out.)
  # Parenthesised pattern: bash 3.2 takes a bare `)` inside `$()` as its end.
  SYSTEM_REACHED=$(for t in $TESTS; do case $t in (*.system.test.ts) echo "$t" ;; esac; done)
  # And the system files that import a changed module without having changed (system-reach.ts): the unit selection never
  # names one. No answer adds none, as before; $G/system.reach.log says why, and names each change more lead to through others.
  SYSTEM_REACHED="$SYSTEM_REACHED $(cd "$W" && timeout 60 node tooling/land-queue/system-plan-main.ts reached --base "$BASE" --note "$G/system.reach-note" 2>"$G/system.reach.log")"
  SYSTEM_REACHED=$(echo $SYSTEM_REACHED)
  # The line's own system files: the ones the stack changed, not the ones it only reaches through an import. The planner
  # drops from them a file whose path or module specifiers alone changed, and packs the others inside the wall before any
  # reached file; one past the wall is named `untested N system file(s)` (2026-12-23, line 3151: 70 own files, 662 s, and
  # the queue cut the gate). A file an earlier gate saw red (PRIOR_RED) runs whatever the wall. $G/system.floor.files is
  # what the step runs to completion; without it (no answer, or a gated tree with an older planner) every changed file is.
  SYSTEM_OWN=$(git diff --name-only --no-renames --diff-filter=AM "$BASE" HEAD -- '*.system.test.ts' 2>/dev/null | tr '\n' ' ')
  local prior_system=""
  for t in ${PRIOR_RED:-}; do case $t in *.system.test.ts) prior_system="$prior_system $t" ;; esac; done
  SYSTEM_OWN="$SYSTEM_OWN$prior_system"
  rm -f "$G/system.floor.files" "$G/system.own-untested" "$G/system.deferred.plan"
  SYSTEM_BOOK=${LAND_SYSTEM_BOOK:-$HOME/fleet/system-durations.tsv}
  if ! regate_runs system; then regate_reuse system
  elif [ "$GATE_SYSTEM_ALWAYS" = 0 ] && [ -z "$SYSTEM_REACHED" ]; then step_skip system
  else
    SYSTEM_RUN=$(cd "$W" && timeout 60 node tooling/land-queue/system-plan-main.ts plan --book "$SYSTEM_BOOK" --note "$G/system.plan-note" \
      --wall "${LAND_SYSTEM_WALL:-300}" --reached-wall "$SYSTEM_REACHED_LIMIT" --gate-logs "$LANDER_GATE_LOGS" --lanes "${LAND_SYSTEM_LANES:-4}" --max-file "${LAND_SYSTEM_MAX_FILE:-120}" --contention "${LAND_SYSTEM_CONTENTION:-1.4}" --own "$SYSTEM_OWN" \
      --base "$BASE" --prior "$prior_system" --floor "$G/system.floor.files" --untested "$G/system.own-untested" --deferred "$G/system.deferred.plan" --always "$([ "$GATE_SYSTEM_ALWAYS" = 1 ] && echo "$SYSTEM_ALWAYS")" \
      -- $SYSTEM_REACHED 2>"$G/system.plan-err") && { [ -n "$SYSTEM_RUN" ] || [ -f "$G/system.floor.files" ]; } \
      || { SYSTEM_RUN="$SYSTEM_ALWAYS $SYSTEM_REACHED"; rm -f "$G/system.floor.files" "$G/system.own-untested" "$G/system.deferred.plan"; : >"$G/system.plan-note"; }
    [ -s "$G/system.own-untested" ] && UNTESTEDNOTE="$UNTESTEDNOTE; $(cat "$G/system.own-untested")"
    gm system system_tests
  fi
  fast_wait
  set +m
  if [ -s "$G/handback" ] && [ ! -f "$G/tests.refused" ] && [ -z "$STOPNOTE" ]; then
    restore_checkout "a step"
    sweep_gate_children >/dev/null 2>&1
    FAILGATE=handback; FAILLINE=$(cat "$G/handback"); return 1
  fi
  for f in system.floor.vitest.json system.vitest.json; do
    [ -s "$G/$f" ] && ( cd "$W" && timeout 60 node tooling/land-queue/system-plan-main.ts record --book "$SYSTEM_BOOK" --results "$G/$f" --root "$W" >/dev/null 2>&1 )
  done
  # A step the host killed is retried once here, before a red test run is triaged (a killed shard's "failures" are the
  # host's, not the line's), and a second death names the host: the queue requeues instead of refusing (2026-12-10).
  [ -f "$G/tests.refused" ] && floor_refused_log
  restore_checkout "a step"
  for n in $(ask tests host-retry-steps "$G"); do [ "$n" = tests ] && [ -f "$G/tests.refused" ] && continue; host_retry "$n" || true; done
  # Before the verdict: whatever a step left running under this tree is ended here, never carried into the next landing.
  sweep_gate_children >/dev/null 2>&1
  [ -s "$G/sweep.log" ] && STOPNOTE="$STOPNOTE; $(cat "$G/sweep.log")"
  restore_checkout "a step"
  # 2026-12-13: a unit file the map lacks ran on every gate until main-check refreshed the map (201 on a Dec 8 map). The
  # rows this gate's run recorded for such files are folded into the map, with what each file read; rows it already has
  # stay main-check's.
  [ -f tooling/test-select/merge-record.ts ] && [ -d "$MAPDIR" ] \
    && { timeout 60 node tooling/test-select/merge-record.ts --into "$LANDER_TEST_MAP" --from "$MAPDIR" --reads node_modules/.vitest/reads >"$G/merge-record.log" 2>&1 || true; }
  # Triage first: a flake the rerun excuses rewrites that step's rc to 0, and only then can the derived repair tell a
  # line whose other steps are green from one that is red anyway (2026-12-08: a system 10 s timeout blocked tonight's
  # fmt repair and refused the line at fmt).
  local late=0 over=0
  SELECTNOTE=$(cat "$G/select.note" 2>/dev/null)
  if [ -s "$G/unit.flaky" ]; then
    SELECTNOTE="$SELECTNOTE; flaky, red then green in the plain rerun: $(sort -u "$G/unit.flaky" | paste -sd' ' -)"; echo "$SELECTNOTE" >"$G/select.note"
  fi
  local unseen; unseen=$(unseen_note)
  [ -z "$unseen" ] || { SELECTNOTE="$SELECTNOTE$unseen"; echo "$SELECTNOTE" >"$G/select.note"; }
  # The deadline ended the rest of the selection after a green floor. A killed file's partial FAIL lines prove nothing,
  # but a file that finished red before the cut is a red like any (bd84b1eb, 2026-12-22: 2871 lost 6 such reds, landed
  # as 2870): lander deadline-cut writes the step's log with them and answers its rc, and only the files the rest never
  # finished are main-check's, named in the note. rest_logs is its output so far.
  if [ -f "$G/tests.untested" ]; then
    local cut; cut=$(ask tests deadline-cut "$G" tests $(rest_logs) 2>"$G/tests.cut.err") || cut=""
    [ -n "$cut" ] || { cp "$G/floor.log" "$G/tests.log"; cut="0 $(grep -c . "$G/extra.files" 2>/dev/null)"; }
    echo "${cut%% *}" >"$G/tests.rc"; echo $(( $(date +%s) - $(cat "$G/tests.start") )) >"$G/tests.secs"
    late=${cut#* }
    moved_untested >"$G/moved.untested"
    [ ! -s "$G/moved.untested" ] || UNTESTEDNOTE="$UNTESTEDNOTE; likely-red files not run: $(paste -sd' ' - <"$G/moved.untested")"
  fi
  # 2026-12-17: 9 of the last 15 gates that reran reds alone were refused at typecheck or lint anyway, 38-307 s each
  # (1 166 s in all). Neither step is repaired (derived_fix owns fmt, regen, map), so their red skips the reruns; main-check's
  # record and flakes.txt still sort the test reds the refusal names. LAND_TRIAGE_SKIP=off reruns every time.
  TRIAGE_SKIP=$(triage_skip_step)
  phase steps-end
  if [ -f "$G/floor.triaged" ] && [ ! -f "$G/floor.stop" ]; then
    TESTNOTE="$TESTNOTE$(cat "$G/floor.note")"
    cat "$G/floor.hostred.said" 2>/dev/null  # its own output went to floor-triage.log; the queue reads HOST_RED lines here
    MAIN_RERUN=$(cat "$G/main-rerun.pid" 2>/dev/null)  # a rerun on main it left running, which the next triage waits for
  fi
  if [ -f "$G/tests.refused" ]; then floor_refused_triage
  elif [ "$(cat "$G/tests.rc" 2>/dev/null)" != 0 ]; then triage tests; fi
  # The deadline stopped the system plan's rest; the floor's own answer stands. As for the unit rest, a file that finished red before
  # the cut counts and is triaged (orchestrator, 2026-12-22); only the files it did not finish go to the deferred run. The floor
  # ran first into the same system.log, so the log holds both.
  if [ -f "$G/system.untested" ]; then
    local scut; scut=$(ask system deadline-cut "$G" system "$G/system.log" 2>"$G/system.cut.err") || scut=""
    [ -n "$scut" ] || scut="0 $(grep -c . "$G/system.extra.files" 2>/dev/null || echo '?')"
    [ "${scut%% *}" != 0 ] || scut="$(cat "$G/system.floor.rc" 2>/dev/null || echo 0) ${scut#* }"  # a floor that died without a red line is red too
    echo "${scut%% *}" >"$G/system.rc"; echo $(( $(date +%s) - $(cat "$G/system.start") )) >"$G/system.secs"
    UNTESTEDNOTE="$UNTESTEDNOTE; untested ${scut#* } system file(s), stopped $(cat "$G/system.untested")s after the step started (LAND_SYSTEM_REACHED ${SYSTEM_REACHED_LIMIT}s, LAND_SYSTEM_DEADLINE ${SYSTEM_DEADLINE}s), listed for the deferred run after the push"
    # The same names the landing's list gets: a count alone hid which test nobody had run (land-rebuild qf4n8wzt).
    deferred_system_files | awk -F'\t' '$1 == "cut" { print $2 }' >"$G/system.unrun"
    [ ! -s "$G/system.unrun" ] || UNTESTEDNOTE="$UNTESTEDNOTE: $(first_three "$G/system.unrun")"
  fi
  [ "$(cat "$G/system.rc" 2>/dev/null)" != 0 ] && triage system
  phase triaged
  # A red only a generator can explain is repaired, not refused (see derived_fix above).
  DERIVEDNOTE=""
  local floor_tree; floor_tree=$(git rev-parse HEAD)
  derived_owned && derived_fix
  boundaries_owed "$floor_tree"
  phase gates-end
  # M3 (refusal-drop): every static step this gate ran red gets the comparison's answer logged beside the gate's own,
  # after the derived repair so it reads the logs the verdict reads. A pass means every finding was already on main's
  # record, so the step is excused below; unknown and refuse keep the refusal. LAND_STATIC_DIFF=shadow only logs.
  local m3_steps excused=""
  m3_steps=$(ask lint static-shadow-steps "$G")
  [ -n "$m3_steps" ] && static_shadow $m3_steps
  if [ "${LAND_STATIC_DIFF:-enforce}" != shadow ]; then
    for n in $m3_steps; do [ "$(cat "$G/$n.m3.rc" 2>/dev/null)" = 0 ] && grep -q "^static-diff $n: pass" "$G/$n.m3" 2>/dev/null && excused="${excused:+$excused,}$n"; done
  fi
  verdict_notes
  # How many checks this gate took from an earlier pass and how many it had to run, per step (LanderReuse).
  REUSE=$(lander reuse "$G" 2>/dev/null | tail -1); [ -n "$REUSE" ] || REUSE="reuse not counted"
  # The untested note and the lost helpers lead the detail: the ledger row cuts a long detail short, and 2871's lost it
  # (bd84b1eb).
  UNTESTEDNOTE="$UNTESTEDNOTE$(lost_note)"
  # The system list first: a regate that reused a green system step carries its kept list, and a fresh gate plans it.
  deferred_system_files >"$G/system.deferred"
  # One sum, first: the ledger cuts a long verdict, and line 3291 (2026-12-24) read as 251 untested files of 1,606.
  [[ "$SELECTNOTE" =~ \;\ (deferred|untested)\ ([0-9]+)\ \( ]] && over=${BASH_REMATCH[2]}
  local cutlog linked direct
  if [ -f "$G/tests.untested" ]; then cutlog="$G/tests.log"
  elif [ -f "$G/shards/rc" ] && [ "$(cat "$G/shards/rc")" = 0 ]; then cutlog="$G/tests.log"
  fi
  linked=$(lander linked-note "$G" ${cutlog:-} 2>>"$G/direct.err")
  # Before the sum: a landing that left a direct test out must never read as "everything related passed".
  direct=$(lander direct-note "$G" ${cutlog:-} 2>>"$G/direct.err")
  # The frozen list, in order: own and cut system files, near unit files, other unit files, reached system files.
  cut_files_build "$G" "$G/cut.files"
  local unitnote="" cutnote=""
  [ $((late + over)) = 0 ] || unitnote="; untested $((late + over)) unit file(s)$([ ! -s "$G/unrun.files" ] || echo ", all in unrun.files"): $late not finished after ${CUTAT}s, $over over the budget${linked:+, $linked}"
  cutnote=$(cut_clause "$G/cut.files") || cutnote=""
  [ -z "$cutnote" ] || cutnote="; $cutnote"
  UNTESTEDNOTE="$unitnote$cutnote$UNTESTEDNOTE"
  [ -z "$direct" ] || UNTESTEDNOTE="; $direct$UNTESTEDNOTE"
  GATETIME="gate $(secs $(($(date +%s) - GATESTART))) (${UNTESTEDNOTE#; }${UNTESTEDNOTE:+; }install $(cat "$G/install.secs") $(for n in typecheck lint fmt regen map features tests system; do printf '%s %s ' $n "$(cat "$G/$n.secs" 2>/dev/null)"; done)s; $REUSE$(cache_note); unit $SELECTNOTE$BUDGETNOTE$LOADNOTE$FMTNOTE$DERIVEDNOTE$STOPNOTE$MAPNOTE${REGATENOTE:-}${STEPSNOTE:-}$(cat "$G/system.plan-note" 2>/dev/null)$(cat "$G/system.reach-note" 2>/dev/null)${excused:+; static red already on main: $excused})"
  # Every red step is named in one refusal (2026-12-13, land-10x): naming the first one only cost l-comp-w2 eight queue
  # rounds in an hour, each for one cheap step this same gate had already seen red. FAILGATE stays the first red step
  # (the ledger, gates.ts and the stats read `gate=`); REDS lists them all and FAILLINE joins each one's first line.
  for n in typecheck lint fmt regen map features tests system; do
    [ -s "$G/$n.host" ] && { FAILGATE=host; FAILLINE=$(cat "$G/$n.host"); return 1; }
  done
  REDS=""; FAILLINE=""
  local red
  for n in typecheck lint fmt regen map features tests system; do
    [ -f "$G/$n.killed" ] && continue  # ended by fail_fast: its red is the cheap step's, named below
    [ "$(cat "$G/$n.rc" 2>/dev/null)" != 0 ] || continue
    case ",$excused," in *",$n,"*) continue ;; esac
    red=$(red_line "$n")
    [ -f "$G/$n.untriaged" ] && red="not triaged: out of time: $red"
    [ -s "$G/$n.held" ] && red="not rerun, too long: $red"
    REDS="${REDS:+$REDS,}$n"
    FAILLINE="${FAILLINE:+$FAILLINE | also red $n: }$red"
  done
  if [ -n "$REDS" ]; then FAILGATE=${REDS%%,*}; return 1; fi
  # 2026-12-21 (#2874, #2875): a batch's unit run ended by a static red M3 then excused as main's left no red and no test
  # run, so "tests did not run" refused both lines as a host failing three times. The `main red: ` line names main; the
  # queue requeues it without spending a retry (landing-verdicts.ts).
  local stopped
  stopped=$(cat "$G/tests.killed" "$G/system.killed" 2>/dev/null | head -1)
  case ",$excused," in *",${stopped:-none},"*)
    FAILGATE=host
    FAILLINE="main red: $stopped is red on main, not on the line ($(red_line "$stopped" | head -1 | cut -c1-200)); tests stopped at it, the queue requeues the batch without a retry"
    return 1
    ;;
  esac
  # A gate whose unit step ran (or the cache served) no file proved nothing: never READY. It is the host's failure, not the
  # line's, so the queue requeues it (2026-12-13: a batch landed with `tests  system  s` empty and main went red).
  local ran; ran=$(tr -dc '0-9' <"$G/tests.ran" 2>/dev/null)
  if [ "${ran:-0}" -le 0 ] && [ ! -f "$G/tests.reused" ]; then
    FAILGATE=host; FAILLINE="tests did not run (unit $(echo "$SELECTNOTE" | cut -c1-120)): the queue requeues the batch"
    return 1
  fi
  return 0
}

# The files a gate leaves out (planned out, cut at the deadline, or unit files over the after-push cap) run on main right
# after its push: main-check --deferred-system collects `system-deferred/<sha>` from every lander. One
# `branch<TAB><name>` line per member, then `own|cut|near|unit|reached<TAB><file>` lines, and `skipped<TAB><file>` for the
# unit files cut from the list. A regate that reuses a green system step never plans, so a refused line's list is kept
# beside it until the line lands.
deferred_kept() { echo "$STATE/system-deferred/refused/${1//\//-}"; }
first_three() { # first_three <file with one name per line>: as the lander's own notes name a list
  awk -v full="${1##*/}" 'NR <= 3 { out = out (NR > 1 ? ", " : "") $0 } END { print out (NR > 3 ? " and " NR - 3 " more in " full : "") }' "$1"
}
# moved_untested → the files late_to_rest moved behind the guards that a cut rest never finished. The verdict names them
# apart from the other untested files, and main-check runs them first.
moved_untested() {
  [ -s "$G/floor.moved" ] || return 0
  ran_files "$G/tests.log" >"$G/moved.ran" 2>/dev/null || : >"$G/moved.ran"
  awk -v ran="$G/moved.ran" 'BEGIN { while ((getline f < ran) > 0) done[f] = 1 } NF && !($0 in done)' "$G/floor.moved"
}
keep_unit_first() { # keep_unit_first <target file>: copies $G/moved.untested there for main-check; a write that fails is said, never a refusal
  local target=$1
  [ -s "$G/moved.untested" ] || return 0
  mkdir -p "${target%/*}" && cp "$G/moved.untested" "$target.tmp" && mv "$target.tmp" "$target" \
    || echo "land-git: WARNING $target not written: main-check will not run these files first: $(paste -sd' ' - <"$G/moved.untested")"
}
DEFERRED_KINDS=""
deferred_kinds() { # fills DEFERRED_KINDS from system-deferred.ts, the one definition of the kinds and their order
  [ -n "$DEFERRED_KINDS" ] && return 0
  local h; h=$(helper system-plan-main.ts tooling/land-queue)
  DEFERRED_KINDS=$(cd "$W" 2>/dev/null && timeout 60 node "$h" kinds 2>/dev/null) || DEFERRED_KINDS=""
  return 0
}
deferred_sort() { # stdin kind<TAB>file lines → ordered by DEFERRED_KINDS, each path once, first kind kept
  if [ -n "$DEFERRED_KINDS" ]; then
    awk -F'\t' -v order="$DEFERRED_KINDS" 'BEGIN { n = split(order, k, " "); for (i = 1; i <= n; i++) rank[k[i]] = i }
      NF >= 2 { line[NR] = $0 }
      END { for (r = 1; r <= n; r++) for (i = 1; i <= NR; i++) { split(line[i], c, "\t"); if (rank[c[1]] == r && !(c[2] in seen)) { seen[c[2]] = 1; print line[i] } } }'
  else
    awk -F'\t' 'NF >= 2 && $1 != "branch" && !seen[$2]++'
  fi
}
cut_files_build() { # cut_files_build <gates dir> <out>: the frozen list the verdict, kept logs and post-push run read
  local dir=$1 out=$2 h why
  case $dir in /*) ;; *) dir="$PWD/$dir" ;; esac
  case $out in /*) ;; *) out="$PWD/$out" ;; esac
  # The changed files the cap ranks by: plan_gate_steps writes them only on some paths (not with LAND_STEP_SELECT=0).
  [ -f "$dir/changed.files" ] || { (cd "$W" 2>/dev/null && git diff --name-only --no-renames "$BASE" HEAD) >"$dir/changed.files" 2>/dev/null || :; }
  deferred_kinds
  h=$(helper system-plan-main.ts tooling/land-queue)
  if (cd "$W" 2>/dev/null && timeout 60 node "$h" defer --changed "$dir/changed.files" --cut-first "${LAND_RUN_CUT_FIRST:-0}" --system "$dir/system.deferred" \
      --direct "$dir/direct.unrun" --linked "$dir/linked.unrun" --moved "$dir/moved.untested" --unrun "$dir/unrun.files" \
      >"$out.next" 2>"$dir/cutfiles.err"); then
    mv "$out.next" "$out"
  else
    rm -f "$out.next"
    why=$(tail -1 "$dir/cutfiles.err" 2>/dev/null | cut -c1-100)
    echo "land-git: WARNING the after-push list could not be capped; keeping every file it left out${why:+: $why}"
    {
      [ ! -s "$dir/system.deferred" ] || cat "$dir/system.deferred"
      [ ! -s "$dir/direct.unrun" ] || awk 'NF { print "near\t" $1 }' "$dir/direct.unrun"
      [ ! -s "$dir/linked.unrun" ] || awk -F'\t' 'NF { print "near\t" $1 }' "$dir/linked.unrun"
      [ ! -s "$dir/moved.untested" ] || awk 'NF { print "near\t" $0 }' "$dir/moved.untested"
      [ ! -s "$dir/unrun.files" ] || awk -F'\t' 'NF { print "unit\t" $1 }' "$dir/unrun.files"
    } | deferred_sort >"$out"
  fi
  return 0
}
cut_clause() { # cut_clause <cut.files> → `cut N test file(s): names; Q queued to run after the push within a daily time limit, nobody runs the other U`
  [ -s "$1" ] || return 0
  awk -F'\t' -v cutfirst="${LAND_RUN_CUT_FIRST:-0}" '
    NF >= 2 { n++; if (n <= 10) names = names (n > 1 ? ", " : "") $2; if ($1 != "skipped" && (cutfirst == 1 || $1 != "unit")) queued++ }
    END { if (n == 0) exit
      if (n > 10) names = names " and " (n - 10) " more in cut.files"
      rest = n - queued
      printf "cut %d test file(s): %s; %d queued to run after the push within a daily time limit%s", n, names, queued, (rest > 0 ? sprintf(", nobody runs the other %d", rest) : "") }' "$1"
}
deferred_pending() { # deferred_pending <cut.files> → lines the post-push runner gets: every row, and without LAND_RUN_CUT_FIRST=1 each unit row as a skipped name (never queued)
  if [ "${LAND_RUN_CUT_FIRST:-0}" = 1 ]; then awk -F'\t' 'NF >= 2' "$1"; else awk -F'\t' 'NF >= 2 { print ($1 == "unit" ? "skipped" : $1) "\t" $2 }' "$1"; fi
}
deferred_system_files() { # deferred_system_files → the lines of this gate's list, ordered by the kinds in system-deferred.ts
  if [ -f "$G/system.reused" ]; then cat "$(deferred_kept "${MEMBERS[0]}")" 2>/dev/null; return 0; fi
  deferred_kinds
  {
    cat "$G/system.deferred.plan" 2>/dev/null
    if [ -f "$G/system.untested" ]; then
      ran_files "$G/system.log" >"$G/system.ran" 2>/dev/null || : >"$G/system.ran"
      tr ' ' '\n' <"$G/system.extra.files" 2>/dev/null | awk -v ran="$G/system.ran" 'BEGIN { while ((getline f < ran) > 0) done[f] = 1 } NF && !($0 in done) { print "cut\t" $0 }'
    fi
  } | deferred_sort
}
keep_deferred() { # keep_deferred <target file> <list> [branch...]: copies the list there; a write that fails is said, never a refusal
  local target=$1 list=$2 b; shift 2
  [ -s "$list" ] || { rm -f "$target"; return 0; }
  mkdir -p "${target%/*}" && { for b in "$@"; do printf 'branch\t%s\n' "$b"; done; cat "$list"; } >"$target.tmp" && mv "$target.tmp" "$target" \
    || echo "land-git: WARNING $target not written: $(wc -l <"$list" | tr -d ' ') test file(s) this gate left out will not run after the push"
}

# keep_gate_logs <refused|ready|host|handback|batch> → the folder: every gate's logs and what it chose to run, under
# LANDER_GATE_LOGS. A refusal keeps its plain `<time>-<line>` name for 7 days; any other verdict is suffixed and kept
# 24 h. 2026-12-19 (#2044): a pushed gate kept nothing, so "why did it pass" needed a replay instead of a grep.
GATE_KEEP_FILES='guards.txt direct.files handback failed.files direct.unrun linked.unrun unrun.files cut.files system.unrun direct.err floor.cache.json steps.tsv steps.sh steps.err regate.err changed.files oxlint.files select.json select.note selected.files phases.tsv phases.first.tsv host.retries floor.early away.files floor.files floor.moved moved.untested extra.files slow.files host-slow.files host-times.err deferred.full deferred.unknown cache-plan.json tests.failing tests.new tests.flaky tests.hostred tests.rerunwhere tests.refused tests.notrun floor.failing floor.new floor.flaky floor.hostred floor.rerunwhere floor.cache.err red-first.err system.new system.failing system.deferred reds.main main-record.txt tests.host tests.killed tests.untested system.files system.killed system.untested shards.out red-before.files red-before.err'
keep_gate_logs() {
  local a=$LANDER_GATE_LOGS/$(date +%Y%m%d-%H%M%S)-${MEMBERS[0]//\//-} f
  [ "$1" = refused ] || a=$a-$1
  mkdir -p "$a" || return 0
  gate_steps
  cp "$G"/*.log "$a"/ 2>/dev/null
  for f in $GATE_KEEP_FILES; do [ -f "$G/$f" ] && cp "$G/$f" "$a/"; done
  [ -d "$G/shards" ] && mkdir -p "$a/shards" && cp "$G"/shards/shards.note "$G"/shards/lost.note "$G"/shards/rc "$G"/shards/*.log "$G"/shards/*.log.batch "$a/shards/" 2>/dev/null
  printf '%s\n' "${MEMBERS[@]}" >"$a/members"
  [ -f "$KR" ] && cp "$KR" "$a/known-reds.txt"
  keep_host_times "$1" "${a##*/}"
  find "$LANDER_GATE_LOGS" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + 2>/dev/null
  find "$LANDER_GATE_LOGS" -mindepth 1 -maxdepth 1 \( -name '*-ready' -o -name '*-held' -o -name '*-host' -o -name '*-handback' -o -name '*-batch' -o -name '*-stacked' \) -mmin +1440 -exec rm -rf {} + 2>/dev/null
  echo "$a"
}

# gate_steps → $G/steps.tsv: each step the gate started with its seconds and rc, or `running` and its seconds so far, and
# each triage. The copy below keeps logs, not `.cmd`/`.rc`/`.secs`, so without it a killed gate lost where its time went.
gate_steps() {
  local f n now; now=$(date +%s)
  for f in "$G"/*.cmd; do
    [ -f "$f" ] || continue
    n=$(basename "$f" .cmd)
    if [ -f "$G/$n.rc" ]; then printf '%s\t%s\t%s\n' "$n" "$(cat "$G/$n.secs" 2>/dev/null)" "$(cat "$G/$n.rc")"
    else printf '%s\t%s\trunning\n' "$n" "$((now - $(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")))"; fi
  done >"$G/steps.tsv"
  for f in "$G"/*.triage.start; do
    [ -f "$f" ] || continue
    n=$(basename "$f" .triage.start)
    if [ -f "$G/$n.triage.secs" ]; then printf 'triage-%s\t%s\tdone\n' "$n" "$(cat "$G/$n.triage.secs")"
    else printf 'triage-%s\t%s\trunning\n' "$n" "$((now - $(cat "$f")))"; fi
  done >>"$G/steps.tsv"
}

# The queue's stop signals the gate's own process group only, and every step runs in a group of its own (`set -m`), with
# GNU timeout moving its command to yet another: the steps outlived the gate (2026-12-22, m1's 2969 needed a KILL by
# hand). stop_steps ends each step's whole tree from the pids g() wrote: TERM to every process and group in it, then
# after LAND_STOP_GRACE (10 s) a KILL to what is left, each only while it is still the process listed (same start time),
# so a reused pid is never hit.
proc_start() { ps -o lstart= -p "$1" 2>/dev/null; }
proc_tree() { # proc_tree <pid>: the pid and every descendant
  ps -A -o pid=,ppid= | awk -v root="$1" '{ kids[$2] = kids[$2] " " $1 }
    END { q[1] = root; n = 1; i = 1; while (i <= n) { p = q[i++]; print p; m = split(kids[p], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] } }'
}
kill_group() { # kill_group <pid>: every group in the job's tree (GNU timeout puts its command in its own, at any depth)
  local p=$1 t g own groups=" -$p"
  own=$(ps -o pgid= -p $$ | tr -d ' ')
  for t in $(proc_tree "$p"); do
    g=$(ps -o pgid= -p "$t" 2>/dev/null | tr -d ' ')
    [ -n "$g" ] && [ "$g" != "$own" ] && case "$groups " in *" -$g "*) ;; *) groups="$groups -$g" ;; esac
  done
  for g in $groups; do kill -TERM -- "$g" 2>/dev/null; done
  sleep 1
  for g in $groups; do kill -KILL -- "$g" 2>/dev/null; done
}
stop_steps() { # stop_steps: ends every step this gate started, writes $G/stop.log
  local f p start t g own list="$G/stop.list" waited=0
  own=$(ps -o pgid= -p $$ | tr -d ' ')
  : >"$list"
  for f in "$G"/*.pid; do
    [ -f "$f" ] || continue
    p=$(sed -n 1p "$f"); start=$(sed -n 2p "$f")
    [ -n "$p" ] && [ -n "$start" ] && [ "$(proc_start "$p")" = "$start" ] || continue
    for t in $(proc_tree "$p"); do [ "$t" != $$ ] && printf '%s\t%s\n' "$t" "$(proc_start "$t")" >>"$list"; done
  done
  [ -s "$list" ] || return 0
  while IFS="$(printf '\t')" read -r t start; do
    g=$(ps -o pgid= -p "$t" 2>/dev/null | tr -d ' ')
    [ -n "$g" ] && [ "$g" != "$own" ] && kill -TERM -- "-$g" 2>/dev/null
    kill -TERM -- "$t" 2>/dev/null
  done <"$list"
  alive() { while IFS="$(printf '\t')" read -r t start; do [ "$(proc_start "$t")" = "$start" ] && echo "$t"; done <"$list"; }
  while [ -n "$(alive)" ] && [ "$waited" -lt "${LAND_STOP_GRACE:-10}" ]; do sleep 1; waited=$((waited + 1)); done
  # A step can fork after the listing (a vitest worker): walk what is still alive once more so the KILL reaches it too.
  local t2 more; more=$(alive | while read -r t2; do proc_tree "$t2"; done | sort -u)
  for t2 in $more; do grep -q "^$t2$(printf '\t')" "$list" || printf '%s\t%s\n' "$t2" "$(proc_start "$t2")" >>"$list"; done
  local left; left=$(alive | tr '\n' ' ')
  for t in $left; do kill -KILL -- "$t" 2>/dev/null; done
  echo "stopped $(wc -l <"$list" | tr -d ' ') process(es) of the steps; killed after ${waited}s: ${left:-none}" >"$G/stop.log"
}

# The queue's budget kill (TERM to the gate's process group): before 2026-12-22 bash died with it, keep_gate_logs never
# ran and the next gate wiped the folder. The trap keeps the logs and the steps file, then exits; EXIT still frees the lock.
# A tests step writes its log when it ends: stopped before that, it gets the one a deadline writes, from what its runs had
# printed (2026-12-25, seq 3896: five unit tests named as red beside an empty tests.log).
# It may fire before stage() named the members or before the gates folder exists: then there is nothing to keep.
gate_killed() {
  trap - TERM
  trap '' PIPE
  [ -n "${G:-}" ] && [ -d "$G" ] && stop_steps
  if [ -n "${G:-}" ] && [ -d "$G" ] && [ -n "${MEMBERS[0]:-}" ]; then
    if [ -f "$G/tests.cmd" ] && [ ! -f "$G/tests.cut" ] && { [ ! -f "$G/tests.rc" ] || [ -f "$G/tests.untested" ] || [ -f "$G/tests.killed" ]; }; then
      ( cd "$W" 2>/dev/null; lander deadline-cut "$G" tests $(rest_logs) >"$G/tests.cut" 2>"$G/tests.cut.err" ) || [ -s "$G/tests.log" ] || cp "$G/floor.log" "$G/tests.log" 2>/dev/null
    fi
    echo "GATE_KILLED logs $(keep_gate_logs host)" 2>/dev/null
  fi
  exit 143
}

# A Linux lander's gate goes before the fleet jobs on it: a slice of the user's own systemd beside theirs, which has the
# idle CPU weight (land-shard/host-slice.ts does the same for a shard). No busctl, or a refusal: the gate runs where it is.
# Short of memory, the kernel ends the highest score first: a fleet job (800, test-remote/disk.sh), then a gate (500), and
# only then the user's desktop and services (200). The group ends as one, this shell with it: the queue reads the 137 and
# sends the lines back, and the lock of a pid that is gone holds nobody back.
enter_gate_slice() {
  local look unit
  [ "${NOTRECODE_HOST_SLICES:-}" != off ] && command -v busctl >/dev/null || return 0
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  { echo 500 >/proc/self/oom_score_adj; } 2>/dev/null
  unit="notrecode-gate-$$-$(date +%s).scope"
  busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' \
    "$unit" fail 4 PIDs au 1 $$ Slice s gate.slice CollectMode s inactive-or-failed OOMPolicy s kill 0 >/dev/null 2>&1 ||
    { echo "gate: not in gate.slice, fleet jobs here have the same CPU weight"; return 0; }
  # systemd answers before it has moved the shell, and a child started in between would stay behind.
  for look in $(seq 40); do grep -qF "/gate.slice/$unit" "/proc/$$/cgroup" && break; sleep 0.05; done
  export NOTRECODE_HOST_SLICES=off
}

gate_traps() { # gate_traps <lock dir>
  trap "rm -rf '$1'" EXIT
  trap gate_killed TERM
}

# await_pushed <sha>: a half staged before the green half in front of it is on main is gated on a main without it, and
# loses its own push to it. Waits until origin's main holds <sha>, at most LAND_PUSH_WAIT seconds (the queue sets it for a
# batch; unset, as for a hand run: no wait). A main that moved elsewhere ends the wait: that push can no longer happen.
await_pushed() {
  local sha=$1 until=$(( $(date +%s) + ${LAND_PUSH_WAIT:-0} ))
  [ -n "$sha" ] && [ "${LAND_PUSH_WAIT:-0}" -gt 0 ] || return 0
  while [ "$(date +%s)" -lt "$until" ]; do
    if git -C "$R" fetch -q origin 2>/dev/null; then
      git -C "$R" merge-base --is-ancestor "$sha" origin/main && return 0
      git -C "$R" merge-base --is-ancestor origin/main "$sha" || return 0
    fi
    sleep "${LAND_PUSH_POLL:-1}"
  done
  echo "=== $sha not on main after ${LAND_PUSH_WAIT:-0}s; the next half is gated without it"
}

# The row of a red batch, written before its halves are gated: a split takes up to an hour, and the queue host appends the
# printed records only when all of it ended (2026-12-24: 24 minutes of a red batch with no row at all). This gate pushes
# nothing, so its row need not wait for a push; it is not printed, because the queue counts one finished gate per
# BATCH_FAILED or GATE_RECORD line. A precheck leaves no row, as before.
record_split() {
  [ "${LAND_PRECHECK:-0}" != 1 ] && [ -n "${GATETIME:-}" ] && [ -n "${LANDER_GATES_FILE:-}" ] || return 0
  log_tail "${FAILGATE:-gates}" >"$G/batch.tail"
  rm -f "$G/gates.record.jsonl"
  gate_record "VERDICT agent-imp-${MEMBERS[0]} BATCH_FAILED gate=${FAILGATE:-gates}${REDS:+ reds=$REDS} first=${FAILLINE:-} $GATETIME" --tail-file "$G/batch.tail" >/dev/null
  [ -s "$G/gates.record.jsonl" ] && cat "$G/gates.record.jsonl" >>"$LANDER_GATES_FILE"
  return 0
}

# This host never pushes main: it leaves the verified commit in this clone and prints `LANDED <token> <sha>`. The queue
# host fetches that sha over ssh and pushes main fast-forward only (lead, 2026-12-07), so a sleeping or stale lander has
# nothing to push with.
# withdrawn <branch>: 0 when `landq.sh cancel` withdrew the line while this batch ran. The queue names such lines beside this
# gate's own files, by its token (`LaneGate.withdraw`), so the names of an older batch never count. on_hold: withdrawn with
# the word `hold`, so a green gate must not land it either; `replaced` may still land.
withdrawn() { [ -n "${LANDQ_TOKEN:-}" ] && grep -qxF -e "hold $1" -e "replaced $1" "${LANDER_GATES%/}-attach/$LANDQ_TOKEN.withdrawn" 2>/dev/null; }
any_on_hold() { local b; for b in "$@"; do [ -n "${LANDQ_TOKEN:-}" ] && grep -qxF -e "hold $b" "${LANDER_GATES%/}-attach/$LANDQ_TOKEN.withdrawn" 2>/dev/null && return 0; done; return 1; }

# keep_wanted <branch>...: KEPT = the lines still wanted; each withdrawn one gets its last verdict here. A gate that already
# runs is never stopped for one.
keep_wanted() {
  local b; KEPT=()
  for b in "$@"; do
    if withdrawn "$b"; then echo "VERDICT agent-imp-$b WITHDRAWN left out of the next gate"; else KEPT+=("$b"); fi
  done
}

land() { # land <branch>...
  keep_wanted "$@"
  [ ${#KEPT[@]} = 0 ] && return
  stage "${KEPT[@]}"
  [ ${#MEMBERS[@]} = 0 ] && return
  if gates && lines_in_tip; then
    # A green gate with a held line in it lands nothing: its commit carries that line. The others are gated again without it.
    if any_on_hold "${MEMBERS[@]}"; then
      keep_gate_logs held >/dev/null
      gate_record "VERDICT agent-imp-${MEMBERS[0]} HELD (git batch of ${#MEMBERS[@]}) $(git rev-parse HEAD) $GATETIME$TESTNOTE" 2>/dev/null | grep '^GATE_RECORD '
      keep_wanted "${MEMBERS[@]}"
      echo "BATCH_HELD green, not landed; gating ${#KEPT[@]} again without $(( ${#MEMBERS[@]} - ${#KEPT[@]} )) withdrawn"
      [ ${#KEPT[@]} = 0 ] || land "${KEPT[@]}"
      return
    fi
    keep_gate_logs ready >/dev/null
    sha=$(git rev-parse HEAD)
    PRECHECKNOTE=""
    if [ "${LAND_PRECHECK:-0}" = 1 ]; then
      # A precheck (2026-12-07): the same gate, on an idle lander, before the line is queued. It lands nothing: no
      # LANDED line (so the queue has nothing to push), no rewrite of main's known reds, one verdict per line.
      PRECHECKNOTE=" precheck=1"
      echo "PRECHECK OK $sha"
    else
    kr_drop_passed "$G/tests.log" "$G/system.log"
        # This gate ran a selection, not the whole project: the new main starts with no `checked *` line; main-check.sh
    # writes the full answer for it within ~15 min, and until then a refusal checks its own files on main.
    # It keeps main's reds known so far (2026-12-06: this line wrote only the gate's own reds, emptying the file, and the
    # next two lines were refused for main's reds).
    { printf 'main %s %s\n' "$sha" "$(date '+%F %T')"
      { cat "$G/tests.failing" "$G/system.failing" 2>/dev/null | grep -xF -f "$G/reds.main" 2>/dev/null; kr_reds; } | sort -u | sed "s/^/red /"; } >"$KR.tmp"; mv "$KR.tmp" "$KR"
    local pending="$G/system.deferred"
    if [ -f "$G/cut.files" ]; then deferred_pending "$G/cut.files" >"$G/cut.pending"; pending="$G/cut.pending"; fi
    keep_deferred "$STATE/system-deferred/$sha" "$pending" "${MEMBERS[@]}"
    keep_unit_first "$STATE/unit-first/$sha"
    for b in "${MEMBERS[@]}"; do rm -f "$(deferred_kept "$b")"; done
    echo "LANDED ${LANDQ_TOKEN:-direct} $sha"; LANDED_SHA=$sha
    fi
    gate_record "VERDICT agent-imp-${MEMBERS[0]} READY (git batch of ${#MEMBERS[@]}) $sha $GATETIME$TESTNOTE$FRAMESNOTE${NOTESNOTE:-}${LOCKNOTE:-}" >"$G/gate.out" 2>&1
    local slow; slow=$(grep -v '^GATE_RECORD ' "$G/gate.out" | head -1)
    cat "$G/gate.out"
    regate_on && for b in "${MEMBERS[@]}"; do regate clear --branch "$b" >/dev/null 2>&1; done
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b READY (git batch of ${#MEMBERS[@]}) $sha $GATETIME$TESTNOTE$FRAMESNOTE${NOTESNOTE:-}${LOCKNOTE:-}$PRECHECKNOTE${slow:+; $slow}"; done
    return
  fi
  if [ "${FAILGATE:-}" = handback ]; then  # no red and no failure: the queue sends the lines to the lander it names
    keep_gate_logs handback >/dev/null
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b HANDED_BACK $FAILLINE"; done
    return
  fi
  if [ "${FAILGATE:-}" = host ]; then  # the host failed, not the lines: no refusal, no bisect; the queue requeues them
    keep_gate_logs host >/dev/null
    [ -n "${GATETIME:-}" ] && gate_record "VERDICT agent-imp-${MEMBERS[0]} HOST_FAILED $FAILLINE $GATETIME" >/dev/null
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b HOST_FAILED $FAILLINE ${GATETIME:-}"; done
    return
  fi
  # Red on top of the other lane's batch: that batch may be the cause, so nobody is refused and nothing is split. The lines
  # are gated again on main alone, unless the batch reached main meanwhile: then this was a gate on main.
  if [ -n "$STACK" ]; then
    git -C "$R" fetch -q origin 2>/dev/null
    if git -C "$R" merge-base --is-ancestor "$STACK" origin/main; then unstack "$STACK is on main now"
    else
      keep_gate_logs stacked >/dev/null
      unstack "red gate=${FAILGATE:-gates} ${FAILLINE:-}; gating again without $STACK"
      land "${MEMBERS[@]}"; return
    fi
  fi
  if [ ${#MEMBERS[@]} = 1 ]; then
    deferred_system_files >"$G/system.deferred"
    keep_deferred "$(deferred_kept "${MEMBERS[0]}")" "$G/system.deferred"
    # A withdrawn line leaves no reds for a later line of its name: the ledger ends it as cancelled.
    regate_on && ! withdrawn "${MEMBERS[0]}" && regate record --branch "${MEMBERS[0]}" --tip "$(git rev-parse "origin/${MEMBERS[0]}")" --rerun "$(regate_rerun_steps)" \
      --failing "$(cat "$G/tests.failing" "$G/system.failing" 2>/dev/null | sed 's/ > .*//' | sort -u | tr '\n' ',')" >/dev/null 2>&1
    A=$(keep_gate_logs refused)
    local headline="VERDICT agent-imp-${MEMBERS[0]} NOT_PUSHED agent-imp-${MEMBERS[0]} ${BISECT_FROM:+culprit-of-batch=$BISECT_FROM }gate=${FAILGATE:-gates}${REDS:+ reds=$REDS} first=${FAILLINE:-} ${GATETIME:-}${NOTESNOTE:-}" v="" slow="" repro="" tailfile=$G/refusal.tail extra=()
    # The kept output and the runnable repro: written before the verdict names the commit, and kept beside the gate logs.
    log_tail "${FAILGATE:-gates}" >"$tailfile"
    if [ -s "$tailfile" ]; then cp "$tailfile" "$A/tail-40.log"; extra=(--tail-file "$tailfile"); else tailfile=""; fi
    repro=$(repro_command "${FAILGATE:-gates}")
    v="$headline${repro:+ repro=$repro}"
    [ -n "${GATETIME:-}" ] && { gate_record "$v" ${extra[@]+"${extra[@]}"} >"$G/gate.out" 2>&1; slow=$(grep -v '^GATE_RECORD ' "$G/gate.out" | head -1); cat "$G/gate.out"; }
    # `repro=<sha> <command>` ends the line (gates.ts reads the command as everything after the sha), so the words that
    # follow it, the Mac-only frames note on a Linux lander and the SLOW note, go before it: the printed refusal keeps
    # the repro a helper can paste, and `backfill --log` rereads the same line.
    echo "$headline$FRAMESNOTE${slow:+; $slow}${repro:+ repro=$repro}"
    return
  fi
  # Bisect: a red batch of N costs about log2(N) more gate runs to find the culprit, and every other half still lands.
  # Each passing half prints its own LANDED, which the queue pushes at once; await_pushed gates the next half on top of it.
  local ms=("${MEMBERS[@]}") half=$(( ${#MEMBERS[@]} / 2 ))
  keep_gate_logs batch >/dev/null
  record_split
  # A batch that lost a line is gated again whole: the line that left may have been its only red one.
  keep_wanted "${ms[@]}"
  if [ ${#KEPT[@]} -lt ${#ms[@]} ]; then
    echo "BATCH_FAILED gate=${FAILGATE:-gates} ${FAILLINE:-}; gating ${#KEPT[@]} again without $(( ${#ms[@]} - ${#KEPT[@]} )) withdrawn"
    [ ${#KEPT[@]} = 0 ] || land "${KEPT[@]}"
    return
  fi
  # The outermost batch's size: the line bisection isolates says it sank it, early enough to survive the ledger's 300-character cut.
  BISECT_FROM=${BISECT_FROM:-${#MEMBERS[@]}}
  echo "BATCH_FAILED gate=${FAILGATE:-gates} ${FAILLINE:-}; bisecting ${#MEMBERS[@]} into ${half}+$(( ${#MEMBERS[@]} - half ))"
  LANDED_SHA=""
  land "${ms[@]:0:$half}"
  await_pushed "$LANDED_SHA"
  land "${ms[@]:$half}"
}

# `LAND_SOURCE_ONLY=1`: define the functions and stop (tooling/land-line's gate replay sources this file).
[ "${LAND_SOURCE_ONLY:-0}" = 1 ] && return 0 2>/dev/null
# One landing per host at a time: two would share the staging worktree and the gate logs.
until mkdir /tmp/land-git.lock 2>/dev/null; do
  holder=$(cat /tmp/land-git.lock/pid 2>/dev/null)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf /tmp/land-git.lock; continue; fi
  sleep 15
done
echo $$ > /tmp/land-git.lock/pid
enter_gate_slice
gate_traps /tmp/land-git.lock
echo "=== $(date '+%F %T') git-batch $*"
land "$@"
