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
  load=$( (sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}') || cut -d' ' -f1 /proc/loadavg)
  awk -v l="${load:-0}" -v m="$limit" 'BEGIN { exit !(l > m) }' || return 0
  [ "$cap" -lt "$MAX_WORKERS" ] && MAX_WORKERS=$cap
  export SHARD_LOCAL_MAX_WORKERS=$cap
  LOADNOTE="; load $load over $limit: $cap unit workers here"
}
# One persistent Vitest transform cache per host (shard-unit.ts passes --fsModuleCachePath); unset = off.
[ -n "${LANDER_VITEST_CACHE_DIR:-}" ] && export LAND_VITEST_CACHE_DIR=$LANDER_VITEST_CACHE_DIR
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
command -v timeout >/dev/null || timeout() { shift; "$@"; }  # macOS hosts ship no coreutils timeout
R=$LANDER_CLONE; W=${LAND_W:-$LANDER_WT}; G=${LAND_G:-$LANDER_GATES}
# helper <name> <tree dir>: a fleet helper deployed beside this script, else the gated tree's copy.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
helper() { if [ -f "$HERE/$1" ]; then echo "$HERE/$1"; else echo "$W/$2/$1"; fi; }
BASE=${LAND_BASE:-origin/main}  # what test-select reads the stack against; a replay of a landed line names its parent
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
failing_ids() { lander failing-ids "$1"; }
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
# complete <log>: vitest printed its summary, so its FAIL lines are the whole answer.
complete() { lander complete "$1"; }
# ran_files <log>...: the test files a vitest log ran (a ✓, ❯ or × file line, any project, its badge with or without pipes).
ran_files() { lander ran-files "$@"; }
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
# LAND_SHARD_ABOVE seconds on this host (results.json reference seconds / LAND_SHARD_SPEED) runs sharded like a full run,
# without the per-file cache (0 hits in 99 gates): 400-900 selected files took 180-520 s here alone, the sharded whole
# project about 215 s. Branch deletion after a push moved to the queue host with the push itself (2026-12-07).
READS=$LANDER_TEST_MAP/reads.json
# A slower lander names its own speed in lander.conf (LANDER_SHARD_SPEED; 2026-12-22: cachyos ran 322 files priced 57 s
# at 12.7 unsharded, the floor alone 218 s).
# 2026-12-22: main-check's recording also keeps coverage.json (per unit file, the functions and top-level bindings its
# run executed, tooling/vitest/trace-coverage.ts); the selector drops a file only an import reached when everything it
# ran is unchanged at the gated tree, and lists it as `carried`.
COVERAGE=$LANDER_TEST_MAP/coverage.json
SHARD_ABOVE=${LAND_SHARD_ABOVE:-60}; SHARD_SPEED=${LAND_SHARD_SPEED:-${LANDER_SHARD_SPEED:-12.7}}
# 2026-12-08 (owner: "a landing (a batch of 4) must take 3–6 minutes at most; we don't need to run all these tests every
# time"): the selection is cut to LAND_TEST_BUDGET recorded seconds (900, results.json time), nearest files first, and no
# file over LAND_FILE_MAX recorded seconds (90) runs in a gate; the rest is `deferred` in select.json and the verdict, and
# main-check.sh runs it with the whole unit project after the push. Before: tests p50 418 s, selections p50 775 files
# (tooling/land-queue/README.md). LAND_TEST_BUDGET=off runs the whole selection.
TEST_BUDGET=${LAND_TEST_BUDGET:-900}; FILE_MAX=${LAND_FILE_MAX:-90}
# Each budgeted file also costs LAND_FILE_OVERHEAD seconds (1): the recorded duration leaves out import, transform and
# setup, so the 900 s budget let 1,862 tiny files through and the first budgeted gate's tests step took 405 s (16:30,
# l-main-reds). Fitted on today's 2+2-worker gates, tests wall ≈ 0.06 s per recorded s + 0.18 s per file: at 1 s per file
# the same budget keeps about 700 files and about 140 s.
FILE_OVERHEAD=${LAND_FILE_OVERHEAD:-1}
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
  local task=$1; shift
  if $CACHE run "$task" --trust signed >"$G/$task.cache.json" 2>&1; then cat "$G/$task.cache.json"; return 0; fi
  grep -q '"ok":false' "$G/$task.cache.json" && { cat "$G/$task.cache.json"; return 1; }
  "$@"  # no such task, or the cache itself failed: never a verdict from an optimisation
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
GATE_ALL_LINT_STEPS=oxlint,cycles,unused,boundaries,toolchain-pin,plans,commands
GATE_WHOLE_LINT='^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.node-version|tsconfig\.json|tsconfig\.base\.json|\.oxlintrc\.json|tooling/antislop/.*)$'
plan_gate_steps() { # → GATE_STEPS GATE_LINT_STEPS GATE_LINT_SCOPED GATE_SYSTEM_ALWAYS GATE_STEPS_NOTE LINT_SCOPE; $G/oxlint.files
  GATE_STEPS="typecheck lint fmt regen map features"; GATE_LINT_STEPS=""; GATE_LINT_SCOPED=0; GATE_SYSTEM_ALWAYS=1; GATE_STEPS_NOTE=""
  [ "${LAND_STEP_SELECT:-1}" = 1 ] || { LINT_SCOPE="whole tree (LAND_STEP_SELECT=0)"; return 0; }
  git diff --name-only --no-renames "$BASE" HEAD >"$G/changed.files" \
    && git diff --name-only --no-renames --diff-filter=D "$BASE" HEAD >"$G/deleted.files" \
    || { LINT_SCOPE="whole tree (no diff against the base)"; return 0; }
  [ -f tooling/land-queue/gate-steps-main.ts ] || { LINT_SCOPE="whole tree (no planner on this tree)"; return 0; }
  local why="planner ok"
  if ! timeout 60 node tooling/land-queue/gate-steps-main.ts --changed "$G/changed.files" --deleted "$G/deleted.files" \
    --oxlint-files "$G/oxlint.files" >"$G/steps.sh" 2>"$G/steps.err"; then why="planner failed: $(tail -1 "$G/steps.err" | cut -c1-80)"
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
  local rc=0
  [ -n "$REGATE_LINT_FILES" ] && { pnpm exec oxlint $REGATE_LINT_FILES || rc=1; }
  node --run lint:unused || rc=1
  printf '%s\n' $REGATE_FIX | grep -q '^plans/' && { node --run plans:check || rc=1; }
  return $rc
}
regate_fmt() { [ -z "$REGATE_FMT_FILES" ] && { echo "regate: the fix changed no formatted file"; return 0; }; pnpm exec oxfmt --check --config .oxfmtrc.json $REGATE_FMT_FILES; }
regate_rerun_steps() { # the steps a refusal has to see again, comma-separated
  local n out=""
  for n in typecheck lint fmt regen map features tests system; do
    if [ -f "$G/$n.killed" ] || [ -f "$G/$n.untested" ] || [ "$(cat "$G/$n.rc" 2>/dev/null)" != 0 ]; then out="${out:+$out,}$n"; fi
  done
  echo "$out"
}

