#!/usr/bin/env bash
# queue-stub.sh [<shard-unit.ts> [<part>]]: drives the real shard-unit.ts against a fake fleet (stub `ssh`, `rsync`, `pnpm` and
# `timeout`, so no test runs at all). Every host claims from one queue: every file runs once, a slow host leaves the file a
# fast one finishes sooner, a file with host-bound tests runs where they run, a host whose run leaves no Vitest summary
# stops claiming and another host runs its files, a red file leaves the run at 1, an empty selection runs nothing, and a
# selected list is queued the same way. A part has a fleet of its own, so shard-unit.test.ts runs them side by side;
# without one, all of them run.
set -u
PART=${2:-all}; part() { [ "$PART" = all ] || [ "$PART" = "$1" ]; }
HERE=$(cd "$(dirname "$0")/.." && pwd)
SU=$(cd "$(dirname "${1:-$HERE/shard-unit.ts}")" && pwd)/$(basename "${1:-$HERE/shard-unit.ts}")
S=$(mktemp -d "${TMPDIR:-/tmp}/shard-queue.XXXXXX"); trap 'if [ "${STUB_DEBUG:-0}" = 1 ]; then echo "kept $S" >&2; else rm -rf "$S"; fi' EXIT
TIMEOUT=$(command -v timeout) # the real one: `$S/bin` puts a stub before it
pass=0 fail=0
# macOS pads what wc prints, and a padded number is not the number a check compares
wc() { command wc "$@" | tr -d ' '; }
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
unset FAKE_HOST
# A real shard's env reaches the tests it runs locally (land-git.sh exports LANDER_CONFIG):
# this fake fleet starts from none of them.
unset $(compgen -v | grep -E '^(SHARD|LANDER)_')
mkdir -p "$S/bin" "$S/hosts" "$S/tree" "$S/hosts/eve@eve" "$S/hosts/me@cascade"
export FAKE_ROOT=$S SHARD_HOSTS_FILE=$S/hosts.tsv SHARD_DURATIONS=$S/results.json SHARD_REMOTE_ROOT=fleet/ci SHARD_PNPM=$S/bin/pnpm PATH=$S/bin:$PATH

# What each file takes on each host: `a` 40 s here and 400 s on the others, `s` (its tests skip here) longest on cascade.
node -e '
const times = { a: [40, 400, 400], b: [90, 100, 100], c: [90, 100, 100], d: [90, 100, 100], e: [90, 100, 100], f: [50, 50, 50], s: [1, 20, 30] }
const files = at => Object.fromEntries(Object.entries(times).map(([name, on]) => [`${name}.test.ts`, { duration: on[at] * 1000 }]))
const write = (file, projects) => require("fs").writeFileSync(`${process.argv[1]}/${file}`, JSON.stringify({ version: 1, projects }))
write("results.json", { unit: { files: files(2) } })
write("host-durations.json", { me: { files: files(0) }, eve: { files: files(1) }, cascade: { files: files(2) } })' "$S"
export FAKE_FILES="a.test.ts b.test.ts c.test.ts d.test.ts e.test.ts f.test.ts s.test.ts"
echo "it.skipIf(notLinux)('runs there', () => {})" >"$S/tree/s.test.ts"
printf 'me local 22 10 4 4.8\neve eve@eve 2222 16 2 1.2\ncascade me@cascade 22 12 2 1.0\n' >"$S/hosts.tsv"
for h in eve@eve me@cascade; do echo 1 >"$S/hosts/$h/load"; done
echo eve >"$S/hosts/eve@eve/name"; echo cascade >"$S/hosts/me@cascade/name"

