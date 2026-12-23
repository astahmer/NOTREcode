#!/usr/bin/env bash
# change-id-carry-stub.sh [<land-git.sh>|-]: a landed rewrite keeps its change id (2026-12-17). The real stage() fast-forwards a line
# already on main and rebases one cut from an older main behind it; every staged commit carries the `change-id` header
# of the jj commit it replays, so jj reads the landed commit as the same change instead of a stranger beside it.
set -u
Q=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$Q/land-git.sh
export REAL_NODE; REAL_NODE=$(command -v node)
. "$Q/test/warm-lander.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
commit_as() { # commit_as <change-id> <file> <text>: a commit as jj writes it, with its change-id header
  printf '%s\n' "$3" >"$2" && git add -A && git commit -qm "feat: $2 $3"
  git reset -q --soft "$(git cat-file commit HEAD | awk -v id="$1" '{ print } /^committer / { print "change-id " id }' | git hash-object -t commit -w --stdin)"
}
change_ids() { git -C "$1" log --reverse --format=%H "$2" | while read -r c; do git -C "$1" cat-file commit "$c" | sed -n '/^$/q;s/^change-id //p'; done | tr '\n' ' '; }
git init -q --bare "$T/origin.git"
git init -q -b main "$T/dev" && cd "$T/dev" || exit 1
git remote add origin "$T/origin.git"
echo base >base.txt && git add -A && git commit -qm base && git push -q origin main
git checkout -q -b line-old
commit_as kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk old.txt one
commit_as llllllllllllllllllllllllllllllll old.txt two
git push -q origin line-old
git checkout -q main && echo moved >main.txt && git add -A && git commit -qm "main moves" && git push -q origin main
git checkout -q -b line-new
commit_as nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn new.txt one
git push -q origin line-new
original=$(git rev-parse line-new)
git clone -q "$T/origin.git" "$T/clone"
warm_lander_start "$T/lander" || exit 1
(warm_lander "$Q/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
W=$T/x/wt
out=$(LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$T/gates bash -c '. "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; shift; stage "$@"; echo "MEMBERS ${MEMBERS[*]}"' _ "$LG" line-new line-old 2>&1 9>&-)
check "both lines stage" 'echo "$out" | grep -qx "MEMBERS line-new line-old"'
check "a line on main fast-forwards: its commit is the original" '[ "$(git -C "$W" rev-parse _lander~2)" = "$original" ]'
check "the rebased line keeps each change id, in order" '[ "$(change_ids "$W" origin/main.._lander)" = "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk llllllllllllllllllllllllllllllll " ]'
check "the rebased commits sit on the staged line, not on the old main" '[ "$(git -C "$W" rev-parse _lander~1^)" = "$original" ]'
check "the staged tree holds every line" '[ -f "$W/old.txt" ] && [ -f "$W/new.txt" ] && [ -f "$W/main.txt" ] && [ "$(cat "$W/old.txt")" = two ]'
check "each change id appears once per commit" '[ "$(git -C "$W" cat-file commit _lander | grep -c "^change-id ")" = 1 ]'
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
