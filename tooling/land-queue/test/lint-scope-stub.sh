#!/usr/bin/env bash
# lint-scope-stub.sh: the gate's lint scope depends on the line and main, never on the run (2907, 2026-12-22: the same
# line on the same main linted its changed files on one host and the whole tree on the other, where main's own red
# refused it). The real gates() on a fake checkout: a planner that fails, and a regate, both keep the lint on the line's
# changed files; only a toolchain change lints the whole tree; the gate note names the scope and why. Against the tree
# before this change, a failed planner and a regate lint the whole tree and the note is silent.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p plans tooling/land-queue tooling/land-shard tooling/land-line tooling/lint-all plugins/integration-queue/src plugins/a/src
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts \
  tooling/land-queue/gates.ts tooling/land-queue/gate-steps-main.ts tooling/lint-all/main.ts plugins/integration-queue/src/landing-regate-main.ts; do echo '#' >"$f"; done
echo 'export const a = 1' >plugins/a/src/a.ts && echo '{}' >package.json && echo '# p' >plans/p.md
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$(dirname "$LG")/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x" "$T/bin" && : >"$T/x/known-reds.txt"
# PLANNER: fail (exit 1), a canned steps.sh, or `real` for the planner beside land-git.sh; PLAN: the regate plan. The whole lint is red (main's own cast elsewhere),
# a lint on the changed files is green.
export CALLS=$T/calls PLAN=$T/plan PLANNER=$T/planner REAL_NODE=$(command -v node) REAL_PLANNER=$(dirname "$LG")/gate-steps-main.ts
cat >"$T/bin/node" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *lander-main.ts\ *) exec "$REAL_NODE" "$@" ;;
  *landing-regate-main.ts\ plan*) cat "$PLAN"; exit 0 ;;
  *landing-regate-main.ts\ *) echo "regate $*" >>"$CALLS"; exit 0 ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  tooling/land-queue/gate-steps-main.ts*) [ "$(cat "$PLANNER")" = real ] && exec "$REAL_NODE" "$REAL_PLANNER" "${@:2}"
    [ -s "$PLANNER" ] || { echo "planner: cannot read the graph" >&2; exit 1; }; cat "$PLANNER"; echo plugins/a/src/a.ts >"${@: -1}"; exit 0 ;;
  "--run lint") echo "node $*" >>"$CALLS"; echo "apps/server/src/history.ts:424 no-as-cast (main's own)"; exit 1 ;;
  tooling/lint-all/main.ts*) echo "node $* files=$(tr '\n' ' ' <"${@: -1}")" >>"$CALLS"; exit 0 ;;
esac
echo "node $*" >>"$CALLS"; exit 0
EOF
cat >"$T/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "pnpm $*" >>"$CALLS"; exit 0
EOF
chmod +x "$T/bin/"*
line() { # line <file>...: the line under test changes these files on top of main
  git -C "$W" checkout -q -B line origin/main
  for f in "$@"; do echo "// $RANDOM" >>"$W/$f"; done
  git -C "$W" commit -qam line
}
gate() { # gate [env...]: one gates() run of a batch of one; prints RC and GATETIME, the step calls land in $CALLS
  : >"$CALLS"; rm -rf "$G"; mkdir -p "$G"
  env "$@" PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(line); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; echo "unit_tests" >>"$CALLS"; }
    gates; rc=$?
    printf "RC=%s\nGATETIME=%s\n" "$rc" "${GATETIME:-}"' _ "$LG" >"$T/out" 2>&1
}
val() { sed -n "s/^$1=//p" "$T/out" | head -1; }
called() { grep -qF -- "$1" "$CALLS"; }
whole() { grep -qx "node --run lint" "$CALLS"; }

line plugins/a/src/a.ts
: >"$PLANNER"
gate
check "planner failed: the lint runs on the line's changed code files, every lint step" 'called "node tooling/lint-all/main.ts --steps oxlint,cycles,unused,boundaries,toolchain-pin,dependency-pins,plans,commands" && called "files=plugins/a/src/a.ts " && ! whole'
check "planner failed: main's red elsewhere does not refuse the line" '[ "$(val RC)" = 0 ]'
check "planner failed: the note names the scope and why" 'val GATETIME | grep -qF "lint scope: 1 changed file(s) (planner failed: planner: cannot read the graph)"'
check "planner failed: its error is kept with the gate logs" 'grep -q "^GATE_KEEP_FILES=.*steps.err" "$LG"'

line plans/p.md
gate
check "planner failed, no changed code file: no oxlint, never the whole tree" 'called "node tooling/lint-all/main.ts --steps cycles,unused,boundaries,toolchain-pin,dependency-pins,plans,commands" && ! called "--steps oxlint" && ! whole && val GATETIME | grep -qF "lint scope: 0 changed file(s) (planner failed"'

line package.json plugins/a/src/a.ts
gate
check "planner failed on a toolchain change: the whole tree is linted" 'whole && val GATETIME | grep -qF "lint scope: whole tree (toolchain change; planner failed"'

# The planner itself reads the diff of the three version files: only a line about oxlint lints the whole tree.
echo real >"$PLANNER"
line package.json plugins/a/src/a.ts
gate
check "a manifest line that leaves oxlint alone: oxlint on the changed file, every other lint step" 'called "node tooling/lint-all/main.ts --steps oxlint,cycles,unused,boundaries,toolchain-pin,dependency-pins,plans,commands" && called "files=plugins/a/src/a.ts " && ! whole && val GATETIME | grep -qF "lint scope: 1 changed file(s) (planner ok)"'
line package.json
gate
check "a manifest line alone: no oxlint, never the whole tree" 'called "node tooling/lint-all/main.ts --steps cycles,unused,boundaries,toolchain-pin,dependency-pins,plans,commands" && ! whole'
line package.json plugins/a/src/a.ts
echo '// "oxlint": "1.0.0"' >>package.json && git commit -qam oxlint
gate
check "a manifest line about oxlint: the whole tree is linted" 'whole && val GATETIME | grep -qF "lint scope: whole tree (planner ok)"'

line plugins/a/src/a.ts
printf "GATE_STEPS='typecheck lint fmt'\nGATE_LINT_STEPS='oxlint,cycles'\nGATE_LINT_SCOPED=1\nGATE_STEPS_NOTE='ts only'\n" >"$PLANNER"
gate
check "planner ok: its lint steps run on its files" 'called "node tooling/lint-all/main.ts --steps oxlint,cycles" && ! whole && val GATETIME | grep -qF "lint scope: 1 changed file(s) (planner ok)"'

cat >"$PLAN" <<'EOF'
REGATE_MODE='rebase-only'
REGATE_WHY='the line did not change'
REGATE_BASE='0123'
REGATE_RUN='lint'
REGATE_REUSE='typecheck fmt regen map features tests system'
REGATE_SCOPED=''
REGATE_FIX=''
REGATE_LINT_FILES=''
REGATE_FMT_FILES=''
REGATE_TEST_FILES=''
EOF
gate LAND_REGATE=1
check "regate: the lint keeps the planner's scope, not the whole tree" 'called "node tooling/lint-all/main.ts --steps oxlint,cycles" && ! whole && [ "$(val RC)" = 0 ]'
check "regate: the note says the scope came from a regate" 'val GATETIME | grep -qF "(regate, planner ok)"'
check "regate: the planner's other steps do not narrow a regate" '! grep -q "steps: ts only" <<<"$(val GATETIME)"'

[ "$fail" -gt 0 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$CALLS"; }
echo "lint-scope-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
