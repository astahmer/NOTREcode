#!/usr/bin/env bash
# main-check-stub.sh <main-check entry> [part]: main-check takes every location from landq.conf and says, in the log, why it
# cannot refresh the test map (2026-12-13: its git dir was a deleted thread folder, every run exited with git's own
# error and the map froze for five days). A fake ssh/scp stand in for the lander; nothing leaves this folder.
# main-check.system.test.ts drives it against the TypeScript tool through a small `node main-check.ts` entry, one test per
# part. A part builds its own scratch origin and lander, so parts run side by side; with no part named, all run in turn.
set -u
MC=${1:?pass the main-check entry}
PARTS="config lander base-status turns reruns cut-first limit new-code stopped voids"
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
# A lander exports where its own store is: the default place here is under $T, or a check would write into the real one.
unset NOTRECODE_CACHE_DIR LANDER_CACHE_ENV
# A part starts the same few programs dozens of times: compiled once, they cost it a third less processor time.
export NODE_COMPILE_CACHE=$T/compile-cache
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
  fs.writeFileSync(`${hold}.tmp`, String(process.pid))
  fs.renameSync(`${hold}.tmp`, `${hold}.started`)
  const until = Date.now() + 30_000
  while (!fs.existsSync(`${hold}.release`) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
}
fs.mkdirSync(out, { recursive: true })
// A main-check's first round (SHARD_FILES) answers STUB_FIRST_LOG and FAKE_FIRST_RC. Each run says what it was given, and
// what had been told by then.
const first = process.env.SHARD_FILES
const earlier = process.env.SHARD_EARLIER
if (process.env.STUB_ROUNDS) {
  const told = fs.existsSync(process.env.STUB_NOTIFY) ? fs.readFileSync(process.env.STUB_NOTIFY, 'utf8').split('MAIN-RED').length - 1 : 0
  fs.appendFileSync(process.env.STUB_ROUNDS, `${first ? `first ${fs.readFileSync(first, 'utf8').trim().split('\n').join(' ')}` : `whole ${earlier ? 'after a round' : 'alone'}`}, ${told} told\n`)
}
if (process.env.STUB_UNIT_RUNS) fs.appendFileSync(process.env.STUB_UNIT_RUNS, fs.readFileSync('.git-head', 'utf8'))
// STUB_UNIT_LOG=<file>: the run's Vitest log.
const log = first ? process.env.STUB_FIRST_LOG : process.env.STUB_UNIT_LOG
fs.writeFileSync(out + '/tests.log', (earlier ? fs.readFileSync(earlier + '/tests.log', 'utf8') : '') + (log ? fs.readFileSync(log, 'utf8') : ' Test Files  1 passed (1)\n      Tests  1 passed (1)\n'))
fs.writeFileSync(out + '/host-durations.json', '{"projects":{}}')
fs.writeFileSync(out + '/shards.note', 'shard 1 done\n')
fs.writeFileSync(out + '/dependencies.json', '{}')
fs.writeFileSync(out + '/results.json', '{}')
fs.writeFileSync(out + '/total-limit', process.env.SHARD_TOTAL_TIMEOUT ?? '')
// STUB_NOT_RUN=<files>: what a run that its total limit ended (FAKE_SHARD_RC=77) names.
if (process.env.STUB_NOT_RUN) fs.writeFileSync(out + '/not-run.txt', process.env.STUB_NOT_RUN.split(' ').join('\n') + '\n')
if (process.env.FAKE_SHARD_SECONDS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SHARD_SECONDS) * 1000)
const rc = (first ? process.env.FAKE_FIRST_RC : process.env.FAKE_SHARD_RC) ?? 0
fs.writeFileSync(out + '/rc', `${rc}\n`)
process.exitCode = Number(rc)
JS
# The rerun of the reds: it keeps what it was asked and what had been told or recorded by then, and answers STUB_RERUN_LOG.
cat >"$T/src/tooling/land-shard/rerun-alone.ts" <<'JS'
import fs from 'node:fs'
const [main, , out, ...files] = process.argv.slice(2)
// STUB_RERUN_HOLD=<path>: the rerun says it started, then runs (30 s at most) until something ends it.
const hold = process.env.STUB_RERUN_HOLD
if (hold) {
  fs.writeFileSync(`${hold}.tmp`, String(process.pid))
  fs.renameSync(`${hold}.tmp`, `${hold}.started`)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
}
fs.appendFileSync(process.env.STUB_RERUNS, `${main} ${files.join(' ')}\n`)
fs.writeFileSync(`${process.env.STUB_RERUNS}.told`, fs.existsSync(process.env.STUB_NOTIFY) ? fs.readFileSync(process.env.STUB_NOTIFY) : '')
fs.copyFileSync(process.env.STUB_KNOWN_REDS, `${process.env.STUB_RERUNS}.known`)
fs.writeFileSync(out, process.env.STUB_RERUN_LOG ? fs.readFileSync(process.env.STUB_RERUN_LOG) : ' Test Files  1 passed (1)\n')
console.log('RERAN quiet-box')
process.exitCode = Number(process.env.STUB_RERUN_RC ?? 0)
JS
mkdir -p "$T/src/x" "$T/src/y" && : >"$T/src/x/a.test.ts" && : >"$T/src/x/b.test.ts" && : >"$T/src/x/half.test.ts" && : >"$T/src/x/k.test.ts" && : >"$T/src/x/late.test.ts" && : >"$T/src/y/b.test.ts"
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
  # STUB_SELECTED=<file>: the selector's answer; without it, none.
  tooling/test-select/main.ts) echo "\$*" >>"$T/selects"; [ -n "\${STUB_SELECTED:-}" ] && cat "\$STUB_SELECTED"; exit 0 ;;
  -e | tooling/land-shard/rerun-alone.ts | tooling/land-queue/static-steps.ts) exec $REAL_NODE "\$@" ;;
  tooling/land-queue/static-diff-main.ts)
    step=""; prev=""
    for a in "\$@"; do [ "\$prev" = --step ] && step=\$a; prev=\$a; done
    printf '%s\t<ws>/tooling/static-check.ts\tlint(no-unused-vars)\tVariable 'x' is declared but never used.\n' "\$step"
    exit 0 ;;
  tooling/test-select/size-report.ts) echo "sizes: \$2 \$(cat "\$5/sha")"; exit 0 ;;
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
# The first round installs too, and would take the one failure this case needs.
{ cat "$T/landq3.conf"; echo main_check_first_seconds=0; } >"$T/landq3-whole.conf"
advance retry; run3 landq3-whole.conf; MOVED=$(git -C "$T/src" rev-parse HEAD)
check "a retry after main moved checks the new tip, not the old sha" 'grep -q "main-check ${NEW} (attempt 1)" "$T/out3" && grep -q "main moved on to ${MOVED:0:12}" "$T/out3" && grep -q "main-check ${MOVED} (attempt 2)" "$T/out3" && grep -q "^main $MOVED " "$L/known-reds.txt" && [ "$(cat "$L/test-map/sha")" = "$MOVED" ]'
printf '#!/usr/bin/env bash\nexit 0\n' >"$L/bin/pnpm"; chmod +x "$L/bin/pnpm"