cat >"$S/bin/ssh" <<'EOF'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case $1 in -n) shift ;; -o | -p) shift 2 ;; *) break ;; esac; done
target=$1; shift; home=$FAKE_ROOT/hosts/$target
[ -f "$home/load" ] || exit 255
case "$*" in *loadavg*) echo "$(cat "$home/load") 8000 0 0 lacks=$(cat "$home/no-command" 2>/dev/null) disk=$(cat "$home/disk" 2>/dev/null)"; exit 0 ;; esac
lacks=""; [ -f "$home/lacks" ] && lacks="command() { [ \"\$2\" = $(cat "$home/lacks") ] && return 1; builtin command \"\$@\"; };"
cmd=$lacks$(printf '%s' "$*" | sed -E 's/(^|[; ])timeout [0-9]+ /\1/g')
cd "$home" && FAKE_HOST=$(cat "$home/name" 2>/dev/null || basename "$home") PATH=$FAKE_ROOT/bin:$PATH bash -c "pnpm() { \"\$FAKE_ROOT/bin/pnpm\" \"\$@\"; }; $cmd"
EOF
cat >"$S/bin/rsync" <<'EOF'
#!/usr/bin/env bash
args=(); while [ $# -gt 0 ]; do case $1 in -e | --exclude) shift 2 ;; -*) shift ;; *) args+=("$1"); shift ;; esac; done
src=${args[0]}; dest=${args[1]}
case $dest in *:*) t=${dest%%:*}; [ -f "$FAKE_ROOT/hosts/$t/load" ] || exit 255; dest=$FAKE_ROOT/hosts/$t/${dest#*:} ;; esac
# Case 3 kills the host that claimed first, so that host has to be eve: its tree ships here before the others', and the
# queue host starts its own shard only once every remote said `.log.shipped`. Another host waits for eve's first batch.
if [ -e "$FAKE_ROOT/eve-first" ] && [ "$(cat "$FAKE_ROOT/hosts/$t/name" 2>/dev/null)" != eve ]; then
  for _ in $(seq 1 400); do [ -e "$FAKE_ROOT/ran-eve" ] && break; sleep 0.05; done
  [ -e "$FAKE_ROOT/eve-overdue" ] && sleep 1 # case 3h: twice what the plan gives eve's first batch
fi
mkdir -p "$dest"
case $src in */tree/) echo "$t" >>"$FAKE_ROOT/ships"; [ -e "$FAKE_ROOT/ship-waits" ] && for _ in $(seq 1 400); do [ -e "$FAKE_ROOT/ship-goes" ] && break; sleep 0.05; done ;; esac
if [ -d "$src" ]; then cp -Rf "$src"/. "$dest"/; else cp -f "$src" "$dest"/; fi
EOF
cat >"$S/bin/timeout" <<'EOF'
#!/usr/bin/env bash
shift; exec "$@"
EOF
cat >"$S/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
[ "$1" = install ] && exit 0
host=${FAKE_HOST:-local}
if [ "$1" = exec ] && [ "$2" = vitest ] && [ "$3" = list ]; then
  json=""; for a in "$@"; do case $a in --json=*) json=${a#--json=} ;; esac; done
  node -e 'const files=process.argv[1].split(" ").filter(Boolean).map((f)=>({file:process.cwd()+"/"+f}));process.stdout.write(JSON.stringify(files))' "$FAKE_FILES" >"$json"
  exit 0
fi
files=(); for a in "$@"; do case $a in *.test.ts) files+=("$a") ;; esac; done
echo "$host ${files[*]}" >>"$FAKE_ROOT/calls"
case " $* " in *" --pool=forks "*) echo "$host" ;; *) echo "$host default" ;; esac >>"$FAKE_ROOT/pools"
# Case 6: the queue host's floor ends once another host ran a batch, and that batch gives this host time to start too early.
if [ -n "${FAKE_FLOOR:-}" ]; then
  if [ "$host" = local ]; then [ -e "$FAKE_FLOOR" ] || : >"$FAKE_ROOT/local-early"
  else
    for _ in $(seq 1 40); do [ -e "$FAKE_FLOOR" ] || [ -e "$FAKE_ROOT/local-early" ] && break; sleep 0.05; done
    echo 0 >"$FAKE_FLOOR"
  fi
fi
: >"$FAKE_ROOT/ran-$host"
# Case 3f: a helper with work left after the others ended theirs, inside the time its files cost it.
if [ -e "$FAKE_ROOT/last-$host" ]; then
  for _ in $(seq 1 400); do [ "$(awk '{ for (i = 2; i <= NF; i++) print $i }' "$FAKE_ROOT/calls" | sort -u | wc -l)" -ge 7 ] && break; sleep 0.05; done
  sleep 1
fi
# Case 3e: the first file ends red before the batch hangs, as Vitest reports a file that ended.
[ -e "$FAKE_ROOT/hangs-red-$host" ] && { echo "${files[0]}" >"$FAKE_ROOT/hung-red"; printf ' ❯ |unit| %s (2 tests | 1 failed) 12ms\n   ✓ holds 3ms\n   × it works 9ms\n' "${files[0]}"; }
[ -e "$FAKE_ROOT/hangs-$host" ] && { echo $$ >"$FAKE_ROOT/hung-pid"; exec sleep 60; }
[ -e "$FAKE_ROOT/dies-$host" ] && { echo "Killed"; exit 137; }
rm "$FAKE_ROOT/drops-$host" 2>/dev/null && { echo "Killed"; exit 137; }
# Case 10: eve drops out in its second batch, once this host is inside its first; that one ends when eve is known lost.
if [ -e "$FAKE_ROOT/halfway" ]; then
  runs=$(grep -c "^$host " "$FAKE_ROOT/calls")
  if [ "$host" = eve ] && [ "$runs" -ge 2 ]; then
    for _ in $(seq 1 400); do [ -e "$FAKE_ROOT/ran-local" ] && break; sleep 0.05; done
    echo "Killed"; exit 137
  elif [ "$host" = local ] && [ "$runs" = 1 ]; then
    for _ in $(seq 1 400); do [ -s "$(cat "$FAKE_ROOT/halfway")/lost.note" ] && break; sleep 0.05; done
  fi
