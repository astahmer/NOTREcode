#!/usr/bin/env bash
# lane-stack-stub.sh [<land-git.sh>|-] [<part>...]: a batch staged on top of the other lane's batch (2026-12-24). In two of
# three pairs of gates the second one to finish found that main had moved and ran again; standing on the other batch, main is
# what it gated on once that batch is pushed. The real stage() and land() run on real repositories, gates() is a stand-in
# that notes the base it saw. No line is refused for the other lane's fault: a conflict or a red up there is judged on main.
# The parts share nothing, so the test runs them side by side; without one all run. One process answers a stub's lander
# calls (warm-lander.sh).
set -u
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
Q=$(cd "$(dirname "$0")/.." && pwd); LG=${1:--}; [ "$LG" = - ] && LG=$Q/land-git.sh
export REAL_NODE; REAL_NODE=$(command -v node)
. "$Q/test/warm-lander.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$T/origin.git"
git init -q -b main "$T/dev" && cd "$T/dev" || exit 1
git remote add origin "$T/origin.git"
mkdir src; echo 0 >src/stack.ts; echo 0 >src/other.ts; echo 0 >pnpm-lock.yaml
git add -A && git commit -qm base && git push -q origin main
commit() { git add -A && git commit -qm "$1"; } # commit <message>
# The other lane's batch: staged from main in the clone, on no branch of the origin.
git checkout -q -b theirs; echo theirs >src/stack.ts; echo 1 >pnpm-lock.yaml; commit theirs
line() { git checkout -q main && git checkout -q -b "$1" && eval "$2" && commit "$1"; } # line <branch> <edit>
line mine 'echo mine >src/other.ts; echo t >src/mine.test.ts'
line second 'echo second >src/second.ts'
line clash 'echo clash >src/stack.ts'
line locks 'echo locks >src/locks.ts; echo 1 >pnpm-lock.yaml'
git push -q origin mine second clash locks
git clone -q "$T/origin.git" "$T/clone"
warm_lander_start "$T/lander" || exit 1
(warm_lander "$Q/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$T/bin"; fake_timeout "$T/bin" "$LG" || exit 1; export PATH=$T/bin:$PATH
W=$T/x/wt
git -C "$T/clone" fetch -q "$T/dev" +theirs:refs/landq/stack
THEIRS=$(git rev-parse theirs) MAIN=$(git rev-parse main) BASE_MAIN=$(git rev-parse main)
# run <sha> <shell> <branch>...: the real land() over the real stage() on top of <sha>, with gates() green unless <shell> says
# otherwise → $out, and $T/bases, the base each gate saw with its lines
run() {
  local sha=$1 setup=$2; shift 2; rm -f "$T/bases"
  out=$(SETUP=$setup LANDQ_TOKEN=t7 LAND_STACK_BASE=$sha LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$T/gates bash -c '. "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; shift
    GATETIME=gate TESTNOTE="" FRAMESNOTE=""
    saw() { echo "$(git rev-parse "$BASE") ${MEMBERS[*]}" >>"$T/bases"; }
    gates() { saw; }
    red() { FAILGATE=tests FAILLINE="a red test"; return 1; }
    keep_gate_logs() { :; }; gate_record() { :; }; log_tail() { :; }; repro_command() { :; }
    eval "$SETUP"; land "$@"; echo "TESTS$TESTS"; echo "LOCKFILE $LOCKFILE"' _ "$LG" "$@" 2>&1 9>&-)
}
export T
staged() { git -C "$W" log --reverse --format=%s "$MAIN..HEAD" | paste -sd' ' -; }
bases() { paste -sd'|' - <"$T/bases"; }
says() { echo "$out" | grep -q "^VERDICT agent-imp-$1 $2"; }
prints() { echo "$out" | grep -qx "$1"; }
# The next part starts from the main it was written for.
main_back() { MAIN=$BASE_MAIN; git checkout -q main && git reset -q --hard "$MAIN" && git push -qf origin main; }
landed() { prints "LANDED t7 $(git -C "$W" rev-parse HEAD)"; }

if want on; then
run "$THEIRS" '' mine second
check "the batch is staged on the other lane's commit, and says so" 'prints "STACKED t7 $THEIRS" && [ "$(staged)" = "theirs mine second" ] && git -C "$W" merge-base --is-ancestor "$THEIRS" HEAD'
check "the gate compares with that commit, so it runs this batch's files" '[ "$(bases)" = "$THEIRS mine second" ] && prints "TESTS src/mine.test.ts"'
check "green, it lands as one batch" 'landed && says mine READY && says second READY && ! echo "$out" | grep -q UNSTACKED'
run "" '' mine
check "with no commit named the batch stands on main and says nothing" '[ "$(bases)" = "$MAIN mine" ] && ! echo "$out" | grep -q STACKED && landed'
fi

if want off; then
run 1111111111111111111111111111111111111111 '' mine
check "a commit this clone lacks: on main" 'prints "UNSTACKED t7 1\{40\} is not in this clone" && [ "$(bases)" = "$MAIN mine" ] && landed'
run "$MAIN" '' mine
check "a commit main already holds: on main" 'prints "UNSTACKED t7 $MAIN is already on main" && [ "$(bases)" = "$MAIN mine" ] && landed'
git checkout -q main; echo moved >README.md; commit moved; git push -q origin main; MAIN=$(git rev-parse main)
run "$THEIRS" '' mine
check "main moved elsewhere: on main" 'prints "UNSTACKED t7 main moved past the base of $THEIRS" && [ "$(bases)" = "$MAIN mine" ] && landed'
main_back
fi

if want clash; then
run "$THEIRS" '' mine absent clash second
check "a line that conflicts with the other batch is staged on main with the rest" 'prints "UNSTACKED t7 clash conflicts on top of it" && [ "$(bases)" = "$MAIN mine clash second" ] && [ "$(staged)" = "mine clash second" ]'
check "nobody is refused for it, and each line has one verdict" 'landed && ! echo "$out" | grep -q CONFLICT && [ "$(echo "$out" | grep -c "^VERDICT")" = 4 ]'
fi

if want locks; then
run "$THEIRS" '' locks
check "a lockfile both batches changed is rebuilt" 'prints "LOCKFILE 1"'
run "$THEIRS" '' mine
check "one only the other batch changed is not" 'prints "LOCKFILE 0"'
fi

if want red; then
run "$THEIRS" 'gates() { saw; [ -z "$STACK" ] || red; }' mine second
check "red only on top of the other batch: gated again on main, whole, and landed" '[ "$(bases)" = "$THEIRS mine second|$MAIN mine second" ] && landed && says mine READY && says second READY'
check "nobody is refused and nothing is split" '! echo "$out" | grep -q "NOT_PUSHED\|BATCH_FAILED" && echo "$out" | grep -q "^UNSTACKED t7 red gate=tests a red test"'
run "$THEIRS" 'gates() { saw; red; }; regate_on() { return 0; }; regate() { echo "$STACK/$1" >>"$T/regate"; }' mine
check "red without it too: refused once, on main" '[ "$(bases)" = "$THEIRS mine|$MAIN mine" ] && [ "$(echo "$out" | grep -c "^VERDICT")" = 1 ] && says mine NOT_PUSHED'
check "only the refusal on main is remembered" '[ "$(cat "$T/regate")" = /record ]'
run "$THEIRS" 'gates() { saw; FAILGATE=host FAILLINE="no disk"; return 1; }' mine
check "a host that failed is the host's, not the other batch's" '[ "$(bases)" = "$THEIRS mine" ] && says mine "HOST_FAILED no disk"'
fi

if want pushed; then
push_theirs='git -C "$R" push -q origin "$LAND_STACK_BASE:refs/heads/main"'
run "$THEIRS" "gates() { saw; $push_theirs; red; }" mine
check "red while the other batch reached main: that was a gate on main, refused without a second one" '[ "$(bases)" = "$THEIRS mine" ] && says mine NOT_PUSHED && prints "UNSTACKED t7 $THEIRS is on main now"'
main_back
fi

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
