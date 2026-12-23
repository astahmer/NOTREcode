#!/usr/bin/env bash
# own-timeout-stub.sh: a lander without GNU timeout still limits its steps. land-git.sh ran a step with no limit there
# (`shift; "$@"`), so a stuck test held the m1 lane until somebody looked (2026-12-23). LAND_TIMEOUT=perl makes a Linux
# host take the same path. Each case has its own watchdog, so the tree before this change fails here, it does not hang.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); TOKEN=own-timeout-$$-$RANDOM
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
cleanup() { pkill -KILL -f "$TOKEN" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
node "$(dirname "$LG")/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf LAND_TIMEOUT=perl LAND_TIMEOUT_GRACE=1 TOKEN T
# A host without GNU's: a no-op in its place on the tree before this change, as on macOS.
if grep -q '^command -v timeout .*shift; "\$@"' "$LG"; then OLD='timeout() { shift; "$@"; }'; else OLD=:; fi
# run <name> <bash text>: the text after land-git.sh is sourced, in its own session; its exit code in RC, seconds in SECS
run() {
  local t0=$SECONDS p w
  OLD=$OLD perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash -c 'LAND_SOURCE_ONLY=1 . "$1"; eval "$OLD"; set +e; eval "$2"' _ "$LG" "$2" </dev/null >"$T/$1.out" 2>&1 & p=$!
  ( sleep 12 && { pkill -KILL -f "$TOKEN"; kill -KILL -- "-$p"; } ) >/dev/null 2>&1 & w=$!
  wait "$p" 2>/dev/null; RC=$?; SECS=$((SECONDS - t0))
  pkill -P "$w" 2>/dev/null; kill "$w" 2>/dev/null
}
left() { pgrep -f "$TOKEN-$1" >/dev/null; }

run code 'timeout 5 bash -c "exit 7"'
check "the command's own exit code is kept" '[ "$RC" = 7 ]'
run ok 'printf "in" | timeout 5 cat'
check "stdin and stdout pass through, exit 0" '[ "$RC" = 0 ] && [ "$(cat "$T/ok.out")" = in ]'
run missing 'timeout 5 no-such-command-here 2>/dev/null'
check "a command that does not exist is 127" '[ "$RC" = 127 ]'
run signal 'timeout 5 bash -c "kill -KILL \$\$"'
check "a command ended by a signal is 128 plus it" '[ "$RC" = 137 ]'
run args 'timeout 5 printf "%s|" "a b" "" "c*"'
check "arguments keep their spaces and empties" '[ "$(cat "$T/args.out")" = "a b||c*|" ]'

run stuck 'timeout 1 bash -c "trap \"\" TERM; (exec -a $TOKEN-kid sleep 60) & exec -a $TOKEN-stuck sleep 60"'
check "a command that ignores TERM ends with 124" '[ "$RC" = 124 ] && [ "$SECS" -lt 10 ]'
check "nothing of it is left, nor of its child" '! left stuck && ! left kid'

run nested 'timeout 1 bash -c "timeout 50 bash -c \"trap : TERM; (trap \\\"\\\" TERM; exec -a $TOKEN-inner sleep 60) & while :; do wait; done\""'
check "the outer limit ends a nested timeout and its group" '[ "$RC" = 124 ] && [ "$SECS" -lt 10 ] && ! left inner'
run inner 'timeout 20 bash -c "timeout 1 bash -c \"exec -a $TOKEN-in2 sleep 60\"; echo inner=\$?"'
check "the inner limit alone ends the inner command" '[ "$RC" = 0 ] && [ "$(cat "$T/inner.out")" = inner=124 ] && ! left in2'

run detached 'timeout 1 perl -MPOSIX -e "fork or do { POSIX::setsid(); exec { \"sleep\" } \"$TOKEN-far\", 60 }; sleep 60"'
check "a child in a session of its own ends too" '[ "$RC" = 124 ] && ! left far'

run stopped 'timeout 60 bash -c "trap \"\" TERM; echo up >\"$T/up\"; exec -a $TOKEN-stop sleep 60" & p=$!
  for _ in $(seq 50); do [ -f "$T/up" ] && break; sleep 0.1; done
  pkill -TERM -f "^/usr/bin/perl $T/x/land-timeout/timeout 60"; wait $p'
check "a TERM to the timeout ends its command: 143" '[ "$RC" = 143 ] && ! left stop'

run found 'command -v timeout; bash -c "command -v timeout"'
check "bash children and shard-unit.ts find the same one on PATH" '[ "$(sort -u "$T/found.out")" = "$T/x/land-timeout/timeout" ]'
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
