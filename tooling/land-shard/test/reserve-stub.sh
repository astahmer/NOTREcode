#!/usr/bin/env bash
# reserve-stub.sh [<shard-unit.ts>]: SHARD_RESERVE against a fake fleet (stub `ssh`, `rsync`, `pnpm` and `timeout`, no
# test runs). main-check keeps the lander in reserve: with one shard host unreachable and the other under the minimum
# capacity, the reserve takes its share and the run completes; with enough capacity elsewhere it runs nothing.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
SU=$(cd "$(dirname "${1:-$HERE/shard-unit.ts}")" && pwd)/$(basename "${1:-$HERE/shard-unit.ts}")
S=$(mktemp -d "${TMPDIR:-/tmp}/shard-reserve.XXXXXX"); trap 'if [ "${STUB_DEBUG:-0}" = 1 ]; then echo "kept $S" >&2; else rm -rf "$S"; fi' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
unset FAKE_HOST
# A real shard's env reaches the tests it runs locally (main-check exports SHARD_RESERVE, SHARD_MIN_CAPACITY, LANDER_CONFIG):
# this fake fleet starts from none of them.
unset $(compgen -v | grep -E '^(SHARD|LANDER)_')
# main's own run, which runs this too, has Vitest's module cache off.
unset VITEST_FS_MODULE_CACHE
mkdir -p "$S/bin" "$S/hosts" "$S/tree" "$S/hosts/wsl-box@wsl-box" "$S/hosts/me@build-box"
mkdir -p "$S/tree/tooling/land-shard" && cp "$(dirname "$SU")/gate-clock.sh" "$S/tree/tooling/land-shard/"
export FAKE_ROOT=$S SHARD_HOSTS_FILE=$S/hosts.tsv SHARD_DURATIONS=$S/results.json SHARD_REMOTE_ROOT=fleet/ci SHARD_CHUNK_SECONDS=20 SHARD_PNPM=$S/bin/pnpm PATH=$S/bin:$PATH

# Durations: a is the longest, so it is its own chunk and is named chunk-0000, the first name the queue hands out.
printf '{"version":1,"projects":{"unit":{"files":{"a.test.ts":{"duration":40000},"b.test.ts":{"duration":9000},"c.test.ts":{"duration":9000},"d.test.ts":{"duration":9000},"e.test.ts":{"duration":9000},"f.test.ts":{"duration":5000}}}}}' >"$S/results.json"
export FAKE_FILES="a.test.ts b.test.ts c.test.ts d.test.ts e.test.ts f.test.ts"
printf 'me local 22 10 4 4.8\nemi wsl-box@wsl-box 2222 16 2 1.2\nbuild-box me@build-box 22 12 2 1.0\n' >"$S/hosts.tsv"
for h in wsl-box@wsl-box me@build-box; do echo 1 >"$S/hosts/$h/load"; done
echo wsl-box >"$S/hosts/wsl-box@wsl-box/name"; echo build-box >"$S/hosts/me@build-box/name"

cat >"$S/bin/ssh" <<'EOF'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case $1 in -n) shift ;; -o | -p) shift 2 ;; *) break ;; esac; done
target=$1; shift; home=$FAKE_ROOT/hosts/$target
[ -f "$home/load" ] || exit 255
case "$*" in *loadavg*) [ -f "$home/free-after" ] && { n=$(($(cat "$home/free-after") - 1)); echo $n >"$home/free-after"; [ $n -le 0 ] && echo 0 >"$home/landing"; }
  echo "$(cat "$home/load") 8000 0 $(cat "$home/landing" 2>/dev/null || echo 0)"; exit 0 ;; esac