fi
red=0
for f in "${files[@]}"; do
  if grep -qxF "$host $f" "$FAKE_ROOT/rules" 2>/dev/null; then echo " FAIL  |unit| $f > it works"; red=$((red + 1))
  elif grep -qxF "$host $f" "$FAKE_ROOT/skips" 2>/dev/null; then echo " ↓ |unit| $f (2 tests | 2 skipped)"; else echo " ✓ |unit| $f (1 test) 3ms"; fi
done
echo " Test Files  $red failed | $((${#files[@]} - red)) passed (${#files[@]})"
[ "$red" = 0 ]
EOF
chmod +x "$S/bin/"*
: >"$S/rules"
runs() { awk 'NF > 1 { for (i = 2; i <= NF; i++) print $i }' "$S/calls"; }
run() { : >"$S/calls"; node "$SU" "$S/tree" "$1" 2>"$1.err"; echo $? >"$1.rc"; }

if part green; then
# 1. Green fleet: every file once, each where the plan puts it, one log section per host.
out=$S/run1; run "$out"
check "green: exit 0" '[ "$(cat "$out.rc")" = 0 ]'
check "no host lost: no note of one" '[ ! -e "$out/lost.note" ]'
check "every file ran exactly once" '[ "$(runs | sort | uniq -c | awk "\$1 != 1" | wc -l)" -eq 0 ]'
check "all seven files ran" '[ "$(runs | sort -u | wc -l)" -eq 7 ]'
check "a host ten times slower leaves the long file to the fast one, though it asks first" 'grep -q "^local .*a.test.ts" "$S/calls"'
check "a file with tests that skip here runs on the host where they run" 'grep -q "^cascade .*s.test.ts" "$S/calls"'
check "the answer log has one section per host that ran" '[ "$(grep -c "^=== shard" "$out/tests.log")" -ge 2 ]'
check "the note names the queue, the ends and their spread" 'grep -q "queue 7 files, longest 90s, rounds" "$out/shards.note" && grep -q "ends .*spread" "$out/shards.note"'

check "nothing skipped, no command missing there: the note mentions neither" '! grep -Eq "skipped tests|commands:.* on (eve|cascade)" "$out/shards.note"'
printf 'local b.test.ts\neve b.test.ts\ncascade b.test.ts\n' >"$S/skips"; echo jq, >"$S/hosts/eve@eve/no-command"; out=$S/run1s; run "$out"; : >"$S/skips"
check "skipped: exit 0, and the note names the file" '[ "$(cat "$out.rc")" = 0 ] && grep -q "; skipped tests: b.test.ts 2/2 on " "$out/shards.note"'

check "a host that lacks a command: named, and the run stays green" '[ "$(cat "$out.rc")" = 0 ] && grep -Eq "; missing commands: (.* on me, )?jq on eve$" "$out/shards.note"'
rm -f "$S/hosts/eve@eve/no-command"

# 2. A red file leaves the run at 1 and its FAIL line is in the merged log.
printf 'local b.test.ts\neve b.test.ts\ncascade b.test.ts\n' >"$S/rules"; out=$S/run2; run "$out"
check "red: exit 1" '[ "$(cat "$out.rc")" = 1 ]'
check "the red file is in the merged log" 'grep -q "FAIL  |unit| b.test.ts" "$out/tests.log"'
check "every file still ran once" '[ "$(runs | sort | uniq -c | awk "\$1 == 1" | wc -l)" -eq 7 ]'
: >"$S/rules"
fi

if part dead; then
# 3. A host whose run dies leaves no summary: it stops claiming, another host runs its files, the run is green. Every
# other host waits for eve's first batch, so the host that dies is the one that claimed first instead of whoever won a race.
rm -f "$S/ran-eve"; touch "$S/dies-eve" "$S/eve-first"; out=$S/run3; run "$out"; rm -f "$S/dies-eve" "$S/eve-first" "$S/ran-eve"
check "dead run: exit 0 once another host ran the files" '[ "$(cat "$out.rc")" = 0 ]'
check "the lost host is named with what it finished and why, and only that one" '[ "$(cat "$out/lost.note")" = "helper lost: eve after 0 files (Killed)" ]'
check "the killed batch is named in the log" 'grep -q "=== batch 1 eve (did not complete)" "$out/eve.log"'
check "a file the killed host ran went once more, on another host" '[ "$(sort "$S/calls" | awk "{print \$2}" | sort | uniq -d | wc -l)" -ge 1 ]'
check "every file finished on a host that lived" '[ "$(grep -v "^eve " "$S/calls" | awk "{ for (i = 2; i <= NF; i++) print \$i }" | sort -u | wc -l)" -eq 7 ] && ! grep -q retried "$out/shards.note"'

