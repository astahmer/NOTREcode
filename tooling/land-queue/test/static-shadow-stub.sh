#!/usr/bin/env bash
# static-shadow-stub.sh [<land-git.sh>]: the gate's static steps get M3's answer logged beside their own verdict, and
# that answer never changes the gate (shadow): a red step stays red, the step's own rc is untouched, and rc 3 (unknown)
# keeps today's behaviour. Takes `static_shadow` and `red_line` out of land-git.sh, points them at a fake gated tree whose
# `node` prints a canned decision, and asks each case. Against the script before this change neither function knows M3.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q -b main "$T/repo" && printf 'x\n' >"$T/repo/x" && git -C "$T/repo" add -A && git -C "$T/repo" commit -q -m one
git -C "$T/repo" update-ref refs/remotes/origin/main HEAD
# The gated tree: the shadow's helper exists there (never beside land-git.sh, which deploy ships alone).
W=$T/wt; G=$T/gates; mkdir -p "$W/tooling/land-queue" "$G" "$T/bin"
: >"$W/tooling/land-queue/static-diff-main.ts"
cat >"$T/bin/node" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *'--step lint'*) echo "static-diff lint: pass — 0 new, 1 resolved, 0 same"; exit 0 ;;
  *'--step typecheck'*) echo "static-diff typecheck: unknown — no base-status record for the base"; exit 3 ;;
  *'--step features'*) echo "static-diff features: refuse — 1 new, 0 resolved, 0 same"; exit 1 ;;
esac
exit 2
EOF
chmod +x "$T/bin/node"
R=$T/repo; STATE=$T/state; BASE=origin/main
sed -n '/^static_shadow() {/,/^}/p' "$LG" >"$T/functions.sh"
grep '^red_line() {' "$LG" >>"$T/functions.sh"
# red_line asks the lander CLI next to the script under test, on the real node (the fake one answers static_shadow only).
REAL_NODE=$(command -v node); LANDER=$(cd "$(dirname "$LG")/../.." && pwd)/plugins/integration-queue/src/lander-main.ts
lander() { "$REAL_NODE" "$LANDER" "$@"; }
helper() { echo "$W/tooling/land-queue/static-diff-main.ts"; }
# shellcheck disable=SC1091
. "$T/functions.sh"
printf 'lint: 1 of 1 steps red: oxlint.\n✗ lint says no\n' >"$G/lint.log"; echo 1 >"$G/lint.rc"
printf 'error TS2307: boom\n' >"$G/typecheck.log"; echo 1 >"$G/typecheck.rc"
printf 'surfaces: 0 uncovered, 1 broken\n' >"$G/features.log"; echo 1 >"$G/features.rc"
printf 'lint: all steps green\n' >"$G/map.log"; echo 0 >"$G/map.rc"
: >"$G/select.note"
PATH="$T/bin:$PATH" static_shadow lint typecheck features map >/dev/null 2>&1
check "a step M3 would pass is logged as a pass, and its own bucket keeps the gate's rc" '[ "$(cat "$G/lint.m3.rc")" = 0 ] && grep -q "static-diff lint: pass" "$G/lint.m3" && [ "$(cat "$G/lint.rc")" = 1 ]'
check "an unknown answer keeps todays behaviour and is recorded as rc 3" '[ "$(cat "$G/typecheck.m3.rc")" = 3 ] && grep -q "unknown" "$G/typecheck.m3" && [ "$(cat "$G/typecheck.rc")" = 1 ]'
check "a refusal M3 agrees with says refuse, and the gate still refuses" '[ "$(cat "$G/features.m3.rc")" = 1 ] && grep -q "refuse" "$G/features.m3.log"'
check "a step the gate did not run red is never asked" '[ ! -f "$G/map.m3" ]'
check "the decision is logged next to the gate own verdict, in select.note" 'grep -q "m3 static-diff lint: pass" "$G/select.note" && grep -q "rc=0" "$G/select.note"'
check "the full decision lands in one gate log for the day measurement" 'grep -q "== lint" "$G/static-shadow.log" && grep -q "== typecheck" "$G/static-shadow.log"'
check "the refusal line names M3 answer beside the red step own first line" 'red_line lint | grep -q "lint says no; static-diff lint: pass"'
printf 'lint: 1 of 1 steps red: oxlint.\n' >"$G/lint.log"; rm -f "$G/lint.m3"
check "a red step keeps reading its log when no decision was logged" 'red_line lint | grep -qx "lint: 1 of 1 steps red: oxlint."'
check "a gated tree without the helper says no decision was taken, and changes nothing" 'printf "lint: 1 of 1 steps red: oxlint.\n" >"$G/lint.log"; rm -f "$W/tooling/land-queue/static-diff-main.ts" "$G/lint.m3"; PATH="$T/bin:$PATH" static_shadow lint; grep -q "no m3 shadow" "$G/static-shadow.log" && [ ! -f "$G/lint.m3" ]'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