cmd=$(printf '%s' "$*" | sed -E 's/(^|[; ])timeout [0-9]+ /\1/g')
cd "$home" && FAKE_HOST=$(cat "$home/name" 2>/dev/null || basename "$home") PATH=$FAKE_ROOT/bin:$PATH bash -c "pnpm() { \"\$FAKE_ROOT/bin/pnpm\" \"\$@\"; }; $cmd"
EOF
cat >"$S/bin/rsync" <<'EOF'
#!/usr/bin/env bash
args=(); while [ $# -gt 0 ]; do case $1 in -e | --exclude) shift 2 ;; -*) shift ;; *) args+=("$1"); shift ;; esac; done
src=${args[0]}; dest=${args[1]}
case $dest in *:*) t=${dest%%:*}; [ -f "$FAKE_ROOT/hosts/$t/load" ] || exit 255; dest=$FAKE_ROOT/hosts/$t/${dest#*:} ;; esac
if [ -d "$src" ]; then mkdir -p "$dest"; cp -Rf "$src"/. "$dest"/
elif [ "${dest%/}" != "$dest" ]; then mkdir -p "$dest"; cp -f "$src" "$dest"
else mkdir -p "$(dirname "$dest")"; cp -f "$src" "$dest"; fi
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
echo "$host ${VITEST_FS_MODULE_CACHE:-on}" >>"$FAKE_ROOT/calls.cache"
echo "$host ${NOTRECODE_YIELD_TO_GATE:-no}" >>"$FAKE_ROOT/calls.yield"
[ -e "$FAKE_ROOT/dies-$host" ] && { echo "Killed"; exit 137; }
# A landing that starts meanwhile takes its lock the way land-git.sh does.
[ -e "$FAKE_ROOT/gate-starts" ] && mkdir "$NOTRECODE_YIELD_TO_GATE" 2>/dev/null && echo "taken beside ${#files[@]}" >>"$FAKE_ROOT/gate-starts"
[ -e "$FAKE_ROOT/hangs" ] && { echo " ✓ |unit| ${files[0]} (1 test) 3ms"; sleep 60; }
red=0
for f in "${files[@]}"; do
  if grep -qxF "$host $f" "$FAKE_ROOT/rules" 2>/dev/null; then echo " FAIL  |unit| $f > it works"; red=$((red + 1)); else echo " ✓ |unit| $f (1 test) 3ms"; fi
done
echo " Test Files  $red failed | $((${#files[@]} - red)) passed (${#files[@]})"
[ "$red" = 0 ]
EOF
chmod +x "$S/bin/"*
: >"$S/rules"
runs() { awk 'NF > 1 { for (i = 2; i <= NF; i++) print $i }' "$S/calls"; }
run() { : >"$S/calls"; node "$SU" "$S/tree" "$1" 2>"$1.err"; echo $? >"$1.rc"; }

mv "$S/hosts/wsl-box@wsl-box/load" "$S/wsl-box.load"
out=$S/run1; : >"$S/calls"; SHARD_RESERVE=me node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?
check "one shard host unreachable, still complete: exit 0, every file ran once" '[ "$rc" = 0 ] && [ "$(runs | sort | uniq -c | awk "\$1 != 1" | wc -l)" -eq 0 ] && [ "$(runs | sort -u | wc -l)" -eq 6 ]'
check "the reserve lander took its share, and the note says why" 'grep -q "^local " "$S/calls" && grep -q "me reserve taken" "$out/shards.note"'
out=$S/run2; : >"$S/calls"; SHARD_RESERVE=me SHARD_MIN_CAPACITY=2 node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?
check "enough capacity elsewhere: the reserve runs nothing" '[ "$rc" = 0 ] && ! grep -q "^local " "$S/calls" && grep -q "me reserve;" "$out/shards.note" && [ "$(runs | sort -u | wc -l)" -eq 6 ]'
# A host the fleet file caps at one worker (emi, 2026-12-22: crashed three times under load) runs one, never two:
# before, it was skipped as under two workers and the low-capacity fallback took it back at 2w.
mv "$S/wsl-box.load" "$S/hosts/wsl-box@wsl-box/load"
printf 'emi wsl-box@wsl-box 2222 16 1 1.0\nbuild-box me@build-box 22 12 2 1.0\n' >"$S/hosts.tsv"
out=$S/run3; : >"$S/calls"; node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?
check "a one-worker host runs at 1w, never taken back at 2w" '[ "$rc" = 0 ] && grep -q " emi 1w " "$out/shards.note" && ! grep -q "emi 2w\|emi taken back" "$out/shards.note"'
# A host gating its own landing is no shard for another lander's gate (2026-12-22: m1's shards on cachyos while cachyos
# gated 2898+2899 put its floor at 218 s), not even when the rest of the fleet is under the minimum capacity.
printf 'emi wsl-box@wsl-box 2222 16 2 1.0\nbuild-box me@build-box 22 12 2 1.0\n' >"$S/hosts.tsv"
echo 1 >"$S/hosts/me@build-box/landing"
out=$S/run4; : >"$S/calls"; SHARD_MIN_CAPACITY=2 node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?
check "a host running its own gate gets no files, and the note says landing" '[ "$rc" = 0 ] && ! grep -q "^build-box " "$S/calls" && grep -q "build-box left alone (landing, " "$out/shards.note" && [ "$(runs | sort -u | wc -l)" -eq 6 ]'
out=$S/run5; : >"$S/calls"; node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?
check "under the minimum capacity the landing host is left alone, the run goes smaller" '[ "$rc" = 0 ] && ! grep -q "^build-box " "$S/calls" && grep -q "build-box left alone (landing, 2w left)" "$out/shards.note" && [ "$(runs | sort -u | wc -l)" -eq 6 ]'
# No other host at all: the run waits for that gate to end (bounded), never fails at once and never hangs.
printf 'build-box me@build-box 22 12 2 1.0\n' >"$S/hosts.tsv"
echo 3 >"$S/hosts/me@build-box/free-after"
out=$S/run6; : >"$S/calls"; SHARD_LANDING_POLL=1 SHARD_LANDING_WAIT=20 node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?
check "the only host landing: the run waits for its gate, then runs there" '[ "$rc" = 0 ] && grep -q "build-box left alone (landing, 0w left)" "$out/shards.note" && grep -q "build-box free after [0-9]*s at 2w" "$out/shards.note" && [ "$(runs | sort -u | wc -l)" -eq 6 ]'
rm -f "$S/hosts/me@build-box/free-after"; echo 1 >"$S/hosts/me@build-box/landing"
out=$S/run7; : >"$S/calls"; start=$(date +%s)
SHARD_LANDING_POLL=1 SHARD_LANDING_WAIT=3 node "$SU" "$S/tree" "$out" >/dev/null 2>&1; rc=$?; took=$(($(date +%s) - start))
check "a gate that outlasts the wait: rc 75 (host failure, no red) after the bound, note says it waited" '[ "$rc" = 75 ] && [ "$took" -ge 3 ] && [ "$took" -lt 15 ] && grep -q "waited [0-9]*s for a landing gate to end" "$out/shards.note" && [ ! -s "$S/calls" ]'

check "a gate reads Vitest's module cache on every host" '[ -s "$S/calls.cache" ] && ! grep -qv " on$" "$S/calls.cache"'
check "a gate's own shards never give way to a gate" '[ -s "$S/calls.yield" ] && ! grep -qv " no$" "$S/calls.yield"'

# main-check's record (2026-12-23: 5dd02f5b never started, because cachyos alone could not finish it and m1 was landing).
# A host that lands joins at once, whatever the record's age: its share starts no file while the gate runs. First at 2
# workers, then at its most, the reserve last. Eight 30 s files: emi alone needs 240 s, emi with the reserve at 2w 90 s,
# at 4w 60 s. The reserve `me` gates its own landing (a live pid in its land lock).
printf 'me local 22 10 4 1.0\nemi wsl-box@wsl-box 2222 16 1 1.0\nbuild-box me@build-box 22 12 2 1.0\n' >"$S/hosts.tsv"
export FAKE_FILES="g1.test.ts g2.test.ts g3.test.ts g4.test.ts g5.test.ts g6.test.ts g7.test.ts g8.test.ts"
node -e 'const files={};for(const f of process.argv[1].split(" "))files[f]={duration:30000};process.stdout.write(JSON.stringify({version:1,projects:{unit:{files}}}))' "$FAKE_FILES" >"$S/results.json"
mkdir -p "$S/land-lock" && echo $$ >"$S/land-lock/pid"
record() { out=$S/$1; shift; : >"$S/calls"; SHARD_RESERVE=me SHARD_MIN_CAPACITY=1 SHARD_LAND_LOCK=$S/land-lock env "$@" node "$SU" "$S/tree" "$out" --record $RECORD_AGE >/dev/null 2>&1; rc=$?; }
rm -f "$S/hosts/me@build-box/load"
RECORD_AGE="--record-age 600" record rec6 SHARD_TIMEOUT=100
check "a new record, the reserve landing, emi cannot finish alone: the reserve joins at once, at 2w" '[ "$rc" = 0 ] && grep -q "^local " "$S/calls" && grep -q "record 10m old: me taken while landing, 2w;" "$out/shards.note" && [ "$(runs | sort | uniq -d | wc -l)" -eq 0 ] && [ "$(runs | sort -u | wc -l)" -eq 8 ]'
echo 1 >"$S/hosts/wsl-box@wsl-box/landing"
RECORD_AGE="--record-age 600" record rec7 SHARD_TIMEOUT=100
check "every host landing: the shard host joins first, then the reserve beside it" '[ "$rc" = 0 ] && grep -q "emi (landing); me reserve (landing);\|me reserve (landing); emi (landing);" "$out/shards.note" && grep -q "record 10m old: emi taken while landing, 1w, me taken while landing, 2w;" "$out/shards.note" && [ "$(runs | sort -u | wc -l)" -eq 8 ]'
check "the gates' locks stay as they were: a record run never takes or clears one" '[ "$(cat "$S/land-lock/pid")" = $$ ] && [ "$(ls "$S/land-lock")" = pid ]'
RECORD_AGE="--record-age 600" record rec7b SHARD_TIMEOUT=20
check "not even every host together can finish: not started (69), the note says why" '[ "$rc" = 69 ] && [ ! -s "$S/calls" ] && grep -q "not started: record 10m old; no host that answered can finish in time;" "$out/shards.note"'
echo 0 >"$S/hosts/wsl-box@wsl-box/landing"
RECORD_AGE="--record-age 7200" record rec8 SHARD_TIMEOUT=100
check "the time a record's shard shared with a gate is in the note" 'grep -q " me 2w [0-9]*f i0s [0-9]*m[0-9]*s (gates 0m[0-9]*s);" "$out/shards.note"'
check "an old record: the same, at 2w" '[ "$rc" = 0 ] && grep -q "^local " "$S/calls" && grep -q "record 120m old: me taken while landing, 2w" "$out/shards.note" && [ "$(runs | sort -u | wc -l)" -eq 8 ]'
RECORD_AGE="--record-age 7200" record rec9 SHARD_TIMEOUT=70
check "2w cannot finish: the reserve runs at 4w" '[ "$rc" = 0 ] && grep -q "me taken while landing, 4w" "$out/shards.note" && grep -q "^me 4 " "$out/hosts.active"'
RECORD_AGE="" record rec10 SHARD_TIMEOUT=100
check "no record age: the note says so" '[ "$rc" = 0 ] && grep -q "^local " "$S/calls" && grep -q "record age unknown: me taken while landing, 2w" "$out/shards.note"'
# One host per run, so each way of starting Vitest is checked by itself. emi's fake pnpm calls itself wsl-box.
printf 'me local 22 10 4 1.0\n' >"$S/hosts.tsv"
: >"$S/calls.cache"; : >"$S/calls.yield"
RECORD_AGE="--record-age 7200" record rec11 SHARD_TIMEOUT=100
check "main's record gives way to a gate on this host" '[ "$(sort -u "$S/calls.yield")" = "local $S/land-lock" ]'
check "main's record keeps Vitest's module cache off on this host" '[ "$(sort -u "$S/calls.cache")" = "local false" ]'
printf 'emi wsl-box@wsl-box 2222 16 4 1.0\n' >"$S/hosts.tsv"
: >"$S/calls.cache"; : >"$S/calls.yield"
RECORD_AGE="--record-age 7200" record rec12 SHARD_TIMEOUT=100
check "main's record gives way to a gate over ssh" '[ "$(sort -u "$S/calls.yield")" = "wsl-box $S/land-lock" ]'
check "main's record keeps Vitest's module cache off over ssh" '[ "$(sort -u "$S/calls.cache")" = "wsl-box false" ]'
# A landing never waits for the record: its lock is free all through the run, and the run leaves it to the landing.
rm -rf "$S/land-lock"; : >"$S/gate-starts"
RECORD_AGE="--record-age 7200" record rec12b SHARD_TIMEOUT=100
check "a gate that starts during a record run takes its lock at once, and keeps it" '[ "$rc" = 0 ] && [ "$(cat "$S/gate-starts")" = "taken beside 8" ] && [ -d "$S/land-lock" ] && [ "$(runs | sort -u | wc -l)" -eq 8 ]'
rm -f "$S/gate-starts"; mkdir -p "$S/land-lock"; echo $$ >"$S/land-lock/pid"
# The whole run's limit counts the time under a gate. emi and the reserve each finish one file and then hang on the
# next: the run ends at the limit, says what ran, names the rest and records nothing.
printf 'me local 22 10 4 1.0\nemi wsl-box@wsl-box 2222 16 1 1.0\n' >"$S/hosts.tsv"
: >"$S/hangs"; began=$(date +%s)
RECORD_AGE="--record-age 600" record rec13 SHARD_TIMEOUT=100 SHARD_TOTAL_TIMEOUT=6; took=$(($(date +%s) - began)); rm -f "$S/hangs"
check "past the total limit, gates included: rc 77 soon after it, and no second try" '[ "$rc" = 77 ] && [ "$(cat "$out/rc")" = 77 ] && [ "$took" -ge 6 ] && [ "$took" -lt 40 ] && ! grep -q "RETRY" "$out/shards.note" && [ "$(wc -l <"$S/calls")" -eq 2 ]'
check "the note counts what ran, and not-run.txt names every other file" 'grep -q "TOTAL LIMIT 0m06s reached: 2 of 8 files ran;" "$out/shards.note" && [ "$(wc -l <"$out/not-run.txt")" -eq 6 ] && [ "$( (cat "$out/not-run.txt"; grep -o "g[0-9].test.ts (" "$out/tests.log" | cut -d" " -f1) | sort -u | wc -l)" -eq 8 ]'
check "it leaves no record to install" '[ ! -e "$out/results.json" ] && [ ! -e "$out/host-durations.json" ] && [ ! -e "$out/dependencies.json" ]'
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
