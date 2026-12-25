#!/usr/bin/env bash
# deferred-system.sh --out <dir> --owner <pid> [--lock <dir>] [--seconds <n>] [--file-seconds <n>] <system test file>...
# The system files landing gates left out, one at a time, in the checkout this runs from (main-check.ts
# --deferred-system starts it on a lander with LANDER_CONFIG set). A landing always goes first: a gate that takes the lock
# ends the running file within seconds, and so does the end of <owner> (the ssh session). A red file runs once more
# before it counts. Prints, tab-separated after DEFERRED:
#   done <file> <seconds>        it ran to its end, red or green
#   red <file> <test id>         failed twice (or ran past --file-seconds, once)
#   flaky <file>                 failed, then passed
#   not-run <file> <why>         quarantined, or an acceptance file past --seconds, or no project has it: never a red
#   stopped gate|time|owner [<file it interrupted>]
#   end                          always last; without it the host or the connection failed
set -u
out="" owner="" lock=/tmp/land-git.lock seconds=600 cap=1200
while [ $# -gt 0 ]; do
  case $1 in
    --out) out=$2; shift 2 ;;
    --owner) owner=$2; shift 2 ;;
    --lock) lock=$2; shift 2 ;;
    --seconds) seconds=$2; shift 2 ;;
    --file-seconds) cap=$2; shift 2 ;;
    *) break ;;
  esac
done
[ -n "$out" ] && [ -n "$owner" ] && [ $# -gt 0 ] || { echo "usage: deferred-system.sh --out <dir> --owner <pid> <system test file>..." >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$out/logs" || exit 1
find "$out/logs" -type f -mtime +7 -exec rm -f {} + 2>/dev/null
. "$here/give-way.sh"
give_way_from "$out" || exit 1
# One worker in the host's shared count (taken_workers, tooling/test-remote/disk.sh) until this ends.
others=$HOME/.cache/notrecode/test-remote/detached/other-workers
mkdir -p "$others" && echo 1 >"$others/$$" && trap 'rm -f "$others/$$"' EXIT
say() { local IFS=$'\t'; echo "DEFERRED	$*"; }
sweep() { # a server whose test died is reparented and stays: ended here, by the gates' own rule
  local p; for p in $(node "$here/orphan-sweep.ts" --root "$PWD" --budget-seconds 0 --pids 2>/dev/null); do
    kill -TERM -- "-$p" 2>/dev/null || kill -TERM -- "$p" 2>/dev/null
  done
}
run_file() { # run_file <file> <log> → RC: vitest's, 124 past the limit; WHY when interrupted
  run_giving_way "$limit" pnpm exec vitest run --project "$project" --maxWorkers=1 "$1" >"$2" 2>&1
  sweep
}
# The vitest project of each file on this checkout: the list was written by a gate, and main may have quarantined one since.
node "$here/system-plan-main.ts" projects -- "$@" >"$out/projects.tsv" 2>"$out/projects.err" || echo "deferred-system: WARNING the files' projects are unknown, all run as system ($out/projects.err)"
collected_none() { # collected_none <log>: vitest's own answer at the top and no summary, not a test that prints the words
  head -n 8 "$1" | grep -q 'No test files found, exiting with code' && ! grep -q 'Test Files ' "$1"
}
started=$SECONDS
for file in "$@"; do
  why=$(halt)
  [ -z "$why" ] && [ $((SECONDS - started)) -ge "$seconds" ] && why=time
  [ -n "$why" ] && { say stopped "$why"; break; }
  project=$(awk -F'\t' -v file="$file" '$2 == file { print $1; exit }' "$out/projects.tsv") limit=$cap
  case ${project:=system} in
    quarantine) say not-run "$file" quarantined; continue ;;
    acceptance) [ "$seconds" -lt "$cap" ] && limit=$seconds ;;
  esac
  log=$out/logs/$(git rev-parse --short=12 HEAD)-${file//\//-}.log t=$SECONDS
  run_file "$file" "$log"
  if [ -z "$WHY" ] && [ "$RC" != 0 ] && collected_none "$log"; then
    say not-run "$file" "the $project project has no such file"; continue
  fi
  if [ -z "$WHY" ] && [ "$RC" != 0 ] && [ "$RC" != 124 ]; then
    mv "$log" "$log.first"; run_file "$file" "$log"
    [ -z "$WHY" ] && [ "$RC" = 0 ] && say flaky "$file"
  fi
  [ -n "$WHY" ] && { say stopped "$WHY" "$file"; break; }
  [ "$RC" = 124 ] && [ "$project" = acceptance ] && { say not-run "$file" "an acceptance file over ${limit}s"; continue; }
  if [ "$RC" = 124 ]; then say red "$file" "$file (stopped after ${limit}s)"
  elif [ "$RC" != 0 ]; then
    ids=$(lander failing-ids "$log" 2>/dev/null)
    while IFS= read -r id; do say red "$file" "$id"; done <<<"${ids:-$file}"
  fi
  say done "$file" $((SECONDS - t))
done
say end
