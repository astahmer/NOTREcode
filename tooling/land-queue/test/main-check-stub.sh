#!/usr/bin/env bash
# main-check-stub.sh <main-check entry> [part]: main-check takes every location from landq.conf and says, in the log, why it
# cannot refresh the test map (2026-12-13: its git dir was a deleted thread folder, every run exited with git's own
# error and the map froze for five days). A fake ssh/scp stand in for the lander; nothing leaves this folder.
# main-check.system.test.ts drives it against the TypeScript tool through a small `node main-check.ts` entry, one test per
# part. A part builds its own scratch origin and lander, so parts run side by side; with no part named, all run in turn.
set -u
MC=${1:?pass the main-check entry}
PARTS="config lander base-status turns reruns limit new-code"
PART=${2:-}
if [ -z "$PART" ]; then rc=0; for p in $PARTS; do echo "# $p"; bash "$0" "$MC" "$p" || rc=1; done; exit $rc; fi
case " $PARTS " in *" $PART "*) ;; *) echo "no part $PART; the parts: $PARTS" >&2; exit 64 ;; esac
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); if [ "${STUB_DEBUG:-0}" != 1 ] && [ -s "$T/out3" ]; then printf '%s\n' "--- out3 (tail)"; tail -n 12 "$T/out3"; fi; fi; }
finish() {
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$T/remote-calls" 2>/dev/null; }
  echo "pass=$pass fail=$fail"
  [ "$fail" = 0 ] && [ "$pass" -gt 0 ]; exit
}
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$T/origin.git"
git init -q -b main "$T/src"
# The tree the lander worktree checks out: its own shard script and static-steps stand in for the real ones, so a run
# reaches the six static steps, vitest's summary and the record paths without running a check.
mkdir -p "$T/src/tooling/land-shard" "$T/src/tooling/land-queue"
cat >"$T/src/tooling/land-queue/static-steps.ts" <<'JS'
import fs from 'node:fs'
const args = process.argv.slice(2)
const flag = (name) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const out = flag('out') ?? ''
const diagnostics = flag('diagnostics')
if (process.env.STUB_STATIC_INTERRUPT === '1') {
  console.error('static-steps: interrupted (fmt 137: timed out, killed or never started)')
  process.exit(75)
}
// STUB_STATIC_HOLD=<path>: the steps say they started, then run (60 s at most) until something ends them.
const hold = process.env.STUB_STATIC_HOLD
if (hold) {
  fs.writeFileSync(`${hold}.tmp`, String(process.pid))
  fs.renameSync(`${hold}.tmp`, `${hold}.pid`)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
}
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(diagnostics ?? `${out}/static-diagnostics`, 'lint\t<ws>/tooling/static-check.ts\tno-unused-vars\tVariable x is declared but never used.\n')
console.log('static: typecheck 0 0s lint 1 0s fmt 0 0s regen 0 0s map 0 0s features 0 0s 1 finding(s)')
JS
cat >"$T/src/tooling/land-shard/shard-unit.ts" <<'JS'
import fs from 'node:fs'
const out = process.argv[3]
// STUB_UNIT_HOLD=<path>: the unit run says it started, then waits (30 s at most) for <path>.release.
const hold = process.env.STUB_UNIT_HOLD
if (hold) {
  fs.writeFileSync(`${hold}.started`, '')
  const until = Date.now() + 30_000
  while (!fs.existsSync(`${hold}.release`) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
}
fs.mkdirSync(out, { recursive: true })
if (process.env.STUB_UNIT_RUNS) fs.appendFileSync(process.env.STUB_UNIT_RUNS, fs.readFileSync('.git-head', 'utf8'))
// STUB_UNIT_LOG=<file>: the run's Vitest log.
const log = process.env.STUB_UNIT_LOG
fs.writeFileSync(out + '/tests.log', log ? fs.readFileSync(log, 'utf8') : ' Test Files  1 passed (1)\n      Tests  1 passed (1)\n')
fs.writeFileSync(out + '/host-durations.json', '{"projects":{}}')
fs.writeFileSync(out + '/shards.note', 'shard 1 done\n')
fs.writeFileSync(out + '/dependencies.json', '{}')
fs.writeFileSync(out + '/results.json', '{}')
fs.writeFileSync(out + '/total-limit', process.env.SHARD_TOTAL_TIMEOUT ?? '')
// STUB_NOT_RUN=<files>: what a run that its total limit ended (FAKE_SHARD_RC=77) names.
if (process.env.STUB_NOT_RUN) fs.writeFileSync(out + '/not-run.txt', process.env.STUB_NOT_RUN.split(' ').join('\n') + '\n')
if (process.env.FAKE_SHARD_SECONDS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SHARD_SECONDS) * 1000)
process.exitCode = Number(process.env.FAKE_SHARD_RC ?? 0)
JS
# The rerun of the reds: it keeps what it was asked and what had been told or recorded by then, and answers STUB_RERUN_LOG.
cat >"$T/src/tooling/land-shard/rerun-alone.ts" <<'JS'
import fs from 'node:fs'
const [main, , out, ...files] = process.argv.slice(2)
fs.appendFileSync(process.env.STUB_RERUNS, `${main} ${files.join(' ')}\n`)
fs.writeFileSync(`${process.env.STUB_RERUNS}.told`, fs.existsSync(process.env.STUB_NOTIFY) ? fs.readFileSync(process.env.STUB_NOTIFY) : '')
fs.copyFileSync(process.env.STUB_KNOWN_REDS, `${process.env.STUB_RERUNS}.known`)
fs.writeFileSync(out, process.env.STUB_RERUN_LOG ? fs.readFileSync(process.env.STUB_RERUN_LOG) : ' Test Files  1 passed (1)\n')
console.log('RERAN quiet-box')
process.exitCode = Number(process.env.STUB_RERUN_RC ?? 0)
JS
mkdir -p "$T/src/x" && : >"$T/src/x/a.test.ts" && : >"$T/src/x/b.test.ts"
cp "$SETUPDIR/land-git.sh" "$SETUPDIR/give-way.sh" "$T/src/tooling/land-queue/"
git -C "$T/src" add -A && git -C "$T/src" commit -q -m one && git -C "$T/src" push -q "$T/origin.git" main
MAIN=$(git -C "$T/src" rev-parse HEAD)
git init -q --bare "$T/push.git" && git -C "$T/push.git" remote add origin "$T/origin.git"
mkdir -p "$T/fleet" "$T/bin"
for c in ssh scp; do printf '#!/usr/bin/env bash\necho "%s $*" >>"%s/remote-calls"\nexit 1\n' "$c" "$T" >"$T/bin/$c"; chmod +x "$T/bin/$c"; done
conf() { node "$SETUPDIR/setup-lander.ts" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$1" \
  --checkout "$T/fleet" --main-check "$MC" --host "lander1,ssh=lander-alias,config=/l/lander.conf" "${@:2}" >/dev/null; }
run() { (cd "$T/fleet" && PATH="$T/bin:$PATH" LANDQ_CONFIG=${1-$T/landq.conf} bash "$MC" >"$T/out" 2>&1; echo $? >"$T/rc"); }

if [ "$PART" = config ]; then
run ""
check "no landq.conf: exit 78 naming setup-lander" '[ "$(cat "$T/rc")" = 78 ] && grep -q "setup-lander.ts --queue" "$T/out"'
conf "$T/gone-thread-folder" --main-check-wt /l/wt --main-check-out /l/out
run
check "a repo that is not a git dir says so and that the map is not refreshed" '[ "$(cat "$T/rc")" = 78 ] && grep -q "is not a git dir" "$T/out" && grep -q "NOT refreshed" "$T/out"'
conf "$T/push.git"
run
check "no main_check_wt/out names the flags that write them" '[ "$(cat "$T/rc")" = 78 ] && grep -q -- "--main-check-wt" "$T/out"'
conf "$T/push.git" --main-check-wt /l/wt --main-check-out /l/out --main-check-reserve m1
rm -f "$T/remote-calls"; run
check "a complete landq.conf checks main's tip on the lander it names" 'grep -q "main-check $MAIN" "$T/out" && grep -q "^ssh .*lander-alias" "$T/remote-calls"'
check "the run uses the worktree, out folder, reserve and lander.conf from the config" 'grep -q "W=/l/wt" "$T/remote-calls" && grep -q "O=/l/out" "$T/remote-calls" && grep -q "SHARD_RESERVE=m1" "$T/remote-calls" && grep -q "/l/lander.conf" "$T/remote-calls"'
check "a reserve host takes shards only when no other host answers" 'grep -q "SHARD_RESERVE=m1 SHARD_MIN_CAPACITY=1 " "$T/remote-calls"'
check "a run whose output never came back leaves the map alone and the lock released" '! grep -q "test-map\|LANDER_TEST_MAP" "$T/remote-calls" && [ ! -d "$T/fleet/main-check/.lock" ]'
# An incomplete run names the step that ended it and retries once (2026-12-14: a bare `rc=128` refused l-landq-bg-spawn
# twice on a red main had already fixed, because the record said only "INCOMPLETE (rc=128)").
mkdir -p "$T/mcout" "$T/mcwt" "$T/bin2" "$T/fleet/main-check"
cat >"$T/bin2/ssh" <<EOF
#!/usr/bin/env bash
echo "ssh \$*" >>"$T/remote-calls"
case "\$*" in
  *remote.rc*) printf 'rc=128 reason=git worktree add failed (does the clone have that commit?)\n' >"$T/mcout/remote.rc" ;;
