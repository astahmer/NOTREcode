#!/usr/bin/env bash
# gate-floor-stub.sh [<land-git.sh>|-] [late|round|cache|direct|direct-ended|storing|storing-cut]: LAND_GATE_DEADLINE never cuts the floor (2026-12-13). A batch of 6 landed on
# cachyos at load ~30 with `tests  system  s` empty: the 300 s deadline, counted from the gate's start, ended both test
# steps while the static steps still ran, the batch was READY with zero tests, and main went red on
# apps/cli/test/core-commands.test.ts. Now the tree guards and the line's own test files always run to completion, only the
# rest of the selection is deadline-cut (`untested N`), the clock starts when the test step starts, and a gate whose test
# step ran nothing is never READY: it says "tests did not run" and the queue requeues it. Runs the real gates() and
# unit_tests against a fake checkout, selector, cache and vitest. Pass a path to check an older lander: against the
# pre-floor script the first cases fail. A part runs only its cases of what a cut rest had already printed (gate-cut.test.ts).
set -u
. "$(cd "$(dirname "$0")" && pwd)/fake-guards.sh"
. "$(cd "$(dirname "$0")" && pwd)/stub-watch.sh"
LG=${1:--}; [ "$LG" = - ] && LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
PART=${2:-}; part() { [ -z "$PART" ] || [ "$PART" = "$1" ]; }
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
REAL_NODE=$(command -v node)
T=$(mktemp -d "${TMPDIR:-/tmp}/gate-floor-stub.XXXXXX") || exit 1; trap 'rm -rf "$T"' EXIT; watch_stub "$T"
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
for f in guard.test.ts changed.test.ts extra1.test.ts extra2.test.ts; do echo "// $f" >"$f"; done
fake_guards guard.test.ts
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
# The selector names the guard, the line's test file and two other readers; the cache serves nothing; static steps pass.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) cat "$T/selection"; exit 0 ;;
  # The cache run of the rest: its output is in tests.cache.json until it ends.
  tooling/cache/main.ts) case "\$* " in *guard.test.ts*) exit 1 ;; *extra1.test.ts*) ;; *) exit 1 ;; esac
    [ -f "$T/cache-red" ] || exit 1
    printf ' ✓ extra2.test.ts (1 test) 3ms\n ❯ extra1.test.ts (1 test | 1 failed) 3ms\n   ❯ rest (1)\n     × breaks 1ms\n'
    sleep "\$(cat "$T/extra-sleep")"; exit 1 ;;
  --run) sleep "\$(cat "$T/static-sleep" 2>/dev/null || echo 0)"; exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  # A shard run whose only round is still running: its output is in <host>.log.batch, and <host>.log is still empty.
  # Beside them, \$T/rest-ended ends both files (one skips itself), and what comes after the sleep is the storing.
  */shard-unit.ts) mkdir -p "\$3"; cat "\$SHARD_LIKELY_RED" >"$T/shard-red" 2>/dev/null; cat "\$SHARD_FIRST" >"$T/shard-first" 2>/dev/null; : >"\$3/one.log"; { echo ' ✓ extra2.test.ts (1 test) 3ms'
    [ -f "$T/extra-red" ] && printf ' ❯ extra1.test.ts (1 test | 1 failed) 3ms\n   ❯ rest (1)\n     × breaks 1ms\n'
    [ -f "$T/rest-ended" ] && echo ' ↓ extra1.test.ts (1 test | 1 skipped)'; } >"\$3/one.log.batch"
    sleep "\$(cat "$T/extra-sleep")"; : >"$T/stored"; exit 0 ;;
  *verdict-notes.ts) exit 0 ;;