# What still needs a run, before the gate sizes its work (2026-12-08): the per-file cache keys each test file by its
# recorded imports and traced reads, so an unchanged file is served even when the rest of the tree moved. A cache that
# cannot plan (no env on this host, an older tooling in the gated tree) prints the filters back: never less than before.
planned() { # planned <filter>... → $G/cache-plan.json, and the files with no pass, one per line
  local plan misses
  # A gated tree older than the plan itself would run the filters as an ordinary vitest call: ask only a tree that has it.
  grep -q 'missFiles' tooling/cache/cache.ts 2>/dev/null || { printf '%s\n' "$@"; return 0; }
  plan=$($CACHE vitest --project unit --trust signed --plan "$@" 2>"$G/cache-plan.err") || plan=""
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
  lander budget-slow "$LANDER_TEST_MAP/results.json" "$FILE_MAX" "$G" "$@" || printf '%s\n' "$@"
}
slownote() { [ -s "$G/slow.files" ] && echo "; slow over ${FILE_MAX}s, main-check only: $(cut -d' ' -f1 "$G/slow.files" | head -3 | tr '\n' ',' | sed 's/,$//')"; }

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
  lander budget-full "$LANDER_TEST_MAP/results.json" "$G" "$LANDER_TEST_MAP/tree-guards.txt" "$FULL_BUDGET" "$FULL_MAX" \
    "$FILE_OVERHEAD" "$UNKNOWN_FILE_COST" "$(echo $TESTS)" "$@"
}
# full_budget_note: the deferred count of a whole-project gate, in the words the budgeted selection uses.
full_budget_note() { lander budget-note "$G" "$UNKNOWN_FILE_COST" "$FULL_BUDGET"; }

served() { # served <count>: every file a plan asked for has a pass; the gate passes with the plan as its log
  cp "$G/cache-plan.json" "$G/tests.log" 2>/dev/null || echo "every selected file served from the result cache" >"$G/tests.log"
  echo "${1:-1}" >"$G/tests.ran"
}

