#!/usr/bin/env bash
# budget-stub.sh [<land-git.sh>]: the gate asks the selector for a budgeted run (2026-12-08, owner: "a landing (a batch of
# 4) must take 3-6 minutes at most"). A tree whose selector takes `--budget` gets `--budget 900 --max-file 90 --durations
# <test map>/results.json`, the verdict names what was deferred to main-check and the files over the per-file cap; an
# older tree, or LAND_TEST_BUDGET=off, gets the plain call. Runs the real `unit_tests` against a fake checkout, a fake
# selector and a fake cache. Pass a path to check an older lander: against the pre-budget script the first cases fail.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
REAL_NODE=$(command -v node)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p tooling/test-select tooling/cache
printf "if (arg === '--budget') {}\n" >tooling/test-select/main.ts
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
printf '{"projects":{"unit":{"files":{"docs/test/catalog-projection.test.ts":{"duration":296000},"a.test.ts":{"duration":2000}}}}}\n' >"$T/x/map/results.json"
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
# The selector answers a budgeted selection and writes down the flags it was given; the cache passes every file.
gc=""; [ "\$1" = --expose-gc ] && { gc="\$1 "; shift; }
case "\$1" in
  tooling/test-select/main.ts)
    shift; printf '%s\n' "\$gc\$*" >"$T/select-args"
    [ "\${SELECT_FULL:-0}" = 1 ] && { printf '%s\n' '{"_tag":"Full","reason":"toolchain","paths":["packages/host/src/index.ts"]}'; exit 0; }
    printf '%s\n' '{"_tag":"Selected","files":["a.test.ts","tooling/x/test/guard.test.ts"],"recorded":2,"unrecorded":[],"added":["tree-guards"],"deferred":{"files":["far.test.ts","docs/test/catalog-projection.test.ts"],"seconds":302,"slow":["docs/test/catalog-projection.test.ts"],"budgetSeconds":900},"unrelated":{"files":["boots.test.ts"],"seconds":7}}'
    exit 0 ;;
  tooling/cache/main.ts) printf '%s\n' '{"hits":0,"failed":[]}'; exit 0 ;;
esac
exec "$REAL_NODE" "\$@"
EOF
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
# The unsharded full run: write down the files it was handed.
case "\$1 \$2" in "exec vitest") printf '%s\n' "\$*" >"$T/vitest-args" ;; esac
exit 0
EOF
chmod +x "$T/bin/node" "$T/bin/pnpm"
run_gate() { # run_gate → GATERV, GATENOTE, SELECTARGS
  rm -rf "$G"/* "$T/select-args"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2
    planned() { if [ $# -gt 0 ]; then printf "%s\n" "$@"; else printf "%s\n" a.test.ts docs/test/catalog-projection.test.ts; fi; }  # no cache: every file needs a run
    unit_tests; echo "RC=$?" >"'"$T"'/rc"
    cat "$G/select.note" >"'"$T"'/note"' _ "$LG" >"$T/out" 2>&1
  GATERV=$(sed -n 's/^RC=//p' "$T/rc" | tail -1); GATENOTE=$(cat "$T/note" 2>/dev/null); SELECTARGS=$(cat "$T/select-args" 2>/dev/null)
}
run_gate
check "a tree with --budget is asked for a budgeted selection" 'echo "$SELECTARGS" | grep -q -- "--budget 900 --max-file 90 --durations $T/x/map/results.json"'
check "the gate passes on the files it ran" '[ "$GATERV" = 0 ]'
check "the note names what was deferred to main-check" 'echo "$GATENOTE" | grep -q "deferred 2 (302s recorded) to main-check over the 900s budget"'
check "the note names the file over the per-file cap" 'echo "$GATENOTE" | grep -q "slow over 90s, main-check only: docs/test/catalog-projection.test.ts"'
check "the note counts only the files the gate runs" 'echo "$GATENOTE" | grep -q "^selected 2 "'
SELECT_FULL=1 run_gate
check "a full gate does not run a file over the per-file cap" 'grep -q a.test.ts "$T/vitest-args" && ! grep -q catalog-projection "$T/vitest-args"'
check "a full gate names the file it left to main-check" 'echo "$GATENOTE" | grep -q "slow over 90s, main-check only: docs/test/catalog-projection.test.ts"'
check "a tree whose selector lacks both flags is asked for neither" '! echo "$SELECTARGS" | grep -qE -- "--related|--red-before"'
printf "if (arg === '--budget') {}\nif (arg === '--related') {}\n" >"$W/tooling/test-select/main.ts"
run_gate
check "a tree that has the flag is asked for related files by default" 'echo "$SELECTARGS" | grep -q -- "--related"'
check "the filter runs with a collector, so the parser's memory goes back" 'echo "$SELECTARGS" | grep -q -- "^--expose-gc "'
check "the note counts the unrelated files apart from the deferred ones" 'echo "$GATENOTE" | grep -q "deferred 2 .*; not related 1 (7s recorded)"'
LAND_RELATED=off run_gate
check "LAND_RELATED=off asks for the budgeted selection without the filter" 'echo "$SELECTARGS" | grep -q -- --budget && ! echo "$SELECTARGS" | grep -qE -- "--related|--expose-gc"'
printf "if (arg === '--budget') {}\n" >"$W/tooling/test-select/main.ts"
run_gate
check "a tree whose selector lacks --related gets the call without it" 'echo "$SELECTARGS" | grep -q -- --budget && ! echo "$SELECTARGS" | grep -q -- --related'
printf "if (arg === '--budget') {}\nif (arg === '--red-before') {}\n" >"$W/tooling/test-select/main.ts"
mkdir -p "$T/x/logs/20261222-101500-l-one" && printf 'b.test.ts > suite > holds\na.test.ts > suite > holds\n' >"$T/x/logs/20261222-101500-l-one/tests.new"
LAND_RED_BEFORE=off run_gate
check "LAND_RED_BEFORE=off keeps the usual order" '! echo "$SELECTARGS" | grep -q -- --red-before'
run_gate
check "the selector gets the reds of the kept gates by default" 'echo "$SELECTARGS" | grep -q -- "--red-before $G/red-before.files" && [ "$(cat "$G/red-before.files")" = "$(printf "a.test.ts\nb.test.ts")" ]'
printf "if (arg === '--budget') {}\n" >"$W/tooling/test-select/main.ts"
run_gate
check "a tree whose selector lacks --red-before gets the call without it" 'echo "$SELECTARGS" | grep -q -- --budget && ! echo "$SELECTARGS" | grep -q -- --red-before'
LAND_TEST_BUDGET=off run_gate
check "LAND_TEST_BUDGET=off asks for the whole selection" '[ -n "$SELECTARGS" ] && ! echo "$SELECTARGS" | grep -q -- --budget'
printf 'no budget here\n' >"$W/tooling/test-select/main.ts"
run_gate
check "a tree whose selector has no --budget gets the plain call" '[ -n "$SELECTARGS" ] && ! echo "$SELECTARGS" | grep -q -- --budget'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- note"; echo "$GATENOTE"; echo "--- args"; echo "$SELECTARGS"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