esac
exec "$REAL_NODE" "\$@"
EOF
# vitest: the floor run (it names guard.test.ts) sleeps floor-sleep, then passes or fails as floor-rc says; the rest of the
# selection (extra1, extra2) sleeps extra-sleep, the line's own file alone not at all. Each run is written down, and a
# floor run that got to its summary says so.
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && { sleep "\$(cat "$T/install-sleep" 2>/dev/null || echo 0)"; exit 0; }
case "\$*" in *"--project system"*) exit 0 ;; esac
printf '%s\n' "\$*" >>"$T/vitest-runs"
files=\$(printf '%s\n' "\$@" | grep '\.test\.ts\$')
case " \$* " in
  *" guard.test.ts "*) sleep "\$(cat "$T/floor-sleep" 2>/dev/null || echo 0)" ;;
  *" extra"[12].test.ts" "*) [ -f "$T/extra-red" ] && printf ' ❯ extra1.test.ts (1 test | 1 failed) 3ms\n   ❯ rest (1)\n     × breaks 1ms\n'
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
    MEMBERS=(one); TESTS=" changed.test.ts"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=${STUB_NO_SHARD:-1}; MAX_WORKERS=2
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
export LAND_STORE_GRACE=1 # the reds below stand in a rest whose files all ended: read at the cut, not after the sleep

if [ -z "$PART" ]; then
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
fi

if part late; then
# 4b. bd84b1eb (2026-12-22: 2871 refused with 6 reds in its cut rest, landed as 2870): a rest file that finished red
# before the deadline is a red, and only the files the rest never finished are untested, named first in the detail.
set_case 0 0 0 30; : >"$T/extra-red"
LAND_GATE_DEADLINE=2 run_gate
rm -f "$T/extra-red"
check "a rest file that finished red before the deadline refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'
check "only the file the rest never finished is untested" 'echo "$GATETIME" | grep -q "untested 1 unit file"'
check "the untested note leads the gate detail" 'echo "$GATETIME" | grep -qE "^gate [0-9]+m[0-9]+s \(untested"'
fi

if part round; then
# 4b'. The same red in a shard's round the cut ended (seq 3562, 2026-12-24: 298 files ran for 145 s and nobody read them).
set_case 0 0 0 30; : >"$T/extra-red"
STUB_NO_SHARD=0 LAND_SHARD_ABOVE=-1 LAND_GATE_DEADLINE=2 run_gate
rm -f "$T/extra-red"
check "a red in the round the deadline cut refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'
check "every file that round finished counts as run" '! echo "$GATETIME" | grep -q "untested [0-9]"'
set_case 0 0 0 30
STUB_NO_SHARD=0 LAND_SHARD_ABOVE=-1 LAND_GATE_DEADLINE=2 run_gate
check "a cut round without a red lands, and names the one file it did not finish" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 1 unit file"'
fi

if part cache; then
# The same for a rest that runs on this host alone, through the cache.
set_case 0 0 0 30; : >"$T/cache-red"
LAND_GATE_DEADLINE=2 run_gate
rm -f "$T/cache-red"
check "a red in the cache run the deadline cut refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'
check "every file that cache run finished counts as run" '! echo "$GATETIME" | grep -q "untested [0-9]"'
fi

# Direct tests (2026-12-24, seq 3562: 298 files unfinished at 300 s): the rest goes on past the deadline while one of them
# has not ended, up to LAND_DIRECT_DEADLINE, and a verdict names the ones no result came from.
direct_sel() { echo "${SEL%\}},\"close\":{\"$1\":1},\"direct\":{\"count\":3,\"seconds\":9,\"left\":[$2],\"untimed\":[]}}" >"$T/selection"; }
if part direct; then
direct_sel extra1.test.ts ''
set_case 0 0 0 5
LAND_GATE_DEADLINE=2 run_gate
check "the rest runs on past the deadline until its direct test ended" '[ "$GATERV" = 0 ] && ! echo "$GATETIME" | grep -qE "untested|NOT every"'
set_case 0 0 0 40; direct_sel extra1.test.ts '"far.test.ts"'
LAND_GATE_DEADLINE=2 LAND_DIRECT_DEADLINE=4 run_gate
check "past the direct tests' own limit it is cut, and the verdict starts with the direct tests that did not run" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "^gate [^(]*(NOT every related test ran: 2 of 3 .*(extra1.test.ts far.test.ts); untested "'
echo "$SEL" >"$T/selection"
fi

