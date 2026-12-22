#!/usr/bin/env bash
# stop-steps-stub.sh: a stopped gate leaves no step behind. The queue's stop is a TERM to the gate's process group, but
# each step runs in its own group (set -m) and GNU timeout moves its command to another, so a step and its children
# outlived the gate (2026-12-22, m1). Here a step under timeout has a child that ignores TERM; after the gate is
# stopped as the lane stops it, nothing of it is left, and a pid file naming a process the gate did not start (another
# start time: a reused pid) leaves that process alone. Against the tree before this change the child survives; a child
# forked after the listing survived the first version of the stop.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d)
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
TOKEN=stop-steps-$$-$RANDOM
export G=$T/gates TOKEN
mkdir -p "$G"
node "$(dirname "$LG")/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf GATES=$G LAND_STOP_GRACE=3
# Not the gate's: a process whose pid a stale pid file names with another start time.
sleep 300 & OTHER=$!
printf '%s\nMon Jan  1 00:00:00 2001\n' "$OTHER" >"$G/stale.pid"
# Not a step either: main-check's rerun writes its pid on one line, so stop_steps must pass it by. Its own session, as
# the detached rerun has: a stop that followed it ends only it, never this stub.
perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sleep 300 & RERUN=$!
echo "$RERUN" >"$G/main-rerun.pid"
cleanup() { pkill -KILL -f "$TOKEN" 2>/dev/null; kill -KILL "$OTHER" "$RERUN" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
# The gate: a step under timeout whose command, and its child, ignore TERM; on the TERM the step forks one more child,
# after stop_steps listed the tree. POSIX::setsid gives the gate its own group, as the lane's, on Linux and macOS alike
# (macOS has no setsid command).
perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash -c '
  LAND_SOURCE_ONLY=1 . "$1"
  G=$GATES; MEMBERS=()
  gate_traps "$G/lock"
  set -m
  eval "$(grep -E "^  g\(\) \{" "$1")"
  g slow bash -c "trap \"\" TERM; exec -a $TOKEN-step sleep 300 & trap \"(exec -a $TOKEN-late sleep 300) &\" TERM; echo started >\"$G/slow.started\"; while :; do wait; sleep 0.2; done"
  wait' _ "$LG" </dev/null >"$T/gate.out" 2>&1 &
GATE=$!
for _ in $(seq 50); do [ -f "$G/slow.started" ] && break; sleep 0.1; done
check "the step started" '[ -f "$G/slow.started" ] && pgrep -f "$TOKEN-step" >/dev/null'
kill -TERM -- "-$GATE" 2>/dev/null
( sleep 20; kill -KILL "$GATE" 2>/dev/null ) & WATCH=$!
wait "$GATE"; RC=$?
kill "$WATCH" 2>/dev/null
sleep 0.5
check "the gate itself exits on the lane's stop, as killed (143)" '[ "$RC" = 143 ]'
check "nothing of the step is left, not even its child that ignores TERM" '! pgrep -f "$TOKEN-step" >/dev/null'
check "a child the step forked after the listing is killed too" '! pgrep -f "$TOKEN-late" >/dev/null'
check "the stop says what it ended and what needed a KILL" 'grep -q "killed after" "$G/stop.log" 2>/dev/null'
check "a pid file whose start time is not the process's own leaves it alone" 'kill -0 "$OTHER" 2>/dev/null'
check "a live one-line main-rerun.pid survives the stop" 'kill -0 "$RERUN" 2>/dev/null'
[ "$fail" -gt 0 ] && { echo "--- gate"; cat "$T/gate.out" "$G"/*.pid "$G/stop.log" "$G/stop.list" 2>&1; ps -A -o pid,pgid,ppid,args | grep -F "$TOKEN" | grep -v grep; }
echo "stop-steps-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
