#!/usr/bin/env bash
# Measures a COPY of the shared jj/git repository before and after dropping old history. Never the live one:
# it refuses a folder without the marker file `THIS-IS-A-COPY`, and any folder under a `dev/` path.
#   measure-copy.sh <copy> prepare             a workspace to time in; it records the root folder as it is, so run it first
#   measure-copy.sh <copy> facts <label>       what is there: sizes, keep refs, names, unlanded changes, named commits
#   measure-copy.sh <copy> times <label>       status, describe, log, a git ref delete: 5 runs each
#   measure-copy.sh <copy> drop <days> [live]  jj op abandon of everything older, then jj util gc: of everything, or with
#                                              `live` as the real repository would, which spares git objects under two weeks old
#   measure-copy.sh <copy> gc                  jj util gc alone: the operation history stays
#   measure-copy.sh <copy> compare <a> <b>     what label b lost against label a
#   measure-copy.sh <copy> removed <untouched copy>   every commit the drop took: how many are older versions of a change that
#                                              is still there, and for the others their newest version, in removed.tsv
# Order: prepare, times before, facts before, drop, facts after, times after, compare (times moves its own workspace).
set -euo pipefail
export LC_ALL=C # a French number format makes awk drop the decimals
copy=$(cd "$1" && pwd -P); what=$2; shift 2
[ -e "$copy/THIS-IS-A-COPY" ] || { echo "refused: $copy has no THIS-IS-A-COPY marker"; exit 2; }
case "$copy/" in */dev/*) echo "refused: $copy is under dev/"; exit 2;; esac
out="$copy/../results"; mkdir -p "$out"; out=$(cd "$out" && pwd -P)
j() { jj --no-pager --color=never -R "$copy" --ignore-working-copy "$@"; }
g() { git --git-dir="$copy/.git" "$@"; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }

secs() { awk -v a="$1" -v b="$2" 'BEGIN{printf "%.3f", b-a}'; }

case $what in
prepare)
  jj --no-pager -R "$copy" workspace add --name measure -r 'main@origin' "$copy/../ws";;
facts)
  d="$out/$1"; mkdir -p "$d"
  j bookmark list --all-remotes -T 'name ++ "\t" ++ if(remote, remote, "local") ++ "\t" ++ added_targets.map(|c| c.commit_id()).join(",") ++ "\n"' | sort > "$d/bookmarks"
  j workspace list -T 'name ++ "\t" ++ target.commit_id() ++ "\n"' | sort > "$d/workspaces"
  j log --no-graph -r 'all() ~ ::main@origin ~ empty()' -T 'change_id ++ "\t" ++ commit_id ++ "\n"' | sort > "$d/unlanded"
  grep -E '^keep/' "$d/bookmarks" > "$d/keep-names" || true
  g for-each-ref --format='%(refname) %(objectname)' --exclude=refs/jj/keep | sort > "$d/refs"
  g for-each-ref --format='%(refname)' refs/jj/keep | wc -l | tr -d ' ' > "$d/keep"
  # Commits asked for by sha, one per line: with no bookmark left, only jj's keep refs hold them.
  if [ -e "$copy/../commits.txt" ]; then
    g cat-file --batch-check='%(objectname) %(objecttype)' < "$copy/../commits.txt" | sort > "$d/commits"
  fi
  { echo "packed-refs bytes: $(wc -c < "$copy/.git/packed-refs" | tr -d ' ')"
    echo "keep refs: $(cat "$d/keep")"
    echo "views: $(find "$copy/.jj/repo/op_store/views" -type f | wc -l | tr -d ' ') files, $(du -sk "$copy/.jj/repo/op_store/views" | cut -f1) KB"
    echo "operations: $(find "$copy/.jj/repo/op_store/operations" -type f | wc -l | tr -d ' ')"
    echo "git objects: $(du -sk "$copy/.git/objects" | cut -f1) KB; jj index: $(du -sk "$copy/.jj/repo/index" | cut -f1) KB"
    echo "bookmarks $(wc -l < "$d/bookmarks") workspaces $(wc -l < "$d/workspaces") unlanded $(wc -l < "$d/unlanded")"
  } | tee "$d/summary";;
times)
  d="$out/$1"; mkdir -p "$d"; ws="$copy/../ws"
  cd "$ws"; : > "$d/times"
  timed() { local n=$1 i a b; shift; for i in 1 2 3 4 5; do a=$(now); "$@" >/dev/null 2>&1 || { echo "$n failed: $*" | tee -a "$d/times"; return; }; b=$(now); echo "$n $(secs "$a" "$b")" >> "$d/times"; done; }
  edited() { date +%s%N > measure.txt; jj status; }
  timed status-clean jj status
  timed status-edited edited
  timed status-ignoring jj --ignore-working-copy status
  timed describe jj describe -m measured
  timed log jj log --no-graph -n 20
  refdrop() { g update-ref refs/heads/zz-measure "$(g rev-parse refs/remotes/origin/main)" && g pack-refs --all && g update-ref -d refs/heads/zz-measure; }
  timed git-pack-and-delete-one-ref refdrop
  awk '{v[$1]=v[$1]" "$2} END{for(k in v) print k":"v[k]}' "$d/times" | sort;;
drop)
  cutoff=$(j op log --no-graph -T 'time.start().format("%s") ++ " " ++ id ++ "\n"' | awk -v d="$1" -v n="$(date +%s)" '$1 < n-d*86400 && NR>1 && !f {print $2; f=1}')
  [ -n "$cutoff" ] || { echo "nothing older than $1 days"; exit 1; }
  a=$(now); j op abandon "..$cutoff"; b=$(now); if [ "${2:-}" = live ]; then j util gc; else j util gc --expire=now; fi; c=$(now)
  echo "op abandon $(secs "$a" "$b") s, gc $(secs "$b" "$c") s (from ${a%.*} over ${b%.*} to ${c%.*}, pauses not taken off)" | tee -a "$out/drop";;
gc)
  a=$(now); j util gc --expire=now; b=$(now)
  echo "gc alone $(secs "$a" "$b") s" | tee -a "$out/drop";;
removed)
  old=$(cd "$1" && pwd -P); d="$out/removed"; mkdir -p "$d"
  og() { git --git-dir="$old/.git" "$@"; }
  commits() { git --git-dir="$1/.git" cat-file --batch-all-objects --batch-check='%(objectname) %(objecttype)' | awk '$2=="commit"{print $1}' | sort; }
  commits "$old" > "$d/before" & commits "$copy" > "$d/after" & wait
  comm -23 "$d/before" "$d/after" > "$d/gone"
  # sha, tree, first parent, commit time, change, title. A commit git made has no change id: its sha stands in.
  og cat-file --batch < "$d/before" | awk -v OFS='\t' '
    function out() { if (sha != "") print sha, tree, parent, at, (change == "" ? sha : change), (title == "" ? "(no title)" : title) }
    $2=="commit" && NF==3 && length($1)==40 { out(); sha=$1; tree=parent=at=change=title=""; head=1; next }
    head && /^$/ { head=0; next }
    head && $1=="tree" { tree=$2 } head && $1=="parent" && parent=="" { parent=$2 }
    head && $1=="committer" { at=$(NF-1) } head && $1=="change-id" { change=$2 }
    !head && title=="" && NF { title=$0; gsub(/\t/, " ", title) } END { out() }' > "$d/meta"
  jj --no-pager --color=never -R "$old" --ignore-working-copy op log --no-graph \
    -T 'time.start().format("%s") ++ "\t" ++ time.end().format("%s") ++ "\t" ++ workspace_name ++ "\n"' > "$d/ops"
  # The newest version of each change that is wholly gone, unless it holds no edit of its own.
  awk -F'\t' -v OFS='\t' -v d="$d" '
    p==1 { gone[$1]=1; next }
    p==2 { tree[$1]=$2; if (!($1 in gone)) alive[$5]=1; next }
    !($1 in gone) { next }
    $5 in alive { older++; next }
    { versions[$5]++; if (!($5 in at) || $4 > at[$5]) { at[$5]=$4; line[$5]=$0 } }
    END { for (c in line) { split(line[c], f, "\t"); if (f[2]==tree[f[3]]) { empty++; continue } print line[c], versions[c]; kept++ }
      printf "older versions of a change still there: %d\nchanges wholly gone, empty: %d\nchanges wholly gone, with edits: %d\n", older, empty, kept > (d "/counts") }
  ' p=1 "$d/gone" p=2 "$d/meta" p=3 "$d/meta" | sort -t"$(printf '\t')" -k4,4nr > "$d/tips"
  # Titles first, they cost nothing: same title on main, else on a commit that stays. A commit younger than the copied operation
  # log is an artefact: git's objects were copied after it. Only what is left has its patch compared with main's: 11,815 patches
  # took 1.7 s each on a loaded M1.
  last=$(head -1 "$d/ops" | cut -f2)
  awk -F'\t' 'NR==FNR{gone[$1]=1;next} !($1 in gone){print $6}' "$d/gone" "$d/meta" | sort -u > "$d/kept-titles"
  og log --format=%s refs/remotes/origin/main > "$d/main-titles"
  awk -F'\t' -v OFS='\t' -v last="$last" -v now="$(date +%s)" '
    p==1 { main[$0]=1; next } p==2 { kept[$0]=1; next }
    p==3 { if ($3 != "") for (s=$1; s<=$2+1 && s<$1+120; s++) if (index("|" ws[s] "|", "|" $3 "|")==0) ws[s]=ws[s] (ws[s]==""?"":"|") $3; next }
    { v = ($4 > last-60) ? "younger than the copied log" : ($6 ~ /^test:remote snapshot/) ? "test:remote snapshot" : ($6 in main) ? "same title on main" : ($6 in kept) ? "title still there" : "nowhere else"
      printf "%s\t%s\t%.1f days\t%s\t%s\t%s versions\t%s\n", v, $1, (now-$4)/86400, (ws[$4]==""?"?":ws[$4]), $5, $7, $6 }
  ' p=1 "$d/main-titles" p=2 "$d/kept-titles" p=3 "$d/ops" p=4 "$d/tips" > "$d/by-title"
  awk -F'\t' '$1=="nowhere else"{print $2}' "$d/by-title" > "$d/to-compare"
  since=$(awk -F'\t' 'NR==1||$4<m{m=$4} END{print m-86400}' "$d/tips")
  og log -p --no-merges --no-textconv --no-ext-diff --since="$since" refs/remotes/origin/main | og patch-id --stable > "$d/main-patches" &
  og diff-tree --stdin -p --no-textconv --no-ext-diff < "$d/to-compare" | og patch-id --stable > "$d/tip-patches" & wait
  awk -F'\t' -v OFS='\t' '
    p==1 { split($0,a," "); main[a[1]]=1; next } p==2 { split($0,a," "); patch[a[2]]=a[1]; next }
    $1=="nowhere else" && ($2 in patch) && (patch[$2] in main) { $1="same patch on main" } { print }
  ' p=1 "$d/main-patches" p=2 "$d/tip-patches" p=3 "$d/by-title" > "$d/removed.tsv"
  echo "commits before $(wc -l < "$d/before" | tr -d ' '), after $(wc -l < "$d/after" | tr -d ' '), gone $(wc -l < "$d/gone" | tr -d ' ')"
  cat "$d/counts"; cut -f1 "$d/removed.tsv" | sort | uniq -c;;
compare)
  for f in bookmarks keep-names refs workspaces unlanded commits; do
    [ -e "$out/$1/$f" ] || continue
    echo "$f: $(comm -23 "$out/$1/$f" "$out/$2/$f" | tee "$out/lost-$1-$2-$f" | wc -l | tr -d ' ') lost of $(wc -l < "$out/$1/$f" | tr -d ' ')"
  done;;
esac
