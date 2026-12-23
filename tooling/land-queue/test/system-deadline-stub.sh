#!/usr/bin/env bash
# system-deadline-stub.sh [<land-git.sh>]: the system step has a deadline of its own (2026-12-18). PR #36's chunks each
# lost three gates to the queue's 600 s kill because the system step ran its whole plan (27 files, 432 s) with no
# deadline: the floor of the unit step was the only thing the gate could cut. Now the always files and the line's own
# changed system files run to completion, and the rest of the plan is stopped LAND_SYSTEM_DEADLINE seconds after the step
# started, named `untested N system file(s)` and listed for the deferred run after the push. Runs the real gates() against a fake checkout, selector and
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
# The planner is absent (the whole selection runs: the always files and every reached file) until $T/planner exists, then
# the real one answers; static steps pass.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) echo '{"_tag":"Selected","files":["guard.test.ts"],"added":["tree-guards"]}'; exit 0 ;;
  tooling/cache/main.ts) exit 1 ;;
  *landing-regate-main.ts) case "\$*" in *" failing "*) cat "$T/prior" 2>/dev/null; exit 0 ;; esac; exit 1 ;;
  tooling/land-queue/system-plan-main.ts) [ -f "$T/planner" ] || exit 1; shift; exec "$REAL_NODE" "$SETUPDIR/system-plan-main.ts" "\$@" ;;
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
  rm -rf "$G"/* "$T/landed.list" "$T/system-runs" "$T/floor-done" "$T/rc" "$T/gatetime"
  local t0; t0=$(date +%s)
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); BASE='"$BASE_SHA"'; TESTS=" guard.test.ts own.system.test.ts reached.system.test.ts '"${EXTRA_TESTS:-}"'"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2
    triage() { :; }
    # What READY and a refusal do with the files this gate left out.
    deferred() { deferred_system_files >"$G/system.deferred"; keep_deferred "$1" "${MEMBERS[@]}"; }
    gates; r=$?; if [ "$r" = 0 ]; then deferred "'"$T"'/landed.list"; else deferred "$(deferred_kept one)"; fi; echo "RC=$r FAILGATE=${FAILGATE:-}" >"'"$T"'/rc"; echo "${GATETIME:-}" >"'"$T"'/gatetime"' _ "$LG" >"$T/out" 2>&1
  ELAPSED=$(( $(date +%s) - t0 ))
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
  GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p' "$T/rc")
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- rc"; cat "$T/rc"; echo "--- gate"; echo "$GATETIME"; echo "--- runs"; cat "$T/system-runs" 2>/dev/null; }
  return 0
}
KEPT=$T/x/system-deferred/refused/one # beside the lander's known reds
set_case() { echo "$1" >"$T/floor-sleep"; echo "$2" >"$T/extra-sleep"; echo "${3:-0}" >"$T/floor-rc"; }

# 1. A slow rest of the plan is cut at the system deadline; the floor ran to completion.
# The rest would take 300 s and the limit is 100: a loaded host makes the whole gate slow, never the cut.
set_case 1 300
LAND_SYSTEM_DEADLINE=3 run_gate
check "the rest of the system plan is stopped at its deadline and the gate lands" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 1 system file(s)"'
check "the cut file is on the landing's list, with the line's name" '[ "$(cat "$T/landed.list")" = "$(printf "branch\tone\ncut\treached.system.test.ts")" ]'
check "the cut came long before the slow rest would have ended" '[ "$ELAPSED" -lt 100 ]'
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
check "a refused gate that left nothing out leaves no list" '[ ! -e "$T/landed.list" ] && [ ! -e "$KEPT" ]'
rm -f "$T/extra-red"

# 5. With the planner: the floor is the always files and what the line really changed, inside the wall (2026-12-23, line
# 3151: 70 own files, most of them one import edit, ran 662 s and the queue cut the gate).
: >"$T/planner"
own_test() { printf "import { it } from 'vitest'\nimport { a } from '%s'\n\nit('%s one', () => a(1))\nit('%s two', () => a(2))\nit('%s three', () => a(3))\n" "$2" "$1" "$1" "$1" >"$1.system.test.ts"; }
git checkout -q -b planned "$BASE_SHA"
for f in imports assertion renamed moved broken; do own_test $f ./a.ts; done
git add -A && git commit -qm planned-base; BASE_SHA=$(git rev-parse HEAD)
own_test imports ../kit/a.ts; own_test broken ../kit/a.ts; echo 'it(' >>broken.system.test.ts
sed -i.bak 's/a(3)/a(4)/' assertion.system.test.ts renamed.system.test.ts && rm -f ./*.bak
mkdir kit && git mv renamed.system.test.ts kit/renamed.system.test.ts && git mv moved.system.test.ts kit/moved.system.test.ts
git add -A && git commit -qm line
EXTRA_TESTS="imports.system.test.ts assertion.system.test.ts broken.system.test.ts kit/renamed.system.test.ts kit/moved.system.test.ts"
floor_has() { head -1 "$T/system-runs" | grep -q " $1"; }
rest_has() { sed -n 2p "$T/system-runs" | grep -q " $1"; }
mkdir -p "$T/fleet"
book() { : >"$T/fleet/system-durations.tsv"; local e; for e in "$@"; do printf '%s\t%s\n' "${e%=*}" "${e#*=}" >>"$T/fleet/system-durations.tsv"; done; }
book apps/cli/test/bundle-pty.system.test.ts=1000 apps/cli/test/bundle-smoke.system.test.ts=1000 "$W/imports.system.test.ts=1000" \
  assertion.system.test.ts=1000 broken.system.test.ts=1000 renamed.system.test.ts=200000 moved.system.test.ts=1000
set_case 0 0
run_gate
check "an import-only edit is planned like a reached file, not in the floor" 'rest_has imports.system && ! floor_has imports.system'
check "a file that only moved is not in the floor either" 'rest_has kit/moved.system && ! floor_has kit/moved.system'
check "a changed assertion is in the floor" 'floor_has assertion.system'
check "a moved file with a changed assertion is in the floor" 'floor_has kit/renamed.system'
check "a file the parser cannot read is in the floor" 'floor_has broken.system'
check "nothing is named untested while the floor fits, and the gate lands" '[ "$GATERV" = 0 ] && ! echo "$GATETIME" | grep -q untested'

# 6. A floor over the wall: the moved file keeps its old path's price (200 s), does not fit and is named.
LAND_SYSTEM_WALL=100 run_gate
check "an own file past the wall is named untested, never dropped silently" 'echo "$GATETIME" | grep -q "untested 1 system file(s) this line changed.*: kit/renamed.system.test.ts"'
check "it is first on the landing's list, as the line's own file" 'sed -n 2p "$T/landed.list" | grep -q "^own	kit/renamed.system.test.ts$"'
check "it did not run, the other own files and the always files did" '! grep -q kit/renamed "$T/system-runs" && floor_has assertion.system && floor_has apps/cli/test/bundle-smoke.system'
echo kit/renamed.system.test.ts >"$T/prior"
mkdir -p "$W/plugins/integration-queue/src" && : >"$W/plugins/integration-queue/src/landing-regate-main.ts"
LAND_REGATE=1 LAND_SYSTEM_WALL=100 run_gate; rm -f "$T/prior"
check "a file an earlier gate saw red runs whatever the wall" 'floor_has kit/renamed.system'

# 7. A refused gate left files out, and the repeat reuses its green system step, so it never plans: the list is carried over.
mkdir -p "${KEPT%/*}"; printf 'branch\tone\nown\tkit/renamed.system.test.ts\n' >"$KEPT"
carried() { PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; MEMBERS=(one); : >"$G/system.reused"; deferred_system_files' _ "$LG"; }
check "a repeat that reuses the system step keeps the refused gate's list" 'carried | grep -q "^own	kit/renamed.system.test.ts$"'
rm -f "$G/system.reused" "$KEPT"
set_case 0 0 1; LAND_SYSTEM_WALL=100 run_gate
check "a refused gate keeps its list for the repeat, not for a landing" 'grep -q "^own	kit/renamed.system.test.ts$" "$KEPT" && [ ! -e "$T/landed.list" ]'
set_case 0 0

# 8. No planner (an older gated tree): every changed file stays in the floor.
rm -f "$T/planner"; run_gate
check "with no planner every changed file is in the floor" 'floor_has imports.system && floor_has kit/moved.system'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