# --- One main-check at a time, and never for a commit main has left (2026-12-23: its load beside the gates).
rm -f "$T/moved" "$STUB_UNIT_RUNS"
cat >"$L/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ -e "$T/moved" ] && exit 0
: >"$T/moved"; git -C "$T/src" commit -q --allow-empty -m "moved during the install" && git -C "$T/src" push -q "$T/origin.git" main
EOF
WAS=$(cat "$L/test-map/sha"); advance skipped; run3 landq3.conf; MOVED=$(git -C "$T/src" rev-parse HEAD)
check "main moved while the tree installed: the old commit starts no test, the newest one is checked" 'grep -q "main-check ${NEW:0:12}: skipped, main moved on to ${MOVED:0:12} before a test started" "$T/out3" && [ "$(cat "$STUB_UNIT_RUNS")" = "$MOVED" ] && grep -q "main-check ${MOVED:0:12}: 0 red" "$T/out3" && [ "$(cat "$MCD/last-sha")" = "$MOVED" ] && [ ! -e "$MARK" ]'
check "the size report reads the map before the fresh one replaces it, and its lines are in the log" 'grep -q "^main-check ${MOVED:0:12}: sizes: --fresh $WAS\$" "$T/out3"'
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

if [ "$PART" = cut-first ]; then
# --- The tests the landing gates cut run before the whole project, and their reds are told before it starts.
export STUB_ROUNDS=$T/rounds STUB_SELECTED=$T/selected STUB_FIRST_LOG=$T/first.log STUB_RERUN_LOG=$T/rerun.log STUB_UNIT_LOG=$T/unit.log
answer() { printf '{"_tag":"Selected","files":["x/a.test.ts","x/b.test.ts"],"why":{"x/a.test.ts":["imports src/hands.ts"]}}\n' >"$STUB_SELECTED"; }
land() { git -C "$T/src" add -A && git -C "$T/src" commit -q -m "$1"; LANDED=$(git -C "$T/src" rev-parse HEAD); }
fresh() { rm -f "$STUB_ROUNDS" "$STUB_RERUNS" "$T/selects" "$MARK"; }
check "with no checked commit there is no first round" '[ ! -e "$T/selects" ]'
answer; mkdir -p "$T/src/src"; echo 1 >"$T/src/src/hands.ts"; land "feat(chat): hands go to serve"; HANDS=$LANDED
echo 1 >"$T/src/src/other.ts"; land "fix(web): something else"
reds "$STUB_FIRST_LOG" 'x/a.test.ts > adds=12' 'x/b.test.ts > waits=10001'; reds "$STUB_RERUN_LOG" 'x/a.test.ts > adds=12'
printf ' Test Files  1 passed (1)\n      Tests  1 passed (1)\n' >"$STUB_UNIT_LOG"
export FAKE_FIRST_RC=1 STUB_RERUN_RC=1 FAKE_SHARD_RC=1
fresh; advance top; run3 landq3.conf
check "one selection over every landing since the last checked commit, on its own budget" '[ "$(wc -l <"$T/selects")" -eq 1 ] && grep -q -- "--base $MAIN --budget 1200 " "$T/selects"'
check "its red is told before the whole project starts, which goes on after the round" '[ "$(cat "$STUB_ROUNDS")" = "$(printf "first x/a.test.ts x/b.test.ts, 0 told\nwhole after a round, 1 told")" ]'
check "the message names the landing that touched what the test was picked for" 'grep -q "MAIN-RED x/a.test.ts > adds after ${NEW:0:12}" "$STUB_NOTIFY" && grep -A1 "^x/a.test.ts > adds$" "$T/out3" | grep -q "^    most likely from ${HANDS:0:12} feat(chat): hands go to serve$"'
check "each red is rerun once and told once, and the record at the end holds it" '[ "$(cat "$STUB_RERUNS")" = "--main x/a.test.ts x/b.test.ts" ] && [ "$(grep -c MAIN-RED "$STUB_NOTIFY")" = 1 ] && [ "$(cat "$MCD/reds-$NEW.txt")" = "x/a.test.ts > adds" ] && grep -q "1 red, 0 new, 1 of 2 red first and green alone" "$T/out3" && [ "$(cat "$MCD/last-sha")" = "$NEW" ]'
# The whole run finds one more: only that one is rerun.
reds "$STUB_UNIT_LOG" 'x/k.test.ts > later=5'; reds "$STUB_RERUN_LOG" 'x/a.test.ts > adds=12' 'x/k.test.ts > later=5'
fresh; advance more; run3 landq3.conf
check "a red only the whole run finds is rerun without the round's" '[ "$(cat "$STUB_RERUNS")" = "$(printf -- "--main x/a.test.ts x/b.test.ts\n--main x/k.test.ts")" ] && grep -q "MAIN-RED x/k.test.ts > later" "$STUB_NOTIFY" && grep -qx "red x/a.test.ts > adds" "$L/known-reds.txt" && grep -qx "red x/k.test.ts > later" "$L/known-reds.txt"'
# Never a skip: whatever goes wrong with the round, the whole project runs with every file.
printf ' Test Files  1 passed (1)\n      Tests  1 passed (1)\n' >"$STUB_UNIT_LOG"; export FAKE_SHARD_RC=0
whole() { fresh; advance "$1"; run3 landq3.conf; [ "$(grep -c "^whole alone" "$STUB_ROUNDS")" = 1 ] && [ "$(cat "$MCD/last-sha")" = "$NEW" ]; }
: >"$STUB_SELECTED"; whole silent; R1=$?
printf '{"_tag":"Full","reason":"no-record","paths":[]}\n' >"$STUB_SELECTED"; whole full; R2=$?
check "no answer, or one that asks for everything: every file runs in the whole project" '[ "$R1 $R2" = "0 0" ] && ! grep -q "^first" "$STUB_ROUNDS" && grep -q "no first round" "$T/out3"'
answer; FAKE_FIRST_RC=75; whole broken; R1=$?
FAKE_FIRST_RC=77; whole cut; R2=$?
check "a round that broke or was cut covers nothing: every file runs in the whole project" '[ "$R1 $R2" = "0 0" ] && grep -q "FIRST .* cut at its time limit" "$T/out3"'
FAKE_FIRST_RC=0; echo "main_check_first_seconds=0" >>"$T/landq3.conf"; whole off; R1=$?
check "0 turns it off" '[ "$R1" = 0 ] && [ ! -e "$T/selects" ]'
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
mkdir -p "$T/tool/tooling/land-queue" "$T/tool/tooling/land-shard"; ln -s "$SETUPDIR/../../node_modules" "$T/tool/node_modules"
cp "$SETUPDIR"/{main-check,conf,cut-first,lead-notice,system-deferred,pass-voids}.ts "$T/tool/tooling/land-queue/"; cp "$SETUPDIR/../land-shard/runner.ts" "$T/tool/tooling/land-shard/"
ln -s "$SETUPDIR/../cache" "$T/tool/tooling/cache"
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

