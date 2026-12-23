#!/usr/bin/env bash
# cache-plan-stub.sh [<land-git.sh>]: a refused-selection gate with no cache plan runs a bounded list here, never the
# whole project (owner target, 2026-12-13). The per-file cache plan leaves `misses` empty when the gated tree cannot answer
# `--plan` (no `missFiles` in tooling/cache/cache.ts, or a cache env this host lacks); before 2026-12-08 the gate then
# handed shard-unit.ts a `$G/selected.files` it never wrote and every such gate refused in 45 s as "shard plan failed"
# (l-mute-quarantine 03:53, l-main-quarantine-styles and l-main-lander-tmpdir 05:54-06:04). Now the fallback takes the
# project's own list, bounds it with budget_full (≤LAND_FULL_BUDGET recorded seconds, ≤LAND_FULL_MAX files), runs it
# unsharded here, and notes the rest as untested for main-check. Pass a path to check an older lander.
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
echo base >a.txt && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line packages test tooling/cache
# The tree names the plan feature the deployed lander asks for, so `planned` runs its cache call rather than returning
# its arguments; the cache itself is the stub below and answers nothing (no --plan, no cache-plan.json).
printf 'export const missFiles = true\n' >tooling/cache/cache.ts
for f in tooling/land-queue/gates-main.ts tooling/land-shard/rerun-alone.ts tooling/land-line/set-budgets.ts tooling/land-queue/gates.ts; do echo '#' >"$f"; done
git add -A && git commit -qm gates && git push -q origin main
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x" "$T/x/map" "$T/bin" && : >"$T/x/known-reds.txt"
# The record names both unit files at 5 s, so the bounded list the fallback takes is those two (an absent record would be
# the other case: the line's own files and the guards only, nothing to run here).
printf '%s' '{"projects":{"unit":{"files":{"packages/a.test.ts":{"duration":5000},"test/b.test.ts":{"duration":5000}}}}}' >"$T/x/map/results.json"
: >"$T/x/map/tree-guards.txt"
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
# A selector that cannot narrow the stack: the full branch. Everything else is the real node (the list mapping, the
# reason).
for a in "\$@"; do case "\$a" in tooling/test-select/main.ts) printf '%s\n' '{"_tag":"Full","reason":"toolchain","paths":["tooling/quarantine/quarantine.json"]}'; exit 0 ;; esac; done
exec "$REAL_NODE" "\$@"
EOF
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
# \`install\`, the list call, and the bounded run. LIST_FAIL=1 answers the list with an error, the case where even the
# fallback list cannot be taken.
case "\$1 \$2" in
  "install --frozen-lockfile") exit 0 ;;
  "exec vitest")
    [ "\${LIST_FAIL:-0}" = 1 ] && { echo "list failed" >&2; exit 1; }
    case "\$*" in
      *run*) printf '%s\n' "\$*" >>"$T/vitest-args" ;;
      *) for a in "\$@"; do case "\$a" in --json=*) json=\${a#--json=} ;; esac; done
         printf '[{"file":"%s/packages/a.test.ts"},{"file":"%s/test/b.test.ts"}]\\n' "$W" "$W" >"\${json:?}" ;;
    esac ;;
esac
EOF
# The stub shard: real shard-unit.ts dies at its plan when SHARD_FILES names a file that is not there (rc 75, the
# fleet's "shard plan failed"); a readable list is the answer the fixed lander must hand it.
cat >"$W/tooling/land-shard/shard-unit.ts" <<EOF
import fs from 'node:fs'
const [out] = process.argv.slice(3)
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync("$T/shard-arg", (process.env.SHARD_FILES ?? '<unset>') + "\\n")
const files = process.env.SHARD_FILES
if (files) {
  if (fs.existsSync(files)) fs.copyFileSync(files, "$T/shard-list")
  else { fs.writeFileSync(out + "/shards.note", "shard plan failed\\n"); process.exit(75) }
} else fs.writeFileSync("$T/shard-list", "")
const lines = fs.readFileSync("$T/shard-list", "utf8").split("\\n").filter(line => line.length > 0).length
fs.writeFileSync(out + "/tests.log", "unit ran " + lines + " file(s)\\n")
fs.writeFileSync(out + "/shards.note", "stub 2w " + lines + "f i0s 1s\\n")
EOF
chmod +x "$T/bin/"*
run_gate() { # run_gate → GATERV, GATENOTE; PLANNED_BODY replaces the stub's `planned` (default: no cache plan)
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G PLANNED_BODY="${PLANNED_BODY:-:}" bash -c '
    . "$1"
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0; NO_SHARD=0; MAX_WORKERS=2
    planned() { eval "$PLANNED_BODY"; }  # the cache plan this case reads: empty for no plan, a file list when a plan names what moved
    unit_tests; echo "RC=$?" >"'"$T"'/rc"
    cat "$G/select.note" >"'"$T"'/note"' _ "$LG" >"$T/out" 2>&1
  GATERV=$(sed -n 's/^RC=//p' "$T/rc" | tail -1); GATENOTE=$(cat "$T/note" 2>/dev/null)
  GATEHOST=$(cat "$G/tests.host" 2>/dev/null)
}
# No cache plan: the project's own list is taken here and bounded, then run unsharded in this worktree.
rm -rf "$G"/* "$T/shard-arg" "$T/shard-list" "$T/vitest-args"; run_gate
check "a refused-selection gate with no cache plan passes, not refused" '[ "$GATERV" = 0 ]'
check "the gate does not call it a host failure" '[ -z "$GATEHOST" ]'
check "the bounded list is written for the verdict" '[ "$(sort "$G/selected.files" | tr "\n" " ")" = "packages/a.test.ts test/b.test.ts " ]'
check "the bounded list runs here, unsharded, not through the shard" 'grep -q "packages/a.test.ts" "$T/vitest-args" && grep -q "test/b.test.ts" "$T/vitest-args" && [ ! -s "$T/shard-arg" ]'
check "the note says bounded and names the refused selection" 'echo "$GATENOTE" | grep -q "bounded, unsharded (2 workers): selection refused (toolchain tooling/quarantine/quarantine.json)"'
# No cache plan and no file list either: only the floor runs (the tree guards and the line's test files: none here), never
# a shard handed a path it cannot read. A gate whose test step ran nothing is refused by gates() (gate-floor-stub.sh).
rm -rf "$G"/* "$T/shard-arg" "$T/shard-list" "$T/vitest-args"; LIST_FAIL=1 run_gate
check "a failed list passes with nothing to run" '[ "$GATERV" = 0 ] && [ ! -s "$T/vitest-args" ]'
check "the note says there was no file list" 'echo "$GATENOTE" | grep -q "no file list here: the floor only"'
# A cache plan that names only the file that moved: the tree guards are added to the bounded list here, so a guard the
# plan never names still runs (2026-12-14: l-registries landed a system test with no boot freeze while the note said the
# tree guards always run; the plan's few changed files held no guard, so system-boots never ran).
echo 'export const guard = 1' >test/guard.test.ts
echo 'export const changed = 1' >test/changed.test.ts
printf '%s' '{"projects":{"unit":{"files":{"test/guard.test.ts":{"duration":5000},"test/changed.test.ts":{"duration":5000}}}}}' >"$T/x/map/results.json"
printf '%s\n' test/guard.test.ts >"$T/x/map/tree-guards.txt"
rm -rf "$G"/* "$T/shard-arg" "$T/shard-list" "$T/vitest-args"; PLANNED_BODY='printf "%s\n" test/changed.test.ts' run_gate
check "a guard the cache plan never names still joins the bounded list" 'grep -qx "test/guard.test.ts" "$G/selected.files"'
check "a guard the cache plan never names still runs" 'grep -q "test/guard.test.ts" "$T/vitest-args"'
check "the file the plan named runs too" 'grep -q "test/changed.test.ts" "$T/vitest-args"'
: >"$T/x/map/tree-guards.txt"
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- note"; cat "$G/select.note"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
