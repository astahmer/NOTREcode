#!/usr/bin/env bash
# known-flake-stub.sh [<land-git.sh>]: a new red whose id is already in flakes.txt is a flake without the rerun (2026-12-13,
# owner cut 9: a batch lands in 5 min; the rerun cost 30-120 s inside the gate, 82 events in three days and 14 refusals
# carrying flaky>0). The rerun stays the answer for a red nobody recorded yet, for a row older than LAND_FLAKE_DAYS, and
# for a test file the line itself edited or a tree guard (floor.files); and every flake is rewritten to flakes.txt with today's line, so it still gets
# fixed or quarantined. Runs the real `triage` against a fake checkout, so the rerun stub says whether it was called.
# Pass a path to check an older lander: against the pre-cut script every "no rerun" case fails.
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
FLAKES=$T/x/flakes.txt
ID='apps/flaky.test.ts > flakes under load'
# The rerun stub: RR_PASS=1 passes alone (a flake), else it fails with the same file id (a real red).
cat >"$T/rr.sh" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$T/rr.called"
if [ "\${RR_PASS:-1}" = 1 ]; then
  printf ' Test Files  1 passed (1)\n' >"\$2"
  printf 'RERAN lander\n'
  exit 0
fi
printf '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  %s > flakes under load 42ms\n' "\${3:-apps/flaky.test.ts}" >"\$2"
exit 1
EOF
chmod +x "$T/rr.sh"
# `triage` calls `node "$RERUN_ALONE"`: the stub rerun is a shell script, everything else goes to the real node.
mkdir -p "$T/bin"
printf '#!/usr/bin/env bash\ncase "${1:-}" in *rr.sh) exec bash "$@" ;; esac\nexec %q "$@"\n' "$(command -v node)" >"$T/bin/node"
chmod +x "$T/bin/node"
day() { date -v-"$1"d '+%F' 2>/dev/null || date -d "$1 days ago" '+%F'; }
flake_row() { printf '%s 12:00:00 line=l-old %s\n' "$1" "$ID"; }
run_triage() { # run_triage <gate> <line's own test files>; TRIAGE_RC, TRIAGE_NOTE
  : >"$T/rr.called"
  export RR_PASS=${RR_PASS:-1}
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G TRIAGE_GATE=$1 TRIAGE_TESTS=$2 bash -c '
    . "$1"
    MEMBERS=(one); TESTS=$TRIAGE_TESTS; RERUN_ALONE='"$T"'/rr.sh; TESTNOTE=""
    known_reds_start() { :; }; known_reds_read() { :; }
    : >"$G/reds.main"; rm -f "$G"/tests.* "$G"/system.*
    printf "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  apps/flaky.test.ts > flakes under load 42ms\n" >"$G/$TRIAGE_GATE.log"
    triage "$TRIAGE_GATE"
    printf "%s\n" "$TESTNOTE" >"'"$T"'/note"
  ' _ "$LG" >"$T/out" 2>&1
  TRIAGE_RC=$(cat "$G/tests.rc" 2>/dev/null; cat "$G/system.rc" 2>/dev/null)
  TRIAGE_NOTE=$(cat "$T/note" 2>/dev/null)
}
known_rows() { : >"$FLAKES"; flake_row "$(day 1)" >"$FLAKES"; }

# 1. A recorded flake, in a file the line did not touch: no rerun, the gate passes, the flake is rewritten for today.
known_rows; run_triage tests ""
check "a recorded flake costs no rerun" '[ ! -s "$T/rr.called" ]'
check "a recorded flake passes the gate" '[ "$TRIAGE_RC" = 0 ]'
check "the verdict says the flake was known, not rerun" 'echo "$TRIAGE_NOTE" | grep -q "known flake(s) in flakes.txt, no rerun"'
check "the flake is rewritten with today's line" '[ "$(grep -c "line=one $ID" "$FLAKES")" = 1 ]'
check "nothing is left as a new red" '[ ! -s "$G/tests.new" ]'
check "the gate names the known flake as FLAKY" 'echo "$TRIAGE_NOTE" | grep -q "FLAKY 1 known in flakes.txt, not rerun"'

# 2. The line edited that test file: what flakes there is the line's, so the rerun stays.
known_rows; run_triage tests apps/flaky.test.ts
check "a test file the line edited still reruns" '[ -s "$T/rr.called" ] && grep -q "apps/flaky.test.ts" "$T/rr.called"'

# 3. A row older than LAND_FLAKE_DAYS: no record of this flake recently enough, so the rerun stays.
: >"$FLAKES"; flake_row "$(day 10)" >"$FLAKES"; run_triage tests ""
check "a flake row older than the window still reruns" '[ -s "$T/rr.called" ]'

# 4. A red nobody recorded: unchanged behaviour, rerun once and a second failure refuses.
: >"$FLAKES"; RR_PASS=0 run_triage tests ""; RR_PASS=1
check "an unrecorded red still reruns" '[ -s "$T/rr.called" ]'
check "an unrecorded red that fails alone refuses" '[ "$TRIAGE_RC" != 0 ] && [ -s "$G/tests.new" ]'

# 5. LAND_KNOWN_FLAKES=off restores rerun-always.
known_rows; LAND_KNOWN_FLAKES=off run_triage tests ""
check "LAND_KNOWN_FLAKES=off reruns a recorded flake" '[ -s "$T/rr.called" ]'

# 6. The system gate reads the same log: a recorded system flake passes without a rerun.
known_rows; run_triage system ""
check "a recorded system flake costs no rerun" '[ ! -s "$T/rr.called" ] && [ "$TRIAGE_RC" = 0 ]'

# 7. A tree guard (the gate's floor.files) reads every file a line can change: a line that drops a linked file turns it red
# for good, so a recorded row is no proof of a flake there. It reruns, and a red that fails alone refuses.
known_rows; printf 'apps/flaky.test.ts\n' >"$G/floor.files"; RR_PASS=0 run_triage tests ""; RR_PASS=1; rm -f "$G/floor.files"
check "a recorded flake in a tree guard still reruns" '[ -s "$T/rr.called" ]'
check "a tree guard red that fails alone refuses" '[ "$TRIAGE_RC" != 0 ] && [ -s "$G/tests.new" ]'

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- note"; cat "$T/note"; echo "--- flakes"; cat "$FLAKES"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