if [ "$PART" = stopped ]; then
# --- A main-check ended on the queue host (2026-12-23: its run on m1 went on without it, and every start until its end
# would have said that another main-check still runs). This ssh keeps the lander's shell in a process group of its own, as
# sshd does: a signal to the client reaches nothing over there. zsh is m1's shell, which runs no EXIT trap on a TERM.
cat >"$L/bin/ssh" <<EOF
#!/usr/bin/env bash
for last; do :; done
set -m
"\${STUB_REMOTE_SHELL:-bash}" -c "\$last" &
wait \$!
EOF
until_ok() { local n; for n in $(seq "$(($1 * 10))"); do eval "$2" && return; sleep 0.1; done; return 1; }
stopped() { # stopped <hold>: main-check gets a TERM once its part on the lander says it runs → THERE, that part's pid, and its priority
  rm -f "$1.started"
  (cd "$T/fleet3" && PATH="$L/bin:$PATH" LANDQ_CONFIG="$T/landq3.conf" exec bash "$MC" >"$T/out3" 2>&1) & mc=$!
  until_ok 30 "[ -s '$1.started' ]"; THERE=$(cat "$1.started")
  BEFORE=$(kill -0 "$mc" && kill -0 "$THERE" && [ -s "$L/out.lock/pid" ] && echo "both run")
  [ "$(ps -o nice= -p "$mc")" = "$(ps -o nice= -p "$THERE")" ] && BEFORE="$BEFORE at one priority"
  kill -TERM "$mc"; wait "$mc" 2>/dev/null
}
ended='[ "$BEFORE" = "both run at one priority" ] && until_ok 15 "! kill -0 $THERE 2>/dev/null && [ ! -e $L/out.lock ]"'
for shell in bash zsh; do
  command -v "$shell" >/dev/null || { echo "skip $shell: not on this host"; continue; }
  export STUB_REMOTE_SHELL=$shell
  export STUB_UNIT_HOLD=$T/unit-$shell; advance "unit $shell"; stopped "$STUB_UNIT_HOLD"; unset STUB_UNIT_HOLD
  check "$shell: the unit run on the lander keeps its priority, a TERM here ends it, and its lock is gone" "$ended"
  kill -KILL "$THERE" 2>/dev/null; until_ok 5 '[ ! -e "$L/out.lock" ]'
  export STUB_UNIT_LOG=$T/unit.log FAKE_SHARD_RC=1 STUB_RERUN_HOLD=$T/rerun-$shell; reds "$STUB_UNIT_LOG" 'x/a.test.ts > waits=1'
  advance "rerun $shell"; stopped "$STUB_RERUN_HOLD"; unset STUB_UNIT_LOG FAKE_SHARD_RC STUB_RERUN_HOLD
  check "$shell: so does the rerun of the reds" "$ended"
  kill -KILL "$THERE" 2>/dev/null; until_ok 5 '[ ! -e "$L/out.lock" ]'
