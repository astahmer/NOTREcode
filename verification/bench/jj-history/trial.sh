#!/usr/bin/env bash
# One whole trial on its own clone of the copy: measure, clean, measure again, list what is gone.
#   trial.sh <folder with copy/> <name> gc | drop <days>
# Results land in <folder>/trials/<name>/results. A step starts only while no landing gate and no main-check runs here (quiet.sh).
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
# Low priority, inherited by every step. On a busy Mac start the script itself under `taskpolicy -b`, but that also slows the
# disk about 30 times: a clone of 280,000 files took 4 minutes without it and over 110 with it.
background() { nice -n 19 "$@"; }
base=$(cd "$1" && pwd -P); name=$2; shift 2
here=$(cd "$(dirname "$0")" && pwd -P); t="$base/trials/$name"
[ -e "$base/copy/THIS-IS-A-COPY" ] || { echo "refused: $base/copy is no copy of ours"; exit 2; }
[ ! -e "$t" ] || { echo "refused: $t exists already"; exit 2; }
. "$here/quiet.sh"
step() {
  quiet
  echo "== $(date +%T) $* ($(uptime | sed 's/.*load/load/'))"
  background bash "$here/measure-copy.sh" "$t/copy" "$@"
}
mkdir -p "$t"
# A copy-on-write clone where the disk has it, so three trials cost little space.
cp -c -R "$base/copy" "$t/copy" 2>/dev/null || { rm -rf "$t/copy"; cp -Rp --reflink=auto "$base/copy" "$t/copy"; }
[ ! -e "$base/commits.txt" ] || cp "$base/commits.txt" "$t/"
step prepare; step times before; step facts before
step "$@"
step facts after; step times after; step compare before after; step removed "$base/copy"
echo "== $(date +%T) done"