esac
exit 0
EOF
cat >"$T/bin2/scp" <<EOF
#!/usr/bin/env bash
echo "scp \$*" >>"$T/remote-calls"
printf 'no vitest summary here\n' >"$T/mcout/tests.log"
printf 'shard 1 never finished\n' >"$T/mcout/shards.note"
args=()
for a in "\$@"; do case "\$a" in -q|-r|-p) ;; *) args+=("\$a") ;; esac; done
n=\${#args[@]}; dest=\${args[\$((n - 1))]}
for ((i = 0; i < n - 1; i++)); do
  src=\${args[\$i]}
  case "\$src" in lander-alias:*) src=\${src#lander-alias:} ;; esac
  cp -- "\$src" "\$dest"
done
exit 0
EOF
chmod +x "$T/bin2/"*
node "$SETUPDIR/setup-lander.ts" --queue --config "$T/landq2.conf" --fleet "$T/fleet" --state "$T/state" --repo "$T/push.git" \
  --checkout "$T/fleet" --main-check "$MC" --main-check-wt "$T/mcwt" --main-check-out "$T/mcout" --host "lander1,ssh=lander-alias,config=/l/lander.conf" >/dev/null
# The unreachable lander above left the incomplete run's pause; this case is a fresh lander.
rm -f "$T/remote-calls" "$T/out" "$T/fleet/main-check/incomplete"
(cd "$T/fleet" && PATH="$T/bin2:$PATH" LANDQ_CONFIG="$T/landq2.conf" bash "$MC" >"$T/out" 2>&1; echo $? >"$T/rc")
check "an incomplete run retries once, says which step failed, and warns loudly" 'grep -q "WARNING main-check .*INCOMPLETE (rc=128 git worktree add failed" "$T/out" && grep -q "retrying once on lander-alias" "$T/out" && grep -q "INCOMPLETE after 2 attempts" "$T/out"'
check "the retry runs the lander twice, so a transient failure gets its second chance" '[ "$(grep -c "^ssh " "$T/remote-calls")" = 2 ]'
check "a run that never completed leaves the map alone" '! grep -q "LANDER_TEST_MAP" "$T/remote-calls"'
# Without main-system/reds.txt every gate counts main's system reds as new, forever: main-check says so loudly, names the
# one run that writes the baseline, and stops saying it once the file exists (even an empty "no system reds" baseline).
check "a missing main-system/reds.txt is a loud warning naming the run that writes it" 'grep -q "WARNING main-check: no main-system/reds.txt" "$T/out" && grep -q "system-run" "$T/out"'
mkdir -p "$T/fleet/main-system"; : >"$T/fleet/main-system/reds.txt"
rm -f "$T/out"; (cd "$T/fleet" && PATH="$T/bin2:$PATH" LANDQ_CONFIG="$T/landq2.conf" bash "$MC" >"$T/out" 2>&1; echo $? >"$T/rc")
check "a baseline that exists (even with no reds) says nothing" '! grep -q "no main-system/reds.txt" "$T/out"'
finish
fi

# --- A lander that runs what main-check sends, for real: a local clone, its own lander.conf, one worktree, and the fake
# ssh executes the script with this machine's shell. 2026-12-14: main-check's worktree lost its registration in the
# clone (its .git gitfile named a worktree the clone no longer had), every run died at git checkout, and the shards'
# previous output was scp'd back and installed as a fresh record (202 reds on a main with 24).
L=$T/lander
mkdir -p "$L/bin"
git clone -q "$T/origin.git" "$L/clone"
cat >"$L/lander.conf" <<EOF
LANDER_CLONE=$L/clone
LANDER_TEST_MAP=$L/test-map
LANDER_KNOWN_REDS=$L/known-reds.txt
LANDER_PATH=$L/bin
LANDER_WT=$L/never
LANDER_MAIN_WT=$L/never-main
LANDER_GATES=$L/gates
LANDER_GATE_LOGS=$L/gate-logs
LANDER_FLAKES=$L/flakes.txt
LANDER_GATES_FILE=$L/gates.jsonl
LANDER_SHARD_HOSTS=$L/hosts.tsv
SHARD_LAND_LOCK=$L/lock
EOF
cat >"$L/bin/ssh" <<EOF
#!/usr/bin/env bash
echo "ssh \$*" >>"$T/calls3"
for last; do :; done
exec bash -c "\$last"
EOF
cat >"$L/bin/scp" <<EOF
#!/usr/bin/env bash
echo "scp \$*" >>"$T/calls3"
args=()
for a in "\$@"; do case "\$a" in -q|-r|-p) ;; *) args+=("\$a") ;; esac; done
n=\${#args[@]}; dest=\${args[\$((n - 1))]}
for ((i = 0; i < n - 1; i++)); do
  src=\${args[\$i]}
  case "\$src" in lander-alias:*) src=\${src#lander-alias:} ;; esac
  cp -- "\$src" "\$dest"
done
EOF
printf '#!/usr/bin/env bash\nexit 0\n' >"$L/bin/pnpm"
REAL_NODE=$(command -v node)
cat >"$L/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/land-shard/shard-unit.ts) git rev-parse HEAD >.git-head; exec $REAL_NODE "\$@" ;;
  plugins/integration-queue/src/lander-main.ts) case "\$2" in failing-ids | finished-red-ids | test-times) shift; exec $REAL_NODE "$SETUPDIR/../../plugins/integration-queue/src/lander-main.ts" "\$@" ;; esac ;;
  -e | tooling/land-shard/rerun-alone.ts | tooling/land-queue/static-steps.ts) exec $REAL_NODE "\$@" ;;
  tooling/land-queue/static-diff-main.ts)
    step=""; prev=""
    for a in "\$@"; do [ "\$prev" = --step ] && step=\$a; prev=\$a; done
    printf '%s\t<ws>/tooling/static-check.ts\tlint(no-unused-vars)\tVariable 'x' is declared but never used.\n' "\$step"
    exit 0 ;;
  --run) case "\$2" in lint) printf 'lint: 1 of 1 steps red: oxlint.\n'; exit 1 ;; *) exit 0 ;; esac ;;