done
advance after; run3 landq3.conf
check "the next start checks main at once" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && ! grep -q "NOT STARTED" "$T/out3"'
fi

if [ "$PART" = voids ]; then
# --- A red on main ends the stored pass of its file on every landing host (pass-voids.ts). lander1 keeps its store in the
# default place, lander2 where its cache env says, as the two real landers do; `$T/lander2-down` makes lander2 unreachable.
# No host reruns a red here (STUB_RERUN_RC=75), so each one stays, until the last case.
rm -f "$MARK"; export STUB_UNIT_LOG=$T/unit.log FAKE_SHARD_RC=1 STUB_RERUN_RC=75
printf 'NOTRECODE_CACHE_DIR=%s\n' "$L/store2" >"$L/cache.env"
{ cat "$L/lander.conf"; echo "LANDER_CACHE_ENV=$L/cache.env"; } >"$L/lander2.conf"
cat >"$L/bin/ssh" <<EOF
#!/usr/bin/env bash
echo "ssh \$*" >>"$T/calls3"
case " \$* " in *" lander2-alias "*) [ -e "$T/lander2-down" ] && exit 255 ;; esac
for last; do :; done
case "\$last" in *task-cache*) [ -e "$T/kill-main-check" ] && { bash -c "\$last" >/dev/null; kill -9 \$PPID; exit 1; } ;; esac
exec bash -c "\$last"
EOF
node "$SETUPDIR/setup-lander.ts" --queue --config "$T/landq5.conf" --fleet "$T/fleet3" --state "$T/state" --repo "$T/push.git" --checkout "$T/fleet3" \
  --main-check "$MC" --main-check-wt "$L/mcwt" --main-check-out "$L/out" --main-check-notify "$T/main-red.log" \
  --host "lander1,ssh=lander-alias,config=$L/lander.conf" --host "lander2,ssh=lander2-alias,config=$L/lander2.conf" >/dev/null
