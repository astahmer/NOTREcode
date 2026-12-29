#!/usr/bin/env bash
# system-deadline-stub.sh [<land-git.sh>]: the system step has a deadline of its own (2026-12-18). PR #36's chunks each
# lost three gates to the queue's 600 s kill because the system step ran its whole plan (27 files, 432 s) with no
# deadline: the floor of the unit step was the only thing the gate could cut. Now the always files and the line's own
# changed system files run to completion, and the rest of the plan is stopped LAND_SYSTEM_DEADLINE seconds after the step
# started, named `untested N system file(s)` and listed for the deferred run after the push. Runs the real gates() against a fake checkout, selector and
# vitest. Pass a path to check an older lander: against the script before the deadline the first case fails.
set -u
. "$(cd "$(dirname "$0")" && pwd)/fake-guards.sh"
. "$(cd "$(dirname "$0")" && pwd)/stub-watch.sh"
LG=${1:--}; [ "$LG" = - ] && LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
PARTS="${2:-}"; want() { [ -z "$PARTS" ] || case " $PARTS " in *" $1 "*) ;; *) return 1 ;; esac; }
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
REAL_NODE=$(command -v node)
T=$(mktemp -d "${TMPDIR:-/tmp}/system-deadline-stub.XXXXXX") || exit 1; trap 'rm -rf "$T"' EXIT; watch_stub "$T"
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line apps/cli/test
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
for f in guard.test.ts reached.system.test.ts apps/cli/test/bundle-pty.system.test.ts apps/cli/test/bundle-smoke.system.test.ts; do echo "// $f" >"$f"; done
fake_guards guard.test.ts
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
BASE_SHA=$(git rev-parse HEAD)
echo '// own' >own.system.test.ts && git add -A && git commit -qm line
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
# The planner is absent (the whole selection runs: the always files and every reached file) until $T/planner exists, then
# the real one answers; static steps pass.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) echo '{"_tag":"Selected","files":["guard.test.ts"],"added":["tree-guards"]}'; exit 0 ;;
  tooling/cache/main.ts) exit 1 ;;
  *landing-regate-main.ts) case "\$*" in *" failing "*) cat "$T/prior" 2>/dev/null; exit 0 ;; esac; exit 1 ;;
  *system-plan-main.ts)
    case " \$* " in *" kinds "*|*" defer "*)
      case " \$* " in *" defer "*) [ -f "$T/no-helper" ] && exit 1 ;; esac
      shift; exec "$REAL_NODE" "$SETUPDIR/system-plan-main.ts" "\$@" ;;
    esac
    [ -f "$T/planner" ] || exit 1; shift; exec "$REAL_NODE" "$SETUPDIR/system-plan-main.ts" "\$@" ;;
  --run) exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  *verdict-notes.ts) exit 0 ;;
esac
exec "$REAL_NODE" "\$@"
EOF
# vitest: a system run that names the bundle smoke (the floor) sleeps floor-sleep and passes as floor-rc says; any other
# system run sleeps extra-sleep. Unit runs pass at once.
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && exit 0
case "\$*" in *"--project system"*) ;; *) echo " ✓ guard.test.ts (1 test) 1ms"; echo " Test Files  1 total"; exit 0 ;; esac
printf '%s\n' "\$*" >>"$T/system-runs"
echo \${LAND_RED_FIRST:-} >>"$T/system-order"
rc=0
case " \$* " in
  *bundle-smoke*) sleep "\$(cat "$T/floor-sleep")"; rc=\$(cat "$T/floor-rc"); echo done >>"$T/floor-done" ;;
  *) [ -f "$T/extra-edits" ] && echo '// an edit the test takes back at its end' >>guard.test.ts
     [ -f "$T/extra-red" ] && printf ' ❯ |system| reached.system.test.ts (1 test | 1 failed) 3ms\n   ❯ reached (1)\n     × breaks 1ms\n'
     sleep "\$(cat "$T/extra-sleep")" ;;