if part direct-ended; then
set_case 0 0 0 40; direct_sel extra2.test.ts ''
STUB_NO_SHARD=0 LAND_SHARD_ABOVE=-1 LAND_GATE_DEADLINE=2 run_gate
check "a rest whose direct test ended is cut at the deadline" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 1 unit file" && ! echo "$GATETIME" | grep -q "NOT every"'
echo "$SEL" >"$T/selection"
fi

# A rest whose files all ended only stores their passes (2026-12-24: four gates cut there, 1,656 files' passes lost).
storing() { rm -f "$T/stored"; STUB_NO_SHARD=0 LAND_SHARD_ABOVE=-1 run_gate; }
if part storing; then
set_case 0 0 0 6; : >"$T/rest-ended"
LAND_GATE_DEADLINE=2 LAND_STORE_GRACE=30 storing
check "a rest that only stores its passes at the deadline ends by itself" '[ "$GATERV" = 0 ] && [ -f "$T/stored" ]'
check "a file that skips itself is not named as untested" '! echo "$GATETIME" | grep -q untested'
set_case 0 0 0 40
LAND_GATE_DEADLINE=2 LAND_STORE_GRACE=2 storing
rm -f "$T/rest-ended"
check "storing past its own time is cut, and still names no file" '[ "$GATERV" = 0 ] && [ ! -f "$T/stored" ] && [ "$ELAPSED" -lt 35 ] && ! echo "$GATETIME" | grep -q "untested [0-9]"'
fi

if part storing-cut; then
set_case 0 0 0 8
LAND_GATE_DEADLINE=2 LAND_STORE_GRACE=30 storing
check "a rest with a file still running gets no such time" '[ "$GATERV" = 0 ] && [ ! -f "$T/stored" ] && echo "$GATETIME" | grep -q "untested 1 unit file"'
set_case 0 0 0 40; : >"$T/rest-ended"; rm -f "$T/shard-red"
( until [ -f "$T/shard-red" ]; do sleep 0.2; done; sleep 3; touch "$G/landq.deadline" ) &
LAND_GATE_DEADLINE=1 LAND_STORE_GRACE=60 storing
rm -f "$T/rest-ended"
check "the queue's own limit ends the storing at once" '[ "$GATERV" = 0 ] && [ ! -f "$T/stored" ] && [ "$ELAPSED" -lt 35 ]'
fi
if [ -n "$PART" ]; then echo "pass=$pass fail=$fail"; [ "$fail" = 0 ]; exit; fi

# 4c. Line 3291 (2026-12-24) read as 251 untested files; 1,355 more were over the budget, in a clause the ledger had cut.
echo "${SEL%\}},\"deferred\":{\"files\":[\"o1.test.ts\",\"o2.test.ts\",\"o3.test.ts\"],\"seconds\":30,\"slow\":[],\"budgetSeconds\":900}}" >"$T/selection"
set_case 0 0 0 30
LAND_GATE_DEADLINE=2 run_gate
check "the detail starts with every file left untested: the ones the time cut and the ones over the budget" 'echo "$GATETIME" | grep -q "^gate [^(]*(untested 5 unit file(s), main-check owns them: 2 not finished after 2s, 3 over the budget;"'
echo "$SEL" >"$T/selection"

# 5. A red floor refuses at tests: it is never excused as untested.
set_case 0 0 0 0 1
LAND_GATE_DEADLINE=2 run_gate
check "a red floor refuses the gate at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'

# 6. A test step that ran nothing is never READY: the queue requeues it.
# (an empty selection on a lander with no tree guard either)
echo '{"_tag":"Selected","files":[]}' >"$T/selection"; fake_guards
set_case 0 0 0 0
LAND_GATE_DEADLINE=2 run_gate
check "a gate whose test step ran zero files is not READY" '[ "$GATERV" != 0 ]'
check "it says tests did not run and fails as the host, so the queue requeues it" '[ "$GATEFAIL" = host ] && echo "$GATELINE" | grep -q "tests did not run"'
echo "$SEL" >"$T/selection"; fake_guards guard.test.ts