# 3a. The fast host dies: the plan forgets it, or its long file would wait for a host that never asks again.
touch "$S/dies-local"; out=$S/run3a; : >"$S/calls"; "$TIMEOUT" 30 node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc3a=$?; rm -f "$S/dies-local"
check "the fast host died: the slow ones run its long file too, exit 0" '[ "$rc3a" = 0 ] && grep -v "^local " "$S/calls" | grep -q "a.test.ts"'
check "the queue host is no helper: its own end is not a lost one" '[ ! -e "$out/lost.note" ]'

fi

if part late; then
# 3d. A helper never ends its first batch: once the others have nothing left and it is late by what its files cost there,
# one of them runs those files, and the run over there is ended. Times in ms, or the plan would allow it minutes.
cp "$S/host-durations.json" "$S/host-durations.whole"
node -e 'const fs = require("fs"); const at = process.argv[1]; const all = JSON.parse(fs.readFileSync(at, "utf8")); for (const { files } of Object.values(all.projects)) for (const file of Object.values(files)) file.duration /= 1000; fs.writeFileSync(at, JSON.stringify(all))' "$S/host-durations.json"
late() { # late <out>: eve hangs on its first batch → the run's exit code
  rm -f "$S/ran-eve" "$S/hung-pid"; touch "$S/hangs-eve" "$S/eve-first"; : >"$S/calls"
  SHARD_REMOTE_ROUND_MS=100 "$TIMEOUT" 40 node "$SU" "$S/tree" "$1" >/dev/null 2>&1; echo $? >"$1.rc"; rm -f "$S/hangs-eve" "$S/eve-first" "$S/ran-eve"
}
once_elsewhere() { [ "$(grep -v "^eve " "$S/calls" | awk "{ for (i = 2; i <= NF; i++) print \$i }" | sort | uniq -c | awk "\$1 == 1" | wc -l)" -eq 7 ]; }
counted() { grep -oE " [0-9]+w [0-9]+f " "$1/shards.note" | awk '{ sub("f", "", $2); n += $2 } END { print n }'; } # files the note counts, over every host
out=$S/run3d; late "$out"
check "late helper: exit 0, long before its batch would have ended" '[ "$(cat "$out.rc")" = 0 ]'
check "every file it held finished on another host, once" 'once_elsewhere'
check "the note names it, how late it was and who ran its files" 'grep -Eq "^helper lost: eve after 0 files \(0m[0-9]+s late with [1-7] files, run again on (me|cascade)\)$" "$out/lost.note"'
gone=0; for _ in $(seq 1 100); do kill -0 "$(cat "$S/hung-pid")" 2>/dev/null || { gone=1; break; }; sleep 0.05; done
check "its run was ended over there" '[ "$gone" = 1 ]'

# 3e. A red counts from either side: from a file the late helper had ended, and from the run that took its files over.
touch "$S/hangs-red-eve"; out=$S/run3e; late "$out"; rm -f "$S/hangs-red-eve"; hung=$(cat "$S/hung-red")
check "a file the late helper ended red refuses, though it is green elsewhere" '[ "$(cat "$out.rc")" = 1 ]'
check "the merged log names that red test once" '[ "$(grep -cF " FAIL  $hung > it works" "$out/tests.log")" = 1 ]'
check "its files still ran once elsewhere, and the note counts each once" 'once_elsewhere && [ "$(counted "$out")" = 7 ]'
for f in $FAKE_FILES; do printf 'local %s\ncascade %s\n' "$f" "$f"; done >"$S/rules"; out=$S/run3g; late "$out"; : >"$S/rules"
check "a red of the run that took the files over refuses" '[ "$(cat "$out.rc")" = 1 ] && grep -q "^helper lost: eve" "$out/lost.note"'
# 3h. It is past its time before the others claim: a plan that takes it for free leaves it files nobody else asks for.
touch "$S/eve-overdue"; out=$S/run3h; late "$out"; rm -f "$S/eve-overdue"
check "files planned for a helper that is late run elsewhere: exit 0, each once" '[ "$(cat "$out.rc")" = 0 ] && once_elsewhere'
check "that helper is named, and how late it was" 'grep -Eq "^helper lost: eve after 0 files \([0-9]+m[0-9]+s late with [1-7] files, run again on (me|cascade)\)$" "$out/lost.note"'
mv "$S/host-durations.whole" "$S/host-durations.json"

