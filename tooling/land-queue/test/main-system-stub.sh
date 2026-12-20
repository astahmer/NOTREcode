#!/usr/bin/env bash
# main-system-stub.sh <main-system entry>: the nightly system run on main. A complete run records main's system reds,
# merges them into every lander's known reds (never a when=unreachable host) and names the new ones; the same main is
# not run twice; a run that leaves shards without a summary writes a PARTIAL result (finished shards' reds + missing
# shards) and the next tick resumes only those shards at the same sha while main moved at most N commits. Fake
# node/pnpm/ssh/dshx stand in for test:remote and the landers (ssh runs the remote script here, against lander.conf
# files in this folder); nothing leaves this folder.
set -u
MS=${1:?pass the main-system entry}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$T/origin.git"
git init -q -b main "$T/src" && git -C "$T/src" commit -q --allow-empty -m one && git -C "$T/src" push -q "$T/origin.git" main
MAIN=$(git -C "$T/src" rev-parse HEAD)
git init -q --bare "$T/push.git" && git -C "$T/push.git" remote add origin "$T/origin.git"
mkdir -p "$T/fleet" "$T/bin"
R1='apps/tui/test/boot.system.test.ts > boots' R2='apps/web/test/onboarding.system.test.ts > onboarding > opens the wizard' R3='plugins/x/test/new.system.test.ts > new' R4='packages/y/test/fresh.system.test.ts > fresh'
cat >"$T/bin/node" <<NODE
#!/usr/bin/env bash
echo "node \$*" >>"$T/calls"
state="" prev=""
for a in "\$@"; do
  if [ "\$prev" = "--state" ]; then state=\$a; fi
  prev=\$a
done
write_state() { # total missing red...
  local total=\$1 missing=\$2; shift 2
  {
    printf 'total %s\\n' "\$total"
    if [ -n "\$missing" ]; then printf 'missing %s\\n' "\$missing"; else printf 'missing\\n'; fi
    for r in "\$@"; do printf 'red %s\\n' "\$r"; done
  } >"\$state"
}
case \$(cat "$T/scenario") in
  red) printf '%s\\n' '[w1]  FAIL  |system| apps/web/test/onboarding.system.test.ts > onboarding > opens the wizard 812ms' \
    '[w1]       Tests  1 failed | 9 passed (10)' '[w2]  FAIL  |system| apps/tui/test/boot.system.test.ts > boots [ apps/tui/test/boot.system.test.ts ]' \
    '[w2]       Tests  1 failed | 9 passed (10)' '[remote] system: 2 shards on w1, w2' '[remote] verdict for system:' '[remote]   1/2  w1  red' '[remote]   2/2  w2  red' \
    '[w1]  ✓  system  apps/web/test/onboarding.system.test.ts (1 test) 812ms'; write_state 2 "" "$R1" "$R2"; exit 1 ;;
  partial) printf '%s\\n' '[w1]       Tests  10 passed (10)' '[remote] system: 6 shards on w1, w2'; write_state 6 "3 5" "$R1"; exit 1 ;;
  resume) grep -q '^total 6$' "\$state" && grep -q '^missing 3 5$' "\$state" && grep -qxF 'red $R1' "\$state" || { echo "resume saw wrong state" >&2; exit 9; }
    git rev-parse HEAD >"$T/seen-sha"; write_state 6 "" "$R1" "$R3"; exit 1 ;;
  complete-one) git rev-parse HEAD >"$T/seen-sha"; write_state 1 "" "$R4"; exit 1 ;;
  killed) echo '[remote] system: 2 shards on w1, w2'; kill -9 \$\$ ;;
  slots) write_state 4 "" "$R1" "$R2" "$R1" "$R2" "$R1" "$R2" "$R1" "$R2"; exit 1 ;;
