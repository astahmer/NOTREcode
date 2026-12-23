#!/usr/bin/env bash
# flake-shadow-stub.sh [<land-git.sh>]: F1's decision is wired into `triage`, shadow only (2026-12-14). The gate's own
# vitest run and the rerun each leave vitest's JSON report (`--reporter=json --outputFile.json`), triage puts that pair to
# flake-decision-main.ts and logs the verdict beside the gate's own flaky=N in the note and select.note; the gate's rc,
# refusal and ledger do not read it, so a wrong answer costs nothing until the wiring is proven. The decision CLI is
# stubbed (`LAND_FLAKE_DECISION`) so the checks are the call, its arguments, and the note it leaves.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p apps && : >apps/flaky.test.ts && printf 'base\n' >README && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map"
ID='apps/flaky.test.ts > flakes under load'
# The rerun stub: RR_PASS=1 passes alone (a flake), else it fails with the same file id (a real red).
cat >"$T/rr.sh" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$T/rr.called"
if [ "\${RR_PASS:-1}" = 1 ]; then printf ' Test Files  1 passed (1)\n' >"\$2"; exit 0; fi
printf '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  %s > flakes under load 42ms\n' "\${3:-apps/flaky.test.ts}" >"\$2"
exit 1
EOF
chmod +x "$T/rr.sh"
# `triage` calls `node "$RERUN_ALONE"`: the stub rerun is a shell script, everything else goes to the real node.
mkdir -p "$T/bin"
printf '#!/usr/bin/env bash\ncase "${1:-}" in *rr.sh) exec bash "$@" ;; esac\nexec %q "$@"\n' "$(command -v node)" >"$T/bin/node"
chmod +x "$T/bin/node"
# The decision CLI stub: records its call and answers one verdict, refused or waived by DECIDE_RC.
cat >"$T/decide.js" <<EOF
const fs = require('node:fs')
fs.appendFileSync('$T/decide.called', process.argv.slice(2).join(' ') + '\\n')
console.log('waived-rerun 1234abcd apps/flaky.test.ts > flakes under load')
console.log('verdict=waived')
process.exit(Number(process.env.DECIDE_RC ?? 0))
EOF
chmod +x "$T/decide.js"
run_triage() { # run_triage <gate> <line's own test files>; TRIAGE_RC, TRIAGE_NOTE, TRIAGE_SELECT
  : >"$T/rr.called"; : >"$T/select.note"
  export RR_PASS=${RR_PASS:-1} DECIDE_RC=${DECIDE_RC:-0}
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G TRIAGE_GATE=$1 TRIAGE_TESTS=$2 LAND_FLAKE_DECISION=$T/decide.js bash -c '
    . "$1"
    MEMBERS=(one); TESTS=$TRIAGE_TESTS; RERUN_ALONE='"$T"'/rr.sh; TESTNOTE=""
    known_reds_start() { :; }; known_reds_read() { :; }
    printf "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  apps/flaky.test.ts > flakes under load 42ms\n" >"$G/$TRIAGE_GATE.log"
    triage "$TRIAGE_GATE"
    printf "%s\n" "$TESTNOTE" >"'"$T"'/note"
  ' _ "$LG" >"$T/out" 2>&1
  TRIAGE_RC=$(cat "$G/tests.rc" 2>/dev/null)
  TRIAGE_NOTE=$(cat "$T/note" 2>/dev/null)
  TRIAGE_SELECT=$(cat "$G/select.note" 2>/dev/null)
}
# The gate's own run and the rerun each leave a vitest JSON report beside their log.
reset() { rm -f "$G"/tests* "$G"/system*; : >"$G/reds.main"; : >"$T/decide.called"; : >"$T/x/flakes.txt"; }
first_json() { printf '{"testResults":[{"name":"%s/apps/flaky.test.ts","status":"failed","assertionResults":[{"fullName":"flakes under load","status":"failed","failureMessages":["expected 1 to be 2\\n    at apps/flaky.test.ts:9:3"]}]}]}\n' "$W" >"$G/$1.vitest.json"; }
retry_json() { printf '{"testResults":[{"name":"%s/apps/flaky.test.ts","status":"passed","assertionResults":[]}]}\n' "$W" >"$G/tests-rerun.vitest.json"; }
run_with_pair() { reset; first_json tests; retry_json; run_triage tests ""; }

# 1. A failing gate with both reports: the decision CLI gets the pair, and its verdict rides the note.
run_with_pair
check "triage puts the gate's run and the rerun to flake-decision-main.ts" 'grep -q "decide --kind tests --first $G/tests.vitest.json --retry $G/tests-rerun.vitest.json --quarantine tooling/quarantine/quarantine.json" "$T/decide.called"'
check "the verdict lands in the note beside the gate's flaky count" 'case $TRIAGE_NOTE in *flake-shadow*waived-rerun*"verdict=waived"*"FLAKY 1"*) true ;; *) false ;; esac'
check "select.note keeps the same shadow line" 'grep -q "tests flake-shadow waived-rerun" "$G/select.note"'
check "shadow decides nothing: the rerun alone still makes the flake and the gate passes" '[ "$TRIAGE_RC" = 0 ] && [ "$(wc -l <"$T/x/flakes.txt" | tr -d " ")" = 1 ]'

# 2. A refused rerun: the CLI's refusing exit changes no rc, and the note still carries the answer.
RR_PASS=0 DECIDE_RC=1 run_with_pair
check "a refusing verdict changes no gate rc and still logs" '[ ! -e "$G/tests.rc" ] && case $TRIAGE_NOTE in *flake-shadow*waived*) true ;; *) false ;; esac'

# 3. No first report (sharded or cache-served run): the shadow says why, calls nothing, and the gate is unchanged.
reset; retry_json; run_triage tests ""
check "a run that wrote no vitest JSON skips the decision and says so" 'case $TRIAGE_NOTE in *"flake-shadow skipped: the tests run wrote no vitest JSON"*) true ;; *) false ;; esac'
check "nothing was called and the flake still landed" '[ ! -s "$T/decide.called" ] && [ "$TRIAGE_RC" = 0 ]'

# 4. No retry report (a rerun-alone run, which ships a log only): the first report alone is still put to the CLI.
reset; first_json tests; run_triage tests ""
check "the first report alone is still decided (no --retry)" 'grep -q "decide --kind tests --first $G/tests.vitest.json --quarantine" "$T/decide.called" && ! grep -q -- "--retry" "$T/decide.called"'

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- note"; cat "$T/note"; echo "--- calls"; cat "$T/decide.called" 2>/dev/null; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
