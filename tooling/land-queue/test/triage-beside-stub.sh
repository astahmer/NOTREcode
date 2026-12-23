#!/usr/bin/env bash
# triage-beside-stub.sh [<land-git.sh>|-] [<part>...]: a red's rerun on main and its rerun alone go side by side, and the triage ends as
# soon as one of them excuses every red (2026-12-23: 78 of 196 gates paid a rerun after their slowest step, and every tail
# over 30 s with a kept log had one). A refusal still needs both answers. The fake reruns wait for files this stub
# writes, never for a clock. Pass a path to check an older lander: against the one-after-the-other script the "beside"
# cases fail. The parts share nothing, so the test runs them side by side; without one all run. One process answers a
# stub's lander calls (warm-lander.sh).
set -u
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$SETUPDIR/land-git.sh
export REAL_NODE; REAL_NODE=$(command -v node)
. "$SETUPDIR/test/warm-lander.sh"
T=$(mktemp -d); trap 'touch "$T/go.main" "$T/go.alone" "$T/go.install"; rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
# The longest a signal may take, never a measure of speed: at load 19 both reruns had started after 8.7 s, at 24 after more than 10.
START=60
until_ok() { local n=$(($1 * 10)); while [ "$n" -gt 0 ]; do eval "$2" && return 0; warm_pause; n=$((n - 1)); done; return 1; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/x/gates T SETUPDIR LANDER_POLLS=$T/polled
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p apps && : >apps/a.test.ts && : >apps/b.test.ts && git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD
mkdir -p "$G" "$T/x/map" "$T/bin"
warm_lander_start "$T/lander" || exit 1
(warm_lander "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
KR=$T/x/known-reds.txt FLAKES=$T/x/flakes.txt
# main-check's record knows none of these files; everything else is the real node.
fake_timeout "$T/bin" "$LG" || exit 1
fake_command "$T/bin" node <<'EOF'
case "${1:-}" in
  *rr.sh) exec bash "$@" ;;
  *lander-main.ts) exec "$REAL_NODE" "$@" ;;
  *system-plan-main.ts) exec "$REAL_NODE" "$SETUPDIR/system-plan-main.ts" "${@:2}" ;;
esac
for a in "$@"; do case "$a" in *.test.ts) echo "unknown $a" ;; esac; done
exit 0
EOF
cat >"$T/fake.sh" <<'EOF'
# fake <main|alone> <log or -> <files…>: says it started, waits for go.<name>, fails the files red.<name> lists.
fake() {
  local who=$1 out=$2 f rc=0; shift 2
  echo "${NOTRECODE_HEAVY_QUEUE:-on}" >"$T/queue.$who"; : >"$T/started.$who"
  while [ -d "$T" ] && [ ! -e "$T/go.$who" ]; do sleep 0.1; done
  local reds=(); for f in "$@"; do grep -qx "$f" "$T/red.$who" 2>/dev/null && reds+=("$f"); done
  { if [ ${#reds[@]} -gt 0 ]; then
      rc=1; printf '⎯⎯⎯ Failed Tests %s ⎯⎯⎯\n' ${#reds[@]}; printf ' FAIL  %s > works\n' "${reds[@]}"
    fi
    printf ' Test Files  %s (%s)\n' "$([ $rc = 0 ] && echo passed || echo failed)" $#; } >"$out"
  : >"$T/ended.$who"
  return $rc
}
EOF
printf '#!/usr/bin/env bash\n. "$T/fake.sh"; echo "RERAN lander"; fake alone "$2" "${@:3}"\n' >"$T/rr.sh"
fake_command "$T/bin" pnpm <<'EOF'
. "$T/fake.sh"
case "$*" in
  *system-rerun.vitest.json*) # one line per finished file, in the order asked for; the slow one waits for the deadline
    for f in $LAND_RED_FIRST; do
      echo "$f" >>"$T/order"
      [ "$f" = "$(cat "$T/slow")" ] && { : >"$T/started.slow"; while [ -d "$T" ] && [ ! -e "$T/go.slow" ]; do sleep 0.1; done; }
      if grep -qx "$f" "$T/red.alone"; then printf ' ❯ |system| %s (1 test | 1 failed) 9ms\n   × works 9ms\n' "$f"; else printf ' ✓ |system| %s (1 test) 9ms\n' "$f"; fi
    done ;;
  *vitest*) files=(); for a in "$@"; do case "$a" in *.test.ts) files+=("$a") ;; esac; done
    fake main /dev/stdout "${files[@]}" ;;
  *install*) : >"$T/started.install"; while [ -d "$T" ] && [ ! -e "$T/go.install" ]; do sleep 0.1; done ;;
