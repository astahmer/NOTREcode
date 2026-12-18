#!/usr/bin/env bash
# all-reds-stub.sh: a gate red on several cheap steps names every one of them in one refusal (2026-12-13, land-10x).
# Before, the verdict named the first red step only: l-comp-w2 was refused 8 times in an hour, each time for ONE cheap
# step (typecheck, lint ×4, features, regen) that the same gate had already seen. Runs the real gates() on a fake checkout.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
echo base >a.txt && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
git add -A && git commit -qm gates && git push -q origin main
node "$(dirname "$LG")/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x" && : >"$T/x/known-reds.txt"
# typecheck, lint and features are red at once; fmt, regen and map pass.
mkdir -p "$T/bin"
# The lander CLI (`lander-main.ts`) is the real node: it reads the gate files the fake steps leave.
export REAL_NODE; REAL_NODE=$(command -v node)
cat >"$T/bin/node" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *lander-main.ts\ *) exec "$REAL_NODE" "$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ typecheck*) echo "plugins/a/src/x.ts(3,1): error TS2322: Type 'string' is not assignable"; exit 1 ;;
  --run\ lint*) echo "error effect-antislop(prefer-effect-fn) apps/tui/src/first-paint.ts:17 named effect"; exit 1 ;;
  --run\ features:check*) echo "✗ broken artifacts/render-card: web scene artifacts-card-page is in no declaration"; exit 1 ;;
  *) exit 0 ;;
esac
EOF
cat >"$T/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$T/bin/"*
PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
  . "$1"
  MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
  unit_tests() { echo 1 >"$G/tests.ran"; echo unit ran; }
  gates; rc=$?
  printf "RC=%s\nFAILGATE=%s\nREDS=%s\nFAILLINE=%s\n" "$rc" "${FAILGATE:-}" "${REDS:-}" "${FAILLINE:-}"
  printf "REPRO=%s\n" "$(repro_command "${FAILGATE:-gates}")"
  log_tail "${FAILGATE:-gates}" >"'"$T"'/tail"' _ "$LG" >"$T/out" 2>&1
val() { sed -n "s/^$1=//p" "$T/out" | head -1; }
check "the gate refuses" '[ "$(val RC)" != 0 ]'
check "the first red step stays gate= (ledger and gates.ts read it)" '[ "$(val FAILGATE)" = typecheck ]'
check "every red static step is named, in gate order" '[ "$(val REDS)" = typecheck,lint,features ]'
check "the refusal line carries the first line of each red step" 'val FAILLINE | grep -q "error TS2322" && val FAILLINE | grep -q "first-paint.ts:17" && val FAILLINE | grep -q "artifacts-card-page"'
check "the repro reruns every red step" 'val REPRO | grep -q "node --run typecheck" && val REPRO | grep -q "node --run lint" && val REPRO | grep -q "node --run features:check"'
check "the kept tail holds every red step" 'grep -q "== typecheck" "$T/tail" && grep -q "== lint" "$T/tail" && grep -q "== features" "$T/tail"'
# A single line keeps its test run when a cheap step is red (LAND_FAIL_FAST=batch, the default), so its test reds join
# the same refusal; a batch of several still ends the slow steps at once, since it bisects anyway.
policy() { # policy <members...> → "killed" or "ran"
  rm -f "$G"/*.killed "$T/unit-done"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; shift
    MEMBERS=("$@"); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; sleep 3; echo done >"'"$T"'/unit-done"; }
    gates' _ "$LG" "$@" >/dev/null 2>&1
  if [ -f "$G/tests.killed" ]; then echo killed; elif [ -f "$T/unit-done" ]; then echo ran; else echo neither; fi
}
check "a single line keeps its test run beside a cheap red" '[ "$(policy one)" = ran ]'
check "a batch of two still ends its slow steps at the first cheap red" '[ "$(policy one two)" = killed ]'
[ "$fail" -gt 0 ] && { echo "--- out"; cat "$T/out"; }
echo "all-reds-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
