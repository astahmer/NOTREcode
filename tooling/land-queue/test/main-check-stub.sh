#!/usr/bin/env bash
# main-check-stub.sh <main-check entry>: main-check takes every location from landq.conf and says, in the log, why it
# cannot refresh the test map (2026-12-13: its git dir was a deleted thread folder, every run exited with git's own
# error and the map froze for five days). A fake ssh/scp stand in for the lander; nothing leaves this folder.
# main-check.system.test.ts drives it against the TypeScript tool through a small `node main-check.ts` entry.
set -u
MC=${1:?pass the main-check entry}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); if [ "${STUB_DEBUG:-0}" != 1 ] && [ -s "$T/out3" ]; then printf '%s\n' "--- out3 (tail)"; tail -n 12 "$T/out3"; fi; fi; }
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
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(diagnostics ?? `${out}/static-diagnostics`, 'lint\t<ws>/tooling/static-check.ts\tno-unused-vars\tVariable x is declared but never used.\n')
console.log('static: typecheck 0 0s lint 1 0s fmt 0 0s regen 0 0s map 0 0s features 0 0s 1 finding(s)')
JS
cat >"$T/src/tooling/land-shard/shard-unit.ts" <<'JS'
import fs from 'node:fs'
const out = process.argv[3]
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(out + '/tests.log', ' Test Files  1 passed (1)\n      Tests  1 passed (1)\n')
fs.writeFileSync(out + '/shards.note', 'shard 1 done\n')
fs.writeFileSync(out + '/dependencies.json', '{}')
fs.writeFileSync(out + '/results.json', '{}')
JS
git -C "$T/src" add -A && git -C "$T/src" commit -q -m one && git -C "$T/src" push -q "$T/origin.git" main
MAIN=$(git -C "$T/src" rev-parse HEAD)
git init -q --bare "$T/push.git" && git -C "$T/push.git" remote add origin "$T/origin.git"
mkdir -p "$T/fleet" "$T/bin"
for c in ssh scp; do printf '#!/usr/bin/env bash\necho "%s $*" >>"%s/remote-calls"\nexit 1\n' "$c" "$T" >"$T/bin/$c"; chmod +x "$T/bin/$c"; done
conf() { node "$SETUPDIR/setup-lander.ts" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$1" \
  --checkout "$T/fleet" --main-check "$MC" --host "lander1,ssh=lander-alias,config=/l/lander.conf" "${@:2}" >/dev/null; }
run() { (cd "$T/fleet" && PATH="$T/bin:$PATH" LANDQ_CONFIG=${1-$T/landq.conf} bash "$MC" >"$T/out" 2>&1; echo $? >"$T/rc"); }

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
rm -f "$T/remote-calls" "$T/out"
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
  -e | tooling/land-shard/shard-unit.ts | tooling/land-queue/static-steps.ts) exec $REAL_NODE "\$@" ;;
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
check "a green run installs the map and a record for main's tip" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "main-check ${MAIN:0:12}: 0 red" "$T/out3" && grep -q "^main $MAIN " "$L/known-reds.txt" && [ "$(cat "$L/test-map/sha")" = "$MAIN" ]'
check "the run stores main's static diagnostics beside the lander's known reds, step-annotated" '[ -s "$L/base-status/$MAIN.json" ] && grep -qF "lint\t<ws>/tooling/static-check.ts\t" "$L/base-status/$MAIN.json"'
check "a red static step is its own answer and never makes the unit run incomplete" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "static: .*lint 1 " "$L/out/static.log" && [ -s "$T/fleet3/main-check/static-$MAIN.diagnostics" ]'
check "a queue host without a main checkout says the hold misses the sha's static diagnostics" 'grep -q "WARNING no checkout= in .* names a main checkout" "$T/out3"'
# The clone prunes a worktree's registration but the working directory survives: every git command there now answers
# `fatal: gitfile does not point to a valid repository`.
rm -rf "$L/clone/.git/worktrees/mcwt"
check "the fixture is the real failure: a checkout whose gitfile names a removed worktree" '! git -C "$L/mcwt" rev-parse --is-inside-work-tree >/dev/null 2>&1'
advance dangle; run3 landq3.conf
check "a worktree the clone no longer has is removed and re-added, not trusted" '[ "$(cat "$T/rc3")" = 0 ] && grep -q "not a usable git checkout" "$T/out3" && grep -q "main-check ${NEW:0:12}: 0 red" "$T/out3" && git -C "$L/mcwt" rev-parse --is-inside-work-tree >/dev/null 2>&1'
check "the repaired run installs a record for the new tip" 'grep -q "^main $NEW " "$L/known-reds.txt"'
# A run that dies before the shard used to scp the shards' previous tests.log back and install it as this run's record.
printf '#!/usr/bin/env bash\nexit 1\n' >"$L/bin/pnpm"; chmod +x "$L/bin/pnpm"
advance stall; run3 landq3.conf
check "a run that stalls before the shard is incomplete, naming pnpm install, and installs no record" 'grep -q "INCOMPLETE (rc=1 pnpm install failed" "$T/out3" && grep -q "^main $PREV " "$L/known-reds.txt" && ! grep -q "^main $NEW " "$L/known-reds.txt"'
printf '#!/usr/bin/env bash\nexit 0\n' >"$L/bin/pnpm"; chmod +x "$L/bin/pnpm"
# main-check owns one worktree; the lander's own are never removed, even when the config names one.
mkdir -p "$L/never"; : >"$L/never/keep"
landerconf landq4.conf "$L/never"; run3 landq4.conf
check "a main_check_wt that names the lander's own worktree is refused, and nothing is removed" 'grep -q "names the lander" "$T/out3" && [ -f "$L/never/keep" ]'

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$T/remote-calls" 2>/dev/null; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
