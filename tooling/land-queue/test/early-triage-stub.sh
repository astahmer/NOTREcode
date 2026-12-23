#!/usr/bin/env bash
# early-triage-stub.sh [<land-git.sh>|-] [<case>...]: a red floor is triaged while the rest of the selection runs, and only a new red that
# failed again alone on two hosts ends the gate there (2026-12-23: 3156 knew its reds 131 s into the step and refused
# 150 s later). A red main already has, or one that passes alone, stops nothing and hides nothing (#2044). Runs the real
# gates() against a fake checkout, selector, shard and vitest; the rest waits for a file this stub writes, never a clock.
# Each case is one whole gate, so the test runs the eight side by side. One process answers a stub's lander calls
# (warm-lander.sh); case 3 starts Node for each triage call.
set -u
LG=${1:--}; [ "$LG" = - ] && LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
CASES=" ${*:2} "; [ "$CASES" = "  " ] && CASES=" 1 2 3 4 5 6 7 8 "
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
export REAL_NODE; REAL_NODE=$(command -v node)
. "$SETUPDIR/test/warm-lander.sh"
T=$(mktemp -d) || exit 1
trap 'touch "$T/go.rest" "$T/go.system" "$T/go.alone"; rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
until_ok() { local n=$(($1 * 10)); while [ "$n" -gt 0 ]; do eval "$2" && return 0; warm_pause; n=$((n - 1)); done; return 1; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates T
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line packages/sdk/test
for f in tooling/land-queue/gates-main.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
READER=packages/sdk/test/codegen.test.ts
for f in guard.test.ts changed.test.ts extra1.test.ts extra2.test.ts $READER; do echo "// $f" >"$f"; done
# The shard: another host's running batch already finished extra1 red, and extra2 has no answer until go.rest.
cat >tooling/land-shard/shard-unit.ts <<'EOF'
// SHARD_LOCAL_AFTER: this shard can wait.
import fs from 'node:fs'
const out = process.argv[3]
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(`${out}/box.log`, '')
fs.writeFileSync(`${out}/box.log.batch`, '\n RUN  v5\n\n ❯ |unit| extra1.test.ts (1 test | 1 failed) 3ms\n   × holds 3ms\n')
fs.writeFileSync(`${process.env.T}/rest.pid`, String(process.pid))
const wait = setInterval(() => {
  if (!fs.existsSync(`${process.env.T}/go.rest`)) return
  clearInterval(wait)
  fs.writeFileSync(`${out}/tests.log`, ' ✓ |unit| extra1.test.ts (1 test) 3ms\n ✓ |unit| extra2.test.ts (1 test) 3ms\n Test Files  2 passed (2)\n')
}, 50)
EOF
git add -A && git commit -qm base
git clone -q --bare "$W" "$T/origin.git" && git remote add origin "$T/origin.git" && git fetch -q origin || exit 1
warm_lander_start "$T/lander" || exit 1
(warm_lander "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin"
printf 'guard.test.ts\n' >"$T/x/map/tree-guards.txt"
MAIN=$(git rev-parse HEAD)
fake_command "$T/bin" node <<EOF
case "\$1" in
  tooling/test-select/main.ts) echo '{"_tag":"Selected","files":["changed.test.ts","extra1.test.ts","extra2.test.ts","guard.test.ts","$READER"],"added":["tree-guards"]}'; exit 0 ;;
  tooling/cache/main.ts) exit 1 ;;
  --run) case "\$2" in "\$(cat "$T/red.step")") exit 1 ;; lint) while [ -e "$T/hold.lint" ]; do sleep 0.1; done; exit "\$(cat "$T/lint.rc")" ;; esac; exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  */rr.sh) exec bash "\$@" ;;
esac
exec "$REAL_NODE" "\$@"
EOF
# The rerun alone: says it ran, waits for go.alone, fails what red.alone lists, and names the hosts it ran on. Whether it
# may ship is read after that wait, as rerun-alone.ts waits for it: the gate says so while this rerun starts.
cat >"$T/rr.sh" <<'EOF'
out=$2; shift 2; echo "$*" >>"$T/reruns"
while [ ! -e "$T/go.alone" ]; do sleep 0.1; done
(IFS=:; for over in $RERUN_SHARDS_OVER; do [ -e "$over" ] && echo free; done; true) >"$T/folder"
rc=0; for f in "$@"; do grep -qx "$f" "$T/red.alone" && { [ $rc = 1 ] || echo "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯"; echo " FAIL  |unit| $f > suite > holds"; rc=1; }; done >"$out"
grep -q FAIL "$out" && rc=1
echo " Test Files  done" >>"$out"; echo "RERAN $(cat "$T/hosts")"; exit $rc
EOF
fake_command "$T/bin" pnpm <<'EOF'
[ "$1" = install ] && exit 0
case "$*" in *"--project system"*) echo $$ >"$T/system.pid"; while [ ! -e "$T/go.system" ]; do sleep 0.1; done; exit 0 ;; esac
printf '%s\n' "$*" >>"$T/vitest-runs"
case "$*" in *extra2.test.ts*) echo $$ >"$T/rest.pid"; while [ ! -e "$T/go.rest" ]; do sleep 0.1; done ;; esac
rc=0
for f in $(printf '%s\n' "$@" | grep '\.test\.ts$'); do
  if grep -qx "$f" "$T/reds" && [ ! -e "$T/repaired" ]; then [ $rc = 1 ] || echo "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯"; echo " FAIL  |unit| $f > suite > holds"; rc=1; else echo " ✓ |unit| $f (1 test) 3ms"; fi
