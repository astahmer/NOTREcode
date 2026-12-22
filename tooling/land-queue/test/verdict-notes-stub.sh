#!/usr/bin/env bash
# verdict-notes-stub.sh: the verdict names the changed files no selected test read (`untested`) and what the line did to
# tests (the test lock: edited, removed, added, newly skipped), both advice only — never a refusal (2026-12-08,
# tooling/land-queue/README.md, land's `untested` plus `removed_tests`/`tests_changed`). Runs the real
# tooling/land-queue/verdict-notes.ts against a scratch repository and the real `land()` verdict lines.
set -u
V=$(cd "$(dirname "$0")/.." && pwd)
VN=$V/verdict-notes.ts
LG=$V/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q -b main "$T/w" && cd "$T/w" || exit 1
mkdir -p apps/web/src apps/web/test
echo "export const read = 1" >apps/web/src/read.ts
echo "export const unread = 1" >apps/web/src/unread.ts
echo "export const gone = 1" >apps/web/src/gone.ts
printf "import { it } from 'vitest'\nimport { read } from '../src/read.ts'\nit('a', () => { read })\n" >apps/web/test/a.test.ts
printf "import { it } from 'vitest'\nit('old', () => {})\n" >apps/web/test/old.test.ts
git add -A && git commit -qm base
base=$(git rev-parse HEAD)
# The line: two sources edited, a source and a test deleted, a test edited to skip something, a test added.
echo "export const read = 2" >apps/web/src/read.ts
echo "export const unread = 2" >apps/web/src/unread.ts
git rm -q apps/web/src/gone.ts apps/web/test/old.test.ts
printf "it.skip('a', () => {})\n" >>apps/web/test/a.test.ts
printf "import { it } from 'vitest'\nit('new', () => {})\n" >apps/web/test/new.test.ts
git add -A && git commit -qm line
printf 'apps/web/test/a.test.ts\napps/web/test/new.test.ts\n' >"$T/selected.files"
printf '{"version":1,"files":{"apps/web/test/a.test.ts":{"read":["apps/web/src/read.ts"],"listed":[],"probed":[]}}}\n' >"$T/reads.json"
run() { node "$VN" --base "$base" --selected "$T/selected.files" --reads "$T/reads.json" "$@"; }
json=$(run --json)
check "untested names the changed file no selected test read" 'echo "$json" | grep -q "apps/web/src/unread.ts"'
check "a file a selected test read is not untested" '! echo "$json" | grep -q "apps/web/src/read.ts"'
check "a deleted file belongs to the test lock, not to untested" '! echo "$json" | grep -q "apps/web/src/gone.ts"'
check "a changed test file belongs to the test lock, not to untested" '! echo "$json" | grep -q "\"untested\":\\[[^]]*a.test.ts"'
check "the lock names the removed, edited and added test files" 'echo "$json" | grep -q "\"removed\":\[\"apps/web/test/old.test.ts\"\]" && echo "$json" | grep -q "\"edited\":\[\"apps/web/test/a.test.ts\"\]" && echo "$json" | grep -q "\"added\":\[\"apps/web/test/new.test.ts\"\]"'
check "the lock names the test that newly skips, with the count" 'echo "$json" | grep -q "\"skipped\":\[{\"file\":\"apps/web/test/a.test.ts\",\"added\":1,\"removed\":0}\]"'
line=$(run --line)
check "the verdict clause reads untested then the test lock" 'echo "$line" | grep -q "untested 1 (apps/web/src/unread.ts); test lock: edited 1, removed 1, added 1, newly skipped 1 (apps/web/test/"'
nomap=$(node "$VN" --base "$base" --selected "$T/selected.files" --reads "$T/absent.json" --line)
check "no read trace says unknown, never zero" 'echo "$nomap" | grep -q "untested unknown (no read trace in the test map)"'
# The lander side: a refusal and a READY line both carry the clause, before the repro.
node "$V/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/w" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$T/gates" "$T/logs" "$T/map" "$T/x" "$T/bin"
cp "$T/selected.files" "$T/gates/selected.files"
cp "$T/reads.json" "$T/map/reads.json"
: >"$T/x/known-reds.txt"; : >"$T/gates/tests.failing"; : >"$T/gates/system.failing"; : >"$T/gates/reds.main"
# A failing log so the refusal has a repro to end with.
printf ' FAIL  apps/web/test/a.test.ts > a 5ms\n' >"$T/gates/tests.log"; echo 1 >"$T/gates/tests.rc"
gated() { # gated <0|1> → one land() run printing its verdicts
  LAND_SOURCE_ONLY=1 LAND_BASE=$base LAND_W=$T/w LAND_G=$T/gates bash -c '
    . "$1"
    stage() { MEMBERS=(one); TESTS="apps/web/test/a.test.ts"; }
    gates() { verdict_notes; GATETIME="gate 1m00s (install 1 tests 30 s)"; TESTNOTE=""; FAILGATE=tests; FAILLINE="apps/web/test/a.test.ts > a"; return '"$1"'; }
    land one' _ "$LG" 2>&1
}
out=$(gated 1)
check "a refusal carries untested and the test lock before its repro" 'echo "$out" | grep -q "; untested 1 (apps/web/src/unread.ts); test lock: edited 1, removed 1, added 1, newly skipped 1 (apps/web/test/" && echo "$out" | grep -Eq "newly skipped 1 \([^)]*\)( [a-z]+=[^ ]+)* repro=[0-9a-f]{40} pnpm install --frozen-lockfile"'
ready=$(gated 0)
check "a READY verdict carries the same clause" 'echo "$ready" | grep -q "READY (git batch of 1) .*; untested 1 (apps/web/src/unread.ts); test lock:"'
check "a gate with no file list says untested unknown, not zero" 'rm -f "$T/gates/selected.files"; out=$(gated 1); rm -f "$T/gates/verdict-notes.json"; echo "$out" | grep -q "untested unknown"'
echo "--- $pass ok, $fail failed"
[ "$fail" = 0 ]
