#!/usr/bin/env bash
# queue-stub.sh [<shard-unit.ts>]: drives the real shard-unit.ts against a fake fleet (stub `ssh`, `rsync`, `pnpm` and
# `timeout`, so no test runs at all). The queue, not a per-host file list, hands out the chunks: every file runs once, the
# longest file's chunk is named first, a host whose run leaves no Vitest summary stops claiming and another host runs its
# chunk, a red file leaves the run at 1, an empty selection runs nothing, and a selected list is queued the same way.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
SU=$(cd "$(dirname "${1:-$HERE/shard-unit.ts}")" && pwd)/$(basename "${1:-$HERE/shard-unit.ts}")
S=$(mktemp -d "${TMPDIR:-/tmp}/shard-queue.XXXXXX"); trap 'if [ "${STUB_DEBUG:-0}" = 1 ]; then echo "kept $S" >&2; else rm -rf "$S"; fi' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
unset FAKE_HOST
# A real shard's env reaches the tests it runs locally (main-check exports SHARD_RESERVE, SHARD_MIN_CAPACITY, LANDER_CONFIG):
# this fake fleet starts from none of them.
unset $(compgen -v | grep -E '^(SHARD|LANDER)_')
mkdir -p "$S/bin" "$S/hosts" "$S/tree" "$S/hosts/emi@emi" "$S/hosts/me@cachyos"
export FAKE_ROOT=$S SHARD_HOSTS_FILE=$S/hosts.tsv SHARD_DURATIONS=$S/results.json SHARD_REMOTE_ROOT=fleet/ci SHARD_CHUNK_SECONDS=20 SHARD_PNPM=$S/bin/pnpm PATH=$S/bin:$PATH

# Durations: a is the longest, so it is its own chunk and is named chunk-0000, the first name the queue hands out.
printf '{"version":1,"projects":{"unit":{"files":{"a.test.ts":{"duration":40000},"b.test.ts":{"duration":9000},"c.test.ts":{"duration":9000},"d.test.ts":{"duration":9000},"e.test.ts":{"duration":9000},"f.test.ts":{"duration":5000}}}}}' >"$S/results.json"
export FAKE_FILES="a.test.ts b.test.ts c.test.ts d.test.ts e.test.ts f.test.ts"
printf 'me local 22 10 4 4.8\nemi emi@emi 2222 16 2 1.2\ncachyos me@cachyos 22 12 2 1.0\n' >"$S/hosts.tsv"
for h in emi@emi me@cachyos; do echo 1 >"$S/hosts/$h/load"; done
echo emi >"$S/hosts/emi@emi/name"; echo cachyos >"$S/hosts/me@cachyos/name"

