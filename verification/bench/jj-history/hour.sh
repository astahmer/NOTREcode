#!/usr/bin/env bash
# The measurements that need the host to themselves, inside one agreed hour: lock rounds on both copies in pairs, then the rehearsal.
#   hour.sh <folder with copy/ and trials/full, trials/days14> <epoch second everything ends at> <names.tsv for rehearse.sh>
# A round counts when no gate and no main-check ran and at least 40 % of the processor was idle before and after; else it repeats.
# At the end time every process it started is ended, finished or not. macOS only: it reads the idle share from top.
set -uo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
[ $# = 3 ] || { sed -n 2,5p "$0"; exit 2; }
here=$(cd "$(dirname "$0")" && pwd -P); stop=$2
[ "$stop" -gt "$(date +%s)" ] || { echo "refused: that time is over"; exit 2; }
[ -s "$3" ] || { echo "refused: $3 is empty or missing"; exit 2; }
# Its own process group, so the end reaches every child and nothing that is not ours.
[ -n "${HOUR_GROUP:-}" ] || HOUR_GROUP=1 exec perl -e 'setpgrp(0,0); exec @ARGV or die' bash "$0" "$@"
names=$(cd "$(dirname "$3")" && pwd -P)/$(basename "$3"); cd "$1" || exit 2
( while [ "$(date +%s)" -lt "$stop" ]; do sleep 2; done; echo "$(date +%T) the hour is over: ended"; trap '' TERM; kill -TERM -$$; sleep 5; kill -KILL -$$ ) & watch=$!
trap 'kill $watch 2>/dev/null' EXIT
idle() { top -l 2 -n 0 -s 2 | awk '/CPU usage/{v=$7} END{print int(v)}'; }
. "$here/quiet.sh"
round=$(mktemp); end=$(( $(date +%s) + ${LOCK_SECONDS:-900} )) # the rehearsal needs the rest of the hour
for r in 1 2 3; do for t in full days14; do while :; do
  [ "$(date +%s)" -lt $end ] || { echo "$(date +%T) no quiet moment left for round $r $t"; break; }
  clear_host >/dev/null && a=$(idle) && [ "$a" -ge 40 ] || { sleep 10; continue; }
  bash "$here/locks.sh" "trials/$t/copy" run "$t" > "$round" 2>&1; z=$(idle)
  if clear_host >/dev/null && [ "$z" -ge 40 ]; then echo "$(date +%T) COUNTS round $r idle $a/$z %"; cat "$round"; break; fi
  echo "$(date +%T) repeated ($t): gate, or idle $a/$z %"; sed 's/^/#/' "$round"
done; done; done; rm -f "$round"; echo "$(date +%T) lock rounds over"
quiet; touch trials/full/history-is-whole
bash "$here/rehearse.sh" . full 14 "$names"; code=$?; echo "$(date +%T) rehearsal ended with $code"; exit $code
