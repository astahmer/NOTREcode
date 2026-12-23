#!/usr/bin/env bash
# main-system-stub.sh <main-system entry>: the nightly system run on main. A complete run records main's system reds,
# merges them into every lander's known reds (never a when=unreachable host) and names the new ones; the same main is
# not run twice. A run that leaves files without an answer writes the reds of the finished ones, keeps the earlier reds
# of the others, names those, and stays due: the next start goes on with the same report at the same sha while main moved
# at most N commits. A file that met the time limit alone is named as one to split, never as passed. Fake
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
F1=${R1%% > *} F2=${R2%% > *} F3=${R3%% > *} F4=${R4%% > *}
# test:remote writes the report the real one does. A scenario is: exit code, then a result per file (`file=state[=red]`)
# and `left=file` for each file still to do.
cat >"$T/bin/node" <<NODE
#!/usr/bin/env bash
echo "node \$*" >>"$T/calls"
report="" prev=""
for a in "\$@"; do [ "\$prev" = --report ] && report=\$a; prev=\$a; done
git rev-parse HEAD >"$T/seen-sha"
[ -e "\$report" ] && cp "\$report" "$T/report-seen"
echo '[remote] m1: 2 files on 2 workers'
if [ "\$(cat "$T/scenario")" = killed ]; then kill -9 \$\$; fi
exec "$(command -v node)" "$T/report.mjs" "\$report" "\$(cat "$T/seen-sha")" "$T/scenario"
NODE
cat >"$T/report.mjs" <<'NODE'
import fs from 'node:fs'
const [report, sha, scenario] = process.argv.slice(2)
const [rc, ...lines] = fs.readFileSync(scenario, 'utf8').trim().split('\n')
const results = [], runs = []
for (const line of lines) {
  const [file, state, red] = line.split('=')
  if (file === 'left') runs.push([state])
  else results.push({ file, state, reds: red === undefined ? [] : [red] })
}
const files = [...results.map(result => result.file), ...runs.flat()]
fs.writeFileSync(report, JSON.stringify({ sha, files, results, runs, durations: { [files[0]]: 812 } }))
process.exit(Number(rc))
NODE
scenario() { printf '%s\n' "$@" >"$T/scenario"; }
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
OUT=$T/fleet/main-system
scenario 1 "$F1=failed=$R1" "$F2=failed=$R2"; run
check "test:remote runs on the main_system_workers list" 'cmp -s "$T/workers.json" "$OUT/wt/.notrecode/test-workers.json"'
check "a complete run records main's system reds" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$OUT/reds.txt")" = "$(printf "%s\n%s" "$R1" "$R2")" ]'
check "it ran test:remote system in its own worktree of the queue repo at main's tip" 'grep -qx "node --run test:remote -- system --nightly-main --report $OUT/report.json" "$T/calls" && [ "$(git -C "$OUT/wt" rev-parse HEAD)" = "$MAIN" ]'
check "every lander's known reds gain them and keep their rows" 'grep -qxF "red $R2" "$T/kr-l1" && grep -qxF "red plugins/x/test/old.test.ts > old" "$T/kr-l1" && grep -qxF "red $R1" "$T/kr-l2" && head -1 "$T/kr-l2" | grep -q "^main 0000"'
check "checked <file> only where the list is on this main" 'grep -qxF "checked $F1" "$T/kr-l1" && ! grep -q "^checked apps" "$T/kr-l2"'
check "a when=unreachable host is no lander, and the ssh alias is used" '[ ! -e "$T/kr-l3" ] && grep -qx "ssh a1" "$T/calls" && grep -qx "ssh l2" "$T/calls"'
check "the new reds reach the leads, the notify log and land-queue.log" 'grep -q "^dshx comm send .*lead-session" "$T/calls" && grep -c "MAIN-RED (system)" "$T/notify.log" | grep -qx 2 && grep -q "main-system ${MAIN:0:12}: 2 red, 2 new" "$T/fleet/land-queue.log"'
check "every file answered: this main is done" '[ "$(cat "$OUT/last-sha")" = "$MAIN" ]'
: >"$T/calls"; run
check "the same main is not run twice" '[ "$(cat "$T/rc")" = 0 ] && grep -q "already checked" "$T/out" && ! grep -q "^node" "$T/calls"'
# A new main: F1 passes now, F3 is red, and F2 gives no answer.
git -C "$T/src" commit -q --allow-empty -m two && git -C "$T/src" push -q "$T/origin.git" main
MAIN2=$(git -C "$T/src" rev-parse HEAD)
printf 'main %s 2026-12-14 00:00:00\nchecked *\n' "$MAIN2" >"$T/kr-l1"
scenario 1 "$F1=passed" "$F3=failed=$R3" "left=$F2"; run
check "a run that leaves a file writes the finished reds and keeps that file's earlier red" '[ "$(cat "$T/rc")" = 1 ] && [ "$(cat "$OUT/reds.txt")" = "$(printf "%s\n%s" "$R2" "$R3")" ]'
check "the log says PARTIAL and names the file without an answer" 'grep -q "main-system ${MAIN2:0:12}: PARTIAL (rc=1), 2 red, 1 new.*; not finished, earlier reds kept: $F2\$" "$T/fleet/land-queue.log"'
check "it stays due: last-sha is still the main before" '[ "$(cat "$OUT/last-sha")" = "$MAIN" ]'
check "a lander's list says checked only for the file that answered" 'grep -qxF "checked $F3" "$T/kr-l1" && grep -qxF "red $R2" "$T/kr-l1" && ! grep -qxF "checked $F2" "$T/kr-l1"'
check "the times of the main before reached this run" 'grep -q "\"durations\":{\"$F1\":812}" "$T/report-seen" && grep -q "$MAIN" "$T/report-seen"'
# main moves one commit (<= 20): the next start goes on with the SAME sha and its report.
git -C "$T/src" commit -q --allow-empty -m three && git -C "$T/src" push -q "$T/origin.git" main
scenario 1 "$F1=passed" "$F3=failed=$R3" "$F2=passed"; run
check "the next start goes on at the partial sha, not main's newer tip" '[ "$(cat "$T/seen-sha")" = "$MAIN2" ] && [ "$(cat "$OUT/last-sha")" = "$MAIN2" ] && grep -q "\"runs\":\[\[\"$F2\"\]\]" "$T/report-seen"'
check "the file that passes now loses its red, and nothing is new" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$OUT/reds.txt")" = "$R3" ] && grep -q "main-system ${MAIN2:0:12}: 1 red, 0 new" "$T/fleet/land-queue.log"'
# F2 meets the time limit alone; nothing is left to do.
scenario 1 "$F1=passed" "$F3=failed=$R3" "$F2=cut"; run
MAIN3=$(git -C "$T/src" rev-parse HEAD)
check "a file cut alone is named as one to split and not counted as passed" '[ "$(cat "$T/rc")" = 0 ] && grep -q "main-system ${MAIN3:0:12}: 1 red, 0 new.* 1 passed, 1 red, 1 need splitting, 0 not finished; needs splitting (it met the 10-minute limit alone, so it has no verdict): $F2\$" "$T/fleet/land-queue.log"'
# A partial report is dropped once main moved more than 20 commits past it.
git -C "$T/src" commit -q --allow-empty -m four && git -C "$T/src" push -q "$T/origin.git" main
scenario 1 "$F1=passed" "left=$F2"; run
for i in $(seq 1 25); do git -C "$T/src" commit -q --allow-empty -m "m$i"; done
MAIN6=$(git -C "$T/src" rev-parse HEAD); git -C "$T/src" push -q "$T/origin.git" main
scenario 1 "$F4=failed=$R4"; run
check "after more than 20 commits main's tip runs instead" '[ "$(cat "$T/rc")" = 0 ] && [ "$(cat "$T/seen-sha")" = "$MAIN6" ] && [ "$(cat "$OUT/reds.txt")" = "$R4" ]'
: >"$T/calls"; MAIN_SYSTEM_FORCE=1 run
check "MAIN_SYSTEM_FORCE=1 runs a finished main again from the start" 'grep -q "^node .*report.json --fresh\$" "$T/calls"'
git -C "$T/src" commit -q --allow-empty -m last && git -C "$T/src" push -q "$T/origin.git" main
echo killed >"$T/scenario"; run
check "a test:remote killed before its report keeps the reds, its output and the signal's name" '[ "$(cat "$T/rc")" = 1 ] && grep -q "INCOMPLETE" "$T/out" && L=$OUT/system-$(git -C "$T/src" rev-parse HEAD).log && grep -q "^\[remote\] m1: 2 files" "$L" && grep -q SIGKILL "$L" && [ "$(cat "$OUT/reds.txt")" = "$R4" ]'
check "the lock is released" '[ ! -d "$OUT/.lock" ]'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$T/calls"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