done
echo " Test Files  done"; exit "$rc"
EOF
fake_timeout "$T/bin" "$LG" || exit 1
# begin <red files> / <red alone> / <hosts of the rerun>: a gate in the background; every wait stays shut but go.alone,
# and that one too with HOLD_ALONE=1.
begin() {
  rm -rf "$G"/* "$T"/go.* "$T"/*.pid "$T/vitest-runs" "$T/reruns" "$T/rc" "$T/x/flakes.txt" "$T/hold.lint" "$T/repaired"
  printf '%s\n' $1 >"$T/reds"; printf '%s\n' $2 >"$T/red.alone"; echo "$3" >"$T/hosts"; [ -n "${HOLD_ALONE:-}" ] || touch "$T/go.alone"
  echo "${RED_STEP:-none}" >"$T/red.step"; echo "${LINT_RC:-0}" >"$T/lint.rc"; [ -z "${HOLD_LINT:-}" ] || : >"$T/hold.lint"
  printf '%s' "${RESULTS:-}" >"$T/x/map/results.json"
  printf 'main %s 2026-12-23 08:47:00\nchecked *\nred guard.test.ts > suite > holds\n' "$MAIN" >"$T/x/known-reds.txt"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G LAND_GATE_DEADLINE=0 LAND_RERUN_ALONE=$T/rr.sh bash -c '
    . "$1"; . "$2"; lander_quick
    MEMBERS=(one); TESTS=" changed.test.ts '"$READER"'"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD='"${NO_SHARD:-1}"'; MAX_WORKERS=2
    gates; r=$?; echo "RC=$r FAILGATE=${FAILGATE:-} REDS=${REDS:-} STEPS=$(regate_rerun_steps)" >"$T/rc.tmp"; echo "$FAILLINE $GATETIME $TESTNOTE" >"$T/said"; mv "$T/rc.tmp" "$T/rc"' _ "$LG" "$WARM_LANDER_TEST/warm-lander.sh" >"$T/out" 2>&1 9>&- &
  GATE=$!
}
# A bound for a gate that hangs, never a time a gate has to beat: the vitest limit is 120 s.
ended() { until_ok "${1:-90}" '[ -e "$T/rc" ]' && wait "$GATE"; }
finish() { touch "$T/go.rest" "$T/go.system"; ended; }
landed() { grep -q '^RC=0 ' "$T/rc"; }
gone() { local st; st=$(ps -o stat= -p "$1" 2>/dev/null); case $st in '' | Z*) return 0 ;; esac; return 1; }

# 1. A new red of the floor, confirmed: the gate ends with the rest and the system step still shut.
case_1() {
  HOLD_ALONE=1 RED_STEP=fmt:check begin changed.test.ts changed.test.ts mac,box
  until_ok 40 '[ -s "$T/rest.pid" ] && [ -s "$T/system.pid" ]'; touch "$T/go.alone"
  check "a confirmed new red of the floor refuses without the rest" 'ended && grep -q "REDS=fmt,tests" "$T/rc" && [ -e "$G/tests.refused" ]'
  check "it names that red, where it reran, and that it stopped there" 'grep -q "changed.test.ts.*reran alone on mac,box" "$T/said" && grep -q "stopped at the floor.s new red" "$T/said"'
  check "it says first that this is not every red, and names what did not run" 'grep -q "s (.*stopped early, NOT every red: [1-9][0-9]* unit file(s) did not run (.*extra2.test.ts" "$T/said" && grep -q "the system files did not finish" "$T/said" && grep -qx extra2.test.ts "$G/tests.notrun" && ! grep -q changed.test.ts "$G/tests.notrun"'
  check "the rest and the system step it had started are gone" '[ -s "$T/rest.pid" ] && [ -s "$T/system.pid" ] && gone "$(cat "$T/rest.pid")" && gone "$(cat "$T/system.pid")"'
  check "the red reran once, not again at the end" '[ "$(cat "$T/reruns")" = changed.test.ts ]'
  check "the rerun may ship to a host: no shard of this gate uses its folder" '[ "$(cat "$T/folder")" = free ]'
  check "the next gate of the line is a whole one" 'grep -q "STEPS=.*,rest" "$T/rc"'
  finish
}

# 2. #2044: main's red in the floor stops nothing, and the rest's new red still refuses.
case_2() {
  begin "guard.test.ts extra1.test.ts" extra1.test.ts mac,box
  check "main's red in the floor is triaged while the rest runs, and lets it run" 'until_ok 40 "[ -e $G/floor.triaged ]" && until_ok 20 "[ -s $T/rest.pid ]" && [ ! -e "$G/tests.refused" ] && ! gone "$(cat "$T/rest.pid")"'
  finish
  check "the new red of the rest refuses, alone" 'grep -q "FAILGATE=tests" "$T/rc" && [ "$(cat "$G/tests.new")" = "extra1.test.ts > suite > holds" ]'
}

# 3. Main's red alone. Its triage calls each start Node here, as every call of a real gate does.
case_3() {
  export WARM_LANDER_FRESH='triage-*'
  begin guard.test.ts "" mac,box; finish
  check "main's red alone lands without a rerun, the rest having run" 'landed && [ ! -e "$T/reruns" ] && grep -q extra2.test.ts "$T/vitest-runs" && [ "$(ls "$T/lander" | grep -c "^triage-.*fresh$")" = 5 ]'
}

# 4. A flaky red of the floor: it passes alone, the rest goes on, and nothing asks for it again.
case_4() {
  begin changed.test.ts "" mac; until_ok 40 '[ -e "$G/floor.triaged" ]'; finish
  check "a floor red that passes alone lands" 'landed && [ ! -e "$G/tests.refused" ]'
  check "it reran once and is recorded once" '[ "$(grep -c . "$T/reruns")" = 1 ] && [ "$(grep -c "changed.test.ts" "$T/x/flakes.txt")" = 1 ]'
}

# 5. Only one host saw it fail again: beside a running rest that is not enough to stop it, and the usual triage decides.
case_5() {
  begin changed.test.ts changed.test.ts mac; until_ok 40 '[ -e "$G/floor.triaged" ]'
  check "one host's word does not end the rest" '[ ! -e "$G/floor.refuses" ] && [ ! -e "$T/rc" ]'
  finish
  check "the triage after the rest still refuses it" 'grep -q "FAILGATE=tests" "$T/rc" && [ "$(grep -c . "$T/reruns")" = 2 ]'
}

# 6. A red that only reads a generated file is the repair's: ending the rest for it would land a line whose rest never ran.
case_6() {
  RED_STEP=regen begin $READER $READER mac,box; until_ok 40 '[ -e "$G/floor.triaged" ]'
  check "a generated file's reader does not end the rest" '[ ! -e "$G/floor.refuses" ] && [ ! -e "$T/rc" ]'
  echo none >"$T/red.step"; finish
  check "the rest ran before the line's verdict" 'grep -q extra2.test.ts "$T/vitest-runs" && [ ! -e "$G/tests.refused" ]'
}

# 7. Sharded: the other hosts' run ends too, and a red it had finished is named, not lost.
case_7() {
  SHARDED='{"projects":{"unit":{"files":{"extra1.test.ts":{"duration":5000000},"extra2.test.ts":{"duration":5000000}}}}}'
  RESULTS=$SHARDED NO_SHARD=0 HOLD_ALONE=1 begin changed.test.ts changed.test.ts mac,box; until_ok 40 '[ -s "$T/rest.pid" ]'; touch "$T/go.alone"; ended
  check "the rerun waits for a shard: the folders are in use" '[ -e "$T/folder" ] && [ ! -s "$T/folder" ]'
  check "the shards end with the refusal" '[ -e "$G/tests.refused" ] && [ -s "$T/rest.pid" ] && gone "$(cat "$T/rest.pid")"'
  check "a red the shard had finished is named as not rerun" 'grep -q "also red, not rerun: extra1.test.ts" "$T/said"'
  check "the next gate's floor gets both reds, the refusal only the confirmed one" 'grep -q extra1 "$G/tests.failing" && grep -q changed "$G/tests.failing" && [ "$(cat "$G/tests.new")" = "changed.test.ts > suite > holds" ]'
  finish
}

# 8. Lint turns red while the rerun alone runs: the line is refused anyway, so the rerun ends and the rest answers.
case_8() {
  HOLD_LINT=1 LINT_RC=1 HOLD_ALONE=1 begin changed.test.ts changed.test.ts mac,box; until_ok 40 '[ -s "$T/reruns" ]'; rm -f "$T/hold.lint"
  check "a lint red ends the early triage" 'until_ok 20 "[ -e $G/floor.triaged ]" && [ ! -e "$G/floor.refuses" ]'
  finish
  check "the refusal names lint and the red" 'grep -q "REDS=lint,tests" "$T/rc"'
}

for n in $CASES; do "case_$n"; done

[ "$fail" -gt 0 ] && { echo "--- out"; tail -40 "$T/out"; echo "--- said"; cat "$T/said"; echo "--- triage"; cat "$G/floor-triage.log"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
