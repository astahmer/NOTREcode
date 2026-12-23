#!/usr/bin/env bash
# A tiny stand-in for the copy, with an undo history half older than two weeks: rehearse.sh runs on it in seconds.
#   small-copy.sh <new folder>       then: rehearse.sh <new folder> small 14 <new folder>/names.tsv
# On jj 0.48.0 the rehearsal ends red: dropping the old steps leaves every older workspace on a broken chain, and the first
# command there breaks jj for all of them.
set -euo pipefail
export LC_ALL=C
[ ! -e "$1" ] || { echo "refused: $1 exists already"; exit 2; }
mkdir -p "$1"; base=$(cd "$1" && pwd -P); export JJ_CONFIG="$base/config.toml"
printf '[user]\nname = "small"\nemail = "small@localhost"\n' > "$JJ_CONFIG"
old=$(date -d '21 days ago' +%Y%m%d%H%M 2>/dev/null || date -v-21d +%Y%m%d%H%M)
export JJ_OP_TIMESTAMP="${old:0:4}-${old:4:2}-${old:6:2}T${old:8:2}:${old:10:2}:00Z"
j() { jj --no-pager --quiet "$@"; }
git init -q --bare "$base/origin.git"; j git init --colocate "$base/copy"; cd "$base/copy"; touch THIS-IS-A-COPY
[ "$(jj root)" = "$base/copy" ]
j describe -m start; j bookmark create main -r @; j git remote add origin "$base/origin.git"; j git push --all
j new -m "a change that gets lost"; echo old > old.txt; j status; lost=$(jj log --no-graph -r @ -T commit_id); j new main; j abandon "$lost"
printf '%s\trefs/old-history/%s\n' "$lost" "$lost" > "$base/names.tsv"; echo "$lost" > "$base/commits.txt"
for i in 1 2 3; do j new -m "old $i"; done
# jj's clean-up goes by the age of the files, the search for the first step to keep by the time in the steps.
unset JJ_OP_TIMESTAMP; find .jj/repo/op_store -type f -exec touch -t "$old" {} +
git pack-refs --all
echo "made: JJ_CONFIG=$JJ_CONFIG $(dirname "$0")/rehearse.sh $base small 14 $base/names.tsv"
