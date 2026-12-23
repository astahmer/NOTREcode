#!/usr/bin/env bash
# Times the same test shard and whole typecheck N times under the current memory settings. Changes no setting.
#   measure.sh <label> [rounds]     label: before | after | back
# Holds the test queue's own start lock while it runs, so the queue starts nothing beside it. Refuses a busy host.
set -uo pipefail
label=$1 rounds=${2:-3} here=$(cd "$(dirname "$0")" && pwd); repo=$here/repo out=$here/results.tsv
queue=$HOME/.cache/notrecode/test-remote/detached
exec 9>>"$queue/drain.lock"
flock -w "${QUEUE_WAIT:-900}" 9 || { echo "refused: the test queue is still running its jobs"; exit 75; }
others() { pgrep -fc 'vitest/vitest.mjs run|tsrs|land-git.sh|tooling/typecheck/main.ts|vite build'; }
quiet() { local n; for n in $(seq 1 30); do [[ $(others) = 0 && $(awk '{print ($1<3)}' /proc/loadavg) = 1 ]] && return 0; sleep 10; done; return 1; }
quiet || { echo "refused: something else is running"; pgrep -af 'vitest/vitest.mjs run|tsrs|land-git.sh|tooling/typecheck/main.ts' | cut -c1-150; exit 75; }
stat() { awk '/^(pswpin|pswpout|compact_stall|compact_fail|thp_fault_alloc|thp_fault_fallback) /{printf "%s ",$2}' /proc/vmstat; awk '/^full/{sub("total=","",$5);print $5}' /proc/pressure/memory; }
one() { # name command...
  local name=$1 a b t0 t1 rc; shift; a=($(stat)); t0=$(date +%s%N)
  (cd "$repo" && timeout 540 "$@") >"$here/last-$name.log" 2>&1 9>&-; rc=$?
  t1=$(date +%s%N); b=($(stat)); local d=() i; for i in "${!a[@]}"; do d+=($((b[i]-a[i]))); done
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date +%FT%T)" "$label" "$name" "$rc" "$(((t1-t0)/1000000))" "$(IFS=$'\t'; echo "${d[*]}")" | tee -a "$out"
}
export CI=1 NOTRECODE_HEAVY_QUEUE=off
shard() { one "$1" node node_modules/vitest/vitest.mjs run --project unit --maxWorkers=2 --reporter=dot plugins/workspace/test packages/kernel/test; }
types() { one "$1" node tooling/typecheck/main.ts --all --no-cache --allow-local; }
echo "settings: $(cat /sys/kernel/mm/transparent_hugepage/enabled) | $(cat /sys/kernel/mm/transparent_hugepage/defrag) | swappiness $(cat /proc/sys/vm/swappiness)"
[[ -s $out ]] || printf 'at\tlabel\twhat\trc\tms\tswap_in\tswap_out\tcompact_stall\tcompact_fail\thuge_ok\thuge_no\tstall_us\n' >"$out"
shard warm-shard; types warm-types # fills the file cache; not counted
for _ in $(seq 1 "$rounds"); do shard shard; types types; done