esac
exit 0
EOF
chmod +x "$L/bin/"*
landerconf() { node "$SETUPDIR/setup-lander.ts" --queue --config "$T/$1" --fleet "$T/fleet3" --state "$T/state" --repo "$T/push.git" \
  --checkout "$T/fleet3" --main-check "$MC" --main-check-wt "$2" --main-check-out "$L/out" --host "lander1,ssh=lander-alias,config=$L/lander.conf" >/dev/null; }
landerconf landq3.conf "$L/mcwt"
advance() { PREV=$NEW; git -C "$T/src" commit -q --allow-empty -m "next $1" && git -C "$T/src" push -q "$T/origin.git" main && NEW=$(git -C "$T/src" rev-parse HEAD); }
NEW=$MAIN
run3() { (cd "$T/fleet3" && PATH="$L/bin:$PATH" LANDQ_CONFIG="$T/$1" bash "$MC" >"$T/out3" 2>&1; echo $? >"$T/rc3"); }
mkdir -p "$T/fleet3/main-system"
: >"$T/fleet3/main-system/reds.txt"
rm -f "$T/calls3"; run3 landq3.conf
MCD=$T/fleet3/main-check MARK=$T/fleet3/main-check/incomplete
static3() { (cd "$T/fleet3" && PATH="$L/bin:$PATH" LANDQ_CONFIG="$T/landq3.conf" bash "$MC" --static-only >"$T/out3" 2>&1; echo $? >"$T/rc3"); }
bash -c 'exit 0' & dead=$!; wait "$dead"
export STUB_UNIT_RUNS=$T/unit-runs STUB_RERUNS=$T/reruns STUB_NOTIFY=$T/main-red.log STUB_KNOWN_REDS=$L/known-reds.txt
reds() { # reds <file> <id>=<ms>...: a Vitest log with those failures, each in its file's report with its time
  local file=$1; shift
  { for r in "$@"; do case $r in *' > '*) printf ' ❯ |unit| %s (3 tests | 1 failed) 20000ms\n   × %s %sms\n' "${r%% > *}" "$(n=${r#* > }; echo "${n%=*}")" "${r##*=}" ;; esac; done
    echo "⎯⎯⎯ Failed Tests $# ⎯⎯⎯"
    for r in "$@"; do echo " FAIL  unit  ${r%=*}"; echo 'AssertionError: expected 1 to be 2'; echo; done
    echo " Test Files  1 failed (1)"; echo "      Tests  $# failed ($#)"; } >"$file"
}
if [ "$PART" = lander ]; then
check "a green run installs the map and a record for main's tip" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "main-check ${MAIN:0:12}: 0 red" "$T/out3" && grep -q "^main $MAIN " "$L/known-reds.txt" && [ "$(cat "$L/test-map/sha")" = "$MAIN" ]'
check "main-check runs no static step and writes no base-status record: that is landq.sh base-status's" '! grep -q "static-steps.ts" "$T/calls3" && [ ! -e "$L/base-status/$MAIN.json" ] && [ ! -e "$T/fleet3/main-check/base-status-$MAIN.json" ]'
# The clone prunes a worktree's registration but the working directory survives: every git command there now answers
# `fatal: gitfile does not point to a valid repository`.
rm -rf "$L/clone/.git/worktrees/mcwt"
check "the fixture is the real failure: a checkout whose gitfile names a removed worktree" '! git -C "$L/mcwt" rev-parse --is-inside-work-tree >/dev/null 2>&1'
advance dangle; run3 landq3.conf
check "a worktree the clone no longer has is removed and re-added, not trusted" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "not a usable git checkout" "$T/out3" && grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && git -C "$L/mcwt" rev-parse --is-inside-work-tree >/dev/null 2>&1'
check "the repaired run installs a record for the new tip" 'grep -q "^main $NEW " "$L/known-reds.txt"'
check "the checkout takes the lander's clean step, which drops a package main deleted" 'grep -q "lander-main.ts clean-checkout" "$T/calls3"'
# A run that dies before the shard used to scp the shards' previous tests.log back and install it as this run's record.
printf '#!/usr/bin/env bash\nexit 1\n' >"$L/bin/pnpm"; chmod +x "$L/bin/pnpm"
advance stall; run3 landq3.conf
check "a run that stalls before the shard is incomplete, naming pnpm install, and installs no record" 'grep -q "INCOMPLETE (rc=1 pnpm install failed" "$T/out3" && grep -q "^main $PREV " "$L/known-reds.txt" && ! grep -q "^main $NEW " "$L/known-reds.txt"'
printf '#!/usr/bin/env bash\nexit 0\n' >"$L/bin/pnpm"; chmod +x "$L/bin/pnpm"
# 2026-12-22: an incomplete run fell through to the install whenever its log had a vitest summary, and last-sha is also
# the "checked" mark, so without a pause every tick would start the same failing run (and take m1 from the landings).
check "an incomplete run marks its sha and the time" 'grep -q "^$NEW [0-9][0-9]* *$" "$MARK"'
advance paused; rm -f "$T/calls3"; run3 landq3.conf
check "inside the pause a new sha starts nothing and says when the next try is" '! grep -q "main-check $NEW (attempt" "$T/out3" && grep -q "main-check ${NEW:0:12}: not started, paused after the incomplete run on ${PREV:0:12}; next try from " "$T/out3" && ! grep -q "^ssh " "$T/calls3"'
(cd "$T/fleet3" && MAIN_CHECK_IGNORE_PAUSE=1 PATH="$L/bin:$PATH" LANDQ_CONFIG="$T/landq3.conf" bash "$MC" >"$T/out3" 2>&1)
check "a manual rerun ignores the pause, and its complete record clears the marker" 'grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && [ ! -e "$MARK" ]'
# Each attempt takes 3 s: the pause counts from the run's end, not from attempt 2's start (a 25 min timeout left 5 min).
advance partial; export FAKE_SHARD_RC=75 FAKE_SHARD_SECONDS=3; BEFORE=$(date +%s); run3 landq3.conf; unset FAKE_SHARD_RC FAKE_SHARD_SECONDS
check "the pause counts from the end of the incomplete run" '[ "$(cut -d" " -f2 "$MARK")" -ge $((BEFORE + 6)) ]'
check "an incomplete run with a vitest summary installs nothing: known reds, test map, base-status and last-sha kept" 'grep -q "INCOMPLETE after 2 attempts" "$T/out3" && [ -s "$T/fleet3/main-check/total" ] && grep -q "^main $PREV " "$L/known-reds.txt" && [ "$(cat "$L/test-map/sha")" = "$PREV" ] && [ ! -e "$L/base-status/$NEW.json" ] && [ "$(cat "$T/fleet3/main-check/last-sha")" = "$PREV" ]'
echo "$NEW $(($(date +%s) - 31 * 60))" >"$MARK"
run3 landq3.conf
check "after the pause the next tick starts, and its complete record clears the marker" 'grep -q "main-check $NEW (attempt 1)" "$T/out3" && grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && [ ! -e "$MARK" ]'
# main-check owns one worktree; the lander's own are never removed, even when the config names one.
mkdir -p "$L/never"; : >"$L/never/keep"
advance refuse; landerconf landq4.conf "$L/never"; run3 landq4.conf
check "a main_check_wt that names the lander's own worktree is refused, and nothing is removed" 'grep -q "names the lander" "$T/out3" && [ -f "$L/never/keep" ]'
check "a refusal before the shard never installs the previous run's tests.log as a record" '! grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && grep -q "^main $PREV " "$L/known-reds.txt"'

