#!/usr/bin/env bash
# main-rerun-kept-stub.sh [<land-git.sh>]: the rerun on main outlives the queue's budget kill of the gate. 2026-12-22
# (seq 2903): the kill took the rerun with the gate ten seconds before it ended red, nothing reached the known reds, and
# the refusal called the test "not red on main". The kill here is the lane's: a KILL of the gate's process group. Pass a
# path to check an older lander: the kept-result cases fail against the script before the change.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p apps/web/test && : >apps/web/test/served-view-swap.system.test.ts && git add -A && git commit -qm 'recorded run'
MAIN=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/main "$MAIN"
mkdir -p "$T/x/gates" "$T/x/map" "$T/bin"
FILE=apps/web/test/served-view-swap.system.test.ts
TEST='the served view swaps'
printf '#!/usr/bin/env bash\ncase "$1" in *lander-main.ts) exec %s "$@" ;; esac\nfor a in "$@"; do case "$a" in *.test.ts) echo "unknown $a" ;; esac; done\nexit 0\n' "$(command -v node)" >"$T/bin/node"
# The rerun on main takes RERUN_SECS, then ends red for the test.
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
case "\$*" in *vitest*) sleep "\${RERUN_SECS:-0}"; printf ' × |system| %s > %s (1 test | 1 failed) 9ms\\n⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\\n FAIL  |system| %s > %s\\n Test Files  1 failed (1)\\n' "$FILE" "$TEST" "$FILE" "$TEST" ;; esac
exit 0
EOF
chmod +x "$T/bin/"*
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/wt" --main-wt "$T/mainwt" \
  --gates "$T/x/gates" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
printf '%s > %s\n' "$FILE" "$TEST" >"$T/x/gates/system.failing"
G=$T/x/gates KR=$T/x/known-reds.txt
# gate <secs>: known_reds as the gate runs it, in a group of its own (the gate's); prints that group's leader pid.
gate() { RERUN_SECS=$1 PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash -c '. "$1"; known_reds "$2"' _ "$LG" "$G/system.failing" >"$T/out" 2>&1 &
  echo $!; }
# until <secs> <cond>: a bounded wait on a stub's own condition.
until_ok() { local n=$(($1 * 5)); while [ "$n" -gt 0 ]; do eval "$2" && return 0; sleep 0.2; n=$((n - 1)); done; return 1; }

leader=$(gate 4)
until_ok 10 '[ -s "$G/main-rerun.pid" ]' || sleep 2
kill -KILL -- -"$leader" 2>/dev/null
check "the gate's group is gone after the budget kill" 'until_ok 3 "! kill -0 $leader 2>/dev/null"'
check "the rerun on main still runs, and the gate directory names it" 'p=$(cat "$G/main-rerun.pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null'
until_ok 15 '[ ! -e "$T/mainwt.rerun.pid" ]'
check "its result reaches the known reds of that main: the file checked and its test red" 'grep -qx "checked $FILE" "$KR" && grep -q "^red $FILE > $TEST" "$KR"'
check "the gate directory keeps its log and no longer says it runs" '[ -s "$G/main-rerun.log" ] && [ ! -e "$G/main-rerun.pid" ]'

# A second gate while an earlier rerun still runs leaves the worktree to it.
rm -f "$G/main-rerun.log"; : >"$KR"
first=$(gate 4)
until_ok 10 '[ -s "$T/mainwt.rerun.pid" ]'
RERUN_SECS=0 PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 bash -c '. "$1"; known_reds "$2"' _ "$LG" "$G/system.failing" >"$T/out2" 2>&1
check "a gate while an earlier rerun on main runs reruns nothing and says why" 'grep -q "rerun on main still runs" "$T/out2"'
until_ok 15 '! kill -0 "$first" 2>/dev/null && [ ! -e "$T/mainwt.rerun.pid" ]'

# A main that moved while the rerun ran: its rows would name the wrong main, so none is written.
rm -f "$G/main-rerun.log"; : >"$KR"
leader=$(gate 3)
until_ok 10 '[ -s "$T/mainwt.rerun.pid" ]'
kill -KILL -- -"$leader" 2>/dev/null
printf 'main %s %s\n' 0000000000000000000000000000000000000000 "$(date '+%F %T')" >"$KR"
until_ok 15 '[ ! -e "$T/mainwt.rerun.pid" ]'
check "a rerun whose main is no longer the known reds' writes no row" '! grep -q "$FILE" "$KR"'

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- kr"; cat "$KR" 2>/dev/null; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