# The floor (2026-12-13): the tree guards (main-check's tree-guards.txt and the gated tree's own list) and the line's own
# test files run first and always to completion; LAND_GATE_DEADLINE cuts only the rest of the selection (`untested N`).
# Before, the deadline ended the whole test step: a batch of 6 landed on cachyos at load ~30 with zero tests run and turned
# main red on apps/cli/test/core-commands.test.ts, which a 2-min gate had caught a minute earlier.
floor_split() { # floor_split <file>... → $G/floor.files (the floor among them) and $G/extra.files (the rest), one per line
  local guards
  guards=$(cat "$LANDER_TEST_MAP/tree-guards.txt" 2>/dev/null)
  [ -f plugins/project-checks/src/tree-guards.ts ] && guards="$guards
$(node --input-type=module -e 'const m = await import(process.cwd() + "/plugins/project-checks/src/tree-guards.ts"); console.log(m.treeGuardsIn(process.argv.slice(1)).join("\n"))' "$@" 2>/dev/null)"
  lander floor-split "$G" "$guards" "$(echo $TESTS)" "$@"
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
unit_run() { # unit_run <name> <file>...: the signed per-file cache, then its failing files plainly so triage reads FAIL lines
  local n=$1 failed; shift
  if $CACHE vitest --project unit --trust signed "$@" >"$G/$n.cache.json" 2>"$G/$n.cache.err"; then cp "$G/$n.cache.json" "$G/$n.log"; return 0; fi
  failed=$(node -e 'try{const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop();console.log(JSON.parse(l).failed.join(" "))}catch{process.exit(1)}' "$G/$n.cache.json") || failed=$*
  [ -z "${failed// /}" ] && failed=$*
  timeout 1800 pnpm exec vitest run --project unit --maxWorkers="$MAX_WORKERS" --reporter=default --reporter=json "--outputFile.json=$G/$n.vitest.json" $failed >"$G/$n.log" 2>&1
}
# floor_first <runner>...: runs the floor with `<runner> floor <files>`, never deadline-cut → $G/tests.floor.rc; the files
# it ran count in $G/tests.ran, and $G/tests.extra.start is the point from which the deadline may end the step.
floor_first() {
  local rc=0 n; n=$(grep -c . "$G/floor.files" 2>/dev/null); : >"$G/floor.log"
  [ "${n:-0}" -gt 0 ] && { "$@" floor $(cat "$G/floor.files"); rc=$?; }
  echo "$rc" >"$G/tests.floor.rc"; echo "${n:-0}" >"$G/tests.ran"
  [ "$rc" = 0 ] && : >"$G/tests.extra.start"
  return "$rc"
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
  local floor rc
  floor_first "$1"; floor=$?
  [ -s "$G/extra.files" ] || { cp "$G/floor.log" "$G/tests.log"; return "$floor"; }
  "$1" tests $(cat "$G/extra.files"); extra_done $?; rc=$?
  [ "$rc" != 0 ] && return "$rc"
  return "$floor"
}
plain_run() { # plain_run <name> <file>...: one unsharded vitest run, bounded by $RUNTO
  local n=$1; shift
  timeout "$RUNTO" pnpm exec vitest run --project unit --maxWorkers="$MAX_WORKERS" --reporter=default --reporter=json "--outputFile.json=$G/$n.vitest.json" "$@" >"$G/$n.log" 2>&1
}

unit_tests() { # → tests.log; SELECTNOTE says what ran and why
  local sel files
  date +%s >"$G/tests.start"
  mkdir -p "$MAPDIR" && [ -f "$MAP" ] && cp "$MAP" "$MAPDIR/dependencies.json"
  rm -rf node_modules/.vitest/reads node_modules/.vitest/reads.json; [ -f "$READS" ] && cp "$READS" node_modules/.vitest/reads.json
  rm -rf node_modules/.vitest/coverage node_modules/.vitest/coverage.json; [ -f "$COVERAGE" ] && cp "$COVERAGE" node_modules/.vitest/coverage.json
  local budget=()
  # A gated tree whose selector predates the budget answers --budget with a usage error: ask only one that has it.
  [ "$TEST_BUDGET" != off ] && grep -q -- "'--budget'" tooling/test-select/main.ts 2>/dev/null \
    && budget=(--budget "$TEST_BUDGET" --max-file "$FILE_MAX" --durations "$LANDER_TEST_MAP/results.json")
  [ ${#budget[@]} -gt 0 ] && grep -q -- "'--file-overhead'" tooling/test-select/main.ts 2>/dev/null && budget+=(--file-overhead "$FILE_OVERHEAD")
  # 2026-12-13 (owner: a gate takes 5-10 min; nothing ever selects the whole project): the whole run is bounded to
  # LAND_TEST_WALL seconds (600) over the shard hosts, split by recorded duration, and a change the record cannot carry
  # answers a bounded selection (touched files and tree guards first) instead of `Full`; the rest is deferred, named.
  [ ${#budget[@]} -gt 0 ] && grep -q -- "'--hosts'" tooling/test-select/main.ts 2>/dev/null && [ -f "${LANDER_SHARD_HOSTS:-}" ] \
    && budget+=(--hosts "$LANDER_SHARD_HOSTS" --wall "${LAND_TEST_WALL:-600}")
  local selbase=$BASE; [ "${REGATE_MODE:-full}" != full ] && [ -n "${REGATE_BASE:-}" ] && selbase=$REGATE_BASE
  sel=$(node tooling/test-select/main.ts --base "$selbase" --json ${budget[@]+"${budget[@]}"} 2>"$G/select.err")
  if [ -z "$sel" ]; then sel='{"_tag":"Full","reason":"selector-failed","paths":[]}'; fi
  echo "$sel" >"$G/select.json"
  local regate=(${PRIOR_RED:-})
  # A tree without checks.select's tree guards (main before they landed) takes the copy main-check keeps beside the map;
  # the unit files the line's previous refusal saw fail run whatever the fix selects. lander-main writes select.note.
  if files=$(lander select-files "$G" "$FILE_MAX" "$LANDER_TEST_MAP/tree-guards.txt" ${regate[@]+"${regate[@]}"}); then
    files=$(echo $files)
    SELECTNOTE=$(cat "$G/select.note")
    [ -z "${files// /}" ] && { echo "nothing to run" >"$G/tests.log"; : >"$G/selected.files"; return 0; }
    # Ask the cache before sizing anything: only what moved decides the budget, and an all-served selection runs nothing.
    local misses; misses=$(planned $files | tr '\n' ' '); misses=$(echo $misses)
    if [ -z "${misses// /}" ]; then
      SELECTNOTE="$SELECTNOTE; every file served from the result cache"; echo "$SELECTNOTE" >"$G/select.note"
      served "$(echo $files | wc -w | tr -d ' ')"; return 0
    fi
    [ "$(echo $misses | wc -w | tr -d ' ')" != "$(echo $files | wc -w | tr -d ' ')" ] && SELECTNOTE="$SELECTNOTE; $(echo $files | wc -w | tr -d ' ') selected, $(echo $misses | wc -w | tr -d ' ') need a run"
    local work; work=$(lander shard-work "$LANDER_TEST_MAP/results.json" "$SHARD_SPEED" $misses)
    if [ "$NO_SHARD" != 1 ] && [ "${work:-0}" -gt "$SHARD_ABOVE" ]; then
      echo $misses | tr ' ' '\n' >"$G/selected.files"
      floor_split $misses
      local floor; floor_first unit_run; floor=$?
      [ -s "$G/extra.files" ] || { cp "$G/floor.log" "$G/tests.log"; return "$floor"; }
      # Sharded over the fleet within the one gate budget: there is no longer budget to switch to (owner, 2026-12-17);
      # a selection that cannot fit times out at this step and is split or refused by the queue.
      echo "$SELECTNOTE; ~${work}s here, sharding" >"$G/select.note"
      local rc; SHARD_FILES="$G/extra.files" node "$(helper shard-unit.ts tooling/land-shard)" "$W" "$G/shards" --tag lander >"$G/shards.out" 2>&1; rc=$?
      cp "$G/shards/tests.log" "$G/tests.log" 2>/dev/null || cp "$G/shards.out" "$G/tests.log"
      SELECTNOTE="$SELECTNOTE; ~${work}s here, sharded: $(cat "$G/shards/shards.note" 2>/dev/null)"; echo "$SELECTNOTE" >"$G/select.note"
      [ "$rc" = 75 ] && echo "selected unit run: a shard never completed ($(cat "$G/shards/shards.note" 2>/dev/null))" >"$G/tests.host"
      extra_done $rc; rc=$?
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
  misses=$(echo $misses $TESTS $(while read -r guard; do [ -f "$guard" ] && echo "$guard"; done <"$LANDER_TEST_MAP/tree-guards.txt" 2>/dev/null) | tr ' ' '\n' | awk 'NF' | sort -u | tr '\n' ' ')
  misses=$(echo $misses)
  if [ -n "$misses" ]; then
    misses=$(drop_slow $misses | tr '\n' ' '); misses=$(echo $misses)
    misses=$(budget_full $misses | tr '\n' ' '); misses=$(echo $misses)
    budgetnote=$(full_budget_note)
  fi
  if [ -z "${misses// /}" ] && [ -s "$G/cache-plan.json" ]; then
    SELECTNOTE="bounded: every file served from the result cache (selection refused: $reason)"; echo "$SELECTNOTE" >"$G/select.note"
    served; return 0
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
  misses=$(echo $misses $TESTS $(while read -r guard; do [ -f "$guard" ] && echo "$guard"; done <"$LANDER_TEST_MAP/tree-guards.txt" 2>/dev/null) | tr ' ' '\n' | awk 'NF' | sort -u | tr '\n' ' ')
  misses=$(echo $misses)
  echo $misses | tr ' ' '\n' >"$G/selected.files"
  SELECTNOTE="bounded, unsharded ($MAX_WORKERS workers): selection refused ($reason)$fullnote$(slownote)$budgetnote"; echo "$SELECTNOTE" >"$G/select.note"
  [ "$FULL_BUDGET" = off ] && RUNTO=${LAND_RUN_TIMEOUT:-1800} || RUNTO=$(( FULL_BUDGET + 300 ))
  floor_split $misses
  [ "$floor_only" = 1 ] && { cp "$G/floor.files" "$G/selected.files"; : >"$G/extra.files"; }
  floor_then_rest plain_run
}

# 2026-12-08 (tooling/land-queue/README.md): triage used to answer "is this test red on main?" by
# installing and rerunning the files in a worktree at origin/main — 4 minutes in one gate, and main has to be installed
# again for a question a full run already answered. main-check runs the whole unit project on main after every push and
# leaves results.json (a `failed` flag per file) beside the sha it ran: a file recorded green cannot be red on main, a
# file recorded red is. Which files the record still answers for on today's main is plugins/integration-queue's
# base-reds (2026-12-13: a record that trusted "the test file did not change" answered green for two tree guards main had
# turned red, and 15 of 22 refusals that evening were main's): only its own sha answers a tree guard, and an older one
# answers only a file whose imports, reads and listed folders main left alone.
record_answer() { lander record-answer "$LANDER_TEST_MAP" "$main" "$R" "$G" "$@"; } # record_answer <file>... → one `<green|red|unknown> <file>` line; reads the record for origin/main

# 2026-12-13: main-check stopped writing the map on Dec 8 (its git dir was a deleted thread folder) and no verdict said
# so; five days later 221 unit files had no record and every gate ran them. The verdict now names a map more than
# LAND_MAP_STALE commits (20) behind origin/main, or one whose sha is missing or unknown to the clone.
map_age_note() { lander map-age-note "$W" "$LANDER_TEST_MAP" "${LAND_MAP_STALE:-20}"; } # → `; test map …` or nothing

known_reds() { # known_reds <ids> → $G/reds.main (ids red on origin/main); what main-check's record answers never runs there
  local ids=$1 main unchecked answered
  main=$(git rev-parse origin/main)
  # A new main keeps the reds already known (never an empty list, 2026-12-06): only what is checked on it is trusted.
  lander kr-for-main "$KR" "$main" "$(date '+%F %T')"
  unchecked=$(lander kr-unchecked "$KR" "$ids" | tr '\n' ' ')
  # main-check's record first: it answers a green or red file on this main for the cost of reading one JSON (2 ms for
  # the 2 067-file record, against the 4 minutes the worktree rerun cost). Only what it cannot answer is rerun there.
  answered=$G/main-record.txt; : >"$answered"
  if [ -n "${unchecked// /}" ]; then
    record_answer $unchecked >"$answered"
    unchecked=$(lander kr-record "$KR" "$answered" | tr '\n' ' ')
  fi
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
    set -m
    # Its own pid without $BASHPID, which macOS's /bin/bash 3.2 lacks (an empty pid file would read as no rerun).
    ( self=$(exec sh -c 'echo "$PPID"'); echo "$self" >"$MW.rerun.pid"; echo "$self" >"$G/main-rerun.pid"; trap 'rm -f "$MW.rerun.pid"' EXIT
      ( cd "$MW" && git checkout -q -f --detach "$main" && clean_checkout >/dev/null \
        && timeout 900 pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 \
        && timeout 1800 nice -n "${LAND_STATIC_NICE:-10}" pnpm exec vitest run --maxWorkers=2 $unchecked >"$MW.rerun.log" 2>&1 )
      # Only a run that finished checks its files: a killed or broken one leaves them unchecked for the next refusal.
      # Another gate may have landed meanwhile: rows go only to the known reds of the main this run checked out.
      [ "$(sed -n '1s/^main \([^ ]*\).*/\1/p' "$KR" 2>/dev/null)" = "$main" ] && lander kr-rerun "$KR" "$MW.rerun.log" $unchecked
      # The gate directory is still this gate's only while it holds this run's pid (the next gate empties it).
      [ "$(cat "$G/main-rerun.pid" 2>/dev/null)" = "$self" ] && cp "$MW.rerun.log" "$G/main-rerun.log" && rm -f "$G/main-rerun.pid"
    ) </dev/null >/dev/null 2>&1 &
    local rerun=$!; set +m
    wait "$rerun"
  fi
  lander kr-main-reds "$KR" "$answered" >"$G/reds.main"
}

RERUN_ALONE=${LAND_RERUN_ALONE:-}
# A known flake costs no rerun (2026-12-13, owner cut 9): the flake log already recorded this exact test id failing in a
# gate and passing alone, so a line that did not touch that test file meets the same test again without paying the 30-120 s
# rerun inside its gate (82 rerun events in three days; 14 refusals carried flaky>0). It is still written to flakes.txt
# again, naming today's line, so it keeps being fixed or quarantined; only an id whose file the LINE changed, a tree guard
# (the floor's guards read every file a line can change: agents-md's link check met lines dropping a linked README six times
# in three days and was waved through as "known" each time), or a row older than LAND_FLAKE_DAYS (7), still reruns.
# LAND_KNOWN_FLAKES=off restores the rerun-always behaviour.
FLAKE_DAYS=${LAND_FLAKE_DAYS:-7}
known_flaky() { # known_flaky <gate>: move the new reds already in flakes.txt (inside the window, file untouched) to flaky
  local cut
  [ "${LAND_KNOWN_FLAKES:-1}" = off ] && return 0
  [ -f "$FLAKES" ] || return 0
  cut=$(date -v-"${FLAKE_DAYS}"d '+%F' 2>/dev/null || date -d "${FLAKE_DAYS} days ago" '+%F' 2>/dev/null) || return 0
  lander known-flaky "$FLAKES" "$G" "$1" "$cut" $TESTS $(cat "$G/floor.files" 2>/dev/null)
}

# F1's decision, shadow only (2026-12-14): the gate's own vitest run and its rerun each leave vitest's JSON report beside
# their log (`--reporter=json --outputFile.json`), and triage puts that pair to flake-decision-main.ts. The verdict is
# written down only: the gate's rc, its refusal and its record never read it until the wiring is proven. A run that left
# no report (sharded across hosts, served from the cache, or rerun alone) says so instead of guessing.
FLAKE_DECISION=${LAND_FLAKE_DECISION:-plugins/integration-queue/src/flake-decision-main.ts}
flake_shadow() { # flake_shadow <gate> <first report> [<retry report>] → one line: the verdict, or why there is none
  local n=$1 first=$2 retry=${3:-} out rc
  local -a args=(decide --kind "$n" --first "$first")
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

triage() { # triage <gate> (tests|system), after it failed: reds on main do not count; the rest reruns alone once — a pass
  # there is a flake (recorded, verdict says so), a second failure refuses. A new red flakes.txt already names for an
  # untouched test file is a flake without the rerun (known_flaky). Nothing new left → the gate passes.
  local n=$1 files rr
  failing_ids "$G/$n.log" >"$G/$n.failing"
  [ -s "$G/$n.failing" ] || return 0  # vitest died without naming a test: stays a failure
  local triage_start; triage_start=$(date +%s); echo "$triage_start" >"$G/$n.triage.start"
  known_reds "$G/$n.failing"
  # `grep -c` prints 0 and exits 1 on no match: `|| echo 0` made that "0\n0", which named 0 files in #2044's note.
  local answered reds; answered=$(grep -c . "$G/main-record.txt" 2>/dev/null); reds=$(grep -c '^red ' "$G/main-record.txt" 2>/dev/null)
  [ "${answered:-0}" = 0 ] || TESTNOTE="$TESTNOTE; $n: $answered file(s) triaged from main-check's record (${reds:-0} red on main)"
  lander triage-new "$G" "$n"
  : >"$G/$n.flaky"
  known_flaky "$n"
  if [ -s "$G/$n.flaky" ]; then
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.flaky" | tr -d ' ') known flake(s) in flakes.txt, no rerun"
  fi
  if [ -s "$G/$n.new" ] && [ -n "${TRIAGE_SKIP:-}" ]; then
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.new" | tr -d ' ') red(s) not rerun alone, $TRIAGE_SKIP refuses the line anyway"
  elif [ -s "$G/$n.new" ] && [ -f "$G/landq.deadline" ]; then
    # 2026-12-22: past the queue's deadline a rerun alone (up to 30 min) outlived the lane's wait, so the queue killed
    # gates whose every step had ended and requeued their lines. The deadline skips the rerun, never the red: what main's
    # record and flakes.txt did not excuse above stays red, and the refusal says it was not triaged.
    : >"$G/$n.untriaged"
    TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.new" | tr -d ' ') red(s) not triaged: out of time, not rerun alone"
  elif [ -s "$G/$n.new" ]; then
    files=$(sed 's/ > .*//' "$G/$n.new" | sort -u | tr '\n' ' ')
    echo "RERUN_ALONE $n $files"
    # 2026-12-07 (previous version: land-git.sh.bak-rerunhost): the unit rerun runs on the least-loaded shard host, up to
    # two tries, and a test is new red only when it failed on every try (rerun-alone.ts, versioned in
    # tooling/land-shard): rerun here, beside every gate at once, files that pass alone bounced lines.
    if [ "$n" = tests ] && [ -f "$RERUN_ALONE" ]; then
      node "$RERUN_ALONE" . "$G/$n-rerun.log" $files >"$G/$n.rerunwhere" 2>&1 &
    else
      echo "RERAN lander" >"$G/$n.rerunwhere"
      timeout 1800 pnpm exec vitest run --maxWorkers=1 --reporter=default --reporter=json "--outputFile.json=$G/$n-rerun.vitest.json" $files >"$G/$n-rerun.log" 2>&1 &
    fi
    # The queue's deadline can come while the rerun runs (a lander cut leaves a red to triage before the queue's budget
    # ends): the rerun stops then, and its reds stay red, untriaged (orchestrator, 2026-12-22), as when the deadline came
    # first. It stays in the gate's process group, so the queue's kill takes it too.
    local rerun=$!
    while kill -0 "$rerun" 2>/dev/null && [ ! -f "$G/landq.deadline" ]; do sleep 1; done
    if kill -0 "$rerun" 2>/dev/null; then
      local t; for t in $(proc_tree "$rerun"); do kill -TERM "$t" 2>/dev/null; done
      local p=$rerun; kill_group "$p"; wait "$rerun" 2>/dev/null  # kill_group reads the caller's p
      : >"$G/$n.untriaged"
      TESTNOTE="$TESTNOTE; $n: $(wc -l <"$G/$n.new" | tr -d ' ') red(s) not triaged: out of time, the queue's deadline stopped the rerun alone"
    else
      wait "$rerun"; rr=$?
      # Only what was rerun counts (a new id there is noise); a rerun that failed naming no test proves nothing passed.
      lander triage-rerun "$G" "$n" "$rr"
    fi
  fi
  # Every flake is rewritten with today's line, whether the rerun proved it or flakes.txt already knew it: the entry keeps
  # its owner and its date, so a flake nobody fixes still ages out of the window (and the unit suite still fails on an
  # entry older than 14 days).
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
  if verdict=$(lander triage-verdict "$G" "$n" "${LAND_STRICT_REDS:-0}"); then
    echo 0 >"$G/$n.rc"
    while IFS= read -r note; do [ -n "$note" ] && TESTNOTE="$TESTNOTE; $note"; done <<<"$verdict"
  fi
  echo $(( $(date +%s) - triage_start )) >"$G/$n.triage.secs"
  return 0
}

# A package directory the tree deleted keeps its ignored content behind: `git clean -fd` never removes a file git ignores,
# so a deleted package survives as a directory holding only its `node_modules`. A walk over the tree then reads a package
# that is not there (2026-12-08: `plugins/price-tag/` left one, and the notes' backticked `plugins/price-tag/test/quote.test.ts`
# became a live path with a missing file, refusing four lines across two landers). A directory under apps, packages or plugins
# that git tracks no file in is not part of the build: drop it before a check reads the tree. One step for every checkout
# (the gate's, the main rerun's, main-check's): seq 3020 deleted plugins/observability, the main rerun only ran git clean
# and kept its node_modules, feature-map.test.ts passed there, and main's red was blamed on 3004.
clean_checkout() { lander clean-checkout; } # run in the checkout, after git checkout

# carry_change_ids <base> <original-tip>: `git rebase` writes new commits without jj's `change-id` header, so a landed
# rewrite would come back to every workspace as a stranger and its original would linger (2026-12-17). Each commit the
# rebase wrote (base..HEAD) gets back the change id of the original it replays, matched by author, date and message (a
# rebase keeps all three); its children are rewritten onto it. Prints the tip to stage. A fast-forward wrote nothing.
# A third argument, the branch, also stamps `Work-Item:` from LAND_WORK_ITEMS (the queuing thread's work links, WH25) on
# each replayed commit that names no work.
carry_change_ids() { lander carry-change-ids "$1" "$2" "${3:-}"; }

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
    for m in "${MEMBERS[@]}"; do git diff --name-only "origin/main...origin/$m" -- "$f" | grep -q . && who="$who${who:+,}$m"; done
    [ -n "$who" ] || who="main $(git log -1 --format=%h "$fork..origin/main" -- "$f")"
    printf '%s (with %s) ' "$f" "$who"
  done
}

stage() { # stage <branch>... → sets MEMBERS, TESTS; prints CONFLICTS/NO_TIP verdicts for the ones it drops
  cd "$R" && git fetch -q origin
  ensure_worktree "$W" origin/main 'gate worktree' || { host_failure "the gate worktree $W is not a usable git checkout" "$@"; return 0; }
  cd "$W" && git rebase --abort >/dev/null 2>&1; git checkout -q -f -B _lander origin/main && clean_checkout
  # Gitignored generated output survives `git clean` and leaked one line's build into the next line's gates (2026-12-06):
  # wipe it, keeping only Vitest's dependency map (unit_tests restores main-check's copy over it anyway).
  rm -rf docs/site/src/generated apps/*/dist
  [ -d node_modules/.vitest ] && find node_modules/.vitest -mindepth 1 \( -type f ! -name dependencies.json -o -type l \) -delete 2>/dev/null
  [ -d node_modules/.vitest ] && find node_modules/.vitest -mindepth 1 -type d -empty -delete 2>/dev/null
  MEMBERS=(); TESTS=""; REGEN=0; LOCKFILE=0; LOCKWHY=""; LTOUCH=0; BUDGETS=0; BTOUCH=0
  local base
  for b in "$@"; do
    if ! git rev-parse -q --verify "origin/$b" >/dev/null; then echo "VERDICT agent-imp-$b NOT_PUSHED no origin/$b"; continue; fi
    n=$(git rev-list --count "origin/main..origin/$b")
    if [ "$n" = 0 ]; then echo "VERDICT agent-imp-$b NO_TIP agent-imp-$b (already on main)"; continue; fi
    ok=1 base=$(git rev-parse _lander)
    git rebase -q --onto _lander origin/main "origin/$b" >/tmp/land-git-pick.log 2>&1 || ok=0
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
      # Every file clashing only with lines staged before it: the queue requeues it to stage on main once they land.
      peers=$(conflict_peers "$b" $files) kind=CONFLICTS
      [ -n "$files" ] && [[ $peers != *"(with main "* ]] && kind=PEER_CONFLICT
      echo "VERDICT agent-imp-$b $kind $(cut -c1-300 <<<"$peers")"
      continue
    fi
    git checkout -q -B _lander "$(carry_change_ids "$base" "origin/$b" "$b")"
    MEMBERS+=("$b")
    git diff --name-only "origin/main...origin/$b" | grep -qxF "$(echo $BUDGET_FILES | tr ' ' '\n')" && BTOUCH=$((BTOUCH + 1))
    [ "$BTOUCH" -ge 2 ] && BUDGETS=1
    # Two lines that both change the lockfile can merge without a conflict into one that names a package neither tree
    # installs (2026-12-21: #2861's batch kept `@effect/platform-node@4.1.7` entries after the effect 4.2 bump, and the
    # frozen install refused it), so a lockfile two members touch is rebuilt like a conflicted one.
    git diff --name-only "origin/main...origin/$b" | grep -qx pnpm-lock.yaml && LTOUCH=$((LTOUCH + 1))
    [ "$LTOUCH" -ge 2 ] && { LOCKFILE=1; [ "$LOCKWHY" = conflicted ] || LOCKWHY="changed by $LTOUCH lines"; }
    for t in $(git diff --name-only "origin/main...origin/$b" | grep -E '\.test\.ts$'); do [ -f "$t" ] && TESTS="$TESTS $t"; done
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
# regenerates, then checks features again. A features red with every generator green still refuses.
derived_owned() { lander derived-owned "$G"; } # the only red steps are the ones derived_fix owns → 0
derived_fix() { # regenerate, format, write the map's registry columns, commit what changed, re-check the three
  local t; t=$(date +%s)
  ( timeout 900 node --run regen >"$G/derived-regen.log" 2>&1
    timeout 600 node verification/src/scratch/main.ts map --fix >"$G/derived-map.log" 2>&1
    timeout 600 node --run fmt >"$G/derived-fmt.log" 2>&1 ) || true
  DERIVEDNOTE=$(lander derived-commit "$t")
  g fmt cached fmt-check node --run fmt:check
  g regen cached regen-check node --run regen -- --check
  g map node verification/src/scratch/main.ts map --check
  [ "$(cat "$G/features.rc" 2>/dev/null)" != 0 ] && g features node --run features:check
  # A test that only reads a generated file was red because the file was: rerun those files now that it is current.
  if [ "$(cat "$G/tests.rc" 2>/dev/null)" != 0 ] && [ -s "$G/tests.new" ]; then
    local files; files=$(lander derived-rerun-files "$G" | tr '\n' ' ')
    timeout 1800 pnpm exec vitest run --maxWorkers=1 $files >"$G/tests-derived.log" 2>&1
    echo $? >"$G/tests.rc"
    failing_ids "$G/tests-derived.log" >"$G/tests.failing"
  fi
  wait
}

# A child the kernel killed is the host's failure, not the line's (2026-12-10): the OOM killer takes tsrs or a vitest
# worker, the tool reports `PlatformError: Unknown … signal: 'SIGKILL'`, and the gate used to file that as `gate=typecheck`
# and refuse a line nobody could fix (five of nine refusals between 02:30 and 08:10 tonight). host_death reads that shape,
# host_state says what the host looked like, and the gate retries the step once before naming the host instead of the line.
host_death() { lander host-death "$1" "$G"; } # host_death <step> → 0 when that step's log shows its child was killed rather than its code failing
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
  echo $? >"$G/$n.rc"; echo $(($(date +%s) - t)) >"$G/$n.secs"
}
host_retry() { # host_retry <step> → 0 when the retried step passes; writes <step>.host when the host killed it again
  local n=$1 why prev
  why=$(host_state)
  printf 'gate: %s was killed by the host (%s), not by the line: retrying %s once\n' "$n" "$why" "$n" >&2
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
    ( cd "$W" && timeout 120 node "$h" --step "$n" --output "$G/$n.log" --base "$chain" --state "$STATE" --root "$W" ) >"$G/$n.m3.log" 2>&1
    lander static-shadow-record "$n" "$?" "$G" "$(date '+%F %T')"
  done
  return 0
}
# red_line <step> → the one line a refusal names that red step by: a test gate's failing id or triage counts (with F1's
# flake shadow), another step's first FAIL or error line (with M3's static answer). The flake shadow never changes the red.
red_line() { lander red-line "$1" "$G"; }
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
  # The system step's own deadline (2026-12-18, PR #36: the step had none, so a plan that ran long lost the whole gate to
  # the queue's 600 s kill, three gates per chunk): its floor (the always files and the line's own system files) runs to
  # completion, and the rest of its plan is stopped LAND_SYSTEM_DEADLINE seconds after the step started, goes to
  # main-system and is named `untested N system file(s)`, as the unit step's rest goes to main-check.
  SYSTEM_DEADLINE=${LAND_SYSTEM_DEADLINE:-$DEADLINE}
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
    git checkout -q origin/main -- pnpm-lock.yaml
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
  system_tests() { # the floor to completion, then the rest of the plan, which the deadline may stop (fast_wait)
    local f floor="" extra="" rc
    date +%s >"$G/system.start"
    for f in $SYSTEM_RUN; do
      case " $SYSTEM_ALWAYS $SYSTEM_OWN " in *" $f "*) floor="$floor $f" ;; *) extra="$extra $f" ;; esac
    done
    rc=0; [ -n "$floor" ] && { system_vitest system.floor.vitest.json $floor; rc=$?; }
    echo "$rc" >"$G/system.floor.rc"
    [ "$rc" = 0 ] || return "$rc"
    [ -n "$extra" ] || return 0
    printf '%s\n' $extra >"$G/system.extra.files"; : >"$G/system.extra.start"
    system_vitest system.vitest.json $extra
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
        break
      fi
      # Out of time is not a refusal: what already passed counts and the rest is main-check's (see DEADLINE above).
      # The queue can ask for the same answer (it writes $G/landq.deadline before its own budget kill), so its kill never
      # becomes a requeue of the same job.
      if [ ! -f "$G/tests.rc" ] && [ ! -f "$G/tests.untested" ] && [ -f "$G/tests.extra.start" ] && [ "$(cat "$G/tests.floor.rc" 2>/dev/null)" = 0 ] \
        && { { [ "$DEADLINE" -gt 0 ] && [ $(( $(date +%s) - $(cat "$G/tests.start") )) -gt "$DEADLINE" ]; } || [ -f "$G/landq.deadline" ]; }; then
        echo "$DEADLINE" >"$G/tests.untested"
        p=$SP_tests; kill_group "$p"  # kill_group reads the caller's p while it expands its locals
        UNTESTEDNOTE="$UNTESTEDNOTE; untested: the rest of the selection stopped ${DEADLINE}s after the test step started (LAND_GATE_DEADLINE), the floor passed"
      fi
      if [ ! -f "$G/system.rc" ] && [ ! -f "$G/system.untested" ] && [ -f "$G/system.extra.start" ] \
        && { { [ "$SYSTEM_DEADLINE" -gt 0 ] && [ $(( $(date +%s) - $(cat "$G/system.start") )) -gt "$SYSTEM_DEADLINE" ]; } || [ -f "$G/landq.deadline" ]; }; then
        echo "$SYSTEM_DEADLINE" >"$G/system.untested"
        p=$SP_system; kill_group "$p"
      fi
      pending=""
      for n in typecheck lint fmt regen map features tests system; do [ -f "$G/$n.rc" ] || [ -f "$G/$n.untested" ] || pending="$pending $n"; done
      [ -z "$pending" ] && break
      sleep 1
    done
    wait
  }
  TESTNOTE=""; SELECTNOTE=""; NOTESNOTE=""; STOPNOTE=""; UNTESTEDNOTE=""; MAPNOTE=$(map_age_note)
  rm -f "$G"/*.failing "$G"/*.new "$G"/*.flaky "$G"/*.killed "$G"/*.untested "$G"/*.reused
  REGATE_MODE=full; REGATENOTE=""
  if regate_on && [ ${#MEMBERS[@]} = 1 ]; then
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
    for b in ${LAND_REGATE_DROP:-}; do regate clear --branch "$b" >/dev/null 2>&1; done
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
  scoped_lint() { node tooling/lint-all/main.ts --steps "$GATE_LINT_STEPS" --oxlint-files "$G/oxlint.files"; }
  # Everything at once: the static checks are mostly cache hits, the unit selection is small, and the system gate is
  # the bundle smoke plus the system files the stack changed.
  set -m  # each step is its own process group: fail_fast ends the slow ones as a group
  if ! regate_runs typecheck; then regate_reuse typecheck; elif ! step_on typecheck; then step_skip typecheck; else gs typecheck cached typecheck node --run typecheck; fi
  if ! regate_runs lint; then regate_reuse lint; elif regate_scoped lint; then gs lint regate_lint
  elif ! step_on lint || { [ "$GATE_LINT_SCOPED" = 1 ] && [ -z "$GATE_LINT_STEPS" ]; }; then step_skip lint
  elif [ "$GATE_LINT_SCOPED" = 1 ]; then gs lint scoped_lint; else gs lint cached lint node --run lint; fi
  if ! regate_runs fmt; then regate_reuse fmt; elif regate_scoped fmt; then gs fmt regate_fmt; elif ! step_on fmt; then step_skip fmt; else gs fmt cached fmt-check node --run fmt:check; fi
  if ! regate_runs regen; then regate_reuse regen; elif ! step_on regen; then step_skip regen; else gs regen cached regen-check node --run regen -- --check; fi
  if ! regate_runs map; then regate_reuse map; elif ! step_on map; then step_skip map; else gs map node verification/src/scratch/main.ts map --check; fi
  if ! regate_runs features; then regate_reuse features; elif ! step_on features; then step_skip features; else gs features node --run features:check; fi
  if regate_runs tests; then gm tests unit_tests; else regate_reuse tests; fi
  # The system step runs what fits its wall (plan item 51, tooling/land-queue/system-plan.ts): the always files and the
  # line's own changed files, then the rest packed longest first over LAND_SYSTEM_LANES workers inside LAND_SYSTEM_WALL,
  # each priced at its slowest kept run times LAND_SYSTEM_CONTENTION (2026-12-18, PR #36: 300 s planned ran 432 s beside
  # the other steps); a file over LAND_SYSTEM_MAX_FILE or past the wall goes to main-system after the push and is named
  # in the gate note. Today's whole selection runs when the planner cannot answer. (2026-12-17: 31 reached files, 816 s
  # on two workers, timed out.)
  SYSTEM_REACHED=$(for t in $TESTS; do case $t in *.system.test.ts) echo "$t" ;; esac; done)
  # The line's own system files: the ones the stack changed, not the ones it only reaches through an import.
  SYSTEM_OWN=$(git diff --name-only --no-renames --diff-filter=AM "$BASE" HEAD -- '*.system.test.ts' 2>/dev/null | tr '\n' ' ')
  for t in ${PRIOR_RED:-}; do case $t in *.system.test.ts) SYSTEM_OWN="$SYSTEM_OWN $t" ;; esac; done
  SYSTEM_BOOK=${LAND_SYSTEM_BOOK:-$HOME/fleet/system-durations.tsv}
  if ! regate_runs system; then regate_reuse system
  elif [ "$GATE_SYSTEM_ALWAYS" = 0 ] && [ -z "$SYSTEM_REACHED" ]; then step_skip system
  else
    SYSTEM_RUN=$(cd "$W" && timeout 60 node tooling/land-queue/system-plan-main.ts plan --book "$SYSTEM_BOOK" --note "$G/system.plan-note" \
      --wall "${LAND_SYSTEM_WALL:-300}" --lanes "${LAND_SYSTEM_LANES:-4}" --max-file "${LAND_SYSTEM_MAX_FILE:-120}" --contention "${LAND_SYSTEM_CONTENTION:-1.4}" --own "$SYSTEM_OWN" --always "$([ "$GATE_SYSTEM_ALWAYS" = 1 ] && echo "$SYSTEM_ALWAYS")" \
      -- $SYSTEM_REACHED 2>"$G/system.plan-err") && [ -n "$SYSTEM_RUN" ] || { SYSTEM_RUN="$SYSTEM_ALWAYS $SYSTEM_REACHED"; : >"$G/system.plan-note"; }
    gm system system_tests
  fi
  fast_wait
  set +m
  for f in system.floor.vitest.json system.vitest.json; do
    [ -s "$G/$f" ] && ( cd "$W" && timeout 60 node tooling/land-queue/system-plan-main.ts record --book "$SYSTEM_BOOK" --results "$G/$f" --root "$W" >/dev/null 2>&1 )
  done
  # A step the host killed is retried once here, before a red test run is triaged (a killed shard's "failures" are the
  # host's, not the line's), and a second death names the host: the queue requeues instead of refusing (2026-12-10).
  for n in $(lander host-retry-steps "$G"); do host_retry "$n" || true; done
  # Before the verdict: whatever a step left running under this tree is ended here, never carried into the next landing.
  sweep_gate_children >/dev/null 2>&1
  [ -s "$G/sweep.log" ] && STOPNOTE="$STOPNOTE; $(cat "$G/sweep.log")"
  # 2026-12-13: a unit file the map lacks ran on every gate until main-check refreshed the map (201 on a Dec 8 map). The
  # rows this gate's run recorded for such files are folded into the map; rows it already has stay main-check's.
  [ -f tooling/test-select/merge-record.ts ] && [ -d "$MAPDIR" ] \
    && { timeout 60 node tooling/test-select/merge-record.ts --into "$LANDER_TEST_MAP" --from "$MAPDIR" >"$G/merge-record.log" 2>&1 || true; }
  # Triage first: a flake the rerun excuses rewrites that step's rc to 0, and only then can the derived repair tell a
  # line whose other steps are green from one that is red anyway (2026-12-08: a system 10 s timeout blocked tonight's
  # fmt repair and refused the line at fmt).
  SELECTNOTE=$(cat "$G/select.note" 2>/dev/null)
  # The deadline ended the rest of the selection after a green floor. A killed file's partial FAIL lines prove nothing,
  # but a file that finished red before the cut is a red like any (bd84b1eb, 2026-12-22: 2871 lost 6 such reds, landed
  # as 2870): lander deadline-cut writes the step's log with them and answers its rc, and only the files the rest never
  # finished are main-check's, named in the note. The rest's output so far: tests.log (one run), shards/<host>.log.
  if [ -f "$G/tests.untested" ]; then
    local cut; cut=$(lander deadline-cut "$G" tests "$G/tests.log" "$G"/shards/*.log 2>"$G/tests.cut.err") || cut=""
    [ -n "$cut" ] || { cp "$G/floor.log" "$G/tests.log"; cut="0 $(grep -c . "$G/extra.files" 2>/dev/null)"; }
    echo "${cut%% *}" >"$G/tests.rc"; echo $(( $(date +%s) - $(cat "$G/tests.start") )) >"$G/tests.secs"
    UNTESTEDNOTE="$UNTESTEDNOTE; untested ${cut#* } unit file(s) over ${DEADLINE}s, main-check owns them"
  fi
  # 2026-12-17: 9 of the last 15 gates that reran reds alone were refused at typecheck or lint anyway, 38-307 s each
  # (1 166 s in all). Neither step is repaired (derived_fix owns fmt, regen, map), so their red skips the reruns; main-check's
  # record and flakes.txt still sort the test reds the refusal names. LAND_TRIAGE_SKIP=off reruns every time.
  TRIAGE_SKIP=$(triage_skip_step)
  [ "$(cat "$G/tests.rc" 2>/dev/null)" != 0 ] && triage tests
  # The deadline stopped the system plan's rest after a green floor. As for the unit rest, a file that finished red before
  # the cut counts and is triaged (orchestrator, 2026-12-22); only the files it did not finish are main-system's. The floor
  # ran first into the same system.log, so the log holds both.
  if [ -f "$G/system.untested" ]; then
    local scut; scut=$(lander deadline-cut "$G" system "$G/system.log" 2>"$G/system.cut.err") || scut=""
    [ -n "$scut" ] || scut="0 $(grep -c . "$G/system.extra.files" 2>/dev/null || echo '?')"
    echo "${scut%% *}" >"$G/system.rc"; echo $(( $(date +%s) - $(cat "$G/system.start") )) >"$G/system.secs"
    UNTESTEDNOTE="$UNTESTEDNOTE; untested ${scut#* } system file(s) over ${SYSTEM_DEADLINE}s (LAND_SYSTEM_DEADLINE), main-system owns them"
  fi
  [ "$(cat "$G/system.rc" 2>/dev/null)" != 0 ] && triage system
  # A red only a generator can explain is repaired, not refused (see derived_fix above).
  DERIVEDNOTE=""
  derived_owned && derived_fix
  # M3 (refusal-drop): every static step this gate ran red gets the comparison's answer logged beside the gate's own,
  # after the derived repair so it reads the logs the verdict reads. A pass means every finding was already on main's
  # record, so the step is excused below; unknown and refuse keep the refusal. LAND_STATIC_DIFF=shadow only logs.
  local m3_steps excused=""
  m3_steps=$(lander static-shadow-steps "$G")
  [ -n "$m3_steps" ] && static_shadow $m3_steps
  if [ "${LAND_STATIC_DIFF:-enforce}" != shadow ]; then
    for n in $m3_steps; do [ "$(cat "$G/$n.m3.rc" 2>/dev/null)" = 0 ] && grep -q "^static-diff $n: pass" "$G/$n.m3" 2>/dev/null && excused="${excused:+$excused,}$n"; done
  fi
  verdict_notes
  HITS=$(cat "$G"/*.cache.json 2>/dev/null | grep -c '"hit":"')
  # Per-file test hits are a count in the vitest report, not a `hit` line: a gate that serves unchanged files says so.
  THITS=$(lander cache-hits "$G/tests.cache.json" 2>/dev/null || echo 0)
  [ -s "$G/cache-plan.json" ] && [ ! -s "$G/tests.cache.json" ] && THITS=$(lander cache-hits "$G/cache-plan.json" 2>/dev/null || echo 0)
  HITS=$((HITS + THITS))
  # The untested note leads the detail: the ledger row cuts a long detail short, and 2871's lost it (bd84b1eb).
  GATETIME="gate $(secs $(($(date +%s) - GATESTART))) (${UNTESTEDNOTE#; }${UNTESTEDNOTE:+; }install $(cat "$G/install.secs") $(for n in typecheck lint fmt regen map features tests system; do printf '%s %s ' $n "$(cat "$G/$n.secs" 2>/dev/null)"; done)s; cache hits $HITS$(cache_note); unit $SELECTNOTE$BUDGETNOTE$LOADNOTE$DERIVEDNOTE$STOPNOTE$MAPNOTE${REGATENOTE:-}${STEPSNOTE:-}$(cat "$G/system.plan-note" 2>/dev/null)${excused:+; static red already on main: $excused})"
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

# keep_gate_logs <refused|ready|host|batch> → the folder: every gate's logs and what it chose to run, under
# LANDER_GATE_LOGS. A refusal keeps its plain `<time>-<line>` name for 7 days; any other verdict is suffixed and kept
# 24 h. 2026-12-19 (#2044): a pushed gate kept nothing, so "why did it pass" needed a replay instead of a grep.
GATE_KEEP_FILES='steps.tsv steps.sh steps.err regate.err changed.files oxlint.files select.json select.note selected.files floor.files extra.files slow.files deferred.full deferred.unknown cache-plan.json tests.failing tests.new tests.flaky system.failing reds.main main-record.txt tests.host shards.out'
keep_gate_logs() {
  local a=$LANDER_GATE_LOGS/$(date +%Y%m%d-%H%M%S)-${MEMBERS[0]//\//-} f
  [ "$1" = refused ] || a=$a-$1
  mkdir -p "$a" || return 0
  gate_steps
  cp "$G"/*.log "$a"/ 2>/dev/null
  for f in $GATE_KEEP_FILES; do [ -f "$G/$f" ] && cp "$G/$f" "$a/"; done
  [ -d "$G/shards" ] && mkdir -p "$a/shards" && cp "$G"/shards/shards.note "$G"/shards/rc "$G"/shards/*.log "$a/shards/" 2>/dev/null
  printf '%s\n' "${MEMBERS[@]}" >"$a/members"
  [ -f "$KR" ] && cp "$KR" "$a/known-reds.txt"
  find "$LANDER_GATE_LOGS" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + 2>/dev/null
  find "$LANDER_GATE_LOGS" -mindepth 1 -maxdepth 1 \( -name '*-ready' -o -name '*-host' -o -name '*-batch' \) -mmin +1440 -exec rm -rf {} + 2>/dev/null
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
# It may fire before stage() named the members or before the gates folder exists: then there is nothing to keep.
gate_killed() {
  trap - TERM
  trap '' PIPE
  [ -n "${G:-}" ] && [ -d "$G" ] && stop_steps
  if [ -n "${G:-}" ] && [ -d "$G" ] && [ -n "${MEMBERS[0]:-}" ]; then
    echo "GATE_KILLED logs $(keep_gate_logs host)" 2>/dev/null
  fi
  exit 143
}

gate_traps() { # gate_traps <lock dir>
  trap "rm -rf '$1'" EXIT
  trap gate_killed TERM
}

# This host never pushes main: it leaves the verified commit in this clone and prints `LANDED <token> <sha>`. The queue
# host fetches that sha over ssh and pushes main fast-forward only (lead, 2026-12-07), so a sleeping or stale lander has
# nothing to push with.
land() { # land <branch>...
  stage "$@"
  [ ${#MEMBERS[@]} = 0 ] && return
  if gates; then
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
    echo "LANDED ${LANDQ_TOKEN:-direct} $sha"
    fi
    gate_record "VERDICT agent-imp-${MEMBERS[0]} READY (git batch of ${#MEMBERS[@]}) $sha $GATETIME$TESTNOTE$FRAMESNOTE${NOTESNOTE:-}${LOCKNOTE:-}" >"$G/gate.out" 2>&1
    local slow; slow=$(grep -v '^GATE_RECORD ' "$G/gate.out" | head -1)
    cat "$G/gate.out"
    regate_on && for b in "${MEMBERS[@]}"; do regate clear --branch "$b" >/dev/null 2>&1; done
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b READY (git batch of ${#MEMBERS[@]}) $sha $GATETIME$TESTNOTE$FRAMESNOTE${NOTESNOTE:-}${LOCKNOTE:-}$PRECHECKNOTE${slow:+; $slow}"; done
    return
  fi
  if [ "${FAILGATE:-}" = host ]; then  # the host failed, not the lines: no refusal, no bisect; the queue requeues them
    keep_gate_logs host >/dev/null
    [ -n "${GATETIME:-}" ] && gate_record "VERDICT agent-imp-${MEMBERS[0]} HOST_FAILED $FAILLINE $GATETIME" >/dev/null
    for b in "${MEMBERS[@]}"; do echo "VERDICT agent-imp-$b HOST_FAILED $FAILLINE ${GATETIME:-}"; done
    return
  fi
  if [ ${#MEMBERS[@]} = 1 ]; then
    regate_on && regate record --branch "${MEMBERS[0]}" --tip "$(git rev-parse "origin/${MEMBERS[0]}")" --rerun "$(regate_rerun_steps)" \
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
  # Each passing half prints its own LANDED; the queue pushes them in order and re-gates whatever main moved under.
  local ms=("${MEMBERS[@]}") half=$(( ${#MEMBERS[@]} / 2 ))
  # The outermost batch's size: the line bisection isolates says it sank it, early enough to survive the ledger's 300-character cut.
  BISECT_FROM=${BISECT_FROM:-${#MEMBERS[@]}}
  keep_gate_logs batch >/dev/null
  echo "BATCH_FAILED gate=${FAILGATE:-gates} ${FAILLINE:-}; bisecting ${#MEMBERS[@]} into ${half}+$(( ${#MEMBERS[@]} - half ))"
  land "${ms[@]:0:$half}"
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
gate_traps /tmp/land-git.lock
echo "=== $(date '+%F %T') git-batch $*"
land "$@"
