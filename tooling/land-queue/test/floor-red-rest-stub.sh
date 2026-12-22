#!/usr/bin/env bash
# floor-red-rest-stub.sh [<land-git.sh>]: a red floor never stands in for the whole selection (2026-12-19, #2044).
# l-dock-sidebar-menu (75b0c0f3) landed with plugins/docklayout/test/rail-context-menu.test.ts red: its gate selected
# 166 files, the floor (tree guards + the line's tests) ran first and was red on one tree guard main already had red
# (packages/transport/test/no-node-imports.test.ts), so unit_tests returned before the other ~120 files ran; triage
# then excused the guard as "already red on main" and the tests step passed on the floor alone. Runs the real gates(),
# unit_tests, triage and known_reds against a fake checkout, selector and vitest. Pass a path to check an older lander:
# against the pre-fix script case 1 fails.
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
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
for f in guard.test.ts changed.test.ts extra1.test.ts extra2.test.ts; do echo "// $f" >"$f"; done
git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin"
printf 'guard.test.ts\n' >"$T/x/map/tree-guards.txt"
MAIN=$(git rev-parse HEAD)
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  tooling/test-select/main.ts) echo '{"_tag":"Selected","files":["changed.test.ts","extra1.test.ts","extra2.test.ts","guard.test.ts"],"added":["tree-guards"]}'; exit 0 ;;
  tooling/cache/main.ts) exit 1 ;;
  --run) exit 0 ;;
  verification/src/scratch/main.ts) exit 0 ;;
  *verdict-notes.ts) exit 0 ;;
  *slow-rerun.ts) sleep 30; exit 1 ;;
esac
exec "$REAL_NODE" "\$@"
EOF
# vitest: every file named in $T/reds fails, the rest pass; each run is written down.
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && exit 0
case "\$*" in *"--project system"*) exit 0 ;; esac
printf '%s\n' "\$*" >>"$T/vitest-runs"
rc=0
for f in \$(printf '%s\n' "\$@" | grep '\.test\.ts\$'); do
  if grep -qx "\$f" "$T/reds"; then [ \$rc = 1 ] || echo "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯"; echo " FAIL  |unit| \$f > suite > holds"; rc=1; else echo " ✓ |unit| \$f (1 test) 3ms"; fi
done
echo " Test Files  done"
exit "\$rc"
EOF
chmod +x "$T/bin/"*
run_gate() { # run_gate <red file>... → GATERV, GATEFAIL
  rm -rf "$G"/* "$T/vitest-runs" "$T/rc"; printf '%s\n' "$@" >"$T/reds"
  # main already holds the guard's red, and the record says every unit file was checked there.
  printf 'main %s 2026-12-19 08:47:00\nchecked *\nred guard.test.ts > suite > holds\n' "$MAIN" >"$T/x/known-reds.txt"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G LAND_GATE_DEADLINE=0 bash -c '
    . "$1"
    MEMBERS=(one); TESTS=" changed.test.ts"; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=1; MAX_WORKERS=2
    gates; r=$?; echo "RC=$r FAILGATE=${FAILGATE:-}" >"'"$T"'/rc"' _ "$LG" >"$T/out" 2>&1
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=//p' "$T/rc")
  [ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- runs"; cat "$T/vitest-runs" 2>/dev/null; }
  return 0
}

# 1. #2044: the floor is red only on main's known red, and a file outside the floor is the line's new red.
run_gate guard.test.ts extra1.test.ts
check "the rest of the selection runs after a red floor" 'grep -q "extra1.test.ts" "$T/vitest-runs"'
check "the new red outside the floor refuses the gate at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'

# 2. The floor's only red is main's and the rest is green: main's red does not refuse the line.
run_gate guard.test.ts
check "a floor red only on main's known red, with a green rest, lands" '[ "$GATERV" = 0 ]'
check "that gate still ran the rest" 'grep -q "extra2.test.ts" "$T/vitest-runs"'

# 3. A new red inside the floor still refuses.
run_gate changed.test.ts
check "a new red in the floor refuses at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ]'

# 4. The queue's deadline comes while a red reruns alone (a lander cut left it to triage): the rerun stops at once, never
# outliving the queue's budget kill, and its red stays red, untriaged (orchestrator, 2026-12-22).
: >"$T/slow-rerun.ts"; rm -f "$G/tests.rerunwhere"  # the watcher below waits for this gate's rerun, not case 3's
( for _ in $(seq 60); do [ -f "$G/tests.rerunwhere" ] && break; sleep 0.5; done; sleep 2; : >"$G/landq.deadline" ) &
t0=$(date +%s); LAND_RERUN_ALONE=$T/slow-rerun.ts run_gate extra1.test.ts; elapsed=$(( $(date +%s) - t0 ))
check "a rerun alone the queue's deadline overtakes stops, well before its own 30 s" '[ "$elapsed" -lt 20 ]'
check "its red stays red and untriaged: refused at tests" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = tests ] && [ -f "$G/tests.untriaged" ] && [ -f "$G/tests.rerunwhere" ]'

[ "$fail" -gt 0 ] && { echo "--- out"; tail -40 "$T/out"; echo "--- runs"; cat "$T/vitest-runs" 2>/dev/null; }
echo "floor-red-rest-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
