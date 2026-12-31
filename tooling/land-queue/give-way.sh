#!/usr/bin/env bash
# give-way.sh --out <dir> --owner <pid> [--lock <dir>] -- <command>...: runs one command on a lander, and ends it with all
# its children within seconds when a landing gate takes the lock or <owner> (the ssh session) is gone. Exit: the command's
# own, or 75 when it was ended or never started. deferred-system.sh sources it for the same rule over many files.
# run_giving_way <seconds, 0: no cap> <command>...: RC is the command's exit (124 past the cap); WHY says who ended it.
halt() { # halt → WHY: why work beside the gates must stop now, or nothing. A look starts no program, not even a subshell:
  # each running command looks once a second, and `$(cat …)` was two processes beside the `sleep` (f7gat4xg, 2026-12-31).
  local holder=""; WHY=""
  read -r holder 2>/dev/null <"$lock/pid"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then WHY=gate; elif ! kill -0 "$owner" 2>/dev/null; then WHY=owner; fi
}
run_giving_way() {
  local cap=$1 t0=$SECONDS pid ended; shift
  RC=0; halt; [ -n "$WHY" ] && return
  set -m
  "$@" </dev/null &
  pid=$!
  set +m
  printf '%s\n%s\n' "$pid" "$(proc_start "$pid")" >"$LAND_G/command.pid"
  while kill -0 "$pid" 2>/dev/null; do
    halt
    [ -z "$WHY" ] && [ "$cap" -gt 0 ] && [ $((SECONDS - t0)) -ge "$cap" ] && RC=124
    [ -n "$WHY" ] || [ "$RC" = 124 ] && { stop_steps; break; }
    sleep 1
  done
  wait "$pid" 2>/dev/null; ended=$?
  [ "$RC" = 124 ] || RC=$ended
  rm -f "$LAND_G/command.pid"
}
# The gate's own process functions and host settings (stop_steps, proc_start, lander, TMPDIR), on this run's folders.
give_way_from() { # give_way_from <out>
  rm -rf "$1/run"; mkdir -p "$1/run" || return 1
  export LAND_SOURCE_ONLY=1 LAND_W=$PWD LAND_G=$1/run LAND_STOP_GRACE=${LAND_STOP_GRACE:-5}
  . "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/land-git.sh"
}
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0

set -u
out="" owner="" lock=/tmp/land-git.lock
while [ $# -gt 0 ]; do
  case $1 in
    --out) out=$2; shift 2 ;;
    --owner) owner=$2; shift 2 ;;
    --lock) lock=$2; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ -n "$out" ] && [ -n "$owner" ] && [ $# -gt 0 ] || { echo "usage: give-way.sh --out <dir> --owner <pid> [--lock <dir>] -- <command>..." >&2; exit 2; }
give_way_from "$out" || exit 1
run_giving_way 0 "$@"
[ -z "$WHY" ] || { echo "give-way: ended for $WHY" >&2; exit 75; }
exit "$RC"
