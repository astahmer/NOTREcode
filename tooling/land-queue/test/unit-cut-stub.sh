#!/usr/bin/env bash
# unit-cut-stub.sh [<land-git.sh>|-] [<part>...]: the cached unit run and its plain rerun share one budget, and hide nothing (2026-12-23).
# A cached run cut off by its budget left no answer, so every file ran again plainly for up to 1800 s more; a file red in
# the cached run and green in the rerun passed the step without a word; and a red main already had excused a step whose
# other files never finished. Runs the real gates(), unit_tests and triage against a fake checkout, cache and vitest.
# Pass a path to check an older lander: the first version of unit_run fails cases 1 to 3. The parts share nothing, so
# unit-cut.test.ts runs them side by side; without one all run. One process answers a stub's lander calls (warm-lander.sh).
set -u
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
LG=${1:--}; [ "$LG" = - ] && LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
export REAL_NODE; REAL_NODE=$(command -v node)
. "$SETUPDIR/test/warm-lander.sh"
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
warm_lander_start "$T/lander" || exit 1
(warm_lander "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin"
printf 'guard.test.ts\n' >"$T/x/map/tree-guards.txt"
MAIN=$(git rev-parse HEAD)
# The cached run does what $T/cached says; the plain one takes $T/plain-seconds and fails the files named in $T/reds.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) echo '{"_tag":"Selected","files":["changed.test.ts","extra1.test.ts","guard.test.ts"],"added":["tree-guards"]}'; exit 0 ;;
  tooling/cache/main.ts) [ "\$2" = vitest ] && . "$T/cached"; exit 1 ;;
  --run) exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  *verdict-notes.ts) exit 0 ;;
  *rr.sh) exec bash "\$@" ;;
esac
exec "$REAL_NODE" "\$@"
EOF
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && exit 0
case "\$*" in *"--project system"*) exit 0 ;; esac
printf '%s\n' "\$*" >>"$T/vitest-runs"
sleep "\$(cat "$T/plain-seconds")"
: >"$T/plain-ended"
rc=0
for f in \$(printf '%s\n' "\$@" | grep '\.test\.ts\$'); do
  if grep -qx "\$f" "$T/reds"; then echo " FAIL  |unit| \$f > suite > holds"; rc=1; else echo " ✓ |unit| \$f (1 test) 3ms"; fi
