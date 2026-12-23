#!/usr/bin/env bash
# Plays the whole live clean-up on a clone of the copy, in the order the live one would use, then goes back.
#   rehearse.sh <folder with copy/> <name> <days> <names.tsv: sha, bookmark name or a whole refs/... that jj never reads>
# 1 clones .git and .jj/repo aside (the way back), 2 names every commit of the list, 3 drops the history as the live command
# would, 4 checks that no name, workspace or listed commit is lost and that a workspace with an unsaved edit and a stale one
# keep their files, 5 puts the clone back and counts everything again. `space` lines: KB used on the disk, and the largest git store.
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
# Low priority, inherited by every step. On a busy Mac start the script itself under `taskpolicy -b`, but that also slows the
# disk about 30 times: a clone of 280,000 files took 4 minutes without it and over 110 with it.
background() { nice -n 19 "$@"; }
base=$(cd "$1" && pwd -P); name=$2; days=$3; names=$(cd "$(dirname "$4")" && pwd -P)/$(basename "$4")
here=$(cd "$(dirname "$0")" && pwd -P); t="$base/trials/$name"; c="$t/copy"
[ -e "$base/copy/THIS-IS-A-COPY" ] || { echo "refused: $base/copy is no copy of ours"; exit 2; }
# A trial that still has the whole history (its lock test only added to it) is used as it is: a clone takes long.
[ ! -e "$t" ] || [ -e "$t/history-is-whole" ] || { echo "refused: $t exists already"; exit 2; }
clone() { background cp -c -R "$1" "$2" 2>/dev/null || { rm -rf "$2"; background cp -R --reflink=auto "$1" "$2"; }; }
. "$here/quiet.sh" # a step starts only while no landing gate and no main-check runs here
step() { quiet; local a; a=$(date +%s); echo "== $(date +%T) $*"; "$@"; echo "   $(( $(date +%s) - a )) s"; }
measure() { background bash "$here/measure-copy.sh" "$c" "$@"; }
name_all() {
  awk -F'\t' '{print "create " ($2 ~ /^refs\// ? $2 : "refs/heads/" $2) " " $1}' "$names" | git --git-dir="$c/.git" update-ref --stdin
  jj --no-pager --color=never -R "$c" --ignore-working-copy git import 2>&1 | tail -1
}
aside() { mkdir "$t/back"; clone "$c/.git" "$t/back/git" & clone "$c/.jj/repo" "$t/back/repo" & wait; }
back() { mkdir "$t/cleaned"; mv "$c/.git" "$t/cleaned/git"; mv "$c/.jj/repo" "$t/cleaned/repo"; mv "$t/back/git" "$c/.git"; mv "$t/back/repo" "$c/.jj/repo"; }
used() { df -k "$t" | awk 'NR==2{print $3}'; }
space() { echo "space: $1 $(( $(used) - start )) KB since the start, operations $(du -sk "$c/.jj/repo/op_store/operations" | cut -f1) KB, index $(du -sk "$c/.jj/repo/index" | cut -f1) KB"; }
largest() { local m=0 n; while :; do n=$(du -sk "$c/.git/objects" 2>/dev/null | cut -f1); [ "${n:-0}" -le $m ] || { m=$n; echo "$m" > "$t/largest"; }; sleep 2; done; }
workspaces() { # one with an edit jj has not seen, one made stale by a rewrite from elsewhere, also with such an edit
  for w in edited stale; do jj --no-pager --quiet -R "$c" workspace add --name $w -r 'main@origin' "$t/$w"; echo "saved" > "$t/$w/saved.txt"; (cd "$t/$w" && jj --no-pager --quiet describe -m $w); done
  jj --no-pager --quiet -R "$c" --ignore-working-copy rebase -r 'stale@' -d 'main@origin-'
  for w in edited stale; do echo "unsaved" > "$t/$w/unsaved.txt"; done
}
still() {
  for w in edited stale; do ( cd "$t/$w"; echo "-- $w"; jj --no-pager --color=never status 2>&1 | head -8
    [ $w = edited ] || { jj --no-pager --color=never workspace update-stale 2>&1 | head -8; jj --no-pager --color=never status 2>&1 | head -8; }
    echo "files: $(cat saved.txt unsaved.txt 2>&1 | tr '\n' ' ')" ); done
}
cost() { # what the private refs keep on the disk that nothing else does
  git --git-dir="$c/.git" for-each-ref --format='%(objectname)' refs/old-history > "$t/old"
  { cat "$t/old"; echo "--not"; git --git-dir="$c/.git" for-each-ref --format='%(objectname)' --exclude=refs/old-history; } |
    git --git-dir="$c/.git" rev-list --objects --stdin | cut -d' ' -f1 | git --git-dir="$c/.git" cat-file --batch-check='%(objectsize:disk)' |
    awk -v n="$(wc -l < "$t/old" | tr -d ' ')" '{s+=$1} END{printf "private refs: %d, they alone keep %d objects, %.1f MB\n", n, NR, s/1e6}'
}
bring_back() { # one lost change, by the commands a person would use
  local sha; sha=$(head -1 "$t/old"); cd "$t/edited"
  jj --no-pager --color=never log --no-graph -r "$sha" -T 'commit_id' 2>&1 | head -2; echo
  git --git-dir="$c/.git" update-ref "refs/heads/keep/back-${sha:0:8}" "$sha"
  jj --no-pager --color=never log --no-graph -r "keep/back-${sha:0:8}" -T 'commit_id ++ " " ++ description.first_line() ++ "\n"'
  jj --no-pager --color=never diff --stat -r "keep/back-${sha:0:8}" | tail -3
  jj --no-pager --quiet new "keep/back-${sha:0:8}" && jj --no-pager --color=never status | head -4; cd "$base"
}
mkdir -p "$t"; cut -f1 "$names" > "$t/named.txt"; cp "$base/commits.txt" "$t/commits.txt"
[ -e "$c" ] || step clone "$base/copy" "$c"
step workspaces
step measure facts before
# What the untouched copy held, measured by an earlier trial: the way back must have all of it.
original=$(ls -d "$base"/trials/*/results/before 2>/dev/null | grep -v "^$t/" | head -1); [ -z "$original" ] || cp -R "$original" "$t/results/original"
start=$(used)
step aside; space "after the clone aside"
step name_all
largest & sampler=$!; trap 'kill $sampler 2>/dev/null || true' EXIT
step measure drop "$days" live
kill $sampler; space "after the drop"; echo "space: git objects at their largest $(cat "$t/largest") KB"
step measure facts cleaned
step measure compare before cleaned
[ -z "$original" ] || step measure compare original cleaned
echo "named commits that resolve: $(git --git-dir="$c/.git" cat-file --batch-check='%(objecttype)' < "$t/named.txt" | grep -c '^commit') of $(wc -l < "$t/named.txt" | tr -d ' ')"
step still
step cost
step measure times cleaned
step bring_back
step back
step measure facts restored
step measure compare before restored
[ -z "$original" ] || step measure compare original restored
jj --no-pager --color=never -R "$c" --ignore-working-copy op log -n 1 --no-graph
echo "== $(date +%T) done"
