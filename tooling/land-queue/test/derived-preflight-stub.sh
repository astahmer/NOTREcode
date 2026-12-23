#!/usr/bin/env bash
# derived-preflight-stub.sh [<land-git.sh>|-] [<part>...]: a gate whose only reds are the checks a generator owns (regen, fmt, map) is repaired and
# committed on the staged tree instead of refused (2026-12-07); a red no generator owns, or a TODO cell a person must
# fill, still refuses. A repair that commits a .ts file is typechecked again before the gate passes (2026-12-23, 3195);
# pass a path to check an older lander, where those cases fail. Runs the real gates() against a fake checkout, with node/pnpm answering the gate's own commands.
# The parts share nothing, so the test runs them side by side; without one all run. One process answers a stub's lander
# calls (warm-lander.sh).
set -u
TOOLS=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$TOOLS/land-git.sh
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
export REAL_NODE; REAL_NODE=$(command -v node)
. "$TOOLS/test/warm-lander.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p apps/cli/test apps/web/test && : >apps/cli/test/generated.test.ts && : >apps/web/test/copy-guard.test.ts && echo base >a.txt && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
git add -A && git commit -qm gates && git push -q origin main
warm_lander_start "$T/lander" || exit 1
(warm_lander "$TOOLS/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x" && : >"$T/x/known-reds.txt"
# The fake toolchain: node answers the gate's commands, pnpm installs and runs the system project for free. A stale
# generated file is unformatted and stale; `regen` rewrites it from source; a `map --check` fails while $T/map-todo exists.
mkdir -p "$T/bin"
fake_timeout "$T/bin" "$LG" || exit 1
fake_command "$T/bin" node <<EOF
case "\$*" in
  *lander-main.ts\ *|*rerun-alone.ts\ *) exec "$REAL_NODE" "\$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ regen\ --\ --check) ! grep -rqs stale "$W"/*.gen.* 2>/dev/null ;;
  --run\ regen*\ --\ --check*) ! grep -rqs stale "$W"/*.gen.* 2>/dev/null ;;
  --run\ regen*) for f in "$W"/*.gen.*; do [ -e "\$f" ] && printf '// fresh\n' >"\$f"; done; echo "regenerated 1 file" ;;
  --run\ fmt*) ! grep -rqs stale "$W"/*.gen.* 2>/dev/null ;;
  --run\ typecheck*) echo run >>"$T/typechecks"
    [ -e "$T/types-break" ] && grep -qs fresh "$W"/*.gen.ts && { echo "apps/web/src/web/view-tables.ts(17,3): error TS2322: Type 'x' is not assignable"; exit 1; }
    exit 0 ;;
  --run\ lint*|--run\ features:check*) exit 0 ;;
  "verification/src/scratch/main.ts map --fix") echo "map --fix: 0 operations cell(s) from the registry"; exit 0 ;;
  "verification/src/scratch/main.ts map --check") [ ! -e "$T/map-todo" ] ;;
  *) exit 0 ;;
esac
EOF
fake_command "$T/bin" pnpm <<<'exit 0'
# A refusal is an answer: a gate that died without one is none.
refused() { [ -n "$GATERV" ] && [ "$GATERV" != 0 ]; }
# gates() calls unit_tests by name: a stub stands in for the selector and the shards.
run_gate() { # run_gate → GATERV, GATETIME
  rm -f "$T/rc" "$T/gatetime" "$T/rerun"; PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; echo "unit ran"; }
    [ -n "${FLAKE_STUB:-}" ] && triage() { echo 0 >"$G/$1.rc"; }
    gates; echo "RC=$? FAILGATE=${FAILGATE:-} FAILLINE=${FAILLINE:-}" >"$2"; echo "$GATETIME" >"$3"; regate_rerun_steps >"$4"' _ "$LG" "$T/rc" "$T/gatetime" "$T/rerun" >"$T/out" 2>&1 9>&-
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
  [ "${STUB_DEBUG:-0}" = 1 ] && cat "$T/rc"
}
typechecks() { grep -c . "$T/typechecks" 2>/dev/null; }

if want repair; then
printf '// stale\n' >"$W/stale.gen.ts" && git add -A && git commit -qm "a line that forgot to regenerate" -q
run_gate
check "only derived checks red: the gate repairs and passes" '[ "$GATERV" = 0 ] && ! echo "$GATETIME" | grep -q "not waited"'
check "the repair is one commit on the staged tree" '[ "$(git log --format=%s -1)" = "chore(derived): regenerate what the line left stale" ]'
check "the verdict says what was regenerated" 'echo "$GATETIME" | grep -q "; derived 1 file(s) regenerated and committed in "'
check "the repaired tree is clean" '[ -z "$(git status --porcelain)" ]'
check "a repair that commits a .ts file is typechecked again, and the note says so" '[ "$(typechecks)" = 2 ] && echo "$GATETIME" | grep -q "; typecheck ran again in [0-9]*s, the regenerated stale.gen.ts is code"'
fi

if want types; then
# 3195: the regenerated file is what does not typecheck, and the first typecheck read the stale one.
: >"$T/types-break"; rm -f "$T/typechecks"; printf '// stale\n' >"$W/stale.gen.ts" && git add -A && git commit -qm "stale, and its fresh copy does not typecheck"
run_gate
check "a regenerated file that does not typecheck refuses the line" 'refused && grep -q "FAILGATE=typecheck " "$T/rc"'
check "the refusal names the file and the error" 'grep -q "FAILLINE=.*apps/web/src/web/view-tables.ts(17,3): error TS2322" "$T/rc"'
# LAND_REGATE=1: the refused tip still holds the stale file, so its record names a step the planner does not know, and the next gate is whole.
check "a refusal after a repair never leaves the repaired step to reuse as green" '[ "$(cat "$T/rerun")" = typecheck,repaired ]'
rm -f "$T/types-break"
fi

if want json; then
rm -f "$T/typechecks"; printf '{"stale":1}\n' >"$W/stale.gen.json" && git add -A && git commit -qm "only a json file is stale"
run_gate
check "a repair of only a json file typechecks once" '[ "$GATERV" = 0 ] && [ "$(typechecks)" = 1 ] && echo "$GATETIME" | grep -q "; derived 1 file(s) regenerated" && ! echo "$GATETIME" | grep -q "typecheck ran again"'
git rm -q stale.gen.json && git commit -qm "drop the json file"
fi

if want map; then
# A map row a person must fill: --fix stages it, the check still refuses.
: >"$T/map-todo"; printf '// stale\n' >"$W/stale.gen.ts" && git add -A && git commit -qm "stale again"
run_gate
check "a TODO cell a person must fill still refuses" 'refused && [ "$(sed -n "s/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p" "$T/rc")" = map ]'
check "the refusal names the map, not the regenerated file" 'echo "$GATETIME" | grep -q "derived .* regenerated"'
rm -f "$T/map-todo"
fi

if want types-red; then
# A red no generator owns is never repaired: the stage keeps the line as it was.
printf 'base\n' >"$W/a.txt" && git commit -qam "make typecheck red" --allow-empty
mv "$T/bin/node.fake" "$T/node.good"  # the full toolchain fake, restored after this part
fake_command "$T/bin" node <<EOF2
case "\$*" in
  *lander-main.ts\ *|*rerun-alone.ts\ *) exec "$REAL_NODE" "\$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ typecheck*) exit 1 ;;
  *) exit 0 ;;
esac
EOF2
before=$(git rev-parse HEAD)
run_gate
check "a typecheck red is not repaired and refuses" 'refused && [ "$(sed -n "s/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p" "$T/rc")" = typecheck ]'
check "a refusal without a repair records only its red step" '[ "$(cat "$T/rerun")" = typecheck ]'
check "no commit lands on a red a generator does not own" '[ "$(git rev-parse HEAD)" = "$before" ]'
mv "$T/node.good" "$T/bin/node.fake"
fi

if want reader; then
# A regen red next to tests that only read a generated file: the repair regenerates, reruns those files, and passes
# (2026-12-08, l-r70-ui refused because the stale operations tables failed `regen --check` and both readers).
cat >tooling/land-shard/rerun-alone.ts <<'EOF2'
console.log("⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  apps/cli/test/generated.test.ts > sdk:gen > the checked-in registry is current")
process.exit(1)
EOF2
printf '// stale\n' >"$W/stale.gen.ts" && git add -A && git commit -qm "stale tables and the reader that checks them"
run_gate_with_derived_reader() {
  rm -f "$T/rc" "$T/gatetime" "$T/rerun"; PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; printf "%s\n" "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯"; echo " FAIL  apps/cli/test/generated.test.ts > sdk:gen > the checked-in registry is current"; return 1; }
    gates; echo "RC=$? FAILGATE=${FAILGATE:-} FAILLINE=${FAILLINE:-}" >"$2"; echo "$GATETIME" >"$3"' _ "$LG" "$T/rc" "$T/gatetime" >"$T/out" 2>&1 9>&-
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
}
run_gate_with_derived_reader
check "a stale generated file next to its reader test is repaired" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "; derived 1 file(s) regenerated and committed in "'
check "the reader test ran again on the repaired tree" '[ -f "$G/tests-derived.log" ]'
fi

if want test-red; then
# A test red no generator explains still refuses, and the repair leaves no commit behind.
cat >tooling/land-shard/rerun-alone.ts <<'EOF3'
console.log("⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n FAIL  apps/web/test/copy-guard.test.ts > the copy guard > names the file")
process.exit(1)
EOF3
printf '// stale\n' >"$W/stale.gen.ts" && git add -A && git commit -qm "stale tables and an unrelated test red"
before=$(git rev-parse HEAD)
run_gate_test_red() {
  rm -f "$T/rc" "$T/gatetime" "$T/rerun"; PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; printf "%s\n" "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯"; echo " FAIL  apps/web/test/copy-guard.test.ts > the copy guard > names the file"; return 1; }
    gates; echo "RC=$? FAILGATE=${FAILGATE:-} FAILLINE=${FAILLINE:-}" >"$2"; echo "$GATETIME" >"$3"' _ "$LG" "$T/rc" "$T/gatetime" >"$T/out" 2>&1 9>&-
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc")
}
run_gate_test_red
check "a test red no generator explains refuses" 'refused'
check "no commit lands on that refusal" '[ "$(git rev-parse HEAD)" = "$before" ]'
fi

if want flake; then
# A system flake the rerun excuses rewrites its rc to 0 first: it must not block the repair (2026-12-08: a 10 s
# timeout did exactly that at fmt and refused tonight's line).
fake_command "$T/bin" pnpm <<<'[ "$1" = install ]; exit $?'
printf '// stale\n' >"$W/stale.gen.ts" && git add -A && git commit -qm "stale beside a flake" -q
FLAKE_STUB=1 run_gate
check "a flake the rerun excuses does not block the repair" '[ "$GATERV" = 0 ] && echo "$GATETIME" | grep -q "; derived 1 file(s) regenerated"'
fake_command "$T/bin" pnpm <<<'exit 0'
fi

if want owned; then
# Unit: the ownership test itself.
owned=$(LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; for n in typecheck lint fmt regen map features tests system; do echo 0 >"$G/$n.rc"; done; echo 1 >"$G/fmt.rc"; derived_owned; echo $?' _ "$LG")
check "a lone fmt red is derived-owned" '[ "$owned" = "0" ]'
owned=$(LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; for n in typecheck lint fmt regen map features tests system; do echo 0 >"$G/$n.rc"; done; echo 1 >"$G/fmt.rc"; echo 1 >"$G/lint.rc"; derived_owned; echo $?' _ "$LG")
check "a lint red beside it is not" '[ "$owned" = "1" ]'
owned=$(LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; for n in typecheck lint fmt regen map features tests system; do echo 0 >"$G/$n.rc"; done; echo 1 >"$G/regen.rc"; echo 1 >"$G/features.rc"; derived_owned; echo $?' _ "$LG")
check "a features red beside a regen red is derived-owned (a stale generated index)" '[ "$owned" = 0 ]'
owned=$(LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; for n in typecheck lint fmt regen map features tests system; do echo 0 >"$G/$n.rc"; done; echo 1 >"$G/features.rc"; derived_owned; echo $?' _ "$LG")
check "a features red alone is not" '[ "$owned" != 0 ]'
fi

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- rc"; cat "$T/rc"; echo "--- gate"; cat "$T/gatetime"; for n in typecheck lint fmt regen map features tests system; do echo "$n rc=$(cat "$G/$n.rc" 2>/dev/null)"; done; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