fi

if [ "$PART" = base-status ]; then
# --- base-status (owner, 2026-12-22): `landq.sh base-status` (main-check --static-only) runs the static steps alone on
# main's tip and is the record's only writer; two starts take turns on main-check/.static-lock.
rm -f "$T/calls3"; static3
check "the static-only run stores main's static diagnostics beside the lander's known reds, step-annotated" '[ -s "$L/base-status/$MAIN.json" ] && grep -qF "lint\t<ws>/tooling/static-check.ts\t" "$L/base-status/$MAIN.json"'
check "a red static step is its own answer: the record holds its finding" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "static: .*lint 1 " "$L/out-static/static.log" && [ -s "$MCD/static-$MAIN.diagnostics" ]'
check "a queue host without a main checkout says the hold misses the sha's static diagnostics" 'grep -q "WARNING no checkout= in .* names a main checkout" "$T/out3"'
advance outside; rm -f "$T/calls3"; static3
check "a tip with no record: the static-only run writes its record in its own worktree, with no unit run" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "base-status $NEW (static steps only" "$T/out3" && [ -s "$MCD/base-status-$NEW.json" ] && [ -s "$L/base-status/$NEW.json" ] && grep -q "W=$L/mcwt-static" "$T/calls3" && ! grep -q shard-unit "$T/calls3"'
check "the static-only run drops its lock" '[ ! -e "$MCD/.static-lock" ]'
rm -f "$T/calls3"; static3
check "a second start for the same tip runs nothing" 'grep -q "record is already written" "$T/out3" && [ ! -s "$T/calls3" ]'
advance locked; mkdir -p "$MCD/.static-lock"; echo $$ >"$MCD/.static-lock/pid"
rm -f "$T/calls3"; static3
check "a second static-only start while one runs (live lock): no second run" 'grep -q "another static-only run holds" "$T/out3" && [ ! -s "$T/calls3" ] && [ ! -e "$MCD/base-status-$NEW.json" ] && [ "$(cat "$MCD/.static-lock/pid")" = $$ ]'
echo "$dead" >"$MCD/.static-lock/pid"
static3
check "a lock whose holder is gone is cleared and the sha gets its record" '[ -s "$MCD/base-status-$NEW.json" ] && [ ! -e "$MCD/.static-lock" ]'
advance killed; export STUB_STATIC_INTERRUPT=1; static3; unset STUB_STATIC_INTERRUPT
check "an interrupted static run writes no record anywhere and drops its lock" 'grep -q "no base-status record" "$T/out3" && [ ! -e "$MCD/base-status-$NEW.json" ] && [ ! -e "$L/base-status/$NEW.json" ] && [ ! -e "$MCD/.static-lock" ]'
# The steps were load beside every gate after each push (2026-12-23): a gate goes first, before and during the run.
mkdir -p "$L/lock"; sleep 120 & gate=$!; echo "$gate" >"$L/lock/pid"
advance gated; rm -f "$T/calls3"; static3
check "a gate on the lander: the static-only run starts nothing, says so and asks for the next look soon" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "base-status ${NEW:0:12}: a landing gate runs on lander" "$T/out3" && ! grep -q static-steps "$T/calls3" && [ -e "$MCD/.static-waiting" ] && [ ! -e "$MCD/base-status-$NEW.json" ] && [ ! -e "$MCD/.static-lock" ]'
kill "$gate"; wait "$gate" 2>/dev/null
(export STUB_STATIC_HOLD="$T/steps"; static3) & held=$!
for _ in $(seq 300); do [ -e "$T/steps.pid" ] && break; sleep 0.1; done
check "no gate any more: the steps run and nothing waits" '[ -e "$T/steps.pid" ] && [ ! -e "$MCD/.static-waiting" ]'
sleep 120 & gate=$!; echo "$gate" >"$L/lock/pid"
wait "$held"
check "a gate that starts ends the running steps, with no record and the gate untouched" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "ended for a landing gate that started" "$T/out3" && ! kill -0 "$(cat "$T/steps.pid")" 2>/dev/null && kill -0 "$gate" && [ -e "$MCD/.static-waiting" ] && [ ! -e "$MCD/base-status-$NEW.json" ] && [ ! -e "$L/base-status/$NEW.json" ] && [ ! -e "$MCD/.static-lock" ]'
kill "$gate"; wait "$gate" 2>/dev/null
SKIPPED=$NEW; advance ungated; static3
check "once the gate is gone the next start records main's newest tip only" '[ -s "$MCD/base-status-$NEW.json" ] && [ ! -e "$MCD/base-status-$SKIPPED.json" ] && [ ! -e "$MCD/.static-waiting" ]'
# Tonight's case (53bb474e): main-check took the tip first and the record waited for its unit run. Now the record is
# written while main-check is still in its units.
advance busy; rm -f "$T/hold.started" "$T/hold.release"
(cd "$T/fleet3" && PATH="$L/bin:$PATH" LANDQ_CONFIG="$T/landq3.conf" STUB_UNIT_HOLD="$T/hold" bash "$MC" >"$T/out-units" 2>&1) & units=$!
for _ in $(seq 300); do [ -e "$T/hold.started" ] && break; sleep 0.1; done
static3
check "main-check in its unit run on the tip: base-status writes the record before the units end" '[ -e "$T/hold.started" ] && kill -0 "$units" 2>/dev/null && [ -s "$MCD/base-status-$NEW.json" ] && [ -s "$L/base-status/$NEW.json" ]'
: >"$T/hold.release"; wait "$units"
check "the held unit run then ends on its own" 'grep -q "main-check ${NEW:0:12}: 0 red" "$T/out-units"'
fi