OWED=$T/fleet3/main-check/voids.pending
void_of() { grep -rl "\"task\":\"vitest-void $2\"" "$1" 2>/dev/null | wc -l | tr -d ' '; }  # void_of <store> <test file>
S1=$T/.cache/notrecode/task-cache S2=$L/store2
told() { echo "$(grep -c "VOID-PENDING lander2" "$T/main-red.log") $(grep -c "VOID-DONE lander2" "$T/main-red.log")"; }  # started, stopped
advance halfred; reds "$STUB_UNIT_LOG" 'x/half.test.ts > a > b=wrong'; FAKE_SHARD_RC=75; run3 landq5.conf
check "an INCOMPLETE run voids nothing, whatever reds its log names" 'grep -q "INCOMPLETE after 2 attempts" "$T/out3" && [ "$(void_of "$S1" x/half.test.ts)" = 0 ] && [ "$(void_of "$S2" x/half.test.ts)" = 0 ] && [ ! -s "$OWED" ]'
rm -f "$MARK"; advance cuthalf; FAKE_SHARD_RC=77; export STUB_NOT_RUN=x/k.test.ts; run3 landq5.conf; unset STUB_NOT_RUN
check "nor does a run its total limit cut" 'grep -q "${NEW:0:12}: CUT at the total limit" "$T/out3" && [ "$(void_of "$S1" x/half.test.ts)" = 0 ] && [ "$(void_of "$S2" x/half.test.ts)" = 0 ] && [ ! -s "$OWED" ]'
rm -f "$MARK"; : >"$T/lander2-down"
advance red; reds "$STUB_UNIT_LOG" 'x/a.test.ts > a > b=wrong' 'x/a.test.ts > a > c=wrong' 'y/b.test.ts > d=wrong'; FAKE_SHARD_RC=1; run3 landq5.conf
check "one red of a complete run voids its file on the host that answers, in the store its gates read" 'grep -q "3 red" "$T/out3" && [ "$(void_of "$S1" x/a.test.ts)" = 1 ] && [ "$(void_of "$S1" y/b.test.ts)" = 1 ]'
check "the host that did not answer stays owed, loudly, in the log and the notify log" '[ "$(void_of "$S2" x/a.test.ts)" = 0 ] && [ "$(grep -c lander2 "$OWED")" = 2 ] && ! grep -q lander1 "$OWED" && grep -q "WARNING main-check: void NOT written on lander2.*x/a.test.ts y/b.test.ts" "$T/out3" && [ "$(told)" = "1 0" ]'
advance again; reds "$STUB_UNIT_LOG" 'y/b.test.ts > d=wrong'; FAKE_SHARD_RC=1; run3 landq5.conf
check "a host that already owes adds no second line to the notify log, only to main-check's own" 'grep -q "WARNING main-check: void NOT written on lander2" "$T/out3" && [ "$(told)" = "1 0" ]'
rm -f "$T/lander2-down"
advance later; : >"$STUB_UNIT_LOG"; FAKE_SHARD_RC=75; run3 landq5.conf
check "the next main-check writes what is owed, even when its own run is incomplete" '[ "$(void_of "$S2" x/a.test.ts)" = 1 ] && [ "$(void_of "$S2" y/b.test.ts)" = 1 ] && [ ! -s "$OWED" ] && ! grep -q "void NOT written" "$T/out3"'
check "the notify log gets one line when the host stops owing" '[ "$(told)" = "1 1" ]'
rm -f "$MARK"; rm -rf "$S2"; : >"$S2"
advance full; reds "$STUB_UNIT_LOG" 'x/a.test.ts > a > b=wrong'; FAKE_SHARD_RC=1; run3 landq5.conf
check "a host that answers but cannot store the void is owed it too" 'grep -q "WARNING main-check: void NOT written on lander2" "$T/out3" && [ "$(grep -c x/a.test.ts "$OWED")" = 1 ] && [ "$(told)" = "2 1" ]'
# lander2 comes back after its owed void has outlived every pass it covers (pass-voids.test.ts has the exact moment).
rm -f "$S2" "$MARK"
node -e 'console.log([Date.now() - (72 * 60 + 6) * 60_000, "lander2", "x/a.test.ts"].join("\t"))' >"$T/old"; cp "$T/old" "$OWED"
advance old; echo "      Tests  5 passed (5)" >"$STUB_UNIT_LOG"; FAKE_SHARD_RC=0; run3 landq5.conf
check "an owed void older than any servable pass is dropped unwritten, and said so" 'grep -q "void no longer needed on lander2.*x/a.test.ts" "$T/out3" && [ "$(void_of "$S2" x/a.test.ts)" = 0 ] && [ ! -s "$OWED" ] && [ "$(told)" = "2 2" ]'
# Killed after the hosts stored the void and before main-check read it back.
: >"$T/kill-main-check"
advance killed; reds "$STUB_UNIT_LOG" 'x/k.test.ts > a=wrong'; FAKE_SHARD_RC=1; run3 landq5.conf
check "a main-check killed before the read-back leaves the whole owed list" '[ "$(cat "$T/rc3")" != 0 ] && [ "$(grep -c x/k.test.ts "$OWED")" = 2 ] && [ -d "$MCD/.lock" ]'
rm -f "$T/kill-main-check"; cp "$OWED" "$T/owed-before"
mv "$MCD/.lock" "$T/dead-lock"; mkdir "$MCD/.lock"; echo $$ >"$MCD/.lock/pid"; run3 landq5.conf
check "a second main-check beside a live one touches nothing that is owed" 'cmp -s "$OWED" "$T/owed-before" && [ ! -s "$T/out3" ]'
rm -rf "$MCD/.lock"; mv "$T/dead-lock" "$MCD/.lock"
echo "      Tests  5 passed (5)" >"$STUB_UNIT_LOG"; FAKE_SHARD_RC=0; run3 landq5.conf
check "the next one clears the killed one's lock and pays what it owed" '[ "$(void_of "$S1" x/k.test.ts)" = 1 ] && [ "$(void_of "$S2" x/k.test.ts)" = 1 ] && [ ! -s "$OWED" ] && [ ! -e "$MCD/.lock" ] && [ "$(told)" = "2 2" ]'
# A red voids too, although its rerun is green, and so does a red only the rerun finds.
reds "$STUB_UNIT_LOG" 'x/late.test.ts > waits=late'; reds "$T/rerun.log" 'y/b.test.ts > found=wrong'; export STUB_RERUN_LOG=$T/rerun.log STUB_RERUN_RC=1
rm -rf "$S1"; advance latevoid; FAKE_SHARD_RC=1; run3 landq5.conf
check "a red that is green alone still ends the stored passes, and a red the rerun finds does too" 'grep -q "FLAKY main-check ${NEW:0:12}: .*: x/late.test.ts > waits$" "$T/out3" && [ "$(void_of "$S1" x/late.test.ts)" = 1 ] && [ "$(void_of "$S1" y/b.test.ts)" = 1 ]'
fi
finish
