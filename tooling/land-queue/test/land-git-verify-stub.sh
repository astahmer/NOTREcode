#!/usr/bin/env bash
# land-git-verify-stub.sh [<land-git.sh>|-] [<part>...]: the landing's last step leaves the verified commit to the queue host. `land()` must print
# `LANDED <token> <sha>` and one READY verdict per line, say `frames=mac-only` on a Linux lander, and never touch
# origin: a sleeping or stale lander has nothing to push with (lead, 2026-12-07).
# The parts share nothing, so the test runs them side by side; without one all run. One process answers a stub's lander
# calls (warm-lander.sh).
set -u
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
Q=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$Q/land-git.sh
export REAL_NODE; REAL_NODE=$(command -v node)
. "$Q/test/warm-lander.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$T/origin.git"
git init -q -b main "$T/work" && cd "$T/work" || exit 1
echo base >a.txt && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
base=$(git rev-parse HEAD)
# Every path from a lander.conf whose dirs live outside any home (setup-lander.ts writes it).
warm_lander_start "$T/lander" || exit 1
(warm_lander "$Q/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/work" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
# What each shell below runs after land-git.sh.
export QUICK='. "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick'
mkdir -p "$T/bin"; fake_timeout "$T/bin" "$LG" || exit 1; export PATH=$T/bin:$PATH
mkdir -p "$T/gates" "$T/x" && : >"$T/gates/tests.failing" && : >"$T/gates/system.failing" && : >"$T/gates/reds.main"
if want land; then
out=$(LAND_SOURCE_ONLY=1 LANDQ_TOKEN=batch-token bash -c '
  . "$1"; eval "$QUICK"
  stage() { MEMBERS=(one two); }
  gates() { GATETIME="gate 1m00s (install 0 tests 1s)"; TESTNOTE=""; return 0; }
  land one two' _ "$LG" 9>&- 2>&1)
head=$(git rev-parse HEAD)
check "land() names the token and the verified commit" 'echo "$out" | grep -Eq "^LANDED batch-token [0-9a-f]{40}$"'
check "one READY verdict per line, naming the same sha" '[ "$(echo "$out" | grep -c "^VERDICT agent-imp-one READY (git batch of 2) $head gate")" = 1 ] && [ "$(echo "$out" | grep -c "^VERDICT agent-imp-two READY (git batch of 2) $head gate")" = 1 ]'
check "no verdict claims a push" '! echo "$out" | grep -q PUSHED'
check "origin did not move: the lander never pushed" '[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$base" ]'
check "the known reds go where the config says" '[ -s "$T/x/known-reds.txt" ] && ! [ -e "$T/fleet" ]'
if [ "$(uname -s)" != Darwin ]; then
  check "a Linux lander says the Mac-only frames were not checked" 'echo "$out" | grep -q " frames=mac-only"'
fi
fi

if want config; then
miss=$(LANDER_CONFIG=$T/absent.conf bash "$LG" one two 2>/dev/null); rc=$?
check "no lander.conf: a host failure per line naming setup-lander.ts, nothing staged" '[ $rc = 78 ] && [ "$(echo "$miss" | grep -c "HOST_FAILED missing-config: .*setup-lander.ts")" = 2 ]'
grep -v LANDER_FLAKES "$T/conf/lander.conf" >"$T/conf/partial.conf"
miss=$(LANDER_CONFIG=$T/conf/partial.conf bash "$LG" one 2>/dev/null)
check "a config without a required key names the key" 'echo "$miss" | grep -q "HOST_FAILED missing-config: .*has no LANDER_FLAKES"'
cache=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; echo "${LAND_VITEST_CACHE_DIR:-}|$SHARD_HOSTS_FILE|$SHARD_DURATIONS"' _ "$LG" 9>&-)
check "no vitest cache key: LAND_VITEST_CACHE_DIR stays unset; shard keys come from the config" '[ "$cache" = "|$T/x/hosts.tsv|$T/x/map/results.json" ]'
echo "LANDER_VITEST_CACHE_DIR=$T/vcache" >>"$T/conf/lander.conf"
cache=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; echo "$LAND_VITEST_CACHE_DIR"' _ "$LG" 9>&-)
check "LANDER_VITEST_CACHE_DIR is exported as LAND_VITEST_CACHE_DIR" '[ "$cache" = "$T/vcache" ]'
fi

if want signer; then
# 2026-12-12..22: every lander stored unsigned passes (the cache env still had the old prefix), a gate reads signed ones
# only, and 79 gates in a row said `cache hits 0` with nothing naming why. The verdict now says it.
root=$(cd "$(dirname "$LG")/../.." && pwd)
note=$(cd "$root" && env -u NOTRECODE_CACHE_SIGNER_FILE NOTRECODE_CACHE_DIR="$T/no-key" LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; cache_note' _ "$LG" 9>&-)
check "a lander with no key says its cache cannot hit" '[ "$note" = "; cache unsigned, no hit possible" ]'
(cd "$root" && NOTRECODE_CACHE_DIR="$T/own-key" node tooling/cache/main.ts keygen --name stub-host >/dev/null)
note=$(cd "$root" && env -u NOTRECODE_CACHE_SIGNER_FILE NOTRECODE_CACHE_DIR="$T/own-key" LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; cache_note' _ "$LG" 9>&-)
check "a key trusted-keys.json does not list is named" '[ "$note" = "; cache signer stub-host untrusted, no hit possible" ]'
note=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; CACHE=false; cache_note' _ "$LG" 9>&-)
check "a gated tree whose cache has no signer command adds nothing" '[ -z "$note" ]'
fi

if want tmp; then
# A local run's scratch space (2026-12-08): on build-box /tmp is a 7.8 GB tmpfs under fleet.minFreeDiskMb's 8 GB floor, so
# every fleet placement test failed on main and a full /tmp broke the reruns and the leak check. LANDER_LOCAL_TMP moves the
# whole gate's temp root onto the gate volume; unset keeps the host's own.
echo "LANDER_LOCAL_TMP=$T/gate-tmp" >>"$T/conf/lander.conf"
localtmp=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; echo "${TMPDIR:-}"' _ "$LG" 9>&-)
check "LANDER_LOCAL_TMP moves a local run's temp root onto the gate volume" '[ "$localtmp" = "$T/gate-tmp" ] && [ -d "$T/gate-tmp" ]'
fi

if want precheck; then
# A precheck (2026-12-07): the same gate on an idle lander, before the line is queued. It lands nothing.
printf 'main %s t\nchecked *\nred a.test.ts > stays\n' "$base" >"$T/x/known-reds.txt"; kr_before=$(cat "$T/x/known-reds.txt")
pout=$(LAND_SOURCE_ONLY=1 LAND_PRECHECK=1 bash -c '
  . "$1"; eval "$QUICK"
  stage() { MEMBERS=(one); }
  gates() { GATETIME="gate 1m00s (install 0 tests 1s)"; TESTNOTE=""; return 0; }
  land one' _ "$LG" 9>&- 2>&1)
head=$(git rev-parse HEAD)
check "a precheck says PRECHECK OK with the verified commit" 'echo "$pout" | grep -qx "PRECHECK OK $head"'
check "a precheck prints no LANDED line: the queue has nothing to push" '! echo "$pout" | grep -q "^LANDED "'
check "a precheck marks its verdict precheck=1" 'echo "$pout" | grep -q "^VERDICT agent-imp-one READY (git batch of 1) $head .* precheck=1"'
check "a precheck never rewrites the known reds" '[ "$(cat "$T/x/known-reds.txt")" = "$kr_before" ]'
fi

if want known; then
# Known reds shrink: a gate that lands drops every red row whose test ran and passed in it, keeps one that still
# failed, and keeps rows of files it never ran. A rerun of main drops the same way.
KRF=$T/x/known-reds.txt; touch "$T/work/a.test.ts" "$T/work/b.test.ts" "$T/work/c.test.ts"
printf 'main %s t\nchecked *\nred a.test.ts > goes green\nred b.test.ts > still red\nred c.test.ts > not run\n' "$base" >"$KRF"
printf ' \xe2\x9c\x93 |unit| a.test.ts (2 tests) 5ms\n \xe2\x9d\xaf |unit| b.test.ts (1 test | 1 failed) 3ms\n FAIL |unit| b.test.ts > still red\n' >"$T/gates/tests.log"
printf 'b.test.ts > still red\n' >"$T/gates/tests.failing"; printf 'b.test.ts > still red\n' >"$T/gates/reds.main"
LAND_SOURCE_ONLY=1 LANDQ_TOKEN=t bash -c '
  . "$1"; eval "$QUICK"
  stage() { MEMBERS=(one); }
  gates() { GATETIME="gate 1m00s"; TESTNOTE=""; return 0; }
  land one' _ "$LG" 9>&- >/dev/null 2>&1
check "a known red that passed in a landed gate is dropped" '! grep -q "a.test.ts > goes green" "$KRF"'
check "a known red that still failed, and one whose file did not run, stay" 'grep -qx "red b.test.ts > still red" "$KRF" && grep -qx "red c.test.ts > not run" "$KRF"'
printf ' \xe2\x9c\x93 c.test.ts (1 test) 2ms\n Test Files  1 passed (1)\n' >"$T/main-rerun.log"
LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; cd "$3" && kr_drop_passed "$2"' _ "$LG" "$T/main-rerun.log" "$T/work"
check "a rerun of main drops the row of a test that passed there" '! grep -q "c.test.ts" "$KRF" && grep -qx "red b.test.ts > still red" "$KRF"'
fi

if want load; then
# A loaded host caps its unit workers when the config asks for it; an unloaded one, or no key, keeps its count.
caps=$(LAND_SOURCE_ONLY=1 LANDER_MAX_WORKERS_UNDER_LOAD=2 LANDER_LOAD_LIMIT=-1 bash -c '. "$1"; eval "$QUICK"; load_cap; echo "$MAX_WORKERS $SHARD_LOCAL_MAX_WORKERS"' _ "$LG" 9>&-)
check "load over the limit: two unit workers here and in the local shard" '[ "$caps" = "2 2" ]'
caps=$(LAND_SOURCE_ONLY=1 LANDER_MAX_WORKERS_UNDER_LOAD=2 LANDER_LOAD_LIMIT=100000 bash -c '. "$1"; eval "$QUICK"; load_cap; echo "$MAX_WORKERS ${SHARD_LOCAL_MAX_WORKERS:-none}"' _ "$LG" 9>&-)
check "load under the limit: the configured count stays" '[ "$caps" = "4 none" ]'
fi

if want shard; then
: >"$T/work/a.test.ts"
# A selection big enough to shard says so in select.note before the shards start, and never FULL: the queue keeps its
# one gate budget (owner, 2026-12-17: no full-gate fallback).
mkdir -p "$T/sbin" "$T/work/tooling/land-shard" "$T/x/map"
printf 'case "$1" in tooling/test-select/main.ts) echo %s ;; *) exec %s "$@" ;; esac\n' \
  "'{\"_tag\":\"Selected\",\"files\":[\"a.test.ts\"],\"added\":[\"tree-guards\"]}'" "$REAL_NODE" | fake_command "$T/sbin" node
printf '{"projects":{"unit":{"files":{"a.test.ts":{"duration":9000000}}}}}' >"$T/x/map/results.json"
cat >"$T/work/tooling/land-shard/shard-unit.ts" <<EOF
import fs from 'node:fs'
fs.copyFileSync("$T/gates/select.note", "$T/note-during-shards")
const out = process.argv[3]
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(out + "/rc", "0\\n")
EOF
LAND_SOURCE_ONLY=1 LAND_W="$T/work" PATH="$T/sbin:$PATH" bash -c '. "$1"; eval "$QUICK"; TESTS=""; cd "$2" && unit_tests' _ "$LG" "$T/work" 9>&- >/dev/null 2>&1
check "a sharded selection says sharding in select.note before its shards start, never FULL" 'grep -q "sharding" "$T/note-during-shards" && ! grep -q "FULL" "$T/note-during-shards"'
# A slow lander prices its own run with LANDER_SHARD_SPEED (2026-12-22: cachyos at 12.7 priced 322 files at 57 s, ran
# them unsharded, and its floor alone took 218 s): 300 recorded seconds stay local at 12.7 and shard at 2.
printf '{"projects":{"unit":{"files":{"a.test.ts":{"duration":300000}}}}}' >"$T/x/map/results.json"
rm -f "$T/note-during-shards"
LAND_SOURCE_ONLY=1 LAND_W="$T/work" PATH="$T/sbin:$PATH" bash -c '. "$1"; eval "$QUICK"; TESTS=""; cd "$2" && unit_tests' _ "$LG" "$T/work" 9>&- >/dev/null 2>&1
check "shard speed: 300 recorded seconds stay local at the default speed" '[ ! -f "$T/note-during-shards" ]'
LAND_SOURCE_ONLY=1 LANDER_SHARD_SPEED=2 LAND_W="$T/work" PATH="$T/sbin:$PATH" bash -c '. "$1"; eval "$QUICK"; TESTS=""; cd "$2" && unit_tests' _ "$LG" "$T/work" 9>&- >/dev/null 2>&1
check "shard speed: the config's LANDER_SHARD_SPEED shards them" 'grep -q "~150s here, sharding" "$T/note-during-shards"'
fi

if want no-shard; then
: >"$T/work/a.test.ts"
# LANDER_NO_SHARD=1 (the queue host as last resort): a refused selection runs a bounded list here, on
# LANDER_MAX_WORKERS workers, never the whole unit project and never shard-unit.ts (owner target, 2026-12-13).
mkdir -p "$T/nbin" "$T/x/map"
printf 'case "$1" in tooling/test-select/main.ts) echo %s ;; *) exec %s "$@" ;; esac\n' \
  "'{\"_tag\":\"Full\",\"reason\":\"toolchain\",\"paths\":[\"pnpm-lock.yaml\"]}'" "$REAL_NODE" | fake_command "$T/nbin" node
printf '{"projects":{"unit":{"files":{"a.test.ts":{"duration":5000}}}}}' >"$T/x/map/results.json"
fake_command "$T/nbin" pnpm <<EOF
echo "pnpm \$*" >>"$T/pnpm.log"
case "\$1 \$2" in
  "exec vitest")
    case "\$*" in
      *list*) for a in "\$@"; do case "\$a" in --json=*) j=\${a#--json=} ;; esac; done
              printf '[{"file":"$T/work/a.test.ts"}]' >"\${j:?}" ;;
    esac ;;
esac
EOF
printf 'LANDER_NO_SHARD=1\nLANDER_MAX_WORKERS=4\n' >>"$T/conf/lander.conf"
LAND_SOURCE_ONLY=1 LAND_W="$T/work" PATH="$T/nbin:$PATH" bash -c '. "$1"; eval "$QUICK"; TESTS=""; cd "$2" && unit_tests' _ "$LG" "$T/work" 9>&- >/dev/null 2>&1
check "no-shard: no shard is called, the bounded list runs here" '! grep -q "maxWorkers=4$" "$T/pnpm.log" && grep -q "vitest run --project unit --maxWorkers=4 .* a.test.ts$" "$T/pnpm.log"'
check "no-shard: the note says bounded and unsharded, never FULL" 'grep -q "^bounded, unsharded (4 workers)" "$T/gates/select.note"'
fi

if want host; then
# A killed child is the host's failure, not the line's (2026-12-10): the OOM killer takes tsrs, the step's log carries
# `PlatformError: Unknown … signal: 'SIGKILL'`, and the gate retries once before naming the host — never `gate=typecheck`.
export G=$T/gates-host
mkdir -p "$G"
cat >"$T/kill.sh" <<'EOF'
#!/usr/bin/env bash
echo "ERROR (#1): PlatformError: Unknown: ChildProcess.exitCode" >&2
echo "  [cause]: Error: Process interrupted due to receipt of signal: 'SIGKILL'" >&2
exit 137
EOF
printf 'error TS2322: Type string is not assignable to type number\n' >"$G/typecheck.log"; echo 1 >"$G/typecheck.rc"
hd=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; G=$2; host_death typecheck && echo yes || echo no' _ "$LG" "$G" 9>&-)
check "a real type error is not a host death" '[ "$hd" = no ]'
printf 'ERROR (#1): PlatformError: Unknown: ChildProcess.exitCode\n  [cause]: Error: Process interrupted due to receipt of signal: '"'"'SIGKILL'"'"'\n' >"$G/typecheck.log"
hd=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; G=$2; host_death typecheck && echo yes || echo no' _ "$LG" "$G" 9>&-)
check "a child killed by the kernel reads as a host death" '[ "$hd" = yes ]'
printf 'true\n' >"$G/typecheck.cmd"; echo 0 >"$G/typecheck.nice"; echo 3 >"$G/typecheck.secs"
hr=$(LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; G=$2; host_retry typecheck; echo "rc=$(cat "$G/typecheck.rc") host=$([ -e "$G/typecheck.host" ] && echo yes || echo no) secs=$(cat "$G/typecheck.secs")"' _ "$LG" "$G" 9>&- 2>/dev/null)
check "the killed step is retried once, and a pass clears it" 'echo "$hr" | grep -Eq "rc=0 host=no secs=[34]$"'
printf 'bash %s/kill.sh\n' "$T" >"$G/typecheck.cmd"; echo 1 >"$G/typecheck.rc"; echo 4 >"$G/typecheck.secs"
printf 'ERROR (#1): PlatformError: Unknown\n' >"$G/typecheck.log"
LAND_SOURCE_ONLY=1 bash -c '. "$1"; eval "$QUICK"; G=$2; host_retry typecheck' _ "$LG" "$G" 9>&- >/dev/null 2>&1
check "killed twice: the host is named as out of memory, not the line" 'grep -q "the host ran out of memory: typecheck was killed twice" "$G/typecheck.host" && grep -q "$(hostname -s)" "$G/typecheck.host"'
# The verdict that file produces: HOST_FAILED (the queue requeues), never a NOT_PUSHED refusal with a repro.
hostout=$(LAND_SOURCE_ONLY=1 bash -c '
  . "$1"; eval "$QUICK"
  stage() { MEMBERS=(one); }
  gates() { mkdir -p "$G"; cp "'"$G"'/typecheck.host" "$G/typecheck.host"; GATETIME="gate 1m00s (install 0 typecheck 5s)"; FAILGATE=host; FAILLINE=$(cat "$G/typecheck.host"); return 1; }
  land one' _ "$LG" 9>&- 2>&1)
check "a host death lands as HOST_FAILED, naming the host" 'echo "$hostout" | grep -q "^VERDICT agent-imp-one HOST_FAILED the host ran out of memory: typecheck was killed twice"'
check "a host death is not a refusal: no gate= and no repro on it" '! echo "$hostout" | grep -q "NOT_PUSHED"'
fi

[ "${STUB_DEBUG:-0}" = 1 ] && echo "${out:-}"
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