if [ "$PART" = turns ]; then
# Main moves while attempt 1 runs (owner, 2026-12-22: 210baf0a stayed the last full unit result for three hours): the
# retry checks the new tip, not the sha main has left.
cat >"$L/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ -e "$T/moved" ] && exit 0
: >"$T/moved"; git -C "$T/src" commit -q --allow-empty -m "moved during attempt 1" && git -C "$T/src" push -q "$T/origin.git" main
exit 1
EOF
chmod +x "$L/bin/pnpm"
advance retry; run3 landq3.conf; MOVED=$(git -C "$T/src" rev-parse HEAD)
check "a retry after main moved checks the new tip, not the old sha" 'grep -q "main-check ${NEW} (attempt 1)" "$T/out3" && grep -q "main moved on to ${MOVED:0:12}" "$T/out3" && grep -q "main-check ${MOVED} (attempt 2)" "$T/out3" && grep -q "^main $MOVED " "$L/known-reds.txt" && [ "$(cat "$L/test-map/sha")" = "$MOVED" ]'
printf '#!/usr/bin/env bash\nexit 0\n' >"$L/bin/pnpm"; chmod +x "$L/bin/pnpm"

# --- One main-check at a time, and never for a commit main has left (2026-12-23: its load beside the gates).
rm -f "$T/moved" "$STUB_UNIT_RUNS"
cat >"$L/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ -e "$T/moved" ] && exit 0
: >"$T/moved"; git -C "$T/src" commit -q --allow-empty -m "moved during the install" && git -C "$T/src" push -q "$T/origin.git" main
EOF
advance skipped; run3 landq3.conf; MOVED=$(git -C "$T/src" rev-parse HEAD)
check "main moved while the tree installed: the old commit starts no test, the newest one is checked" 'grep -q "main-check ${NEW:0:12}: skipped, main moved on to ${MOVED:0:12} before a test started" "$T/out3" && [ "$(cat "$STUB_UNIT_RUNS")" = "$MOVED" ] && grep -q "main-check ${MOVED:0:12}: 0 red" "$T/out3" && [ "$(cat "$MCD/last-sha")" = "$MOVED" ] && [ ! -e "$MARK" ]'
check "each host's own times are installed beside the test map" '[ -s "$L/test-map/host-durations.json" ]'
printf '#!/usr/bin/env bash\nexit 0\n' >"$L/bin/pnpm"
mkdir -p "$MCD/.lock"; echo $$ >"$MCD/.lock/pid"
advance twice; rm -f "$T/calls3" "$STUB_UNIT_RUNS"; run3 landq3.conf
check "a second start while one lives does nothing but leave its mark" '[ ! -s "$T/calls3" ] && [ -e "$MCD/.pending" ] && [ "$(cat "$MCD/.lock/pid")" = $$ ]'
echo "$dead" >"$MCD/.lock/pid"; mkdir -p "$L/out.lock"; echo $$ >"$L/out.lock/pid"; run3 landq3.conf
check "a dead start's lock is cleared; a run still going on the lander is left alone, with no pause" '[ ! -e "$MCD/.lock" ] && grep -q "NOT STARTED, another main-check still runs on lander-alias (pid $$" "$T/out3" && [ ! -e "$STUB_UNIT_RUNS" ] && [ "$(cat "$L/out.lock/pid")" = $$ ] && [ ! -e "$MARK" ]'
echo "$dead" >"$L/out.lock/pid"; run3 landq3.conf
check "a dead run's lock on the lander is cleared, and the commit is checked" 'grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && [ "$(cat "$STUB_UNIT_RUNS")" = "$NEW" ] && [ ! -e "$L/out.lock" ]'

