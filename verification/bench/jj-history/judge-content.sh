#!/usr/bin/env bash
# Which deleted changes are proven to live on: a change counts only when a kept commit of the same title leaves the very same
# files: every path it touched holds the same content (blob) and mode after it, or is deleted by both. Everything else, merges included, is listed for a private ref. Reads only; writes next to the lists.
#   judge-content.sh <copy with the whole history> <removed folder of a trial (by-title, meta, gone)>   -> proven, to-keep
# It reads trees only, never a patch: git patch-id wrote 2 GB for 200 commits here. A rebased change whose file also differs
# elsewhere is not proven, so it is kept: the error is on the safe side.
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
here=$(cd "$(dirname "$0")" && pwd -P); . "$here/quiet.sh"
copy=$(cd "$1" && pwd -P); d=$(cd "$2" && pwd -P); w=$d/content; mkdir -p "$w"; rm -f "$w"/part-*
export GIT_DIR="$copy/.git"
# change <tab> title, and commit <tab> title of the newest 20 kept commits of each title
awk -F'\t' -v OFS='\t' -v w="$w" '
  p==1 { gone[$1]=1; next }
  p==2 { if ($1=="same title on main" || $1=="title still there") { print $2, $7 > (w "/want"); title[$7]=1 } next }
  !($1 in gone) && ($6 in title) { print $6, $4, $1 }' p=1 "$d/gone" p=2 "$d/by-title" p=3 "$d/meta" |
  sort -t"$(printf '\t')" -k1,1 -k2,2nr | awk -F'\t' -v OFS='\t' 'n[$1]++ < 20 {print $3, $1}' > "$w/kept"
cat "$w/want" "$w/kept" | cut -f1 | sort -u > "$w/all"; split -l 2000 -a 4 "$w/all" "$w/part-"
echo "$(date +%T) $(wc -l < "$w/want" | tr -d ' ') changes against $(wc -l < "$w/kept" | tr -d ' ') kept commits"
rm -f "$w/steps.new"
# One git process at a time with little memory, 2,000 commits a step. A step that a gate ended runs again; done steps are kept.
small=(git -c core.packedGitLimit=256m -c core.packedGitWindowSize=32m -c core.deltaBaseCacheLimit=64m -c pack.threads=1 -c pack.windowMemory=128m)
for part in "$w"/part-*; do
  sum=$(git hash-object "$part"); ids=$w/id-$sum; echo "$ids" >> "$w/steps.new"
  while [ ! -e "$ids" ]; do
    quiet; code=0; INPUT=$part while_quiet "$w/raw" "${small[@]}" diff-tree --stdin -r --raw --no-renames --no-abbrev || code=$?
    if [ $code = 75 ]; then echo "$(date +%T) gave way at ${part##*/}"; continue; fi
    [ $code = 0 ] || { echo "git diff-tree failed: $code" >&2; exit 1; }
    perl -MDigest::MD5=md5_hex -ne 'sub out { print md5_hex(join "", sort @l), " $c\n" if $c && @l } if (/^([0-9a-f]{40})$/) { out(); $c=$1; @l=() } elsif (/^:\d+ (\d+) \S+ (\S+) \S+\t(.*)/) { push @l, "$1 $2 $3\n" } END { out() }' "$w/raw" > "$ids.new"; mv "$ids.new" "$ids"
  done
done
mv "$w/steps.new" "$w/steps"; rm -f "$w/raw"
xargs cat < "$w/steps" > "$w/ids"; echo "$(date +%T) $(wc -l < "$w/ids" | tr -d ' ') changes read"
awk -F'\t' -v OFS='\t' '
  p==1 { split($0, a, " "); id[a[2]]=a[1]; next }
  p==2 { if ($1 in id) { k=$2 SUBSEP id[$1]; if (!(k in at)) at[k]=$1 } next }
  ($1 in id) && (($2 SUBSEP id[$1]) in at) { print $1, at[$2 SUBSEP id[$1]] }' p=1 "$w/ids" p=2 "$w/kept" p=3 "$w/want" > "$d/proven"
awk -F'\t' 'p==1{ok[$1]=1; next} ($1=="same title on main" || $1=="title still there" || $1=="nowhere else") && !($2 in ok) {print $2}' p=1 "$d/proven" p=2 "$d/by-title" > "$d/to-keep"
[ -s "$d/to-keep" ] && [ -s "$d/proven" ] || { echo "one of the lists is empty: the comparison did not work" >&2; exit 1; }
echo "$(date +%T) proven to live on $(wc -l < "$d/proven" | tr -d ' '), kept under a private ref $(wc -l < "$d/to-keep" | tr -d ' ')"
