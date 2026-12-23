#!/usr/bin/env bash
# warm-lander-stub.sh: a lander call answered by the warm process is the answer of a fresh start (output, errors, exit
# code, folder, environment, nothing kept from the call before), and the process ends with the stub that started it,
# also when that stub is killed.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LANDER=$HERE/../../../plugins/integration-queue/src/lander-main.ts
QUEUE=$HERE/..
T=$(mktemp -d) || exit 1
trap 'exec 9>&-; rm -rf "$T"' EXIT
export REAL_NODE GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t T
REAL_NODE=$(command -v node)
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
. "$HERE/warm-lander.sh"
warm_lander_start "$T/lander" || exit 1

mkdir -p "$T/a" "$T/b"
printf '⎯⎯⎯ Failed Tests 2 ⎯⎯⎯\n FAIL  |unit| x.test.ts > suite > holds é\n FAIL  |unit| gone.test.ts > suite > holds\n' | tee "$T/a/log" >"$T/b/log"
echo >"$T/a/x.test.ts"
git init -q -b main "$T/a" && git -C "$T/a" commit -q --allow-empty -m one && git -C "$T/a" commit -q --allow-empty -m 'two' \
  && git -C "$T/a" update-ref refs/remotes/origin/main HEAD~1 || exit 1

# same <name> <folder> <arg>...: both ways, side by side; the time a logged error starts with is not compared.
same() {
  local name=$1 dir=$2 way; shift 2
  (cd "$dir" && WARM_LANDER_PORT="" && (warm_lander "$FILE" "$@") >"$T/real.out" 2>"$T/real.err"; echo $? >"$T/real.rc") &
  (cd "$dir" && (warm_lander "$FILE" "$@") >"$T/warm.out" 2>"$T/warm.err"; echo $? >"$T/warm.rc")
  wait $!
  codes="${codes:-} $(cat "$T/warm.rc")"
  for way in real warm; do cat "$T/$way.out" "$T/$way.err" | sed -E 's/^\[[0-9:.]+\]//; s/\(#[0-9]+\)//; /^ +at /d' >"$T/$way.said"; done
  check "$name" 'cmp "$T/real.rc" "$T/warm.rc" && cmp "$T/real.said" "$T/warm.said" && { [ -s "$T/warm.said" ] || [ "$(cat "$T/warm.rc")" = 1 ]; }'
}
FILE=$LANDER
same "a call prints what a fresh start prints" "$T/a" failing-ids log
same "the next call from another folder answers for that folder" "$T/b" failing-ids log
same "a refusal says nothing and exits 1" "$T/a" complete log
same "a command it does not know exits as a usage error" "$T/a" nothing-of-the-kind log
same "no argument at all" "$T/a"
base=$(git -C "$T/a" rev-parse HEAD~1)
tip=$(git -C "$T/a" rev-parse HEAD)
LAND_WORK_ITEMS="l-x=warm0001" same "an environment only this call has" "$T/a" carry-change-ids "$base" "$tip" l-x
check "that environment reached it, and is gone for the next call" 'git -C "$T/a" log -1 --format=%B "$(cat "$T/warm.out")" | grep -qx "Work-Item: warm0001" && [ "$(cd "$T/a" && (warm_lander "$LANDER" carry-change-ids "$base" "$tip" l-x))" = "$tip" ]'
FILE=$QUEUE/verdict-notes.ts
same "the verdict's notes of a stack" "$T/a" --base "$base" --reads "$T/none.json" --json
same "a defect is logged and exits as one" "$T/a" --json
FILE=$QUEUE/static-diff-main.ts
printf 'plans/a.md: not formatted\n' >"$T/a/fmt.log"
same "a step it cannot read whole is unknown: exit 3" "$T/a" --step fmt --output fmt.log --base "$base" --state "$T/none"
same "a wrong flag is a usage error: exit 2" "$T/a" --nothing
FILE=$QUEUE/orphan-sweep.ts
same "a command that only sets its exit code: 2" "$T/a" --ps-file "$T/none.ps" --root "$T/a"
FILE=$QUEUE/setup-lander.ts
same "a lander's settings with one missing: exit 64" "$T/a" --config "$T/conf/lander.conf" --clone "$T/a"
check "each exit code is the command's own" '[ "$codes" = " 0 0 1 64 64 0 0 1 3 2 2 64" ]'
check "every call was answered by the warm process" '[ "$(ls "$T/lander" | grep -c "\.out$")" = 13 ]'

# The stub that started one is killed: its process ends, and says so by closing the pipe this reads.
mkfifo "$T/alive"
bash -c '. "$1"; warm_lander_start "$T/killed" 2>"$T/alive"; echo "$WARM_LANDER_PORT" >"$T/started"; kill -9 $$' _ "$HERE/warm-lander.sh" >/dev/null 2>&1 &
cat "$T/alive" >/dev/null
check "the process of a killed stub is gone" '[ -s "$T/started" ] && ! { exec 7<>"/dev/tcp/127.0.0.1/$(cat "$T/started")"; } 2>/dev/null'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
