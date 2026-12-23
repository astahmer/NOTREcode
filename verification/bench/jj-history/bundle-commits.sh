#!/usr/bin/env bash
# Writes the commits of a sha list, with their whole history, into one git bundle, and proves it by restoring it.
#   bundle-commits.sh <copy> <sha list> <bundle>
# Works on a copy only (`THIS-IS-A-COPY`): a bundle needs refs, so it makes some for the time it runs.
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
copy=$(cd "$1" && pwd -P); list=$2; bundle=$3
[ -e "$copy/THIS-IS-A-COPY" ] || { echo "refused: $copy has no THIS-IS-A-COPY marker"; exit 2; }
g() { git --git-dir="$copy/.git" "$@"; }
want=$(grep -cE '^[0-9a-f]{40}$' "$list")
drop() { sed 's#^#delete refs/bundled/#' "$list" | g update-ref --stdin; }
sed 's#.*#create refs/bundled/& &#' "$list" | g update-ref --stdin
trap drop EXIT
sed 's#^#refs/bundled/#' "$list" | g bundle create -q "$bundle" --stdin
back=$(mktemp -d "$(dirname "$bundle")/restore-XXXXXX")
trap 'drop; rm -rf "$back"' EXIT
git init -q --bare "$back"
git --git-dir="$back" bundle verify -q "$bundle"
git --git-dir="$back" fetch -q "$bundle" 'refs/bundled/*:refs/heads/restored/*'
git --git-dir="$back" fsck --connectivity-only --no-dangling >/dev/null
got=$(git --git-dir="$back" for-each-ref --format='%(objectname)' | sort | comm -12 - <(sort -u "$list") | wc -l | tr -d ' ')
echo "$bundle: $(wc -c < "$bundle" | tr -d ' ') bytes, $got of $want commits restored into an empty repository"
[ "$got" = "$want" ]