esac
NODE
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/pnpm"
printf '#!/usr/bin/env bash\necho "dshx $*" >>"%s/calls"\n' "$T" >"$T/bin/dshx"
# ssh: the alias is logged, the remote script runs here with this ssh's stdin.
printf '#!/usr/bin/env bash\nwhile [ "${1#-}" != "$1" ]; do shift 2; done\necho "ssh $1" >>"%s/calls"; shift\nbash -c "$*"\n' "$T" >"$T/bin/ssh"
chmod +x "$T/bin/"*
for l in l1 l2 l3; do printf 'LANDER_KNOWN_REDS=%s/kr-%s\n' "$T" "$l" >"$T/$l.conf"; done
printf 'main %s 2026-12-13 00:00:00\nchecked *\nred plugins/x/test/old.test.ts > old\n' "$MAIN" >"$T/kr-l1"
printf 'main 0000 2026-12-12 00:00:00\nchecked *\n' >"$T/kr-l2"
run() { (cd "$T" && PATH="$T/bin:$PATH" LANDQ_CONFIG=${1-$T/landq.conf} bash "$MS" >"$T/out" 2>&1; echo $? >"$T/rc"); }

run ""
check "no landq.conf: exit 78 naming setup-lander" '[ "$(cat "$T/rc")" = 78 ] && grep -q "setup-lander.ts --queue" "$T/out"'
node "$SETUPDIR/setup-lander.ts" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$T/push.git" \
  --checkout "$T/src" \
  --main-check-leads lead-session --main-check-notify "$T/notify.log" \
  --host "l1,ssh=a1,config=$T/l1.conf" --host "l2,config=$T/l2.conf" --host "l3,config=$T/l3.conf,when=unreachable" >/dev/null
