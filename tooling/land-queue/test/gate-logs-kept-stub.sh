#!/usr/bin/env bash
# gate-logs-kept-stub.sh: every gate keeps its logs and what it selected, passed or not (2026-12-19: #2044 pushed with a
# selected red file and kept nothing, so proving why took a replay). The real land() runs with stage and gates stubbed:
# a READY gate and a host failure each leave a `<time>-<line>-<verdict>` folder holding tests.log, selected.files,
# floor.files, extra.files and the known reds the gate read; such a folder goes after 24 h, a refusal's after 7 days.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
L=$T/logs; mkdir -p "$L" "$T/g"
mkdir -p "$L/20261201-000000-old-refusal" "$L/20261216-000000-recent-refusal" "$L/20261217-000000-old-ready"
touch -t 202612010000 "$L/20261201-000000-old-refusal"
touch -t "$(date -v-3d +%Y%m%d%H%M 2>/dev/null || date -d '3 days ago' +%Y%m%d%H%M)" "$L/20261216-000000-recent-refusal"
touch -t "$(date -v-2d +%Y%m%d%H%M 2>/dev/null || date -d '2 days ago' +%Y%m%d%H%M)" "$L/20261217-000000-old-ready"
node "$(dirname "$LG")/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/g" --gate-logs "$L" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
run_land() { # run_land <gates rc> <FAILGATE>
  rm -rf "$T/g"/*
  LAND_SOURCE_ONLY=1 LAND_G=$T/g LANDER_GATE_LOGS=$L bash -c '
    . "$1"
    G=$2 LANDER_GATE_LOGS=$3 KR=$2/../kr.txt GRC=$4 GFAIL=$5
    echo "main abc" >"$KR"
    stage() { MEMBERS=("${MEMBER:-one}"); }
    gates() {
      echo "FAIL x.test.ts" >"$G/tests.log"; printf "a.test.ts\nx.test.ts\n" >"$G/selected.files"
      echo a.test.ts >"$G/floor.files"; echo x.test.ts >"$G/extra.files"
      FAILGATE=$GFAIL FAILLINE=x GATETIME="tests 1" TESTNOTE="" FRAMESNOTE=""; return "$GRC"
    }
    git() { echo 0123456789abcdef; }
    kr_drop_passed() { :; }; kr_reds() { :; }; gate_record() { :; }; regate_on() { return 1; }
    land one; echo END' _ "$LG" "$T/g" "$L" "$1" "$2" >"$T/out" 2>&1; [ "${STUB_DEBUG:-0}" = 1 ] && cat "$T/out"
}
run_land 0 ""
d=$(ls -d "$L"/*-one-ready 2>/dev/null | head -1)
check "a READY gate keeps a folder" '[ -n "$d" ]'
check "it holds the test log, the selection, its floor and its rest" '[ -s "$d/tests.log" ] && [ -s "$d/selected.files" ] && [ -s "$d/floor.files" ] && [ -s "$d/extra.files" ]'
check "it holds the known reds the gate read" 'grep -q "main abc" "$d/known-reds.txt"'
run_land 1 host
check "a host failure keeps a folder" 'ls -d "$L"/*-one-host >/dev/null 2>&1'
MEMBER=fix/spend-limit run_land 0 ""
check "a line named with a slash keeps one flat folder the 24 h prune can match" 'ls -d "$L"/*-fix-spend-limit-ready >/dev/null 2>&1 && [ -z "$(find "$L" -mindepth 2 -type d)" ]'
check "a passed gate's folder older than 24 h is pruned" '[ ! -e "$L/20261217-000000-old-ready" ]'
check "a refusal's folder younger than 7 days stays" '[ -d "$L/20261216-000000-recent-refusal" ]'
check "a refusal's folder older than 7 days is pruned" '[ ! -e "$L/20261201-000000-old-refusal" ]'
echo "--- $pass ok, $fail failed"
[ "$fail" = 0 ]
