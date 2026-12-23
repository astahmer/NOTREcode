#!/usr/bin/env bash
# gate-floor-stub.sh [<land-git.sh>]: LAND_GATE_DEADLINE never cuts the floor (2026-12-13). A batch of 6 landed on
# cachyos at load ~30 with `tests  system  s` empty: the 300 s deadline, counted from the gate's start, ended both test
# steps while the static steps still ran, the batch was READY with zero tests, and main went red on
# apps/cli/test/core-commands.test.ts. Now the tree guards and the line's own test files always run to completion, only the
# rest of the selection is deadline-cut (`untested N`), the clock starts when the test step starts, and a gate whose test
# step ran nothing is never READY: it says "tests did not run" and the queue requeues it. Runs the real gates() and
# unit_tests against a fake checkout, selector, cache and vitest. Pass a path to check an older lander: against the
# pre-floor script the first cases fail.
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
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
for f in guard.test.ts changed.test.ts extra1.test.ts extra2.test.ts; do echo "// $f" >"$f"; done
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
printf 'guard.test.ts\n' >"$T/x/map/tree-guards.txt"
# The selector names the guard, the line's test file and two other readers; the cache serves nothing; static steps pass.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) cat "$T/selection"; exit 0 ;;
  tooling/cache/main.ts) exit 1 ;;
  --run) sleep "\$(cat "$T/static-sleep" 2>/dev/null || echo 0)"; exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  *verdict-notes.ts) exit 0 ;;
esac
exec "$REAL_NODE" "\$@"
EOF
# vitest: the floor run (it names guard.test.ts) sleeps floor-sleep, then passes or fails as floor-rc says; the rest of the
# selection sleeps extra-sleep. Each run is written down, and a floor run that got to its summary says so.
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && { sleep "\$(cat "$T/install-sleep" 2>/dev/null || echo 0)"; exit 0; }
case "\$*" in *"--project system"*) exit 0 ;; esac
printf '%s\n' "\$*" >>"$T/vitest-runs"
files=\$(printf '%s\n' "\$@" | grep '\.test\.ts\$')
case " \$* " in
  *" guard.test.ts "*) sleep "\$(cat "$T/floor-sleep" 2>/dev/null || echo 0)" ;;
  *) [ -f "$T/extra-red" ] && printf ' ❯ extra1.test.ts (1 test | 1 failed) 3ms\n   ❯ rest (1)\n     × breaks 1ms\n'
     sleep "\$(cat "$T/extra-sleep" 2>/dev/null || echo 0)" ;;
