#!/usr/bin/env bash
# format-first-stub.sh [<land-git.sh>|-] [<part>...]: what a line left unformatted is formatted before any step starts
# (2026-12-23). A red format check alone started the whole repair of generated files after the last step: 27 to 66 s on 10 of
# 213 gates, for a formatter that takes 0.2 s on the line's files. Runs the real gates() with the tree's own oxfmt over a fake
# checkout; every other step is a stand-in that notes the commit it saw.
# The parts share nothing, so the test runs them side by side; without one all run. One process answers the lander calls
# (warm-lander.sh).
set -u
TOOLS=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$TOOLS/land-git.sh
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
export REAL_NODE; REAL_NODE=$(command -v node)
export OXFMT=$TOOLS/../../node_modules/.bin/oxfmt
. "$TOOLS/test/warm-lander.sh"
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export T W=$T/work G=$T/gates
ugly='export  const a = {b:1 }'
git init -q -b trunk "$W" && cd "$W" || exit 1
mkdir -p src/gen docs other tooling/land-queue tooling/land-shard tooling/land-line
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
sed -n '/^{/p; /"fmt": /p' "$TOOLS/../../package.json" | sed 's/oxfmt .* --config/oxfmt src docs --config/; s/,$//' >package.json && echo '}' >>package.json
echo '{ "semi": false, "ignorePatterns": ["src/gen/**"] }' >.oxfmtrc.json
echo node_modules >.gitignore
echo "$ugly" >src/keep.ts; echo "$ugly" >src/gone.ts
git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD || exit 1
BASE_SHA=$(git rev-parse HEAD)
warm_lander_start "$T/lander" || exit 1
(warm_lander "$TOOLS/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
fake_timeout "$T/bin" "$LG" || exit 1
fake_command "$T/bin" node <<'EOF'
case "$*" in
  *lander-main.ts\ *) exec "$REAL_NODE" "$@" ;;
  */oxfmt\ * | *oxfmt/bin/*) exec "$REAL_NODE" "$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ typecheck*) git -C "$W" rev-parse HEAD >"$T/seen" ;;
esac
exit 0
EOF
# The install brings oxfmt, unless $T/no-oxfmt says that this tree has none.
fake_command "$T/bin" pnpm <<'EOF'
case "$1" in install) mkdir -p "$W/node_modules/.bin"; [ -e "$T/no-oxfmt" ] || ln -sf "$OXFMT" "$W/node_modules/.bin/oxfmt" ;; esac
EOF
line() { git reset -q --hard "$BASE_SHA"; rm -rf node_modules; mkdir -p src/gen; [ "$#" = 0 ] || eval "$1"; git add -A; git commit -qm "the line"; TIP=$(git rev-parse HEAD); }
# gate [<shell>]: gates() of a batch of two after <shell> → RC, NOTE (the verdict's gate detail)
gate() {
  rm -f "$T/rc" "$T/seen" "$T/planned"
  SETUP=${1:-} PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick
    MEMBERS=(one two); TESTS=""; REGEN=0; BUDGETS=0
    unit_tests() { echo 1 >"$G/tests.ran"; echo "unit ran"; }
    eval "$SETUP"
    gates; echo $? >"$T/rc"; echo "$GATETIME" >"$T/note"; regate_rerun_steps >"$T/rerun"' _ "$LG" >"$T/out" 2>&1 9>&-
  RC=$(cat "$T/rc" 2>/dev/null); NOTE=$(cat "$T/note" 2>/dev/null)
  [ "${STUB_DEBUG:-0}" = 0 ] || { echo "-- $RC $NOTE"; git log --oneline | cat; cat "$T/out" "$G/format.log" 2>/dev/null; }
}
formatted() { [ "$(git log -1 --format=%s)" = "chore(derived): format what the line left unformatted" ] && [ "$(git rev-parse HEAD~1)" = "$TIP" ]; }
untouched() { [ "$(git rev-parse HEAD)" = "$TIP" ] && [ -z "$(git status --porcelain)" ] && ! printf '%s' "$NOTE" | grep -q formatted; }

if want batch; then
line 'echo "$ugly" >src/a.ts; echo "$ugly" >"src/two words.ts"; echo "$ugly" >src/gen/x.ts; echo "$ugly" >other/out.ts; echo "$ugly" >docs/notes.txt; git rm -q src/gone.ts'
gate
check "a batch's unformatted files are one commit on the staged tree" '[ "$RC" = 0 ] && formatted && [ -z "$(git status --porcelain)" ]'
check "only files the line changed and the format script covers" '[ "$(git diff --name-only HEAD~1 HEAD)" = "$(printf "src/a.ts\nsrc/two words.ts")" ]'
check "the verdict names the commit" 'printf "%s" "$NOTE" | grep -q "formatted 2 file(s) before the steps in $(git rev-parse --short=12 HEAD)"'
check "every step sees the formatted tree" '[ "$(cat "$T/seen")" = "$(git rev-parse HEAD)" ]'
fi

if want nothing; then
line 'echo "export const a = { b: 1 }" >src/a.ts; echo "$ugly" >src/gen/x.ts'
gate
check "a formatted line gets no commit and no note" '[ "$RC" = 0 ] && untouched'
fi

if want broken; then
line 'echo "$ugly" >src/a.ts; echo "export const = {" >src/b.ts'
gate
check "a file oxfmt cannot read leaves the tree as staged, and the steps judge it" '[ "$RC" = 0 ] && untouched && [ "$(cat "$T/seen")" = "$TIP" ]'
fi

if want install; then
line 'echo "$ugly" >src/a.ts'
check "before the install the tree has no oxfmt" '[ ! -e node_modules ]'
gate
check "the install's oxfmt is the one that formats" '[ "$RC" = 0 ] && formatted'
line 'echo "$ugly" >src/a.ts'; : >"$T/no-oxfmt"
gate; rm "$T/no-oxfmt"
check "a tree without one goes on as staged" '[ "$RC" = 0 ] && untouched'
fi

if want regate; then
line 'echo "$ugly" >src/a.ts'
gate 'MEMBERS=(one); regate_on() { return 0; }; regate() { [ "$1" != plan ] || { git rev-parse HEAD >"$T/planned"; echo "REGATE_MODE=full"; }; }'
check "a re-gate plans on the formatted tree" '[ "$RC" = 0 ] && formatted && [ "$(cat "$T/planned")" = "$(git rev-parse HEAD)" ]'
check "and its format pass is no pass for the line's own tip" 'case ",$(cat "$T/rerun")," in *,fmt,*) ;; *) false ;; esac'
fi

if want staged; then
line 'echo "$ugly" >src/a.ts'
gate 'LANDQ_TOKEN=t7'
check "a gate on main names the commit its steps read, for the other lane to stand on" '[ "$RC" = 0 ] && formatted && grep -qx "STAGED t7 $(git rev-parse HEAD) one two" "$T/out"'
gate 'LANDQ_TOKEN=t7; STACK=$(git rev-parse HEAD); MEMBERS=(one); regate_on() { return 0; }; regate() { [ "$1" != plan ] || : >"$T/planned"; }'
check "a gate on top of the other lane's batch names its commit too, and runs whole" '[ "$RC" = 0 ] && grep -qx "STAGED t7 $(git rev-parse HEAD) one" "$T/out" && [ ! -e "$T/planned" ]'
gate 'LANDQ_TOKEN=t7; LAND_PRECHECK=1'
check "nor does a check of a line nobody queued" '[ "$RC" = 0 ] && ! grep -q "^STAGED" "$T/out"'
fi

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