cat >"$S/bin/ssh" <<'EOF'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case $1 in -n) shift ;; -o | -p) shift 2 ;; *) break ;; esac; done
target=$1; shift; home=$FAKE_ROOT/hosts/$target
[ -f "$home/load" ] || exit 255
case "$*" in *loadavg*) echo "$(cat "$home/load") 8000"; exit 0 ;; esac
cmd=$(printf '%s' "$*" | sed -E 's/(^|[; ])timeout [0-9]+ /\1/g')
cd "$home" && FAKE_HOST=$(cat "$home/name" 2>/dev/null || basename "$home") PATH=$FAKE_ROOT/bin:$PATH bash -c "pnpm() { \"\$FAKE_ROOT/bin/pnpm\" \"\$@\"; }; $cmd"
EOF
cat >"$S/bin/rsync" <<'EOF'
#!/usr/bin/env bash
args=(); while [ $# -gt 0 ]; do case $1 in -e | --exclude) shift 2 ;; -*) shift ;; *) args+=("$1"); shift ;; esac; done
src=${args[0]}; dest=${args[1]}
case $dest in *:*) t=${dest%%:*}; [ -f "$FAKE_ROOT/hosts/$t/load" ] || exit 255; dest=$FAKE_ROOT/hosts/$t/${dest#*:} ;; esac
# Case 3 kills the host that claimed first, so that host has to be emi: its tree ships here before the others', and the
# queue host starts its own shard only once every remote said `.log.shipped`. Another host waits for emi's first batch.
if [ -e "$FAKE_ROOT/emi-first" ] && [ "$(cat "$FAKE_ROOT/hosts/$t/name" 2>/dev/null)" != emi ]; then
  for _ in $(seq 1 400); do [ -e "$FAKE_ROOT/ran-emi" ] && break; sleep 0.05; done
fi
mkdir -p "$dest"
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
# Case 6: the queue host's floor ends once another host ran a batch, and that batch gives this host time to start too early.
if [ -n "${FAKE_FLOOR:-}" ]; then
  if [ "$host" = local ]; then [ -e "$FAKE_FLOOR" ] || : >"$FAKE_ROOT/local-early"
  else
    for _ in $(seq 1 40); do [ -e "$FAKE_FLOOR" ] || [ -e "$FAKE_ROOT/local-early" ] && break; sleep 0.05; done
    echo 0 >"$FAKE_FLOOR"
  fi
fi
: >"$FAKE_ROOT/ran-$host"
[ -e "$FAKE_ROOT/dies-$host" ] && { echo "Killed"; exit 137; }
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

# 1. Green fleet: every file once, the longest chunk named first, one log section per host.
out=$S/run1; run "$out"
check "green: exit 0" '[ "$(cat "$out.rc")" = 0 ]'
check "every file ran exactly once" '[ "$(runs | sort | uniq -c | awk "\$1 != 1" | wc -l)" -eq 0 ]'
check "all six files ran" '[ "$(runs | sort -u | wc -l)" -eq 6 ]'
check "the plan packed 6 chunks of ~10s (each 9s file alone, a alone)" '[ "$(ls "$out/queue"/chunk-*.files | wc -l)" -eq 6 ]'
check "the longest file's chunk is named first" '[ "$(cat "$out/queue/chunk-0000.files")" = "a.test.ts" ]'
check "the answer log has one section per host that ran" '[ "$(grep -c "^=== shard" "$out/tests.log")" -ge 2 ]'
check "the note names the queue, the ends and their spread" 'grep -q "queue 6 chunks" "$out/shards.note" && grep -q "ends .*spread" "$out/shards.note"'
check "every chunk is marked done" '[ "$(ls "$out/queue"/chunk-*.done | wc -l)" -eq 6 ]'

# 2. A red file leaves the run at 1 and its FAIL line is in the merged log.
printf 'local b.test.ts\nemi b.test.ts\ncachyos b.test.ts\n' >"$S/rules"; out=$S/run2; run "$out"
check "red: exit 1" '[ "$(cat "$out.rc")" = 1 ]'
check "the red file is in the merged log" 'grep -q "FAIL  |unit| b.test.ts" "$out/tests.log"'
check "every chunk still completed" '[ "$(ls "$out/queue"/chunk-*.done | wc -l)" -eq 6 ]'
: >"$S/rules"

# 3. A host whose run dies leaves no summary: it stops claiming, another host runs its chunks, the run is green. Every
# other host waits for emi's first batch, so the host that dies is the one that claimed first instead of whoever won a race.
rm -f "$S/ran-emi"; touch "$S/dies-emi" "$S/emi-first"; out=$S/run3; run "$out"; rm -f "$S/dies-emi" "$S/emi-first" "$S/ran-emi"
check "dead run: exit 0 once another host ran the chunks" '[ "$(cat "$out.rc")" = 0 ]'
check "the killed batch is named in the log" 'grep -q "=== batch 1 emi (did not complete)" "$out/emi.log"'
check "a file the killed host ran went once more, on another host" '[ "$(sort "$S/calls" | awk "{print \$2}" | sort | uniq -d | wc -l)" -ge 1 ]'
check "every chunk finished" '[ "$(ls "$out/queue"/chunk-*.done | wc -l)" -eq 6 ]'

# 4. The lander's selected list is queued the same way; an empty list runs nothing.
printf 'a.test.ts\nc.test.ts\n' >"$S/selected.files"; : >"$S/calls"
SHARD_FILES=$S/selected.files node "$SU" "$S/tree" "$S/run4" >/dev/null 2>&1; rc4=$?
check "selected: exit 0 and only its two files ran" '[ "$rc4" = 0 ] && [ "$(runs | sort -u | tr "\n" " ")" = "a.test.ts c.test.ts " ]'
: >"$S/empty.files"
SHARD_FILES=$S/empty.files node "$SU" "$S/tree" "$S/run5" 2>/dev/null; rc5=$?
check "empty selection: exit 0 and nothing to run" '[ "$rc5" = 0 ] && grep -q "nothing to run" "$S/run5/shards.note"'

# 6. SHARD_LOCAL_AFTER: the gate's floor still runs on this host, so the other hosts start and this one waits for its answer.
out=$S/run6; export FAKE_FLOOR=$S/floor.rc SHARD_LOCAL_AFTER=$S/floor.rc; run "$out"; unset FAKE_FLOOR SHARD_LOCAL_AFTER
check "floor running: another host ran a batch, this one claimed nothing before the floor's answer" 'grep -qv "^local " "$S/calls" && [ ! -e "$S/local-early" ]'
check "floor running: every file ran, exit 0" '[ "$(cat "$out.rc")" = 0 ] && [ "$(runs | sort -u | grep -c .)" = 6 ]'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
