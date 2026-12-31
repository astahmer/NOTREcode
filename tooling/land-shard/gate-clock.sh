#!/usr/bin/env bash
# gate-clock.sh --seconds <n, 0: no limit> [--total <n, 0: no limit>] [--lock <dir>] -- <command>...: `timeout` for a run that gives way to landing
# gates (tooling/vitest/yield-to-gate.ts). The seconds a gate holds <lock> are counted apart and never against the limit:
# a run that waited 13 minutes for a gate is not a run that hangs. `--total` counts them: past it the run is out of date,
# whoever it waited for. Past either limit the command and its children end, and the exit is 124. Its last line says both
# times: `gate-clock: ran 812s, waited 240s for gates`; the total's own line stands before it.
set -u
seconds=0 total=0 lock=/tmp/land-git.lock
while [ $# -gt 0 ]; do
  case $1 in
    --seconds) seconds=$2; shift 2 ;;
    --total) total=$2; shift 2 ;;
    --lock) lock=$2; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "usage: gate-clock.sh --seconds <n> [--total <n>] [--lock <dir>] -- <command>..." >&2; exit 2; }

# A look starts no program: `read` is a builtin, `$(cat …)` was a fork and a `cat` a second, beside the `sleep` (f7gat4xg, 2026-12-31).
held() { local pid=""; read -r pid 2>/dev/null <"$lock/pid"; [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; }
alive() { kill -0 -- "-$child" 2>/dev/null; }
stop() { # the command's whole process group: TERM, then KILL for what is left after ten seconds
  local n=0
  kill -TERM -- "-$child" 2>/dev/null
  while alive && [ $n -lt 100 ]; do sleep 0.1; n=$((n + 1)); done
  kill -KILL -- "-$child" 2>/dev/null
}

ended="" reached="" ran=0 waited=0
set -m
"$@" </dev/null &
child=$!
set +m
trap 'ended=143' TERM
trap 'ended=130' INT
trap 'ended=129' HUP
at=$SECONDS polls=0
while kill -0 "$child" 2>/dev/null; do
  # A command that ends at once is not held for a whole second.
  if [ $polls -lt 20 ]; then sleep 0.1; polls=$((polls + 1)); else sleep 1; fi
  now=$SECONDS
  if held; then waited=$((waited + now - at)); else ran=$((ran + now - at)); fi
  at=$now
  [ "$seconds" -gt 0 ] && [ "$ran" -ge "$seconds" ] && kill -0 "$child" 2>/dev/null && ended=124
  [ "$total" -gt 0 ] && [ $((ran + waited)) -ge "$total" ] && kill -0 "$child" 2>/dev/null && ended=124 reached=1
  [ -z "$ended" ] || { stop; break; }
done
wait "$child" 2>/dev/null
code=$?
[ -z "$reached" ] || echo "gate-clock: total limit of ${total}s reached"
echo "gate-clock: ran ${ran}s, waited ${waited}s for gates"
exit "${ended:-$code}"
