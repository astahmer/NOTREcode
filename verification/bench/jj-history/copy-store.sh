#!/usr/bin/env bash
# Copies jj's store and the git objects of a colocated repository to another machine, to measure on. Reads the source only.
#   copy-store.sh <repository> <ssh host> <folder on the host> [KB per second] [highest load here]   (default 40000, 15)
# It goes in small pieces. Before each one it waits, up to an hour in all, while this machine's load is over the limit or
# a landing gate runs on the host (/tmp/land-git.lock).
# No working copy, no git config (it can hold addresses and credentials), no hooks: the copy has no remote to push to.
# Safe beside running commands: a head is copied before what it points at, and nothing the source has is ever rewritten.
# Run again after a cut, it goes on where it stopped.
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
src=$(cd "$1" && pwd -P); host=$2; dest=$3; rate=${4:-40000}; limit=${5:-15}; waited=0
case $dest in /*) ;; *) echo "give the folder on $host as a full path"; exit 2;; esac
[ -d "$src/.jj/repo/op_store" ] && [ -d "$src/.git/objects" ] || { echo "$src is not a colocated jj repository"; exit 2; }
ssh -o BatchMode=yes "$host" "[ ! -e '$dest/copy' ] || [ -e '$dest/copy/THIS-IS-A-COPY' ]" || { echo "refused: $dest/copy on $host exists and is no copy of ours"; exit 2; }
ssh -o BatchMode=yes "$host" "mkdir -p '$dest/copy/.git' '$dest/copy/.jj' && touch '$dest/copy/THIS-IS-A-COPY'"
# 23 and 24: a file went away while it was being listed, as jj's heads do. Another pass settles it.
calm() { [ "$(uptime | sed 's/.*load average[s]*: *//; s/[ .].*//; s/,.*//')" -lt "$limit" ] && ssh -o BatchMode=yes "$host" '[ ! -e /tmp/land-git.lock ]'; }
wait_calm() {
  until calm; do
    [ "$waited" -lt 3600 ] || { echo "$(date +%T) stopped: too busy for an hour; run it again to go on"; exit 75; }
    sleep 30; waited=$((waited + 30))
  done
}
part() {
  local rc=0
  wait_calm
  for _ in 1 2 3 4 5; do
    rc=0; rsync -a --bwlimit="$rate" "$@" || rc=$?
    case $rc in 0) break;; 23|24) ;; *) return "$rc";; esac
  done
  [ "$rc" = 0 ] || return "$rc"
  echo "$(date +%T) copied $label, waited $waited s so far"
}
label=heads; part --delete "$src/.jj/repo/op_heads" "$host:$dest/copy/.jj/repo/"
label=refs; part --delete "$src/.git/packed-refs" "$src/.git/refs" "$src/.git/HEAD" "$host:$dest/copy/.git/"
label=working_copy; part "$src/.jj/working_copy" "$host:$dest/copy/.jj/"
ssh -o BatchMode=yes "$host" "mkdir -p '$dest/copy/.jj/repo/store/extra'"
label="store heads"; part --delete "$src/.jj/repo/store/extra/heads" "$host:$dest/copy/.jj/repo/store/extra/"
label=repo; part --exclude op_heads --exclude /repo/store/extra/heads --exclude '*.lock' --exclude /repo/op_store/views --exclude /repo/op_store/operations "$src/.jj/repo" "$host:$dest/copy/.jj/"
# The operation history: each view repeats nearly all of the one before it, so a piece shrinks 15 times when compressed.
# Only what the copy lacks goes, 500 files at a time, unpacked beside the store and then moved in: a cut leaves no half file.
pack='const z=require("node:zlib"),c=z.constants;require("node:stream").pipeline(process.stdin,z.createZstdCompress({params:{[c.ZSTD_c_compressionLevel]:1,[c.ZSTD_c_windowLog]:27,[c.ZSTD_c_enableLongDistanceMatching]:1}}),process.stdout,e=>{if(e)process.exit(1)})'
unpack='require("node:stream").pipeline(process.stdin,require("node:zlib").createZstdDecompress(),process.stdout,e=>{if(e)process.exit(1)})'
lists=$(mktemp -d "${TMPDIR:-/tmp}/copy-store.XXXXXX"); trap 'rm -rf "$lists"' EXIT
send() {
  tar -cf - -C "$src/.jj/repo/op_store/$1" -T "$2" | node -e "$pack" | ssh -o BatchMode=yes "$host" "set -e; export PATH=\$HOME/.nix-profile/bin:/run/current-system/sw/bin:\$PATH
    in='$dest/copy/incoming'; rm -rf \"\$in\"; mkdir -p \"\$in\" '$dest/copy/.jj/repo/op_store/$1'; set -o pipefail
    node -e '$unpack' | tar -xf - -C \"\$in\"; find \"\$in\" -type f -print0 | xargs -0 -J % mv % '$dest/copy/.jj/repo/op_store/$1/'; rmdir \"\$in\""
}
for kind in operations views; do
  (cd "$src/.jj/repo/op_store/$kind" && find . -type f | sed 's,^\./,,' | sort) > "$lists/here"
  ssh -o BatchMode=yes "$host" "cd '$dest/copy/.jj/repo/op_store/$kind' 2>/dev/null && find . -type f | sed 's,^\./,,' | sort" > "$lists/there" || true
  comm -23 "$lists/here" "$lists/there" > "$lists/missing"
  echo "$(date +%T) $kind: $(wc -l < "$lists/missing" | tr -d ' ') files to send"
  rm -f "$lists"/piece.*; split -a 4 -l 500 "$lists/missing" "$lists/piece."
  for piece in "$lists"/piece.*; do
    [ -s "$piece" ] || continue
    sent=0
    # A busy host drops a connection now and then: a piece is tried five times, a little later each time.
    for try in 1 2 3 4 5; do
      wait_calm
      if send "$kind" "$piece"; then sent=1; break; fi
      sleep $((try * 5))
    done
    [ "$sent" = 1 ] || { echo "$(date +%T) stopped: $kind ${piece##*.} failed five times; run it again to go on"; exit 1; }
    echo "$(date +%T) sent $kind ${piece##*.}, waited $waited s so far"; sleep 1
  done
done
label=objects; part --exclude 'tmp_*' "$src/.git/objects" "$host:$dest/copy/.git/"
ssh -o BatchMode=yes "$host" "printf '[core]\n\trepositoryformatversion = 0\n\tbare = false\n' > '$dest/copy/.git/config'"