# --- main_check_hold_until holds the full run only (nights when each run is out of date before it ends).
LAST=$(cat "$MCD/last-sha"); cp "$T/landq3.conf" "$T/landq-held.conf"; echo "main_check_hold_until=2999-01-01T07:00" >>"$T/landq-held.conf"
advance held1; H1=$NEW; rm -f "$STUB_UNIT_RUNS" "$T/calls3"; run3 landq-held.conf
check "held: no run starts, nothing reaches the lander, the log says until when and which commit waits" '[ ! -e "$STUB_UNIT_RUNS" ] && [ ! -s "$T/calls3" ] && grep -q "held until 2999-01-01 07:00:00 .*; 1 commit(s) unchecked: ${H1:0:12}$" "$T/out3" && [ "$(cat "$MCD/last-sha")" = "$LAST" ]'
run3 landq-held.conf
check "the next tick at the same commit says nothing more" '! grep -q "held until" "$T/out3" && [ ! -e "$STUB_UNIT_RUNS" ]'
advance held2; H2=$NEW; run3 landq-held.conf
check "a push meanwhile: both commits are named" 'grep -q "; 2 commit(s) unchecked: ${H2:0:12} ${H1:0:12}$" "$T/out3"'
advance held3; sed -i.bak 's/^main_check_hold_until=.*/main_check_hold_until=2020-01-01T07:00/' "$T/landq-held.conf"; run3 landq-held.conf
check "past the time: the newest main alone is checked" 'grep -q "the hold is over" "$T/out3" && [ "$(cat "$STUB_UNIT_RUNS")" = "$NEW" ] && [ "$(cat "$MCD/last-sha")" = "$NEW" ]'
sed -i.bak 's/^main_check_hold_until=.*/main_check_hold_until=tomorrow/' "$T/landq-held.conf"
advance held4; rm -f "$STUB_UNIT_RUNS"; run3 landq-held.conf
check "a value that is no time warns and holds nothing" 'grep -q "WARNING main-check: main_check_hold_until=.tomorrow. .* nothing is held" "$T/out3" && [ "$(cat "$STUB_UNIT_RUNS")" = "$NEW" ]'
fi