printf '{ "workers": [{ "name": "w1", "ssh": "w1" }] }\n' >"$T/workers.json"
printf 'main_system_workers=%s\n' "$T/workers.json" >>"$T/landq.conf"
echo red >"$T/scenario"; run
check "test:remote runs on the main_system_workers list" 'cmp -s "$T/workers.json" "$T/fleet/main-system/wt/.notrecode/test-workers.json"'
check "a complete run records main's system reds, ids clean" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$T/fleet/main-system/reds.txt")" = "$(printf "%s\n%s" "$R1" "$R2")" ]'
check "it ran test:remote system in its own worktree of the queue repo at main's tip" 'grep -q "^node --run test:remote -- system --shards auto --state" "$T/calls" && [ "$(git -C "$T/fleet/main-system/wt" rev-parse HEAD)" = "$MAIN" ]'
check "every lander's known reds gain them and keep their rows" 'grep -qxF "red $R2" "$T/kr-l1" && grep -qxF "red plugins/x/test/old.test.ts > old" "$T/kr-l1" && grep -qxF "red $R1" "$T/kr-l2" && head -1 "$T/kr-l2" | grep -q "^main 0000"'
check "checked <file> only where the list is on this main" 'grep -qxF "checked apps/tui/test/boot.system.test.ts" "$T/kr-l1" && ! grep -q "^checked apps" "$T/kr-l2"'
check "a when=unreachable host is no lander, and the ssh alias is used" '[ ! -e "$T/kr-l3" ] && grep -qx "ssh a1" "$T/calls" && grep -qx "ssh l2" "$T/calls"'
check "the new reds reach the leads, the notify log and land-queue.log" 'grep -q "^dshx comm send .*lead-session" "$T/calls" && grep -c "MAIN-RED (system)" "$T/notify.log" | grep -qx 2 && grep -q "main-system ${MAIN:0:12}: 2 red, 2 new" "$T/fleet/land-queue.log"'
check "the finished run left no partial state" '[ ! -e "$T/fleet/main-system/partial.txt" ] && [ ! -e "$T/fleet/main-system/partial-sha" ]'
: >"$T/calls"; run
check "the same main is not run twice" '[ "$(cat "$T/rc")" = 0 ] && grep -q "already checked" "$T/out" && ! grep -q "^node" "$T/calls"'
# A new main, whose first tick leaves shards 3 and 5 without a summary: PARTIAL, reds.txt untouched, partial result saved.
git -C "$T/src" commit -q --allow-empty -m two && git -C "$T/src" push -q "$T/origin.git" main
MAIN2=$(git -C "$T/src" rev-parse HEAD)
cp "$T/kr-l2" "$T/kr-l2.before"; cp "$T/fleet/main-system/reds.txt" "$T/reds.before"; echo partial >"$T/scenario"; : >"$T/calls"
run
check "a partial run records the finished shard's red and the shards not run, and exits 1" '[ "$(cat "$T/rc")" = 1 ] && grep -q "PARTIAL (rc=1, 2 of 6 shards not run: 3 5; 1 red from finished shards" "$T/out" && grep -qxF "red $R1" "$T/fleet/main-system/partial.txt" && grep -q "^missing 3 5$" "$T/fleet/main-system/partial.txt" && [ "$(cat "$T/fleet/main-system/partial-sha")" = "$MAIN2" ]'
check "reds.txt and every lander's known reds are unchanged on a partial run" 'cmp -s "$T/fleet/main-system/reds.txt" "$T/reds.before" && cmp -s "$T/kr-l2" "$T/kr-l2.before"'
check "the measured durations reached the next run's plan" 'grep -q -- "--durations $T/fleet/main-system/durations.tsv" "$T/calls" && grep -q "^apps/web/test/onboarding.system.test.ts	812$" "$T/fleet/main-system/durations.tsv"'
# main moves one commit (<= 20): the next tick resumes the SAME sha and runs only the missing shards.
git -C "$T/src" commit -q --allow-empty -m three && git -C "$T/src" push -q "$T/origin.git" main
: >"$T/calls"; echo resume >"$T/scenario"; run
check "the next tick resumes the partial sha, not main's newer tip" '[ "$(cat "$T/seen-sha")" = "$MAIN2" ] && [ "$(git -C "$T/fleet/main-system/wt" rev-parse HEAD)" = "$MAIN2" ]'
check "the resumed run carries the earlier red and the new one into reds.txt, and clears the partial result" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$T/fleet/main-system/reds.txt")" = "$(printf "%s\n%s" "$R1" "$R3")" ] && [ ! -e "$T/fleet/main-system/partial.txt" ] && [ "$(cat "$T/fleet/main-system/last-sha")" = "$MAIN2" ]'
check "the resumed run reports one new red (R3) and keeps quiet about R1" 'grep -q "main-system ${MAIN2:0:12}: 2 red, 1 new" "$T/fleet/land-queue.log"'
# A partial result is dropped once main moved more than 20 commits past it: fresh plan at main's tip.
git -C "$T/src" commit -q --allow-empty -m four && git -C "$T/src" push -q "$T/origin.git" main
echo partial >"$T/scenario"; run
for i in $(seq 1 25); do git -C "$T/src" commit -q --allow-empty -m "m$i"; done
MAIN6=$(git -C "$T/src" rev-parse HEAD); git -C "$T/src" push -q "$T/origin.git" main
: >"$T/calls"; echo complete-one >"$T/scenario"; run
check "after more than 20 commits the partial result is dropped and main's tip runs fresh" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$T/seen-sha")" = "$MAIN6" ] && [ "$(cat "$T/fleet/main-system/reds.txt")" = "$R4" ]'
check "the old outer timeout is gone, shards own their walls" '! grep -q "MAIN_SYSTEM_TIMEOUT" "$MS"'
echo killed >"$T/scenario"; MAIN_SYSTEM_FORCE=1 run
check "a test:remote killed by a signal keeps its output and names the signal" 'grep -q "^\[remote\] system: 2 shards on w1, w2" "$T/fleet/main-system/raw.log" && grep -q "SIGKILL" "$T/fleet/main-system/raw.log" && [ "$(cat "$T/fleet/main-system/reds.txt")" = "$R4" ]'
check "the lock is released" '[ ! -d "$T/fleet/main-system/.lock" ]'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$T/calls"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
