#!/usr/bin/env bash
# warm-lander-stub.sh: a lander call answered by the warm process is the answer of a fresh start (output, errors, exit
# code, folder, environment, nothing kept from the call before), and the process ends with the stub that started it,
# also when that stub is killed.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LANDER=$HERE/../../../plugins/integration-queue/src/lander-main.ts
QUEUE=$HERE/..
# The real path: a fresh start is in the real folder, a shell says the one it was given (macOS: /private/var, /var).
T=$(mktemp -d) && T=$(cd "$T" && pwd -P) || exit 1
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

# same <name> <folder> <arg>...: the call both ways. The warm answers come one after the other, as a stub asks; the fresh
# starts they are compared with run beside them, four at a time. The time a logged error starts with is not compared.
calls=() fresh=() codes=""
settle() { [ "${#fresh[@]}" = 0 ] || wait "${fresh[@]}"; fresh=(); }
same() {
  local dir=$2 at=$T/same.${#calls[@]}; calls+=("$1"); shift 2
  [ "${#fresh[@]}" -lt 4 ] || settle
  (cd "$dir" && WARM_LANDER_PORT="" && (warm_lander "$FILE" "$@") >"$at.real.out" 2>"$at.real.err"; echo $? >"$at.real.rc") & fresh+=($!)
  (cd "$dir" && (warm_lander "$FILE" "$@") >"$at.warm.out" 2>"$at.warm.err"; echo $? >"$at.warm.rc")
  codes="$codes $(cat "$at.warm.rc")" warm_out=$at.warm.out
}
compare() {
  local at way n
  settle
  for n in "${!calls[@]}"; do
    at=$T/same.$n
    for way in real warm; do cat "$at.$way.out" "$at.$way.err" | sed -E 's/^\[[0-9:.]+\]//; s/\(#[0-9]+\)//; /^ +at /d' >"$at.$way.said"; done
    check "${calls[$n]}" 'cmp "$at.real.rc" "$at.warm.rc" && cmp "$at.real.said" "$at.warm.said" && { [ -s "$at.warm.said" ] || [ "$(cat "$at.warm.rc")" = 1 ]; }'
  done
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
check "that environment reached it, and is gone for the next call" 'git -C "$T/a" log -1 --format=%B "$(cat "$warm_out")" | grep -qx "Work-Item: warm0001" && [ "$(cd "$T/a" && (warm_lander "$LANDER" carry-change-ids "$base" "$tip" l-x))" = "$tip" ]'
FILE=$QUEUE/orphan-sweep.ts
same "a command that only sets its exit code: 2" "$T/a" --ps-file "$T/none.ps" --root "$T/a"
FILE=$QUEUE/verdict-notes.ts
# It succeeds, so a code left over from the call before would show.
same "the verdict's notes of a stack" "$T/a" --base "$base" --reads "$T/none.json" --json
same "a defect is logged and exits as one" "$T/a" --json
FILE=$QUEUE/static-diff-main.ts
printf 'plans/a.md: not formatted\n' >"$T/a/fmt.log"
same "a step it cannot read whole is unknown: exit 3" "$T/a" --step fmt --output fmt.log --base "$base" --state "$T/none"
same "a wrong flag is a usage error: exit 2" "$T/a" --nothing
FILE=$QUEUE/setup-lander.ts
same "a lander's settings with one missing: exit 64" "$T/a" --config "$T/conf/lander.conf" --clone "$T/a"
compare
check "each exit code is the command's own" '[ "$codes" = " 0 0 1 64 64 0 2 0 1 3 2 64" ]'
check "every call was answered by the warm process" '[ "$(ls "$T/lander" | grep -c "\.out$")" = 13 ]'

# A call under `timeout` that never ends: its git holds the pipe this reads, until the program it runs for ends it.
mkdir "$T/slow" && mkfifo "$T/slow/alive"
printf '#!/bin/sh\nexec 7>"$T/slow/alive"\nexec sleep 60\n' >"$T/slow/git" && chmod +x "$T/slow/git"
cat "$T/slow/alive" >/dev/null & held=$!
(lander_quick; cd "$T/a" && PATH=$T/slow:$PATH && timeout 1 node "$QUEUE/verdict-notes.ts" --base "$base" --json) >"$T/slow/out" 2>&1; rc=$?
check "a call that outlives its time limit ends with 124, as under timeout" '[ $rc = 124 ] && [ ! -s "$T/slow/out" ]'
SECONDS=0; wait "$held"
check "and what it started ended with it" '[ "$SECONDS" -lt 30 ]'

# The stub that started one is killed: its process ends, and says so by closing the pipe this reads.
mkfifo "$T/alive"
bash -c '. "$1"; warm_lander_start "$T/killed" 2>"$T/alive"; echo "$WARM_LANDER_PORT" >"$T/started"; kill -9 $$' _ "$HERE/warm-lander.sh" >/dev/null 2>&1 &
cat "$T/alive" >/dev/null
check "the process of a killed stub is gone" '[ -s "$T/started" ] && ! { exec 7<>"/dev/tcp/127.0.0.1/$(cat "$T/started")"; } 2>/dev/null'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
