#!/usr/bin/env bash
# deferred-system.sh --out <dir> --owner <pid> [--lock <dir>] [--seconds <n>] [--file-seconds <n>] [--recorded-seconds <n>] <test file>...
# The test files landing gates left out, one at a time, in the checkout this runs from (main-check.ts
# --deferred-system starts it on a lander with LANDER_CONFIG set). A landing always goes first: a gate that takes the lock
# ends the running file within seconds, and so does the end of <owner> (the ssh session). A red file runs once more
# before it counts. Unit files go through the signed pass store in tooling/cache: one that already passed on the same
# content is not run again and is reported as cached; a system file is never cached there and always runs. The store's
# command is CACHE, which land-git.sh defines: give-way.sh's give_way_from sources that file below, and this script reads
# CACHE only after it. That answer
# counts only when it names the files it missed and looked at every unit file asked: one about fewer files, or without a
# misses list, proves nothing, so nothing is cached and every unit file runs.
# --recorded-seconds caps the recorded test seconds this run may start; files that do not fit are named as over-limit,
# stay on their list, and are not run. Prints, tab-separated after DEFERRED:
#   cached <file>                a stored pass served it: not run
#   done <file> <seconds>        it ran to its end, red or green
#   red <file> <test id>         failed twice (or ran past --file-seconds, once)
#   flaky <file>                 failed, then passed
#   not-run <file> <why>         quarantined, or an acceptance file past --seconds, or no project has it: never a red
#   spent <file> <seconds>       recorded seconds this file was charged against --recorded-seconds
#   over-limit <file> <seconds>  its recorded seconds did not fit the limit left: kept, not run
#   stopped gate|time|owner [<file it interrupted>]
#   end                          always last; without it the host or the connection failed
# What the unit files it ran read stays in <dir>/record, one vitest record for all of them, until the next run.
# A file that ran to its end leaves its time in the lander's book, so the next gate prices it by a real run: a gate times
# only what it runs, and a file it leaves out for a guessed price would be left out for ever.
set -u
out="" owner="" lock=/tmp/land-git.lock seconds=600 cap=1200 recorded_left=-1
while [ $# -gt 0 ]; do
  case $1 in
    --out) out=$2; shift 2 ;;
    --owner) owner=$2; shift 2 ;;
    --lock) lock=$2; shift 2 ;;
    --seconds) seconds=$2; shift 2 ;;
    --file-seconds) cap=$2; shift 2 ;;
    --recorded-seconds) recorded_left=$2; shift 2 ;;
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
record=$out/record
rm -rf "$record" && mkdir -p "$record/reads" || exit 1
say() { local IFS=$'\t'; echo "DEFERRED	$*"; }
sweep() { # a server whose test died is reparented and stays: ended here, by the gates' own rule
  local p; for p in $(node "$here/orphan-sweep.ts" --root "$PWD" --budget-seconds 0 --pids 2>/dev/null); do
    kill -TERM -- "-$p" 2>/dev/null || kill -TERM -- "$p" 2>/dev/null
  done
}
run_file() { # run_file <project> <file> <log> → RC: vitest's, 124 past the limit; WHY when interrupted
  rm -f "$out/run.vitest.json"
  if [ "$1" = unit ]; then
    rm -f "$MAPDIR/dependencies.json"
    # Reuse the pass store the gates and shards write; a stored pass runs nothing and exits 0.
    run_giving_way "$limit" $CACHE vitest --root "$PWD" --trust signed --frozen-install --maxWorkers=1 "$2" >"$3" 2>&1
  else
    run_giving_way "$limit" pnpm exec vitest run --project "$1" --maxWorkers=1 --reporter=default --reporter=json "--outputFile.json=$out/run.vitest.json" "$2" >"$3" 2>&1
  fi
  sweep
}
book=${LAND_SYSTEM_BOOK:-$HOME/fleet/system-durations.tsv}
keep_time() { # the last run's report, into the book land-git.sh plans from
  [ "$project" != unit ] || return 0
  [ -s "$out/run.vitest.json" ] || return 0
  node "$here/system-plan-main.ts" record --book "$book" --results "$out/run.vitest.json" --root "$PWD" || echo "deferred-system: WARNING the time of $1 is not in $book"
}
keep_record() { # what vitest recorded of unit file $1, gathered in $out/record for the test map (main-check.ts folds it)
  [ "$project" = unit ] || return 0
  if [ -s "$MAPDIR/dependencies.json" ]; then
    if [ -s "$record/dependencies.json" ]; then node tooling/test-select/merge-record.ts --into "$record" --from "$MAPDIR" --unite >/dev/null
    else cp "$MAPDIR/dependencies.json" "$MAPDIR/results.json" "$record/"
    fi && cp "node_modules/.vitest/reads/${1//\//__}.json" "$record/reads/" && return 0
  fi
  echo "deferred-system: WARNING what $1 read was not recorded; the test map keeps its row"
}
price_of() { awk -F'\t' -v file="$1" '$1 == file { print $2; exit }' "$out/prices.tsv" 2>/dev/null; }
# The vitest project of each file on this checkout: the list was written by a gate, and main may have quarantined one since.
node "$here/system-plan-main.ts" projects -- "$@" >"$out/projects.tsv" 2>"$out/projects.err" || echo "deferred-system: WARNING the files' projects are unknown, all run as system ($out/projects.err)"
: >"$out/cached.files"
unit_files=$(awk -F'\t' '$1 == "unit" { print $2 }' "$out/projects.tsv" 2>/dev/null)
if [ -n "$unit_files" ] && [ -f tooling/cache/main.ts ]; then
  plan=$($CACHE vitest --root "$PWD" --trust signed --frozen-install --plan $unit_files 2>"$out/cache-plan.err") || plan=""
  if [ -n "$plan" ]; then
    printf '%s\n' "$plan" >"$out/cache-plan.json"
    node -e '
      const asked = process.argv.slice(2)
      let answer
      try { answer = JSON.parse(process.argv[1].trim().split("\n").pop()) } catch (error) { console.error(`deferred-system: WARNING the pass store answered nothing JSON (${String(error)}): every unit file runs`); process.exit(0) }
      if (!Array.isArray(answer.missFiles) || Number(answer.files) !== asked.length) {
        console.error(`deferred-system: WARNING the pass store answered files=${String(answer.files)} for ${String(asked.length)} unit file(s), or named no misses: every unit file runs`)
        process.exit(0)
      }
      const miss = new Set(answer.missFiles)
      for (const file of asked) if (!miss.has(file)) console.log(file)
    ' "$plan" $unit_files >"$out/cached.files" 2>>"$out/cache-plan.err" || : >"$out/cached.files"
  fi
