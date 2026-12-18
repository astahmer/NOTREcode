#!/usr/bin/env bash
# triage-skip-stub.sh [<land-git.sh>]: a gate already red at typecheck or lint reruns no test red (2026-12-17). 9 of the
# last 15 gates that reran reds alone were refused at typecheck or lint anyway, 38-307 s each (1 166 s in all). Runs the
# real `triage_skip_step`, `known_reds` and `triage` against a fake checkout; the rerun and worktree stubs say whether
# they were called. Pass a path to check an older lander: against the pre-skip script the "no rerun" cases fail.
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
printf 'base\n' >README && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map"
cat >"$T/rr.sh" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$T/rr.called"
printf ' FAIL  apps/red.test.ts > stays red 42ms\n' >"\$2"
printf 'RERAN lander\n'
exit 1
EOF
chmod +x "$T/rr.sh"
# `triage` calls `node "$RERUN_ALONE"`: the stub rerun is a shell script, everything else goes to the real node.
mkdir -p "$T/bin"
printf '#!/usr/bin/env bash\ncase "${1:-}" in *rr.sh) exec bash "$@" ;; esac\nexec %q "$@"\n' "$(command -v node)" >"$T/bin/node"
chmod +x "$T/bin/node"
run() { # run <typecheck rc> <lint rc> [LAND_TRIAGE_SKIP]: SKIP, RC, NOTE, and the rr.called / worktree.called files
  : >"$T/rr.called"; : >"$T/worktree.called"; : >"$T/x/known-reds.txt"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G TC=$1 LI=$2 LAND_TRIAGE_SKIP=${3:-} bash -c '
    . "$1"
    MEMBERS=(one); TESTS=""; RERUN_ALONE='"$T"'/rr.sh; TESTNOTE=""
    record_answer() { for f in "$@"; do echo "unknown $f"; done; }
    ensure_worktree() { echo called >>"'"$T"'/worktree.called"; return 1; }
    rm -f "$G"/tests.* "$G"/typecheck.* "$G"/lint.*; : >"$G/reds.main"
    echo "$TC" >"$G/typecheck.rc"; echo "$LI" >"$G/lint.rc"; echo 1 >"$G/tests.rc"
    printf " FAIL  apps/red.test.ts > stays red 42ms\n" >"$G/tests.log"
    TRIAGE_SKIP=$(triage_skip_step)
    printf "SKIP=%s\n" "$TRIAGE_SKIP"
    triage tests
    printf "%s\n" "$TESTNOTE" >"'"$T"'/note"
  ' _ "$LG" >"$T/out" 2>&1
  SKIP=$(sed -n 's/^SKIP=//p' "$T/out"); NOTE=$(cat "$T/note" 2>/dev/null); RC=$(cat "$G/tests.rc" 2>/dev/null)
}

# 1. Lint red: no rerun alone, no main worktree rerun; the test red still refuses and the note says why it was not rerun.
run 0 1
check "a lint red names lint as the skip" '[ "$SKIP" = lint ]'
check "a lint red skips the rerun alone" '[ ! -s "$T/rr.called" ]'
check "a lint red skips the main worktree rerun" '[ ! -s "$T/worktree.called" ]'
check "the test red still refuses" '[ "$RC" != 0 ] && [ -s "$G/tests.new" ]'
check "the note says the red was not rerun and why" 'echo "$NOTE" | grep -q "1 red(s) not rerun alone, lint refuses the line anyway"'

# 2. Typecheck red wins the name: it is the first step the refusal names.
run 2 1
check "a typecheck red is the skip" '[ "$SKIP" = typecheck ] && [ ! -s "$T/rr.called" ]'

# 3. A killed lint is the host's, not the line's: the reruns stay.
run 0 1; : >"$G/lint.killed"
check "a killed lint does not skip" 'SKIP=$(PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c ". \"\$1\"; triage_skip_step" _ "$LG"); [ -z "$SKIP" ]'
rm -f "$G/lint.killed"

# 4. Typecheck and lint green (fmt or regen red is repaired, not refused): the red reruns as before.
run 0 0
check "green typecheck and lint keep the rerun" '[ -z "$SKIP" ] && [ -s "$T/rr.called" ] && [ -s "$T/worktree.called" ]'

# 5. LAND_TRIAGE_SKIP=off reruns every time.
run 0 1 off
check "LAND_TRIAGE_SKIP=off keeps the rerun" '[ -z "$SKIP" ] && [ -s "$T/rr.called" ]'

[ "$fail" -gt 0 ] && { echo "--- out"; cat "$T/out"; }
echo "triage-skip-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