# 7. 2026-12-24: the files most likely red run in front of the rest. With no gate on record the order is today's.
rm -rf "$T/x/logs"/*
set_case 0 0 0 0
LAND_GATE_DEADLINE=60 run_gate
check "with nothing to score the rest stays out of the floor" '[ "$GATERV" = 0 ] && grep "extra1.test.ts" "$T/vitest-runs" | grep -q "extra2.test.ts"'
mkdir -p "$T/x/logs/20261222-101500-one"
echo src/a.ts >"$T/x/logs/20261222-101500-one/changed.files"
echo "extra2.test.ts > rest > breaks" >"$T/x/logs/20261222-101500-one/tests.failing"
set_case 0 0 0 30
LAND_GATE_DEADLINE=2 run_gate
check "a file an earlier gate saw red leads the one run of the rest, and is named untested when that run is cut" '[ "$(grep -c . "$T/vitest-runs")" = 2 ] && grep -q "extra2.test.ts extra1.test.ts" "$T/vitest-runs" && echo "$GATETIME" | grep -q "untested 2 "'
check "the verdict names the likely-red file that was cut, apart from the other untested files, and for main-check" 'echo "$GATETIME" | grep -q "; likely-red files not run: extra2.test.ts, main-check runs them first" && [ "$(cat "$G/moved.untested")" = extra2.test.ts ]'
gate_do() { PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; shift; "$@"' _ "$LG" "$@"; }
gate_do keep_unit_first "$T/x/unit-first/abc"
check "main-check gets it as a list of its own" '[ "$(cat "$T/x/unit-first/abc")" = extra2.test.ts ] && [ "$(ls "$T/x/unit-first")" = abc ]'
echo " ✓ extra2.test.ts (1 test) 3ms" >>"$G/tests.log"
check "a likely-red file that finished before the cut is not named" '[ -z "$(gate_do moved_untested)" ]'
: >"$T/x/file"
check "a list that cannot be written is said and refuses nothing" 'gate_do keep_unit_first "$T/x/file/abc" 2>/dev/null | grep -q "WARNING .*extra2.test.ts"'
check "the run still holds every selected file once" '[ "$(grep -o "[a-z0-9]*\.test\.ts" "$T/vitest-runs" | sort | tr "\n" " ")" = "changed.test.ts extra1.test.ts extra2.test.ts guard.test.ts " ]'
# A shard-unit.ts that can wait for the floor names SHARD_LOCAL_AFTER; only then are the likely reds moved into a split rest.
direct_sel extra1.test.ts ''; set_case 0 0 0 0; echo '# SHARD_LOCAL_AFTER' >"$W/tooling/land-shard/shard-unit.ts"
STUB_NO_SHARD=0 LAND_SHARD_ABOVE=-1 LAND_GATE_DEADLINE=60 run_gate
echo '#' >"$W/tooling/land-shard/shard-unit.ts"
check "a split rest is told its likely-red file and its direct test apart" '[ "$(cat "$T/shard-red")" = extra2.test.ts ] && [ "$(cat "$T/shard-first")" = extra1.test.ts ]'
echo "$SEL" >"$T/selection"; set_case 0 0 0 30
LAND_RED_FIRST_FILES=0 LAND_GATE_DEADLINE=2 run_gate
check "LAND_RED_FIRST_FILES=0 keeps today's order" 'grep "extra1.test.ts" "$T/vitest-runs" | grep -q "extra2.test.ts"'

# 8. A tree guard over the per-file cap is no part of the early floor: it runs after it, and no deadline reaches it.
printf '%s' '{"projects":{"unit":{"files":{"guard.test.ts":{"duration":200000}}}}}' >"$T/x/map/results.json"
set_case 0 0 4 300
LAND_GATE_DEADLINE=2 run_gate
check "a slow tree guard runs after the early floor, to its end past the deadline, and the rest alone is cut" '! grep -q guard "$G/floor.early" && [ -s "$T/floor-seen" ] && [ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 2 "'
# After a red floor the rest runs to its end (the deadline cuts it only behind a green one), so it does not sleep here.
set_case 0 0 4 0 1
LAND_GATE_DEADLINE=2 run_gate
check "its red refuses the gate" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