# 3f. A healthy helper that is only the last to end keeps its files: the others are free and idle, and it is not late.
rm -f "$S/ran-eve"; touch "$S/last-eve" "$S/eve-first"; out=$S/run3f; run "$out"; rm -f "$S/last-eve" "$S/eve-first" "$S/ran-eve"
check "a healthy helper keeps its files: exit 0, nobody is named lost" '[ "$(cat "$out.rc")" = 0 ] && [ ! -e "$out/lost.note" ]'
check "each file ran once, some on that helper, and the note counts seven" '[ "$(runs | sort | uniq -c | awk "\$1 == 1" | wc -l)" -eq 7 ] && grep -q "^eve " "$S/calls" && [ "$(counted "$out")" = 7 ]'
fi

if part dropped; then
# 3b. Every host drops its first batch: nobody claims any more, so the rest runs once more on a host that answers.
for h in local eve cascade; do touch "$S/drops-$h"; done; out=$S/run3b; run "$out"; rm -f "$S"/drops-*
check "every host dropped: the rest is retried, exit 0, the note says so" '[ "$(cat "$out.rc")" = 0 ] && grep -q "retried 7 files on" "$out/shards.note" && grep -q "^=== retry .* 7 files" "$out/tests.log"'
for h in local eve cascade; do touch "$S/dies-$h"; done; out=$S/run3c; run "$out"; rm -f "$S"/dies-*
check "no host ever completes: rc 75, never green" '[ "$(cat "$out.rc")" = 75 ] && [ "$(cat "$out/rc")" = 75 ]'

fi