echo "main_check_notify=$STUB_NOTIFY" >>"$T/landq3.conf"
if [ "$PART" = reruns ]; then
# --- The files of every red run once more, alone, before a red is written or told.
FLAKY=$MCD/flaky.txt
export STUB_UNIT_LOG=$T/unit.log FAKE_SHARD_RC=1 STUB_RERUN_LOG=$T/rerun.log STUB_RERUN_RC=0
reds "$STUB_UNIT_LOG" 'x/a.test.ts > adds=12' 'x/b.test.ts > waits=10301'
printf ' ✓ |unit| x/a.test.ts (3 tests) 40ms\n ✓ |unit| x/b.test.ts (3 tests) 3400ms\n     ✓ waits 3200ms\n Test Files  2 passed (2)\n' >"$STUB_RERUN_LOG"
advance loaded; run3 landq3.conf
check "every red file is rerun, once, before a red is told or written" '[ "$(cat "$STUB_RERUNS")" = "--main x/a.test.ts x/b.test.ts" ] && ! grep -q . "$STUB_RERUNS.told" && ! grep -q "x/a.test.ts\|x/b.test.ts" "$STUB_RERUNS.known"'
check "red first and green alone: no alarm and no known red" '! grep -q . "$STUB_NOTIFY" 2>/dev/null && ! grep -q "x/[ab].test.ts" "$L/known-reds.txt" && [ ! -s "$MCD/reds-$NEW.txt" ] && grep -q "main-check ${NEW:0:12}: 0 red, 0 new, 2 of 2 red first and green alone," "$T/out3"'
check "it stays in sight: one line each with both times and the host, kept in flaky.txt" 'grep -q "^FLAKY main-check ${NEW:0:12}: red first (10.3s), green alone (3.2s), RERAN quiet-box, 1x in flaky.txt: x/b.test.ts > waits$" "$T/out3" && grep -q "red first (0.0s), green alone (whole file 0.0s), .*: x/a.test.ts > adds$" "$T/out3" && [ "$(grep -c "${NEW:0:12} red first" "$FLAKY")" = 2 ]'
reds "$STUB_RERUN_LOG" 'x/a.test.ts > adds=12'; export STUB_RERUN_RC=1
advance again; : >"$STUB_RERUNS"; run3 landq3.conf
check "red twice: MAIN-RED and a known red; the other one is counted a second time" 'grep -q "MAIN-RED x/a.test.ts > adds after ${NEW:0:12}" "$STUB_NOTIFY" && grep -qx "red x/a.test.ts > adds" "$L/known-reds.txt" && [ "$(cat "$MCD/reds-$NEW.txt")" = "x/a.test.ts > adds" ] && grep -q "1 red, 1 new, 1 of 2 red first and green alone" "$T/out3" && grep -q "2x in flaky.txt: x/b.test.ts > waits$" "$T/out3" && [ -s "$MCD/rerun-$NEW.log" ]'
advance known; : >"$STUB_RERUNS"; run3 landq3.conf
check "a red that was red before is rerun too, and told once only" '[ "$(cat "$STUB_RERUNS")" = "--main x/a.test.ts x/b.test.ts" ] && [ "$(grep -c "MAIN-RED x/a.test.ts" "$STUB_NOTIFY")" = 1 ] && grep -qx "red x/a.test.ts > adds" "$L/known-reds.txt"'
printf ' Test Files  1 passed (1)\n' >"$STUB_RERUN_LOG"; export STUB_RERUN_RC=75
advance nohost; run3 landq3.conf
check "no host could rerun them: every red stays and is told" 'grep -q "NOT RERUN, every red stays (RERAN quiet-box)" "$T/out3" && grep -q "MAIN-RED x/b.test.ts > waits after ${NEW:0:12}" "$STUB_NOTIFY" && [ "$(wc -l <"$MCD/reds-$NEW.txt")" -eq 2 ]'
reds "$STUB_UNIT_LOG" 'x/a.test.ts > waits=10001' 'x/b.test.ts=1'; reds "$STUB_RERUN_LOG" 'x/a.test.ts=1' 'x/a.test.ts > other=1' 'x/b.test.ts > late=1'; export STUB_RERUN_RC=1
advance suite; run3 landq3.conf
check "a file that fails as a whole in either run clears no test in it, and what the rerun finds is told too" 'for id in "x/a.test.ts > waits" "x/a.test.ts > other" "x/b.test.ts" "x/b.test.ts > late"; do grep -q "MAIN-RED $id after ${NEW:0:12}" "$STUB_NOTIFY" || MISSING=$id; done; [ -z "${MISSING:-}" ]'
fi

