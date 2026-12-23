#!/usr/bin/env bash
# stacked-batch-stub.sh [<land-git.sh>|-] [<part>...]: a line stacked on another line of its batch stages only its own commits (2026-12-23: 3199-3202
# were one linear stack, 3201 and 3202 were thrown out as conflicting with 3200, which they contained, and gated again).
# The real stage() runs on a stack of four that edits one file in every commit. All four are members of one batch, so one
# gate and one push take them. Lines that do conflict still split.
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
# One stack: every commit rewrites the same line, line s1 has two of them and the lockfile.
git checkout -q -b s1; echo 1a >src/stack.ts; commit s1a; echo 1b >src/stack.ts; echo 1 >pnpm-lock.yaml; commit s1b
for n in 2 3 4; do git checkout -q -b "s$n"; echo "$n" >src/stack.ts; echo t >"src/s$n.test.ts"; commit "s$n"; done
# Two lines from main that edit the stack's file and each other's.
git checkout -q main && git checkout -q -b clash; echo clash >src/stack.ts; commit clash
git checkout -q main && git checkout -q -b apart; echo apart >src/other.ts; commit apart
git push -q origin s1 s2 s3 s4 clash apart
git clone -q "$T/origin.git" "$T/clone"
warm_lander_start "$T/lander" || exit 1
(warm_lander "$Q/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$T/bin"; fake_timeout "$T/bin" "$LG" || exit 1; export PATH=$T/bin:$PATH
W=$T/x/wt
stage_lines() { # stage_lines <branch>... → the verdicts stage printed, then what it left for the gate
  LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$T/gates bash -c '. "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; shift; stage "$@"; echo "MEMBERS ${MEMBERS[*]}"; echo "TESTS$TESTS"; echo "LOCKFILE $LOCKFILE"' _ "$LG" "$@" 2>&1 9>&-
}
staged() { git -C "$W" log --reverse --format=%s origin/main..HEAD | paste -sd' ' -; }
if want stack; then
out=$(stage_lines s1 s2 s3 s4)
check "a linear stack of four is one batch, one gate" 'echo "$out" | grep -qx "MEMBERS s1 s2 s3 s4"'
check "no line of it conflicts" '! echo "$out" | grep -q CONFLICT'
check "it lands once: every commit is staged one time, in order" '[ "$(staged)" = "s1a s1b s2 s3 s4" ]'
check "on an unmoved main the staged tip is the stack's tip itself" '[ "$(git -C "$W" rev-parse HEAD)" = "$(git rev-parse s4)" ]'
check "each test file is named once" 'echo "$out" | grep -qx "TESTS src/s2.test.ts src/s3.test.ts src/s4.test.ts"'
check "a lockfile only the first line changed is not rebuilt" 'echo "$out" | grep -qx "LOCKFILE 0"'
fi

if want between; then
out=$(stage_lines s1 apart s3)
check "another line between two of a stack changes nothing" 'echo "$out" | grep -qx "MEMBERS s1 apart s3" && [ "$(staged)" = "s1a s1b apart s2 s3" ]'
out=$(stage_lines s3 s1)
check "a line a staged one already contains is a member with nothing to replay" 'echo "$out" | grep -qx "MEMBERS s3 s1" && [ "$(staged)" = "s1a s1b s2 s3" ]'
fi

if want clash; then
out=$(stage_lines s1 s2 clash)
check "a line that does conflict with the stack is still thrown out, and the stack stays" 'echo "$out" | grep -q "^VERDICT agent-imp-clash PEER_CONFLICT src/stack.ts" && echo "$out" | grep -qx "MEMBERS s1 s2"'
out=$(stage_lines clash s1 s2)
check "a stack behind a line it conflicts with is thrown out whole" '[ "$(echo "$out" | grep -c PEER_CONFLICT)" = 2 ] && echo "$out" | grep -qx "MEMBERS clash"'
fi

if want moved; then
# Main moves under the stack: every commit is rewritten, still once.
git checkout -q main; echo moved >README.md; commit moved; git push -q origin main
out=$(stage_lines s1 s2 s3 s4)
check "after main moved the stack is still one batch, each commit once" 'echo "$out" | grep -qx "MEMBERS s1 s2 s3 s4" && [ "$(staged)" = "s1a s1b s2 s3 s4" ] && [ "$(cat "$W/src/stack.ts")" = 4 ]'
fi

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