if part disk; then
# 3h. A host under 10 GB free gets nothing, also when no other host is left; at 10 GB it helps.
echo 9 >"$S/hosts/eve@eve/disk"; echo 10 >"$S/hosts/me@cascade/disk"; : >"$S/ships"; out=$S/run3h; run "$out"
check "a full helper: exit 0, every file ran once, none there, and nothing was sent there" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort | uniq -c | awk "\$1 == 1" | wc -l)" -eq 7 ] && ! grep -q "^eve " "$S/calls" && ! grep -q "^eve@eve" "$S/ships"'
check "the note names it with what is free, and the host at the limit helped" 'grep -q "eve skipped (disk-9G)" "$out/shards.note" && grep -q "^cascade " "$S/calls"'
echo 3 >"$S/hosts/me@cascade/disk"; out=$S/run3i; run "$out"; rm -f "$S"/hosts/*/disk
check "every helper full: this host runs it all" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort -u | wc -l)" -eq 7 ] && ! grep -qv "^local " "$S/calls"'
fi

printf 'a.test.ts\nc.test.ts\n' >"$S/selected.files"; : >"$S/empty.files"
if part selected; then
# 4. The lander's selected list is queued the same way; an empty list runs nothing.
: >"$S/calls"
SHARD_FILES=$S/selected.files node "$SU" "$S/tree" "$S/run4" >/dev/null 2>&1; rc4=$?
check "selected: exit 0 and only its two files ran" '[ "$rc4" = 0 ] && [ "$(runs | sort -u | tr "\n" " ")" = "a.test.ts c.test.ts " ]'
SHARD_FILES=$S/empty.files node "$SU" "$S/tree" "$S/run5" 2>/dev/null; rc5=$?
check "empty selection: exit 0 and nothing to run" '[ "$rc5" = 0 ] && grep -q "nothing to run" "$S/run5/shards.note"'

fi

# 5. SHARD_AWAY_FILES, the line's own changed files, ran here already. One whose tests may skip here runs on another host
# too, once, whatever the record says of it; the others do not, and no host's answer is a note, never a red.
printf 's.test.ts\nb.test.ts\n' >"$S/away.files"
away() { : >"$S/calls"; SHARD_AWAY_FILES=$S/away.files SHARD_FILES=$2 node "$SU" "$S/tree" "$1" >/dev/null 2>&1; echo $? >"$1.rc"; }
if part away; then
out=$S/run5a; away "$out" "$S/empty.files"
check "own file alone: it runs on one other host, not here, and the plain one nowhere" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs)" = s.test.ts ] && ! grep -q "^local" "$S/calls" && grep -q "s.test.ts (1 test)" "$out/tests.log"'
check "own file alone: the note names the host" 'grep -q "also ran on eve: s.test.ts" "$out/away.note"'
out=$S/run5b; away "$out" "$S/selected.files"
check "own file beside a selection: every file once, the own one elsewhere" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort | tr "\n" " ")" = "a.test.ts c.test.ts s.test.ts " ] && ! grep -q "^local .*s.test.ts" "$S/calls"'
echo "eve s.test.ts" >"$S/skips"; echo jq, >"$S/hosts/eve@eve/no-command"; out=$S/run5g; away "$out" "$S/empty.files"; : >"$S/skips"; rm -f "$S/hosts/eve@eve/no-command"
check "own file skipped elsewhere: still green, and the note says it was skipped there and what that host lacks" '[ "$(cat "$out.rc")" = 0 ] && grep -q "also ran on eve: s.test.ts; skipped tests: s.test.ts 2/2 on eve; missing commands: jq on eve$" "$out/away.note"'
echo "eve s.test.ts" >"$S/rules"; out=$S/run5c; away "$out" "$S/empty.files"; : >"$S/rules"
check "own file red elsewhere: exit 1 and its FAIL line is in the merged log" '[ "$(cat "$out.rc")" = 1 ] && grep -q "FAIL  |unit| s.test.ts" "$out/tests.log"'
fi

if part away-lost; then
touch "$S/dies-eve"; out=$S/run5d; away "$out" "$S/selected.files"; rm -f "$S/dies-eve"
check "the other host dies: the selection still ends green, the own file is named as not run" '[ "$(cat "$out.rc")" = 0 ] && grep -q "not run on another host (eve did not finish): s.test.ts" "$out/away.note"'
for h in eve@eve me@cascade; do mv "$S/hosts/$h/load" "$S/hosts/$h/off"; done
out=$S/run5e; away "$out" "$S/empty.files"
for h in eve@eve me@cascade; do mv "$S/hosts/$h/off" "$S/hosts/$h/load"; done
check "no other host answers: nothing runs, exit 0, the note says so" '[ "$(cat "$out.rc")" = 0 ] && [ ! -s "$S/calls" ] && grep -q "not run on another host (none answered): s.test.ts" "$out/away.note"'
# A quarantined own file: the unit project of no host runs it, so no host is asked and none is lost over it.
mkdir -p "$S/tree/tooling/quarantine"
printf '{"entries":[{"file":"s.test.ts"}]}' >"$S/tree/tooling/quarantine/quarantine.json"
touch "$S/dies-eve"; out=$S/run5f; away "$out" "$S/empty.files"; rm -f "$S/dies-eve" "$S/tree/tooling/quarantine/quarantine.json"
check "own file in quarantine: no host runs it, exit 0, no note about it" '[ "$(cat "$out.rc")" = 0 ] && [ ! -s "$S/calls" ] && [ ! -s "$out/away.note" ]'

fi

if part floor; then
# 6. SHARD_LOCAL_AFTER: the gate's floor still runs on this host, so the other hosts start and this one waits for its answer.
out=$S/run6; export FAKE_FLOOR=$S/floor.rc SHARD_LOCAL_AFTER=$S/floor.rc; run "$out"; unset FAKE_FLOOR SHARD_LOCAL_AFTER
check "floor running: another host ran a batch, this one claimed nothing before the floor's answer" 'grep -qv "^local " "$S/calls" && [ ! -e "$S/local-early" ]'
check "floor running: every file ran, exit 0" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort -u | grep -c .)" = 7 ]'
check "floor running: the end counts from the start of the shards, the wait for the floor included" 'grep -Eq "ends.* me 0m0[2-9]s" "$out/shards.note"'

fi

if part alone; then
# 10. The last host takes everything left in one run: from the start when no other host is there, and once the only other
# one drops out halfway. 24 files of 40 s: 240 s for this host alone, so its share would otherwise go in several rounds.
cp "$S/host-durations.json" "$S/host-durations.whole"
many=$(for n in $(seq 10 33); do printf 'g%s.test.ts ' "$n"; done); many=${many% }
node -e '
const files = Object.fromEntries(process.argv[2].split(" ").map(name => [name, { duration: 40_000 }]))
require("fs").writeFileSync(process.argv[1], JSON.stringify({ version: 1, projects: { me: { files }, eve: { files } } }))' "$S/host-durations.json" "$many"
seven=$FAKE_FILES; export FAKE_FILES=$many
batches() { grep -c "^$1 " "$S/calls"; }
every() { [ "$(grep -v "^eve " "$S/calls" | cat - "$S/eve-done" | awk '{ for (i = 2; i <= NF; i++) print $i }' | sort | uniq -c | awk '$1 == 1' | grep -c .)" = 24 ]; }
: >"$S/eve-done"; export SHARD_EXCLUDE="eve|cascade"
out=$S/run10a; run "$out"
check "one host: every file in one run, exit 0, and the note says one round" '[ "$(cat "$out.rc")" = 0 ] && [ "$(batches local)" = 1 ] && every && grep -q "rounds me 1" "$out/shards.note"'
echo "local g20.test.ts" >"$S/rules"; out=$S/run10b; run "$out"; : >"$S/rules"
check "one host: a red in that one run refuses and is named" '[ "$(cat "$out.rc")" = 1 ] && grep -q "FAIL  |unit| g20.test.ts" "$out/tests.log"'
export SHARD_EXCLUDE=cascade
out=$S/run10c; run "$out"; grep "^eve " "$S/calls" >"$S/eve-done"
check "two hosts: both take part, every file once, nobody lost" '[ "$(cat "$out.rc")" = 0 ] && [ "$(batches local)" -ge 1 ] && [ "$(batches eve)" -ge 1 ] && every && [ ! -e "$out/lost.note" ]'
out=$S/run10d; rm -f "$S/ran-local"; echo "$out" >"$S/halfway"; run "$out"; rm -f "$S/halfway"; grep -m 1 "^eve " "$S/calls" >"$S/eve-done"
check "the second host drops out halfway: exit 0, it is named with what it finished" '[ "$(cat "$out.rc")" = 0 ] && grep -Eq "^helper lost: eve after [1-9][0-9]* files \(Killed\)$" "$out/lost.note"'
check "its first batch counts, the files of its second and all others end here, each once" every
check "what was left then ran in one run" '[ "$(batches local)" = 2 ]'
unset SHARD_EXCLUDE; export FAKE_FILES=$seven; mv "$S/host-durations.whole" "$S/host-durations.json"
fi

if part first; then
# 11. A gate's likely reds and direct tests: one helper alone claims exactly those first, the short likely red among them.
printf 'b.test.ts\nc.test.ts\n' >"$S/direct.files"; echo f.test.ts >"$S/red.files"
out=$S/run11; export SHARD_EXCLUDE="me|cascade" SHARD_FIRST=$S/direct.files SHARD_LIKELY_RED=$S/red.files; run "$out"; unset SHARD_EXCLUDE SHARD_FIRST SHARD_LIKELY_RED
check "the first batch holds the likely red and the direct tests, no other file" '[ "$(head -1 "$S/calls" | tr " " "\n" | sort | tr "\n" " ")" = "b.test.ts c.test.ts eve f.test.ts " ]'
check "every file still ran once, exit 0" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort | uniq -c | awk "\$1 == 1" | grep -c .)" = 7 ]'
fi

# The last part has no guard to close: what is added at the end of this file belongs to it.
part prepared || { echo "pass=$pass fail=$fail"; [ "$fail" = 0 ]; exit; }

# 7. --prepare ships, installs and lists ahead; the run uses it only for the tree the host still holds, and says what a host lacks.
( cd "$S/tree" && git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm t )
ready() { : >"$S/ships"; rm -rf "$S/prep"; mkdir "$S/prep"; node "$SU" "$S/tree" "$S/prep" --prepare 2>"$S/prep.err"; prc=$?; : >"$S/prep/done"; }
prun() { : >"$S/ships"; SHARD_PREPARED=$S/prep run "$1"; }
all() { [ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort | uniq -c | awk '$1 == 1' | grep -c .)" = 7 ]; }
: >"$S/calls"; ready
check "prepare: exit 0, both hosts sent the tree once, no test ran" '[ "$prc" = 0 ] && [ "$(sort "$S/ships" | tr "\n" " ")" = "eve@eve me@cascade " ] && [ ! -s "$S/calls" ]'
out=$S/run7a; prun "$out"
check "prepared: nothing is sent again, every file ran once" 'all && [ ! -s "$S/ships" ] && ! grep -q "shipped again" "$out/shards.note"'
ready; echo changed >"$S/tree/new.txt"; out=$S/run7b; prun "$out"
check "the tree changed since: both hosts get the new one" 'all && [ "$(grep -c . "$S/ships")" = 2 ] && [ -e "$S/hosts/eve@eve/fleet/ci/shard-lander/new.txt" ] && [ "$(grep -o "shipped again (prepared for another tree)" "$out/shards.note" | grep -c .)" = 2 ]'
ready; echo other >"$S/hosts/eve@eve/fleet/ci/shard-lander.tree"; out=$S/run7c; prun "$out"
check "another run shipped to one host since: that host alone is sent the tree" 'all && [ "$(cat "$S/ships")" = eve@eve ] && [ "$(grep -o "[a-z0-9]* shipped again ([^)]*)" "$out/shards.note")" = "eve shipped again (it holds another tree)" ]'
rm -rf "$S/prep"; mkdir "$S/prep"; : >"$S/prep/done"; out=$S/run7d; prun "$out"
check "the preparation died: the run ships itself" 'all && [ "$(grep -c . "$S/ships")" = 2 ] && grep -q "shipped again (not prepared)" "$out/shards.note"'
touch "$S/ship-waits"; rm -f "$S/ship-goes"; rm -rf "$S/prep"; : >"$S/ships"; mkdir "$S/prep"
( node "$SU" "$S/tree" "$S/prep" --prepare 2>/dev/null; : >"$S/prep/done" ) & slow=$!
for _ in $(seq 1 400); do [ "$(grep -c . "$S/ships")" = 2 ] && break; sleep 0.05; done
out=$S/run7e; : >"$S/calls"; SHARD_LOCAL_AFTER=$S/never SHARD_PREPARED=$S/prep node "$SU" "$S/tree" "$out" 2>/dev/null & main=$!
for _ in $(seq 1 400); do [ -s "$out/hosts.active" ] && break; sleep 0.05; done
early=$(grep -c . "$S/calls"); touch "$S/ship-goes"; wait "$slow"; : >"$S/never"; wait "$main"; echo $? >"$out.rc"; rm -f "$S/ship-waits"
check "still preparing: the run waits for it and sends nothing itself" 'all && [ "$early" = 0 ] && [ "$(grep -c . "$S/ships")" = 2 ]'
echo git >"$S/hosts/eve@eve/lacks"; out=$S/run7f; : >"$S/ships"; run "$out"; rm "$S/hosts/eve@eve/lacks"
check "a host without a needed program: named in the note, nothing sent there, the others run every file" 'all && grep -q "eve 2w failed-install (has no git on its PATH)" "$out/shards.note" && ! grep -q eve "$S/ships"'

# 8. `--stored` (a gate): each host runs its batches through the verdict store's entry, shipped with the tree. Only the
# shard on this host may sign. The fake entry notes its flags and hands the files to the fake runner.
mkdir -p "$S/tree/tooling/cache"
cat >"$S/tree/tooling/cache/main.ts" <<'EOF'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(`${process.env.FAKE_ROOT}/stored`, `${process.env.FAKE_HOST ?? 'local'} ${args.filter(arg => !arg.endsWith('.test.ts')).join(' ')}\n`)
process.exit(spawnSync(`${process.env.FAKE_ROOT}/bin/pnpm`, args, { stdio: 'inherit' }).status ?? 1)
EOF
out=$S/run7; : >"$S/calls"; : >"$S/stored"; node "$SU" "$S/tree" "$out" --stored 2>"$out.err"; rc6=$?
check "stored: exit 0, every file once, every batch through the store" '[ "$rc6" = 0 ] && [ "$(runs | sort | uniq -c | awk "\$1 == 1" | wc -l)" -eq 7 ] && [ "$(wc -l <"$S/stored")" -eq "$(wc -l <"$S/calls")" ]'
check "stored: every batch trusts signed passes only and says its install was frozen" '! grep -v -- "vitest --trust signed --frozen-install" "$S/stored"'
check "stored: a shard on another host never signs, and only that one" '[ "$(grep -vc "^local " "$S/stored")" -ge 1 ] && ! grep -v "^local " "$S/stored" | grep -v -- --unsigned && ! grep "^local " "$S/stored" | grep -- --unsigned'
printf 'local b.test.ts\neve b.test.ts\ncascade b.test.ts\n' >"$S/rules"; out=$S/run7r; node "$SU" "$S/tree" "$out" --stored 2>/dev/null; rc7=$?; : >"$S/rules"
check "stored: a red file still ends the run at 1, named in the log" '[ "$rc7" = 1 ] && grep -q "FAIL  |unit| b.test.ts" "$out/tests.log"'

# 9. The table's last column: a host marked `forks` runs its batches in worker processes, the others keep the project's
# pool, and a word nobody knows keeps it too and is named. Which hosts get a batch is a race, so one run has eve alone.
cp "$S/hosts.tsv" "$S/hosts.plain"
printf 'me local 22 10 4 4.8\neve eve@eve 2222 16 2 1.2 forks\ncascade me@cascade 22 12 2 1.0 fork\n' >"$S/hosts.tsv"; : >"$S/pools"; out=$S/run9; run "$out"
check "one host marked forks: no other host gets the flag, every file ran once" 'all && grep -q default "$S/pools" && ! grep -qxE "local|cascade|eve default" "$S/pools"'
check "an unknown pool is named, a known one is not" 'grep -q " cascade pool fork unknown, threads used;" "$out/shards.note" && ! grep -q "eve pool" "$out/shards.note"'
: >"$S/pools"; out=$S/run9b; export SHARD_EXCLUDE="me|cascade"; run "$out"; unset SHARD_EXCLUDE
check "that host alone: every batch gets the flag" 'all && [ "$(sort -u "$S/pools")" = eve ]'
: >"$S/stored"; export SHARD_EXCLUDE="me|cascade"; node "$SU" "$S/tree" "$S/run9s" --stored 2>/dev/null; rc9=$?; unset SHARD_EXCLUDE
check "a gate's stored run tells the store's entry the pool too" '[ "$rc9" = 0 ] && [ -s "$S/stored" ] && ! grep -v -- "--pool=forks" "$S/stored"'
printf 'me local 22 10 4 4.8 forks\neve eve@eve 2222 16 2 1.2\ncascade me@cascade 22 12 2 1.0\n' >"$S/hosts.tsv"; : >"$S/pools"; out=$S/run9c; run "$out"
check "this host marked forks: its own batches get the flag, no other does" 'all && grep -qx local "$S/pools" && ! grep -qxE "eve|cascade|local default" "$S/pools"'
cp "$S/hosts.plain" "$S/hosts.tsv"

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
