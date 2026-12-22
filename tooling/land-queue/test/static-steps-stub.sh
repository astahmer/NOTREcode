#!/usr/bin/env bash
# static-steps-stub.sh [<tooling/land-queue>]: static-steps.ts runs the gate's six static steps in parallel, keeps each
# step's log and exit code apart, and lists the findings as the step-annotated rows a base-status record stores (M3).
# A fake `node` answers the six commands on PATH; the real parser is covered by test/static-diff.test.ts. Against the
# tree before this change there is no static-steps.ts and every case fails.
set -u
DQ=$(cd "$(dirname "$0")/.." && pwd)
STEPS=$DQ/static-steps.ts
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
mkdir -p "$T/root/tooling" "$T/bin"
printf 'export const a = 1\n' >"$T/root/tooling/a.ts"
REAL_NODE=$(command -v node)
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  -e) exec $REAL_NODE "\$@" ;;
  --run) case "\$2" in
      lint) printf 'lint: 1 of 1 steps red: oxlint.\n'; exit 1 ;;
      typecheck) printf 'tooling/a.ts(1,2): error TS2307: Cannot find module "./x.ts".\n'; exit 1 ;;
      *) exit 0 ;;
    esac ;;
  tooling/land-queue/static-diff-main.ts)
    step=""; prev=""; findings=0
    for a in "\$@"; do
      [ "\$a" = --findings ] && findings=1
      [ "\$prev" = --step ] && step=\$a
      prev=\$a
    done
    [ "\$findings" = 1 ] || { echo "static-diff called without --findings" >&2; exit 2; }
    printf '%s\t<ws>/tooling/a.ts\tlint(no-unused-vars)\tVariable a is declared but never used.\n' "\$step"
    exit 0 ;;
esac
exit 0
EOF
chmod +x "$T/bin/node"
PATH="$T/bin:$PATH" LAND_STATIC_NICE=0 "$REAL_NODE" "$STEPS" --root "$T/root" --out "$T/out" --diagnostics "$T/diagnostics" >"$T/stdout" 2>"$T/stderr"
rc=$?
check "the runner exits 0 even when a step is red: its rc is the step's own" '[ "$rc" = 0 ]'

check "each of the six steps keeps its own log" '[ "$(ls "$T/out"/*.log 2>/dev/null | wc -l | tr -d " ")" = 6 ]'
check "each of the six steps keeps its own exit code" '[ "$(cat "$T/out/lint.rc" 2>/dev/null)" = 1 ] && [ "$(cat "$T/out/typecheck.rc" 2>/dev/null)" = 1 ] && [ "$(cat "$T/out/fmt.rc" 2>/dev/null)" = 0 ]'
check "the steps really ran the gate's commands" 'grep -q "steps red: oxlint" "$T/out/lint.log" && grep -q "error TS2307" "$T/out/typecheck.log"'
check "one red step does not stop the others" '[ -f "$T/out/features.log" ] && [ "$(wc -l <"$T/out/steps.note" | tr -d " ")" = 6 ]'
TAB=$(printf '\t')
check "the findings are one step-annotated tab row each, read with --findings" '[ "$(wc -l <"$T/diagnostics" | tr -d " ")" = 6 ] && grep -q "lint${TAB}<ws>/tooling/a.ts${TAB}lint(no-unused-vars)${TAB}" "$T/diagnostics"'
check "the diagnostics reach the file the caller names" 'cmp -s "$T/diagnostics" "$T/out/diagnostics"'
check "the summary names every step and its rc" 'grep -q "^static: .*typecheck 1 " "$T/stdout" && grep -q "lint 1 " "$T/stdout" && grep -q "features 0 " "$T/stdout"'

# A step whose parser cannot read its log stores nothing for that step and says so: unknown, never green.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  -e) exec $REAL_NODE "\$@" ;;
  --run) exit 0 ;;
  tooling/land-queue/static-diff-main.ts) echo "cannot read the log" >&2; exit 3 ;;
esac
exit 0
EOF
chmod +x "$T/bin/node"
rm -rf "$T/out2"
PATH="$T/bin:$PATH" "$REAL_NODE" "$STEPS" --root "$T/root" --out "$T/out2" >"$T/stdout2" 2>"$T/stderr2"
check "an unreadable step stores no finding and says which step is unknown" '[ ! -s "$T/out2/diagnostics" ] && grep -q "typecheck findings are unknown" "$T/stderr2"'

# A killed or timed-out step leaves the run interrupted: no --diagnostics, exit 75, so no base-status record (a stale
# file from an earlier run is removed, never left to be published).
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  -e) exec $REAL_NODE "\$@" ;;
  --run) case "\$2" in
      lint) printf 'lint: 1 of 1 steps red: oxlint.\n'; exit 1 ;;
      fmt:check) kill -9 \$\$ ;;
      typecheck) exit 124 ;;
      *) exit 0 ;;
    esac ;;
  tooling/land-queue/static-diff-main.ts)
    printf 'lint\t<ws>/tooling/a.ts\tlint(no-unused-vars)\tVariable a is declared but never used.\n'; exit 0 ;;
esac
exit 0
EOF
chmod +x "$T/bin/node"
rm -rf "$T/out3"; echo stale >"$T/diagnostics3"
PATH="$T/bin:$PATH" LAND_STATIC_NICE=0 "$REAL_NODE" "$STEPS" --root "$T/root" --out "$T/out3" --diagnostics "$T/diagnostics3" >"$T/stdout3" 2>"$T/stderr3"
rc=$?
check "a killed or timed-out step: exit 75 and no diagnostics for a record" '[ "$rc" = 75 ] && [ ! -e "$T/diagnostics3" ]'
check "the interruption names its steps" 'grep -Eq "interrupted \\(.*fmt [0-9]+" "$T/stderr3" && grep -q "typecheck 124" "$T/stderr3"'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