esac
rc=\$(cat "$T/floor-rc" 2>/dev/null || echo 0)
case " \$* " in *" guard.test.ts "*) ;; *) rc=0 ;; esac
for f in \$files; do if [ "\$rc" = 0 ] || [ "\$f" != guard.test.ts ]; then echo " ✓ \$f (1 test) 3ms"; else echo " FAIL  \$f > guard > holds"; fi; done
echo " Test Files  \$(echo \$files | wc -w | tr -d ' ') total"
case " \$* " in *" guard.test.ts "*) echo done >>"$T/floor-done" ;; esac
exit "\$rc"
EOF
chmod +x "$T/bin/"*
SEL='{"_tag":"Selected","files":["changed.test.ts","extra1.test.ts","extra2.test.ts","guard.test.ts"],"added":["tree-guards"]}'
run_gate() { # run_gate → GATERV, GATEFAIL, GATELINE, GATETIME, ELAPSED
  rm -rf "$G"/* "$T/vitest-runs" "$T/floor-done" "$T/floor-seen" "$T/rc" "$T/gatetime"
  local t0; t0=$(date +%s)
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); TESTS=" changed.test.ts"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2
    triage() { :; }
    gates; r=$?; cp "'"$T"'"/floor-done "'"$T"'"/floor-seen 2>/dev/null; echo "RC=$r FAILGATE=${FAILGATE:-} FAILLINE=${FAILLINE:-}" >"'"$T"'/rc"; echo "${GATETIME:-}" >"'"$T"'/gatetime"' _ "$LG" >"$T/out" 2>&1
  ELAPSED=$(( $(date +%s) - t0 ))
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
  GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p' "$T/rc"); GATELINE=$(sed -n 's/^RC=[0-9]* FAILGATE=[^ ]* FAILLINE=//p' "$T/rc")
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- rc"; cat "$T/rc"; echo "--- gate"; echo "$GATETIME"; echo "--- runs"; cat "$T/vitest-runs" 2>/dev/null; }
  return 0
}
set_case() { echo "$1" >"$T/install-sleep"; echo "$2" >"$T/static-sleep"; echo "$3" >"$T/floor-sleep"; echo "$4" >"$T/extra-sleep"; echo "${5:-0}" >"$T/floor-rc"; }
echo "$SEL" >"$T/selection"

# 1. A floor slower than the deadline: it runs to the end, only the rest of the selection is cut.
set_case 0 0 4 300
LAND_GATE_DEADLINE=2 run_gate
check "the floor (tree guard + the line's test file) ran to completion past the deadline" '[ -s "$T/floor-seen" ]'
check "the floor run held the guard and the line's test file, not the rest" 'grep -q "guard.test.ts" "$T/vitest-runs" && grep "guard.test.ts" "$T/vitest-runs" | grep -q "changed.test.ts" && ! grep "guard.test.ts" "$T/vitest-runs" | grep -q "extra1.test.ts"'
check "the gate lands on the floor with the rest named untested" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 2 "'
check "the tests step reports its seconds instead of an empty field" 'echo "$GATETIME" | grep -qE " tests [0-9]+ "'
check "the cut came long before the slow rest would have ended" '[ "$ELAPSED" -lt 100 ]'

# 2. The deadline clock starts with the test step: a slow install no longer eats the tests' time.
set_case 12 0 1 1
LAND_GATE_DEADLINE=10 run_gate
check "a 12 s install and a 2 s test step stay inside a 10 s test deadline: nothing is untested" '[ "$GATERV" = 0 ] && ! echo "$GATETIME" | grep -q "untested"'
check "the whole selection ran" 'grep -q "extra1.test.ts" "$T/vitest-runs"'

# 3. Static steps slower than the deadline do not cut a test step that started with them and is still in its floor.
set_case 0 5 3 0
LAND_GATE_DEADLINE=1 run_gate
check "a floor still running when the deadline passes during slow static steps completes inside the test step" 'echo "$GATETIME" | grep -qE " tests [3-9] " && [ "$GATERV" = 0 ]'

# 4. The queue's own deadline signal does not cut the floor either.
set_case 0 0 4 30
( sleep 1; touch "$G/landq.deadline" ) &
LAND_GATE_DEADLINE=0 run_gate
wait
check "landq.deadline ends the rest of the selection, never the floor" '[ -s "$T/floor-seen" ] && [ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 2 "'

# 4b. bd84b1eb (2026-12-22: 2871 refused with 6 reds in its cut rest, landed as 2870): a rest file that finished red
# before the deadline is a red, and only the files the rest never finished are untested, named first in the detail.
set_case 0 0 0 30; : >"$T/extra-red"
LAND_GATE_DEADLINE=2 run_gate
rm -f "$T/extra-red"
check "a rest file that finished red before the deadline refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'
check "only the file the rest never finished is untested" 'echo "$GATETIME" | grep -q "untested 1 unit file"'
check "the untested note leads the gate detail" 'echo "$GATETIME" | grep -qE "^gate [0-9]+m[0-9]+s \(untested"'

# 5. A red floor refuses at tests: it is never excused as untested.
set_case 0 0 0 0 1
LAND_GATE_DEADLINE=2 run_gate
check "a red floor refuses the gate at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'

# 6. A test step that ran nothing is never READY: the queue requeues it.
# (an empty selection on a lander with no tree-guards.txt either)
echo '{"_tag":"Selected","files":[]}' >"$T/selection"; : >"$T/x/map/tree-guards.txt"
set_case 0 0 0 0
LAND_GATE_DEADLINE=2 run_gate
check "a gate whose test step ran zero files is not READY" '[ "$GATERV" != 0 ]'
check "it says tests did not run and fails as the host, so the queue requeues it" '[ "$GATEFAIL" = host ] && echo "$GATELINE" | grep -q "tests did not run"'
echo "$SEL" >"$T/selection"; printf 'guard.test.ts\n' >"$T/x/map/tree-guards.txt"

# 7. 2026-12-23: the files most likely red run in front of the floor. With no gate on record the order is today's.
rm -rf "$T/x/logs"/*
set_case 0 0 0 0
LAND_GATE_DEADLINE=60 run_gate
check "with nothing to score the rest stays out of the floor" '[ "$GATERV" = 0 ] && grep "extra1.test.ts" "$T/vitest-runs" | grep -q "extra2.test.ts"'
mkdir -p "$T/x/logs/20261222-101500-one"
echo src/a.ts >"$T/x/logs/20261222-101500-one/changed.files"
echo "extra2.test.ts > rest > breaks" >"$T/x/logs/20261222-101500-one/tests.failing"
set_case 0 0 0 30
LAND_GATE_DEADLINE=2 run_gate
check "a file an earlier gate saw red joins the floor, ahead of the rest, so the deadline no longer cuts it" '[ "$(grep -n "extra2.test.ts" "$T/vitest-runs" | cut -d: -f1)" -lt "$(grep -n "extra1.test.ts" "$T/vitest-runs" | cut -d: -f1)" ] && echo "$GATETIME" | grep -q "untested 1 "'
check "the run still holds every selected file once" '[ "$(grep -o "[a-z0-9]*\.test\.ts" "$T/vitest-runs" | sort | tr "\n" " ")" = "changed.test.ts extra1.test.ts extra2.test.ts guard.test.ts " ]'
LAND_RED_FIRST_FILES=0 LAND_GATE_DEADLINE=2 run_gate
check "LAND_RED_FIRST_FILES=0 keeps today's order" 'grep "extra1.test.ts" "$T/vitest-runs" | grep -q "extra2.test.ts"'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