esac
EOF
A=apps/a.test.ts B=apps/b.test.ts
# clean: the case before ends first, whatever it still waits for: a late gate would write into the next one's files.
clean() {
  touch "$T/go.main" "$T/go.alone" "$T/go.install"
  [ -n "${GATE:-}" ] && wait "$GATE"
  until_ok $START '[ ! -e "$T/x/main.rerun.pid" ]'
  rm -f "$T"/started.* "$T"/ended.* "$T"/go.* "$T"/queue.* "$T"/polled.* "$T/order" "$T/done.gate" "$G"/* "$KR" "$FLAKES"; : >"$KR"
  touch "$T/go.install"
}
# begin <reds of the gate> / <red on main> / <red alone>: starts the triage in the background; done.gate marks its end.
begin() {
  clean
  [ -z "${KNOWN:-}" ] || printf 'main %s x\n%s\n' "$(git -C "$W" rev-parse HEAD)" "$KNOWN" >"$KR"
  printf '%s\n' $2 >"$T/red.main"; printf '%s\n' $3 >"$T/red.alone"
  { set -- $1; printf '⎯⎯⎯ Failed Tests %s ⎯⎯⎯\n' $#; printf ' FAIL  %s > works 42ms\n' "$@"; printf ' Test Files  %s failed\n' $#; } >"$G/tests.log"
  echo 1 >"$G/tests.rc"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; MEMBERS=(one); TESTS=""; RERUN_ALONE=$T/rr.sh; TESTNOTE=""
    triage tests; printf "%s\n" "$TESTNOTE" >"$T/note"; : >"$T/done.gate"' _ "$LG" >"$T/out" 2>&1 9>&- &
  GATE=$!
}
ended() { until_ok $START '[ -e "$T/done.gate" ]'; }
passed_system() { [ "$(cat "$G/system.rc")" = 0 ]; }
passed() { [ "$(cat "$G/tests.rc")" = 0 ]; }

if want one; then
begin $A "" ""
check "the rerun alone starts while main's still runs" 'until_ok $START "[ -e $T/started.main ] && [ -e $T/started.alone ]" && [ ! -e "$T/ended.main" ]'
touch "$T/go.alone"
check "a red that passes alone passes the gate without main's answer" 'ended && passed && [ ! -e "$T/ended.main" ]'
check "it is recorded as a flake" 'grep -q "$A > works" "$FLAKES"'
check "main's rerun is stopped and leaves the worktree free" '[ ! -e "$T/x/main.rerun.pid" ] && [ ! -e "$G/main-rerun.pid" ]'
touch "$T/go.main"
fi

if want main; then
begin $A $A $A
until_ok $START '[ -e "$T/started.main" ]'; touch "$T/go.main"
check "a red main has too passes the gate without the rerun alone's answer" 'ended && passed && [ ! -e "$T/ended.alone" ]'
check "main's red is recorded" 'grep -q "^red $A > works" "$KR"'
touch "$T/go.alone"
fi

if want refusal; then
begin $A "" $A
until_ok $START '[ -e "$T/started.alone" ] || [ -e "$T/started.main" ]'; touch "$T/go.alone"
check "a red that fails alone waits for main's answer" 'until_ok $START "[ -e $T/polled.known_reds_wait ]" && [ -e "$T/ended.alone" ] && [ ! -e "$T/done.gate" ]'
touch "$T/go.main"
check "a red main does not have, failing alone, refuses" 'ended && ! passed && grep -qx "$A > works" "$G/tests.new"'
fi

if want both; then
begin $A $A $A
until_ok $START '[ -e "$T/started.alone" ] || [ -e "$T/started.main" ]'; touch "$T/go.alone"; until_ok $START '[ -e "$T/ended.alone" ]'; touch "$T/go.main"
check "main's answer after the rerun alone still excuses its red" 'ended && passed'

begin "$A $B" $A $A; touch "$T/go.main" "$T/go.alone"
check "one red on main and one flake pass the gate" 'ended && passed && ! grep -q "$A" "$FLAKES"'

begin "$A $B" $A "$A $B"; touch "$T/go.main" "$T/go.alone"
check "one red on main and one real red refuse, naming the real one only" 'ended && ! passed && [ "$(cat "$G/tests.new")" = "$B > works" ]'
fi

if want end; then
begin $A "" $A; until_ok $START '[ -e "$T/started.main" ]'; touch "$G/landq.deadline"
check "the queue's deadline ends the wait and refuses untriaged" 'ended && ! passed && [ -s "$G/tests.new" ]'
touch "$T/go.main" "$T/go.alone"

begin $A "" ""; rm -f "$T/go.install"; until_ok $START '[ -e "$T/started.alone" ]'; touch "$T/go.alone"
ended; touch "$T/go.install"; until_ok $START '[ ! -e "$T/x/main.rerun.pid" ]'
check "an install nobody needs any more ends and starts no test" 'passed && [ -e "$T/started.install" ] && { [ ! -e "$T/started.main" ] || [ -e "$T/go.main" ]; }'
touch "$T/go.main"
fi

if want system; then
# 3154 (2026-12-23): the rerun of three timed-out system files began with the 97 s one, and the deadline left the two short
# ones without an answer. Prices from the lander's book; a real red among the finished files stays red.
L=apps/phone-lock.system.test.ts P=apps/picker-efforts.system.test.ts M=apps/thread-model.system.test.ts
mkdir -p "$W/tooling/land-queue"; : >"$W/$L"; : >"$W/$P"; : >"$W/$M"
printf '%s\t97000\n%s\t26000\n%s\t6000\t10000\n' $L $P $M >"$T/book.tsv"
system_cut() { # system_cut <red alone>: the triage of the three, with the deadline while the slow one runs
  rm -f "$G"/* "$KR" "$FLAKES" "$T/order" "$T/started.slow" "$T/go.slow" "$T/done.gate"; : >"$KR"; touch "$T/go.main" "$T/go.install"
  echo "$L" >"$T/slow"; : >"$T/red.main"; echo "$1" >"$T/red.alone"
  { printf '⎯⎯⎯ Failed Tests 3 ⎯⎯⎯\n'; printf ' FAIL  %s > works 42ms\n' $L $P $M; printf ' Test Files  3 failed\n'; } >"$G/system.log"
  echo 1 >"$G/system.rc"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; MEMBERS=(one); TESTS=""; TESTNOTE=""; SYSTEM_BOOK=$T/book.tsv
    triage system; printf "%s\n" "$TESTNOTE" >"$T/note"; : >"$T/done.gate"' _ "$LG" >"$T/out" 2>&1 9>&- &
  GATE=$!
  until_ok $START '[ -e "$T/started.slow" ]'; touch "$G/landq.deadline"; ended; touch "$T/go.slow"
}
system_cut ""
check "the rerun of system files goes shortest first" '[ "$(tr "\n" " " <"$T/order")" = "$M $P $L " ]'
check "the deadline leaves only the file it interrupted red" '! passed_system && [ "$(cat "$G/system.new")" = "$L > works" ]'
check "that file is named as not triaged" '[ -e "$G/system.untriaged" ] && grep -q "stopped the rerun alone before: $L" "$T/note"'
system_cut "$P"
check "a file that failed again before the deadline stays red and is not called untriaged" 'grep -qx "$P > works" "$G/system.new" && ! grep -q "$P" "$T/note" && ! grep -q "$M" "$G/system.new"'
fi

if want cap; then
# 2026-12-23: the triage of one system file already red on main took 305 s. Its rerun on main waited in the machine's queue
# for heavy runs behind the rerun alone, and nothing but the queue's own deadline ended either.
begin $A $A $A; until_ok $START '[ -e "$T/started.main" ] && [ -e "$T/started.alone" ]'
check "neither rerun waits in the machine's queue for heavy runs" '[ "$(cat "$T/queue.main" "$T/queue.alone" | sort -u)" = off ]'
touch "$T/go.main" "$T/go.alone"; ended

export LAND_TRIAGE_MAX=1
begin $A $A $A
check "the cap refuses a red nobody has answered, and names it" 'ended && ! passed && grep -qx "$A > works" "$G/tests.new" && [ -e "$G/tests.untriaged" ] && grep -q "cap on triage.*$A" "$T/note"'
touch "$T/go.main"; until_ok $START '[ ! -e "$T/x/main.rerun.pid" ]'
check "main's rerun goes on past the cap: the next gate finds its answer" 'grep -q "^red $A > works" "$KR"'
fi

if want known; then
export LAND_TRIAGE_MAX=1
KNOWN=$(printf 'red %s > works\nchecked %s' $A $A) begin $A $A $A
check "a red recorded on this very main passes at once, with no rerun" 'ended && passed && [ ! -e "$T/started.main" ] && [ ! -e "$T/started.alone" ]'
KNOWN=$(printf 'red %s > works\nchecked %s' $A $A) begin "$A $B" "$A" "$A $B"
check "a new red beside it still refuses at the cap" 'ended && ! passed && [ "$(cat "$G/tests.new")" = "$B > works" ]'
touch "$T/go.main" "$T/go.alone"
fi

if want steps; then
# Two steps red in one gate share the cap: the second gets no rerun alone once the first has used it. Main
# answers at once: a rerun there still running would hold the second step to the end of a cap of its own, unseen.
export LAND_TRIAGE_MAX=3
clean; touch "$T/go.main"; : >"$T/red.main"; : >"$T/red.alone"; echo none >"$T/slow"
for n in tests system; do { printf '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n'; printf ' FAIL  %s > works 42ms\n' $A; printf ' Test Files  1 failed\n'; } >"$G/$n.log"; echo 1 >"$G/$n.rc"; done
PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
  . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; MEMBERS=(one); TESTS=""; RERUN_ALONE=$T/rr.sh; TESTNOTE=""
  triage tests; triage system; : >"$T/done.gate"' _ "$LG" >"$T/out" 2>&1 9>&- &
GATE=$!
check "the cap covers every step of the gate together" 'ended && ! passed && ! passed_system && [ -e "$G/system.untriaged" ] && [ ! -e "$T/order" ]'
touch "$T/go.main" "$T/go.alone"
fi

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- note"; cat "$T/note"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ] && [ "$pass" -gt 0 ]
