#!/usr/bin/env bash
# How long agents wait on jj's shared import/export lock: fetch, new, describe, push, one alone and 10 started together.
#   locks.sh <copy> prepare          10 workspaces and a remote on this disk (never GitHub), next to the copy
#   locks.sh <copy> run <label>      one round, about a minute; appends to results/locks.tsv
# Columns: label, command, how many together, slowest s, median s, lock held in total s, longest hold s, holds, failures.
# The lock file exists while a command holds it (jj deletes it on release): a probe looks every millisecond.
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
copy=$(cd "$1" && pwd -P); what=$2; label=${3:-}
[ -e "$copy/THIS-IS-A-COPY" ] || { echo "refused: $copy has no THIS-IS-A-COPY marker"; exit 2; }
case "$copy/" in */dev/*) echo "refused: $copy is under dev/"; exit 2;; esac
root=$(cd "$copy/.." && pwd -P); remote="$root/remote.git"; out="$root/results"; mkdir -p "$out"
g() { git --git-dir="$copy/.git" "$@"; }
if [ "$what" = prepare ]; then
  [ -z "$(g remote)" ] || { echo "refused: the copy has a remote already"; exit 2; }
  git init -q --bare "$remote"; echo "$copy/.git/objects" > "$remote/objects/info/alternates"
  g for-each-ref --format='create refs/heads/%(refname:lstrip=3) %(objectname)' refs/remotes/origin | grep -v ' refs/heads/HEAD ' | git --git-dir="$remote" update-ref --stdin
  g remote add origin "$remote"
  for i in 0 1 2 3 4 5 6 7 8 9; do jj --no-pager -R "$copy" workspace add --quiet --name "lock$i" -r 'main@origin' "$root/w$i"; done
  exit 0
fi
[ "$(g remote get-url origin)" = "$remote" ] || { echo "refused: origin is not the remote on this disk"; exit 2; }
probe() { exec perl -MTime::HiRes=time,sleep,stat -e '
  my ($f, $o) = @ARGV; my ($in, $t0, $sum, $max, $n) = (0, 0, 0, 0, 0); my $stop = 0; $SIG{TERM} = sub { $stop = 1 };
  my $end = sub { my $d = time - $t0; $sum += $d; $max = $d if $d > $max; $n++ };
  while (!$stop) { my @s = stat $f; my $i = @s ? $s[1] : 0; if ($i != $in) { $end->() if $in; $t0 = time; $in = $i } sleep 0.001 }
  $end->() if $in; open my $h, ">", $o; printf $h "%.3f\t%.3f\t%d", $sum, $max, $n' "$copy/.jj/repo/git_import_export.lock" "$1"; }
one() { # <workspace number> <command>
  cd "$root/w$1"
  case $2 in
    new) jj --no-pager --quiet new;;
    describe) jj --no-pager --quiet describe -m "measured $RANDOM";;
    fetch) jj --no-pager --quiet git fetch;;
    push) jj --no-pager --quiet git push --change @;;
  esac
}
timed() { perl -MTime::HiRes=time -e 'my $o=shift; my $t=time; my $r=system(@ARGV); open my $h,">",$o; printf $h "%.3f %d\n", time-$t, $r?1:0' "$@"; }
if [ "$what" = one ]; then one "$3" "$4"; exit; fi
t=$(mktemp -d "$root/probe-XXXXXX"); trap 'rm -rf "$t"' EXIT
for command in describe new fetch push; do for many in 1 10; do
  # A push needs a described change with an edit that no remote has; a fetch needs something new to bring in.
  if [ $command = push ]; then
    for ((i = 0; i < many; i++)); do (cd "$root/w$i"; jj --no-pager --quiet new 'main@origin'; echo "$RANDOM$RANDOM" > measured.txt; jj --no-pager --quiet describe -m "push $i") >/dev/null 2>&1; done
  fi
  if [ $command = fetch ]; then
    tip=$(git --git-dir="$remote" rev-parse main)
    git --git-dir="$remote" update-ref refs/heads/main "$(git --git-dir="$remote" -c user.name=m -c user.email=m@localhost commit-tree -p "$tip" -m "new $RANDOM" "$tip^{tree}")"
  fi
  rm -f "$t"/*; probe "$t/lock" & p=$!
  pids=(); for ((i = 0; i < many; i++)); do timed "$t/run$i" bash "$0" "$copy" one "$i" $command >/dev/null 2>"$t/err$i" & pids+=($!); done
  wait "${pids[@]}"; kill "$p"; wait "$p" || true
  sort -n "$t"/run* | awk -v l="$label" -v c=$command -v m=$many -v k="$(cat "$t/lock")" -v OFS='\t' '{v[NR]=$1; f+=$2} END{print l, c, m, v[NR], v[int((NR+1)/2)], k, f}' | tee -a "$out/locks.tsv"
  cat "$t"/err* | grep -iE '^error' | sort | uniq -c | head -3 || true
done; done
