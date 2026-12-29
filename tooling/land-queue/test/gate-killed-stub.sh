#!/usr/bin/env bash
# gate-killed-stub.sh: the queue's budget kill (TERM) keeps the gate's logs (2026-12-22: three gates killed that night left
# none, so where their time went was lost). The real trap runs in a bash that sources land-git.sh: a gate mid-step keeps a
# `<time>-<line>-host` folder whose steps.tsv names each step's seconds and rc or `running`, exits 143 and frees the lock;
# a kill before the members or the gates folder exist exits the same way with nothing to keep.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
L=$T/logs; mkdir -p "$L" "$T/g"
node "$(dirname "$LG")/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/g" --gate-logs "$L" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
# The deferred runner exports its checkout. The fake gate must still find p/red.test.ts in its own worktree.
unset LAND_W
export LANDER_CONFIG=$T/conf/lander.conf
kill_gate() { # kill_gate <members|none|no-gates> → RC: the gate bash's exit code once TERM reached it mid-step
  rm -rf "$T/lock"
  LAND_SOURCE_ONLY=1 bash -c '
    . "$1"
    G=$2 LANDER_GATE_LOGS=$3 KR=$2/../kr.txt
    gate_traps "$4"; mkdir "$4"
    [ "$5" = members ] && MEMBERS=(one)
    [ "$5" = no-gates ] && unset G
    : >"$4/ready"
    sleep 30 & wait $!
    echo CARRIED-ON' _ "$LG" "$T/g" "$L" "$T/lock" "$1" >"$T/out" 2>&1 &
  local pid=$! i
  for i in $(seq 100); do [ -f "$T/lock/ready" ] && break; sleep 0.1; done
  kill -TERM "$pid"; wait "$pid"; RC=$?
  [ "${STUB_DEBUG:-0}" = 1 ] && cat "$T/out"
}
printf 'pnpm exec tsc\n' >"$T/g/typecheck.cmd"; echo 0 >"$T/g/typecheck.rc"; echo 61 >"$T/g/typecheck.secs"
# As seq 3896 (2026-12-25): the rest's output is only in the shard's logs, and tests.log is not written yet.
mkdir -p "$T/x/wt/p" "$T/g/shards"; : >"$T/x/wt/p/red.test.ts"
printf 'vitest run\n' >"$T/g/tests.cmd"; echo "the floor ran" >"$T/g/floor.log"; printf 'p/red.test.ts\np/left.test.ts\n' >"$T/g/extra.files"
printf ' ❯ |unit| p/red.test.ts (1 test | 1 failed) 9ms\n   × breaks 4ms\nAssertionError: the reason\n' >"$T/g/shards/m1.log.batch"
printf 'vitest run\n' >"$T/g/system.cmd"; echo 1 >"$T/g/system.rc"; echo 468 >"$T/g/system.secs"
date +%s >"$T/g/system.triage.start"
kill_gate members
d=$(ls -d "$L"/*-one-host 2>/dev/null | head -1)
check "a TERM mid-step exits 143" '[ "$RC" = 143 ]'
check "bash does not carry on after the trap" '! grep -q CARRIED-ON "$T/out"'
check "the EXIT trap still frees the lock" '[ ! -e "$T/lock" ]'
check "the killed gate keeps a host folder with its logs" '[ -n "$d" ] && [ -s "$d/tests.log" ]'
check "tests.log holds the floor, what the rest had printed and its reds" 'grep -qx "the floor ran" "$d/tests.log" && grep -q "the reason" "$d/tests.log" && grep -qx " FAIL  p/red.test.ts > breaks" "$d/tests.log"'
check "steps.tsv names an ended step with its seconds and rc" 'grep -qx "typecheck	61	0" "$d/steps.tsv"'
check "steps.tsv names a red step with its seconds and rc" 'grep -qx "system	468	1" "$d/steps.tsv"'
check "steps.tsv names the step still running with its seconds so far" 'grep -Eqx "tests	[0-9]+	running" "$d/steps.tsv"'
check "steps.tsv names a triage still running" 'grep -Eqx "triage-system	[0-9]+	running" "$d/steps.tsv"'
rm -rf "${L:?}"/*
kill_gate none
check "a TERM before the members are named exits 143" '[ "$RC" = 143 ] && ! grep -q "unbound variable" "$T/out"'
check "it frees the lock and keeps nothing" '[ ! -e "$T/lock" ] && [ -z "$(ls "$L")" ]'
kill_gate no-gates
check "a TERM before the gates folder is set exits 143" '[ "$RC" = 143 ] && ! grep -q "unbound variable" "$T/out"'
check "it frees the lock too" '[ ! -e "$T/lock" ]'
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