if [ "$PART" = limit ]; then
export STUB_UNIT_LOG=$T/unit.log STUB_RERUN_LOG=$T/rerun.log
# --- One total limit for a check, the time it waits for gates included. A run it ends is reported and never a record.
check "the whole check has 90 minutes unless landq.conf says otherwise" '[ "$(cat "$L/out/total-limit")" -le 5400 ] && [ "$(cat "$L/out/total-limit")" -ge 5340 ]'
echo "main_check_total_minutes=20" >>"$T/landq3.conf"
KEPT=$(cat "$MCD/last-sha"); GREEN=$(cat "$MCD/last-green"); cp "$L/known-reds.txt" "$T/known.before"; cp "$L/test-map/sha" "$T/map.before"
printf ' ✓ |unit| x/b.test.ts (3 tests) 40ms\n ❯ |unit| x/a.test.ts (3 tests | 1 failed) 50ms\n   × cuts 12ms\ngate-clock: total limit of 1200s reached\n' >"$STUB_UNIT_LOG"
reds "$STUB_RERUN_LOG" 'x/a.test.ts > cuts=12'; export STUB_RERUN_RC=1 FAKE_SHARD_RC=77 STUB_NOT_RUN="x/c.test.ts x/d.test.ts"
advance cut; : >"$STUB_RERUNS"; run3 landq3.conf
check "a cut run says so once, with the files that did not run, and is not tried again" 'grep -q "WARNING main-check ${NEW:0:12}: CUT at the total limit of 20 min, not a record: 1 red, 1 new, 0 of 1 red first and green alone among the files that ran" "$T/out3" && grep -q "main-check ${NEW:0:12}: NOT RUN, 2 file(s), so not green (all in .*not-run-$NEW.txt): x/c.test.ts x/d.test.ts$" "$T/out3" && [ "$(wc -l <"$MCD/not-run-$NEW.txt")" -eq 2 ] && ! grep -q "attempt 2\|INCOMPLETE\|: 0 red" "$T/out3"'
check "the limit in landq.conf is the run's" '[ "$(cat "$L/out/total-limit")" -le 1200 ] && [ "$(cat "$L/out/total-limit")" -ge 1140 ]'
check "nothing it left counts as green or as checked: known reds, map, last-sha and last-green kept, and the pause is on" 'cmp -s "$L/known-reds.txt" "$T/known.before" && cmp -s "$L/test-map/sha" "$T/map.before" && [ "$(cat "$MCD/last-sha")" = "$KEPT" ] && [ "$(cat "$MCD/last-green")" = "$GREEN" ] && [ ! -e "$MCD/reds-$NEW.txt" ] && grep -q "^$NEW " "$MARK"'
check "a red among the files that ran is rerun and told" '[ "$(cat "$STUB_RERUNS")" = "--main x/a.test.ts" ] && grep -q "MAIN-RED x/a.test.ts > cuts after ${NEW:0:12}" "$STUB_NOTIFY"'
rm -f "$MARK"; advance cut-again; run3 landq3.conf
check "the next cut run does not tell it again" 'grep -q "${NEW:0:12}: CUT .* 1 red, 0 new" "$T/out3" && [ "$(grep -c "MAIN-RED x/a.test.ts > cuts" "$STUB_NOTIFY")" = 1 ]'
rm -f "$MARK"; reds "$STUB_UNIT_LOG" 'x/a.test.ts > cuts=12'; export FAKE_SHARD_RC=1; unset STUB_NOT_RUN
advance whole; run3 landq3.conf
check "the first whole run after it is a record: the red is known, and still told once" 'grep -q "main-check ${NEW:0:12}: 1 red, 0 new" "$T/out3" && grep -qx "red x/a.test.ts > cuts" "$L/known-reds.txt" && [ "$(grep -c "MAIN-RED x/a.test.ts > cuts" "$STUB_NOTIFY")" = 1 ] && [ ! -e "$MCD/reds-told.txt" ] && [ "$(cat "$MCD/last-sha")" = "$NEW" ]'
fi

if [ "$PART" = new-code ]; then
# --- A landing that changes main-check while it runs (2026-12-23: the process that checked 3b447b57 looped on with the
# code from before the rerun and the even split had landed).
mkdir -p "$T/tool/tooling/land-queue"; ln -s "$SETUPDIR/../../node_modules" "$T/tool/node_modules"
cp "$SETUPDIR"/{main-check,conf,lead-notice,system-deferred}.ts "$T/tool/tooling/land-queue/"
moving() { # moving <hold>: a main-check from the copy, held in its unit run; the next push leaves its mark meanwhile
  rm -f "$1.started" "$1.release"
  (cd "$T/fleet3" && PATH="$L/bin:$PATH" LANDQ_CONFIG="$T/landq3.conf" STUB_UNIT_HOLD="$1" $REAL_NODE "$T/tool/tooling/land-queue/main-check.ts" >"$T/out3" 2>&1) & units=$!
  for _ in $(seq 300); do [ -e "$1.started" ] && break; sleep 0.1; done
  HELD=$NEW; advance "during $1"; : >"$MCD/.pending"
}
advance same; moving "$T/hold-a"; : >"$T/hold-a.release"; wait "$units"
check "the same code: the loop takes the next commit" 'grep -q "main-check ${HELD:0:12}: 0 red" "$T/out3" && grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3"'
advance newer; moving "$T/hold-b"; echo "// landed" >>"$T/tool/tooling/land-queue/conf.ts"; : >"$T/hold-b.release"; wait "$units"
check "changed code: the run it has ends with its record, the next commit waits for a new process" 'grep -q "main-check ${HELD:0:12}: 0 red" "$T/out3" && grep -q "a landing changed main-check itself" "$T/out3" && ! grep -q "main-check $NEW " "$T/out3" && [ -e "$MCD/.pending" ] && [ ! -e "$MCD/.lock" ]'
fi
finish