fi
if [ "$recorded_left" -ge 0 ] && [ $# -gt 0 ]; then
  node "$here/system-plan-main.ts" prices --book "$book" --results "${LANDER_TEST_MAP:-}/results.json" -- "$@" >"$out/prices.tsv" 2>"$out/prices.err" || echo "deferred-system: WARNING no recorded prices ($out/prices.err); the files cannot be charged to the limit"
fi
collected_none() { # collected_none <log>: vitest's own answer at the top and no summary, not a test that prints the words
  head -n 8 "$1" | grep -q 'No test files found, exiting with code' && ! grep -q 'Test Files ' "$1"
}
started=$SECONDS
for file in "$@"; do
  halt; why=$WHY
  [ -z "$why" ] && [ $((SECONDS - started)) -ge "$seconds" ] && why=time
  [ -n "$why" ] && { say stopped "$why"; break; }
  project=$(awk -F'\t' -v file="$file" '$2 == file { print $1; exit }' "$out/projects.tsv") limit=$cap
  case ${project:=system} in
    quarantine) say not-run "$file" quarantined; continue ;;
    acceptance) [ "$seconds" -lt "$cap" ] && limit=$seconds ;;
  esac
  if [ "$project" = unit ] && grep -qxF "$file" "$out/cached.files" 2>/dev/null; then say cached "$file"; continue; fi
  if [ "$recorded_left" -ge 0 ]; then
    price=$(price_of "$file")
    if [ -z "$price" ]; then
      echo "deferred-system: WARNING no recorded price for $file; not run" >&2
      say over-limit "$file" 0
      continue
    fi
    if [ "$price" -gt "$recorded_left" ]; then say over-limit "$file" "$price"; continue; fi
    recorded_left=$((recorded_left - price))
    say spent "$file" "$price"
  fi
  log=$out/logs/$(git rev-parse --short=12 HEAD)-${file//\//-}.log t=$SECONDS
  run_file "$project" "$file" "$log"
  if [ -z "$WHY" ] && [ "$RC" != 0 ] && collected_none "$log"; then
    say not-run "$file" "the $project project has no such file"; continue
  fi
  if [ -z "$WHY" ] && [ "$RC" != 0 ] && [ "$RC" != 124 ]; then
    mv "$log" "$log.first"; run_file "$project" "$file" "$log"
    [ -z "$WHY" ] && [ "$RC" = 0 ] && say flaky "$file"
  fi
  [ -n "$WHY" ] && { say stopped "$WHY" "$file"; break; }
  [ "$RC" = 124 ] || { keep_time "$file"; keep_record "$file"; }
  [ "$RC" = 124 ] && [ "$project" = acceptance ] && { say not-run "$file" "an acceptance file over ${limit}s"; continue; }
  if [ "$RC" = 124 ]; then say red "$file" "$file (stopped after ${limit}s)"
  elif [ "$RC" != 0 ]; then
    ids=$(lander failing-ids "$log" 2>/dev/null)
    while IFS= read -r id; do say red "$file" "$id"; done <<<"${ids:-$file}"
  fi
  say done "$file" $((SECONDS - t))
done
say end
