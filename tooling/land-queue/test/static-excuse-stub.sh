#!/usr/bin/env bash
# static-excuse-stub.sh: a static step the gate ran red is excused when M3 compared it with main and answered pass (the
# red was already on main, 2026-12-20: 126 refusals a day, every static one "no base-status record"). Unknown (3) and
# refuse (1) keep the refusal; LAND_STATIC_DIFF=shadow restores the old verdict. Runs the real gates() on a fake checkout.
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
# M3's answers, as static_shadow would leave them: lint pass, typecheck unknown, features refuse.
run() { # run <LAND_STATIC_DIFF> [members] → RC, REDS, FAILGATE, FAILLINE and GATETIME lines in $T/out
  rm -f "$G"/*.m3 "$G"/*.m3.rc "$G"/*.rc
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G LAND_STATIC_DIFF=$1 bash -c '
    . "$1"
    read -ra MEMBERS <<<"$2"; TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    # A batch fails fast: its unit run outlasts the red static step, so the gate ends it.
    unit_tests() { [ "${#MEMBERS[@]}" -gt 1 ] && sleep 30; echo 1 >"$G/tests.ran"; echo unit ran; }
    static_shadow() {
      echo 0 >"$G/lint.m3.rc"; echo "static-diff lint: pass — 0 new, 0 resolved, 1 same" >"$G/lint.m3"
      echo 3 >"$G/typecheck.m3.rc"; echo "static-diff typecheck: unknown — no base-status record" >"$G/typecheck.m3"
      echo 1 >"$G/features.m3.rc"; echo "static-diff features: refuse — 1 new, 0 resolved, 0 same" >"$G/features.m3"
    }
    gates; rc=$?
    printf "RC=%s\nREDS=%s\nFAILGATE=%s\nFAILLINE=%s\nGATETIME=%s\n" "$rc" "${REDS:-}" "${FAILGATE:-}" "${FAILLINE:-}" "${GATETIME:-}"' _ "$LG" "${2:-one}" >"$T/out" 2>&1
}
val() { sed -n "s/^$1=//p" "$T/out" | head -1; }
run enforce
check "a red step M3 passes is excused, unknown and refuse still refuse" '[ "$(val REDS)" = typecheck,features ]'
check "the excused step is named in the gate note" 'val GATETIME | grep -q "static red already on main: lint"'
run shadow
check "LAND_STATIC_DIFF=shadow keeps every red" '[ "$(val REDS)" = typecheck,lint,features ]'
check "shadow names no excuse" '! val GATETIME | grep -q "already on main"'
cat >"$T/bin/node" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *lander-main.ts\ *) exec "$REAL_NODE" "$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ lint*) echo "error effect-antislop(prefer-effect-fn) apps/tui/src/first-paint.ts:17 named effect"; exit 1 ;;
  *) exit 0 ;;
esac
EOF
run enforce
check "a gate whose only red M3 excuses is ready" '[ "$(val RC)" = 0 ] && [ -z "$(val REDS)" ]'
# 2026-12-21 (#2874, #2875): in a batch the excused red still ended the unit run, and "tests did not run" refused both
# lines as a host failing three times. Main's red is named instead, and the queue requeues without a retry.
run enforce "one two"
check "a batch stopped only by main's static red names main, not the host" '[ "$(val RC)" = 1 ] && [ "$(val FAILGATE)" = host ] && val FAILLINE | grep -q "^main red: lint "'
[ "$fail" -gt 0 ] && { echo "--- out"; cat "$T/out"; }
echo "static-excuse-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
