#!/usr/bin/env bash
# system-deadline-stub.sh [<land-git.sh>]: the system step has a deadline of its own (2026-12-18). PR #36's chunks each
# lost three gates to the queue's 600 s kill because the system step ran its whole plan (27 files, 432 s) with no
# deadline: the floor of the unit step was the only thing the gate could cut. Now the always files and the line's own
# changed system files run to completion, and the rest of the plan is stopped LAND_SYSTEM_DEADLINE seconds after the step
# started, named `untested N system file(s)` for main-system. Runs the real gates() against a fake checkout, selector and
# vitest. Pass a path to check an older lander: against the script before the deadline the first case fails.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
REAL_NODE=$(command -v node)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line apps/cli/test
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
for f in guard.test.ts reached.system.test.ts apps/cli/test/bundle-pty.system.test.ts apps/cli/test/bundle-smoke.system.test.ts; do echo "// $f" >"$f"; done
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
BASE_SHA=$(git rev-parse HEAD)
echo '// own' >own.system.test.ts && git add -A && git commit -qm line
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
printf 'guard.test.ts\n' >"$T/x/map/tree-guards.txt"
# The planner is absent (the whole selection runs: the always files and every reached file); static steps pass.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) echo '{"_tag":"Selected","files":["guard.test.ts"],"added":["tree-guards"]}'; exit 0 ;;
  tooling/cache/main.ts) exit 1 ;;
  tooling/land-queue/system-plan-main.ts) exit 1 ;;
  --run) exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  *verdict-notes.ts) exit 0 ;;
esac
exec "$REAL_NODE" "\$@"
EOF
# vitest: a system run that names the bundle smoke (the floor) sleeps floor-sleep and passes as floor-rc says; any other
# system run sleeps extra-sleep. Unit runs pass at once.
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && exit 0
case "\$*" in *"--project system"*) ;; *) echo " ✓ guard.test.ts (1 test) 1ms"; echo " Test Files  1 total"; exit 0 ;; esac
printf '%s\n' "\$*" >>"$T/system-runs"
rc=0
case " \$* " in
  *bundle-smoke*) sleep "\$(cat "$T/floor-sleep")"; rc=\$(cat "$T/floor-rc"); echo done >>"$T/floor-done" ;;
  *) [ -f "$T/extra-red" ] && printf ' ❯ |system| reached.system.test.ts (1 test | 1 failed) 3ms\n   ❯ reached (1)\n     × breaks 1ms\n'
     sleep "\$(cat "$T/extra-sleep")" ;;
esac
for f in \$(printf '%s\n' "\$@" | grep '\.test\.ts\$'); do echo " ✓ \$f (1 test) 3ms"; done
exit "\$rc"
EOF
chmod +x "$T/bin/"*
run_gate() { # run_gate → GATERV, GATEFAIL, GATETIME, ELAPSED
  rm -rf "$G"/* "$T/system-runs" "$T/floor-done" "$T/rc" "$T/gatetime"
  local t0; t0=$(date +%s)
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); BASE='"$BASE_SHA"'; TESTS=" guard.test.ts own.system.test.ts reached.system.test.ts"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2
    triage() { :; }
    gates; r=$?; echo "RC=$r FAILGATE=${FAILGATE:-}" >"'"$T"'/rc"; echo "${GATETIME:-}" >"'"$T"'/gatetime"' _ "$LG" >"$T/out" 2>&1
  ELAPSED=$(( $(date +%s) - t0 ))
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
  GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p' "$T/rc")
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- rc"; cat "$T/rc"; echo "--- gate"; echo "$GATETIME"; echo "--- runs"; cat "$T/system-runs" 2>/dev/null; }
  return 0
}
set_case() { echo "$1" >"$T/floor-sleep"; echo "$2" >"$T/extra-sleep"; echo "${3:-0}" >"$T/floor-rc"; }

# 1. A slow rest of the plan is cut at the system deadline; the floor ran to completion.
set_case 1 30
LAND_SYSTEM_DEADLINE=3 run_gate
check "the rest of the system plan is stopped at its deadline and the gate lands" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 1 system file(s)"'
check "the cut came long before the slow rest would have ended" '[ "$ELAPSED" -lt 20 ]'
check "the floor held the always files and the line's own file, not the reached one" 'head -1 "$T/system-runs" | grep -q own.system.test.ts && ! head -1 "$T/system-runs" | grep -q reached.system.test.ts'

# 2. A floor slower than the deadline runs to completion and is never cut.
set_case 4 0
LAND_SYSTEM_DEADLINE=1 run_gate
check "a floor past the deadline runs to completion and the gate lands" '[ -s "$T/floor-done" ] && [ "$GATERV" = 0 ]'

# 3. A red floor refuses at system: it is never excused as untested.
set_case 0 0 1
LAND_SYSTEM_DEADLINE=3 run_gate
check "a red system floor refuses the gate at system" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = system ]'

# 4. A rest file that finished red before the cut is a red like any (orchestrator, 2026-12-22): never excused as untested.
set_case 0 30; : >"$T/extra-red"
LAND_SYSTEM_DEADLINE=3 run_gate
check "a system rest file that finished red before the cut refuses the gate at system" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = system ]'
check "the cut names no file untested once every rest file finished" 'echo "$GATETIME" | grep -q "untested 0 system file(s)"'
rm -f "$T/extra-red"

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
