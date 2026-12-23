#!/usr/bin/env bash
# await-pushed-stub.sh [<land-git.sh>]: a red batch of two splits, and the half gated second starts on top of the half that
# went green first. land() is sourced with LAND_SOURCE_ONLY=1 over a real clone and origin; the gate is faked, and the
# queue host is a background loop that pushes a commit once land() printed it, as the lane's publishReady does.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
unset LAND_PUSH_WAIT # the lane sets it for a batch, and this test runs inside such a gate
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/await-pushed.XXXXXX"); trap 'rm -rf "$T"' EXIT
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t LG T
run() { # run <case> <queue-host: push|other|none> [env...]: lands `a b`, red together, green alone
  local case=$1 host=$2; shift 2
  C=$T/$case; mkdir -p "$C/gates"
  git init -q --bare "$C/origin.git"; git init -q -b main "$C/clone"
  (cd "$C/clone" && echo base >base.txt && git add -A && git commit -qm base && git remote add origin "$C/origin.git" && git push -q origin main)
  node "$(dirname "$LG")/setup-lander.ts" --config "$C/lander.conf" --clone "$C/clone" --wt "$C/wt" --main-wt "$C/main" \
    --gates "$C/gates" --gate-logs "$C/logs" --test-map "$C/map" --known-reds "$C/kr.txt" --flakes "$C/flakes.txt" \
    --gates-file "$C/gates.jsonl" --shard-hosts "$C/hosts.tsv" >/dev/null
  : >"$C/out"
  ( # the queue host, for as long as the lander runs
    while [ ! -e "$C/over" ]; do
      sha=$(sed -n 's/^LANDED [^ ]* //p' "$C/out" | head -1)
      if [ -n "$sha" ]; then
        case $host in
          push) git -C "$C/clone" push -q origin "$sha:refs/heads/main" ;;
          other) other=$(git -C "$C/clone" commit-tree -p main -m other "main^{tree}"); git -C "$C/clone" push -q origin "$other:refs/heads/main" ;;
        esac
        break
      fi
      sleep 0.05
    done ) &
  local queue=$! began=$SECONDS
  env LANDER_CONFIG="$C/lander.conf" LANDQ_TOKEN=tok LAND_SOURCE_ONLY=1 LAND_PUSH_POLL=0.1 C="$C" "$@" bash -c '
    . "$LG"
    stage() { MEMBERS=("$@"); cd "$R" && git fetch -q origin && git checkout -q -f --detach origin/main
      for b in "$@"; do echo "$b" >"$b.txt"; git add -A; git commit -qm "$b"; done; echo "BASE $* $(git rev-parse origin/main)"; }
    gates() { GATETIME="gate 1m"; TESTNOTE=; FRAMESNOTE=; FAILGATE=tests FAILLINE=red REDS=tests; [ ${#MEMBERS[@]} = 1 ]; }
    keep_gate_logs() { echo "$G"; }; gate_record() { :; }; kr_drop_passed() { :; }; kr_reds() { :; }; regate_on() { false; }
    land a b' >>"$C/out" 2>&1
  took=$((SECONDS - began)); : >"$C/over"; wait "$queue"
  first=$(sed -n 's/^LANDED [^ ]* //p' "$C/out" | head -1); second=$(sed -n 's/^LANDED [^ ]* //p' "$C/out" | sed -n 2p)
  base=$(sed -n 's/^BASE b //p' "$C/out"); start=$(git -C "$C/clone" rev-parse main)
}
run pushed push LAND_PUSH_WAIT=30
check "both halves are green" '[ -n "$first" ] && [ -n "$second" ]'
check "the second half is gated on top of the first" '[ "$base" = "$first" ]'
check "so its own push is a fast-forward too" 'git -C "$C/clone" merge-base --is-ancestor "$first" "$second"'
run moved other LAND_PUSH_WAIT=30
check "main moved elsewhere: the wait ends at once" '[ "$took" -lt 20 ] && [ -n "$second" ]'
check "and the second half is gated on that new main" '[ "$base" != "$first" ] && [ "$base" = "$(git -C "$C/origin.git" rev-parse main)" ]'
run silent none LAND_PUSH_WAIT=1
check "a push that never comes: the wait ends by itself and the second half is still gated" '[ -n "$second" ] && [ "$base" = "$start" ]'
check "and the log says so" 'grep -q "not on main after 1s" "$C/out"'
run unset none
check "no LAND_PUSH_WAIT: no wait, as before" '[ -n "$second" ] && [ "$base" = "$start" ] && ! grep -q "not on main after" "$C/out"'
[ "${STUB_DEBUG:-0}" = 1 ] && cat "$T"/*/out
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