esac
for f in \$(printf '%s\n' "\$@" | grep '\.test\.ts\$'); do echo " ✓ \$f (1 test) 3ms"; done
exit "\$rc"
EOF
chmod +x "$T/bin/"*
run_gate() { # run_gate → GATERV, GATEFAIL, GATETIME, ELAPSED
  [ "${KEEP_G:-0}" = 1 ] || rm -rf "$G"/*
  rm -f "$T/landed.list" "$T/system-runs" "$T/system-order" "$T/floor-done" "$T/rc" "$T/gatetime"
  local t0; t0=$(date +%s)
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); BASE='"$BASE_SHA"'; TESTS=" guard.test.ts own.system.test.ts reached.system.test.ts '"${EXTRA_TESTS:-}"'"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2
    triage() { :; }
    # The first reader of the checkout after the steps: what it finds changed (3280, 2026-12-24).
    boundaries_owed() { git status --porcelain >"'"$T"'/owed-saw"; }
    # What READY and a refusal do with the files this gate left out.
    deferred() { deferred_system_files >"$G/system.deferred"; keep_deferred "$1" "$G/system.deferred" "${MEMBERS[@]}"; }
    gates; r=$?; if [ "$r" = 0 ]; then deferred "'"$T"'/landed.list"; else deferred "$(deferred_kept one)"; fi; echo "RC=$r FAILGATE=${FAILGATE:-}" >"'"$T"'/rc"; echo "${GATETIME:-}" >"'"$T"'/gatetime"' _ "$LG" >"$T/out" 2>&1
  ELAPSED=$(( $(date +%s) - t0 ))
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
  GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p' "$T/rc")
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- rc"; cat "$T/rc"; echo "--- gate"; echo "$GATETIME"; echo "--- runs"; cat "$T/system-runs" 2>/dev/null; }
  return 0
}
KEPT=$T/x/system-deferred/refused/one # beside the lander's known reds
set_case() { echo "$1" >"$T/floor-sleep"; echo "$2" >"$T/extra-sleep"; echo "${3:-0}" >"$T/floor-rc"; }

if want deadline; then
# 1. A slow rest of the plan is cut at the system deadline; the floor ran to completion.
# The rest would take 300 s and the limit is 100: a loaded host makes the whole gate slow, never the cut.
set_case 1 300; : >"$T/extra-edits"
LAND_SYSTEM_DEADLINE=3 run_gate; rm "$T/extra-edits"
check "the edit a stopped system file left is gone before the owed tree rules read the checkout" '[ -f "$T/owed-saw" ] && [ ! -s "$T/owed-saw" ] && grep -q "guard.test.ts" "$G/restored.log"'
check "the rest of the system plan is stopped at its deadline, the gate lands and the verdict names the cut file" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "untested 1 system file(s), stopped [0-9]*s after the step started (LAND_SYSTEM_REACHED 180s, LAND_SYSTEM_DEADLINE 3s), listed for the deferred run after the push: reached.system.test.ts;"'
check "the cut file is on the landing's list, with the line's name" '[ "$(cat "$T/landed.list")" = "$(printf "branch\tone\ncut\treached.system.test.ts")" ]'
check "the cut file is frozen in cut.files and named in the cut clause" '[ "$(cat "$G/cut.files")" = "$(printf "cut\treached.system.test.ts")" ] && echo "$GATETIME" | grep -qF "cut 1 test file(s): reached.system.test.ts; 1 queued to run after the push within a daily time limit"'
check "the cut came long before the slow rest would have ended" '[ "$ELAPSED" -lt 100 ]'
check "the floor held the always files and the line's own file, not the reached one" 'head -1 "$T/system-runs" | grep -q own.system.test.ts && ! head -1 "$T/system-runs" | grep -q reached.system.test.ts'
fi

if want core; then
# 1b. The files the line only reaches have a limit of their own, from their own start (2026-12-26): the step's is far off.
set_case 1 300
LAND_SYSTEM_REACHED=3 run_gate
check "the reached files are stopped at their own limit, the gate lands and names the file" '[ "$GATERV" = 0 ] && [ "$ELAPSED" -lt 100 ] && echo "$GATETIME" | grep -q "untested 1 system file(s), stopped .*(LAND_SYSTEM_REACHED 3s, .*: reached.system.test.ts"'

# 2. A floor slower than the deadline runs to completion and is never cut.
set_case 4 0
LAND_SYSTEM_DEADLINE=1 run_gate
check "a floor past the deadline runs to completion and the gate lands" '[ -s "$T/floor-done" ] && [ "$GATERV" = 0 ]'

# 3. A red floor refuses at system: it is never excused as untested.
set_case 0 0 1
LAND_SYSTEM_DEADLINE=3 run_gate
check "a red system floor refuses the gate at system" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = system ]'

# 3b. The rest runs whatever the floor answered (landing 3962, 2026-12-26): one floor test failed, passed when it ran alone,
# and the gate landed with 35 planned files that had never started, in no verdict and on no list.
check "the rest of the plan runs after a red floor" 'sed -n 2p "$T/system-runs" | grep -q reached.system.test.ts'
set_case 0 300 1
LAND_SYSTEM_DEADLINE=3 run_gate
check "a red floor still refuses when the rest is stopped, and the verdict names the file left out" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = system ] && echo "$GATETIME" | grep -q "untested 1 system file(s).*: reached.system.test.ts"'

# 4. A rest file that finished red before the cut is a red like any (orchestrator, 2026-12-22): never excused as untested.
set_case 0 30; : >"$T/extra-red"
LAND_SYSTEM_DEADLINE=3 run_gate
check "a system rest file that finished red before the cut refuses the gate at system" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = system ]'
check "the cut names no file untested once every rest file finished" 'echo "$GATETIME" | grep -q "untested 0 system file(s)"'
check "a refused gate that left nothing out leaves no list" '[ ! -e "$T/landed.list" ] && [ ! -e "$KEPT" ]'
rm -f "$T/extra-red"
fi

if want plan; then
# 5. With the planner: the floor is the always files and what the line really changed, inside the wall (2026-12-23, line
# 3151: 70 own files, most of them one import edit, ran 662 s and the queue cut the gate).
: >"$T/planner"
own_test() { printf "import { it } from 'vitest'\nimport { a } from '%s'\n\nit('%s one', () => a(1))\nit('%s two', () => a(2))\nit('%s three', () => a(3))\n" "$2" "$1" "$1" "$1" >"$1.system.test.ts"; }
git checkout -q -b planned "$BASE_SHA"
for f in imports assertion renamed moved broken; do own_test $f ./a.ts; done
git add -A && git commit -qm planned-base; BASE_SHA=$(git rev-parse HEAD)
own_test imports ../kit/a.ts; own_test broken ../kit/a.ts; echo 'it(' >>broken.system.test.ts
sed -i.bak 's/a(3)/a(4)/' assertion.system.test.ts renamed.system.test.ts && rm -f ./*.bak
mkdir kit && git mv renamed.system.test.ts kit/renamed.system.test.ts && git mv moved.system.test.ts kit/moved.system.test.ts
git add -A && git commit -qm line
EXTRA_TESTS="imports.system.test.ts assertion.system.test.ts broken.system.test.ts kit/renamed.system.test.ts kit/moved.system.test.ts"
floor_has() { head -1 "$T/system-runs" | grep -q " $1"; }
rest_has() { sed -n 2p "$T/system-runs" | grep -q " $1"; }
mkdir -p "$T/fleet"
book() { : >"$T/fleet/system-durations.tsv"; local e; for e in "$@"; do printf '%s\t%s\n' "${e%=*}" "${e#*=}" >>"$T/fleet/system-durations.tsv"; done; }
book apps/cli/test/bundle-pty.system.test.ts=1000 apps/cli/test/bundle-smoke.system.test.ts=1000 "$W/imports.system.test.ts=1000" \
  assertion.system.test.ts=1000 broken.system.test.ts=1000 renamed.system.test.ts=200000 moved.system.test.ts=1000
set_case 0 0
run_gate
check "an import-only edit is planned like a reached file, not in the floor" 'rest_has imports.system && ! floor_has imports.system'
check "a file that only moved is not in the floor either" 'rest_has kit/moved.system && ! floor_has kit/moved.system'
check "a changed assertion is in the floor" 'floor_has assertion.system'
check "a moved file with a changed assertion is in the floor" 'floor_has kit/renamed.system'
check "a file the parser cannot read is in the floor" 'floor_has broken.system'
check "nothing is named untested while the floor fits, and the gate lands" '[ "$GATERV" = 0 ] && ! echo "$GATETIME" | grep -q untested'

# 6. A floor over the wall: the moved file keeps its old path's price (200 s), does not fit and is named.
LAND_SYSTEM_WALL=100 run_gate
check "an own file past the wall is named untested, never dropped silently" 'echo "$GATETIME" | grep -q "untested 1 system file(s) this line changed.*: kit/renamed.system.test.ts"'
check "the over-wall own file is frozen in cut.files and named in the cut clause" '[ "$(cut -f1,2 "$G/cut.files")" = "$(printf "own\tkit/renamed.system.test.ts")" ] && echo "$GATETIME" | grep -qF "cut 1 test file(s): kit/renamed.system.test.ts; 1 queued to run after the push within a daily time limit"'
check "it is first on the landing's list, as the line's own file" 'sed -n 2p "$T/landed.list" | grep -q "^own	kit/renamed.system.test.ts$"'
check "it did not run, the other own files and the always files did" '! grep -q kit/renamed "$T/system-runs" && floor_has assertion.system && floor_has apps/cli/test/bundle-smoke.system'
echo kit/renamed.system.test.ts >"$T/prior"
mkdir -p "$W/plugins/integration-queue/src" && : >"$W/plugins/integration-queue/src/landing-regate-main.ts"
LAND_REGATE=1 LAND_SYSTEM_WALL=100 run_gate; rm -f "$T/prior"
check "a file an earlier gate saw red runs whatever the wall" 'floor_has kit/renamed.system'

# 6b. The step runs the reached files in the plan's order: what an earlier gate refused a line for, then the cheapest.
mkdir -p "$T/x/logs/20260101-000000-older" && echo 'kit/moved.system.test.ts > moved one' >"$T/x/logs/20260101-000000-older/system.new"
book apps/cli/test/bundle-pty.system.test.ts=1000 apps/cli/test/bundle-smoke.system.test.ts=1000 imports.system.test.ts=2000 own.system.test.ts=3000 \
  reached.system.test.ts=1000 moved.system.test.ts=9000 renamed.system.test.ts=1000 assertion.system.test.ts=1000 broken.system.test.ts=1000
run_gate; rm -rf "$T/x/logs/20260101-000000-older"; [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- order"; cat "$T/system-order"; }
check "the last red one runs first, then the cheapest" 'sed -n 2p "$T/system-order" | grep -q "^kit/moved.system.test.ts reached.system.test.ts imports.system.test.ts own.system.test.ts *$"'
book apps/cli/test/bundle-pty.system.test.ts=1000 apps/cli/test/bundle-smoke.system.test.ts=1000 renamed.system.test.ts=200000
# 6c. A reached system file over the per-file cap is deferred, named and queued.
book apps/cli/test/bundle-pty.system.test.ts=1000 apps/cli/test/bundle-smoke.system.test.ts=1000 imports.system.test.ts=1000 own.system.test.ts=1000 \
  reached.system.test.ts=900000 moved.system.test.ts=9000 renamed.system.test.ts=1000 assertion.system.test.ts=1000 broken.system.test.ts=1000
LAND_SYSTEM_MAX_FILE=120 run_gate
check "a reached system file over the per-file cap is frozen in cut.files and named in the cut clause" '[ "$GATERV" = 0 ] && [ "$(cut -f1,2 "$G/cut.files")" = "$(printf "reached\treached.system.test.ts")" ] && echo "$GATETIME" | grep -qF "cut 1 test file(s): reached.system.test.ts; 1 queued to run after the push within a daily time limit"'
book apps/cli/test/bundle-pty.system.test.ts=1000 apps/cli/test/bundle-smoke.system.test.ts=1000 renamed.system.test.ts=200000

# 7. A refused gate left files out, and the repeat reuses its green system step, so it never plans: the list is carried over.
mkdir -p "${KEPT%/*}"; printf 'branch\tone\nown\tkit/renamed.system.test.ts\n' >"$KEPT"
carried() { PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; MEMBERS=(one); : >"$G/system.reused"; deferred_system_files' _ "$LG"; }
check "a repeat that reuses the system step keeps the refused gate's list" 'carried | grep -q "^own	kit/renamed.system.test.ts$"'
rm -f "$G/system.reused" "$KEPT"
set_case 0 0 1; LAND_SYSTEM_WALL=100 run_gate
check "a refused gate keeps its list for the repeat, not for a landing" 'grep -q "^own	kit/renamed.system.test.ts$" "$KEPT" && [ ! -e "$T/landed.list" ]'
# A later full gate never reads an earlier gate's list, and a fresh gates() wipes a stale system.deferred from G.
printf 'own\tstale.system.test.ts\n' >"$G/system.deferred"; set_case 0 0
KEEP_G=1 LAND_SYSTEM_WALL=100 run_gate
check "an earlier gate's list never leaks into the next full gate" '! grep -q stale "$G/system.deferred" && ! grep -q stale "$G/cut.files"'
set_case 0 0

# 8. No planner (an older gated tree): every changed file stays in the floor.
rm -f "$T/planner"; run_gate
check "with no planner every changed file is in the floor" 'floor_has imports.system && floor_has kit/moved.system'
fi

# 9. Without LAND_RUN_CUT_FIRST=1 a cut unit file is named skipped in the per-sha list, never queued; near and system rows stay.
pending() { PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; shift; "$@"' _ "$LG" "$@"; }
printf 'own\ta.system.test.ts\ncut\tb.system.test.ts\nnear\tnear.test.ts\nunit\tother.test.ts\nreached\tr.system.test.ts\n' >"$G/cut.files"
check "without LAND_RUN_CUT_FIRST the post-push list names the unit file skipped, not queued" '[ "$(pending deferred_pending "$G/cut.files")" = "$(printf "own\ta.system.test.ts\ncut\tb.system.test.ts\nnear\tnear.test.ts\nskipped\tother.test.ts\nreached\tr.system.test.ts")" ]'
check "LAND_RUN_CUT_FIRST=1 queues the other cut unit files too" '[ "$(LAND_RUN_CUT_FIRST=1 pending deferred_pending "$G/cut.files")" = "$(printf "own\ta.system.test.ts\ncut\tb.system.test.ts\nnear\tnear.test.ts\nunit\tother.test.ts\nreached\tr.system.test.ts")" ]'
# 9c. A gate that writes no changed.files (LAND_STEP_SELECT=0, or a failed diff) still gets one before the cap ranks.
rm -f "$G/changed.files"; pending cut_files_build "$G" "$G/cut.files.nochanged" >/dev/null 2>&1
check "cut_files_build writes changed.files when the planner did not" '[ -f "$G/changed.files" ]'

# 9b. More left-out unit files than the cap: every system file stays, 300 unit files stay, the rest are named skipped
# and counted under nobody runs. The cap always holds; LAND_RUN_CUT_FIRST=1 only lets unit files compete for those places.
rm -rf "$G"/*; mkdir -p "$G"
for i in $(seq 0 301); do printf 'u%03d.test.ts\n' "$i"; done >"$G/unrun.files"
printf 'own\town.system.test.ts\n' >"$G/system.deferred"
: >"$G/changed.files"
LAND_RUN_CUT_FIRST=1 pending cut_files_build "$G" "$G/cut.files"
check "the cap keeps every system file and 300 unit files, and names the rest skipped" '[ "$(awk -F"\t" "\$1 != \"skipped\"" "$G/cut.files" | wc -l)" -eq 301 ] && [ "$(grep -c "^skipped	" "$G/cut.files")" -eq 2 ] && grep -q "^own	own.system.test.ts$" "$G/cut.files" && grep -q "^skipped	u300.test.ts$" "$G/cut.files" && grep -q "^skipped	u301.test.ts$" "$G/cut.files" && ! grep -q "^unit	u301.test.ts$" "$G/cut.files"'
check "the verdict counts 301 queued and the 2 cut unit files as nobody runs" 'echo "$(LAND_RUN_CUT_FIRST=1 pending cut_clause "$G/cut.files")" | grep -q "^cut 303 test file(s): own.system.test.ts, u000.test.ts.*and 293 more in cut.files; 301 queued to run after the push within a daily time limit, nobody runs the other 2$"'
check "the per-sha list keeps the skipped rows" '[ "$(LAND_RUN_CUT_FIRST=1 pending deferred_pending "$G/cut.files" | grep -c "^skipped	")" -eq 2 ]'

: >"$T/no-helper"; FALLBACK=$(pending cut_files_build "$G" "$G/cut.files.uncapped" 2>&1); rm -f "$T/no-helper"
check "a helper that fails keeps the uncapped list and prints one land-git: WARNING line" '[ "$(wc -l <"$G/cut.files.uncapped")" -eq 303 ] && [ "$(printf "%s\n" "$FALLBACK" | grep -c "land-git: WARNING")" -eq 1 ] && ! grep -q "^skipped" "$G/cut.files.uncapped" && grep -q "^unit	u301.test.ts$" "$G/cut.files.uncapped"'

# 9d. The gate's own run with LAND_RUN_CUT_FIRST unset: 302 linked files (real <file><TAB><reason> rows) and 2 unit files.
# The cap holds: 300 near rows, both system files kept, 2 linked files skipped; unit files take none of the 300 places.
# The reason reaches the order: u300 and u301 say changed, a closer reason than traced, so they are kept.
count() { awk -F'\t' -v k="$2" '$1 == k' "$1" | wc -l | tr -d ' '; }
lines_for() { awk -F'\t' '$2 == "u300.test.ts" || $2 == "u301.test.ts"' "$1"; }
rm -rf "$G"/*; mkdir -p "$G"
for i in $(seq 0 301); do
  if [ "$i" -ge 300 ]; then r=changed; else r='traced plugins/x/src/a.ts'; fi
  printf 'u%03d.test.ts\t%s\n' "$i" "$r"
done >"$G/linked.unrun"
printf 'x0.test.ts\nx1.test.ts\n' >"$G/unrun.files"
printf 'own\town.system.test.ts\nreached\tr.system.test.ts\n' >"$G/system.deferred"
: >"$G/changed.files"
(unset LAND_RUN_CUT_FIRST; pending cut_files_build "$G" "$G/cut.gate")
check "gate run without LAND_RUN_CUT_FIRST keeps 300 near rows, both system files, names 2 linked skipped, unit files take no place" '[ "$(count "$G/cut.gate" near)" -eq 300 ] && [ "$(count "$G/cut.gate" own)" -eq 1 ] && [ "$(count "$G/cut.gate" reached)" -eq 1 ] && [ "$(count "$G/cut.gate" skipped)" -eq 2 ] && [ "$(count "$G/cut.gate" unit)" -eq 2 ]'
check "the changed rows u300 and u301 are kept, and the 2 skipped files are other files" '[ "$(lines_for "$G/cut.gate" | grep -c "^near")" -eq 2 ] && [ "$(lines_for "$G/cut.gate" | grep -c "^skipped")" -eq 0 ]'
check "the verdict counts 306 files, 302 queued and nobody runs the other 4 when LAND_RUN_CUT_FIRST is unset" '(unset LAND_RUN_CUT_FIRST; pending cut_clause "$G/cut.gate") | grep -q "^cut 306 test file(s): .* 302 queued to run after the push within a daily time limit, nobody runs the other 4$"'
check "deferred_pending gives the same 302 queued rows and every other row skipped" '(unset LAND_RUN_CUT_FIRST; pending deferred_pending "$G/cut.gate") > "$G/pending.out"; [ "$(grep -vc "^skipped" "$G/pending.out")" -eq 302 ] && [ "$(grep -c "^skipped" "$G/pending.out")" -eq 4 ]'

if want plan; then
# 9e. A refusal keeps only the system list. Reuse that step with the same unit selection and require the
# same post-push rows, down to which four names are skipped. No fresh system plan can supply the two files.
pending keep_deferred "$KEPT" "$G/system.deferred"
carried >"$G/system.deferred"
(
  unset LAND_RUN_CUT_FIRST
  pending cut_files_build "$G" "$G/cut.repeat"
  pending deferred_pending "$G/cut.repeat" >"$G/pending.repeat"
)
check "reusing the system step preserves the capped list and all skipped names" 'cmp "$G/pending.out" "$G/pending.repeat"'
fi

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