done
exit "\$rc"
EOF
chmod +x "$T/bin/"*
run_gate() { # run_gate <budget seconds> <plain seconds> <cached script> [<red file>...] → GATERV, GATEFAIL, ELAPSED
  local budget=$1 t0; rm -rf "$G"/* "$T/vitest-runs" "$T/plain-ended" "$T/rc"; printf '%s\n' "$2" >"$T/plain-seconds"; printf '%s\n' "$3" >"$T/cached"; shift 3
  printf '%s\n' "$@" >"$T/reds"; : >"$T/vitest-runs"
  printf 'main %s 2026-12-19 08:47:00\nchecked *\nred guard.test.ts > suite > holds\n' "$MAIN" >"$T/x/known-reds.txt"
  t0=$(date +%s)
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G LAND_GATE_DEADLINE=0 bash -c '
    . "$1"; . "$3"; lander_quick
    MEMBERS=(one); TESTS=" changed.test.ts"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2; RUNTO=$2
    gates; r=$?; echo "RC=$r FAILGATE=${FAILGATE:-}" >"'"$T"'/rc"; echo "$SELECTNOTE" >"'"$T"'/note"; echo "$GATETIME" >"'"$T"'/gatetime"' _ "$LG" "$budget" "$WARM_LANDER_TEST/warm-lander.sh" >"$T/out" 2>&1 9>&-
  ELAPSED=$(( $(date +%s) - t0 ))
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=//p' "$T/rc")
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out ${ELAPSED}s"; cat "$T/out" "$G/tests.log" "$T/note"; echo "--- runs"; cat "$T/vitest-runs"; }
  return 0
}
red() { printf 'echo %s; exit 1' "'{\"hits\":0,\"failed\":[\"$1\"]}'"; }

if want budget; then
# 1. The cached run outlives its budget after naming a red main already has: nothing runs again, and that red does not excuse the rest.
run_gate 2 0 'echo " FAIL  |unit| guard.test.ts > suite > holds" >&2; sleep 12'
check "a cached run cut off by its budget runs nothing again" '[ ! -s "$T/vitest-runs" ]'
check "the cut-off refuses at tests, whatever red main excuses" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'
check "the log names the cut-off" 'grep -q "cut off" "$G/tests.log"'

# 2. The plain rerun gets what the first run left (at most 2 of its 5 s), not a budget of its own: it needs 3 s and never
# ends. Load only shortens what is left, so a busy host cannot turn this red.
run_gate 5 3 "sleep 3; $(red changed.test.ts)" changed.test.ts
check "both runs share one budget" '[ -s "$T/vitest-runs" ] && [ ! -e "$T/plain-ended" ]'
check "a rerun cut off refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ] && grep -q "cut off" "$G/tests.log"'

fi
if want flaky; then
# 3. Red in the cached run, green in the plain one: the gate passes and names the file.
run_gate 60 0 "$(red changed.test.ts)"
check "a red the rerun does not repeat passes" '[ "$GATERV" = 0 ]'
check "the note names it as flaky" 'grep -q "flaky, red then green in the plain rerun: changed.test.ts" "$T/note"'

# 4. Red in both: refused, and nobody calls it flaky.
run_gate 60 0 "$(red changed.test.ts)" changed.test.ts
check "a red in both runs refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'
check "it is not named flaky" '! grep -q "red then green" "$T/note"'

fi
if want lost; then
# 4b. A shard helper that stopped leads the verdict of a gate that lands and of one that is refused, and only of its own
# gate. Two gates of 2026-12-24 lost every helper before its first test and read like any other.
LOST='mkdir -p "$G/shards"; printf "helper lost: emi after 0 files (git log exited 128)\nhelper lost: cachyos after 3 files (Killed)\n" >"$G/shards/lost.note"'
SAYS='(helper lost: emi after 0 files (git log exited 128); helper lost: cachyos after 3 files (Killed); install'
run_gate 60 0 "$(red changed.test.ts)"
check "no helper lost: the verdict names none" '[ -s "$T/gatetime" ] && ! grep -q "helper lost" "$T/gatetime"'
run_gate 60 0 "$LOST; $(red changed.test.ts)"
check "a gate that passes leads with the helpers it lost" '[ "$GATERV" = 0 ] && grep -qF "$SAYS" "$T/gatetime"'
run_gate 60 0 "$LOST; $(red changed.test.ts)" changed.test.ts
check "a refused gate leads with them too" '[ "$GATERV" != 0 ] && grep -qF "$SAYS" "$T/gatetime"'

fi
if want unseen; then
# 4c. A file whose child process or native module hides its reads keeps no pass, so it runs in every gate that selects it:
# the note counts those files once each, over the gate's own run and its helpers', and says nothing when there are none.
UNSEEN='"unseen":[{"file":"changed.test.ts","millis":1400},{"file":"extra1.test.ts","millis":800}]'
AWAY='mkdir -p "$G/shards"; printf "%s\n" "{\"unseen\":[{\"file\":\"extra1.test.ts\",\"millis\":800},{\"file\":\"extra2.test.ts\",\"millis\":3000}]}" >"$G/shards/1.log"'
run_gate 60 0 "$AWAY; echo '{\"hits\":0,\"failed\":[],$UNSEEN}'; exit 0"
check "the note counts the files with no pass to keep and their seconds" '[ "$GATERV" = 0 ] && grep -qF "; 3 file(s) ran with no pass to keep (child process or native module), 5 s of test time" "$T/note"'
run_gate 60 0 "echo '{\"hits\":0,\"failed\":[],\"unseen\":[]}'; exit 0"
check "with none the note is silent" '[ "$GATERV" = 0 ] && [ -s "$T/note" ] && ! grep -q "no pass to keep" "$T/note"'

fi
if want triage; then
# 5. The triage of a cut-off step keeps LAND_TRIAGE_MAX and books its seconds: no rerun alone outlives the cap, and the
# system triage after it finds the cap used and starts no rerun. A triage that returned at the cut-off booked nothing.
rm -rf "$G"/*; : >"$T/reran"; : >"$T/vitest-runs"; echo 0 >"$T/plain-seconds"
printf 'main %s 2026-12-19 08:47:00\nchecked *\n' "$MAIN" >"$T/x/known-reds.txt"
printf '#!/usr/bin/env bash\necho "$*" >>"%s"\nexec sleep 60\n' "$T/reran" >"$T/bin/rr.sh"
for n in tests system; do printf '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  |%s| changed.test.ts > suite > holds\n Test Files  1 failed\n' "$n" >"$G/$n.log"; echo 1 >"$G/$n.rc"; done
echo "tests: cut off: planted" >"$G/unit.cut"
PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G LAND_TRIAGE_MAX=1 bash -c '
  . "$1"; . "$3"; lander_quick; MEMBERS=(one); TESTS=""; TESTNOTE=""; RERUN_ALONE=$2
  triage tests; echo "$TRIAGE_SPENT" >"$G/spent"; triage system; echo "$TESTNOTE" >"$G/note"' _ "$LG" "$T/bin/rr.sh" "$WARM_LANDER_TEST/warm-lander.sh" >"$T/out" 2>&1 9>&-
[ "${STUB_DEBUG:-0}" = 1 ] && { cat "$T/out" "$G/note" "$G/spent" "$T/reran"; }
check "a cut-off step's triage ends at the cap and names both" 'grep -q "tests: .*cap on triage (LAND_TRIAGE_MAX).*changed.test.ts.*tests: cut off" "$G/note" && grep -q "tests: cut off: planted" "$G/note"'
check "it books the seconds it took" '[ "$(cat "$G/spent")" -ge 1 ] && [ "$(cat "$G/spent")" = "$(cat "$G/tests.triage.secs")" ]'
check "the next step's triage has none left and reruns nothing" '[ "$(grep -c . "$T/reran")" -le 1 ] && [ ! -s "$T/vitest-runs" ] && [ -e "$G/system.untriaged" ]'
check "neither step is excused" '[ "$(cat "$G/tests.rc")" = 1 ] && [ "$(cat "$G/system.rc")" = 1 ]'

fi
[ "$fail" -gt 0 ] && { echo "--- out"; tail -40 "$T/out"; echo "--- runs"; cat "$T/vitest-runs"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
