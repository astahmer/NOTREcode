#!/usr/bin/env bash
# host-death-stub.sh [<land-git.sh>|-]: a gate asks once whether the host killed a red step, and asks again when the step
# has run again. The wait beside the tests asked every pass: one gate started Node 114 times for the same lint log, 70 s
# of run time beside its tests (cachyos, 2026-12-23). Runs land-git.sh's own functions on steps it runs here; the one
# replaced is `lander`, which notes its call and then answers as ever, or ends with $CRASH as a process that died does.
set -u
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$SETUPDIR/land-git.sh
export REAL_NODE; REAL_NODE=$(command -v node)
. "$SETUPDIR/test/warm-lander.sh"
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$T/bin" "$T/gates" "$T/x/map"
warm_lander_start "$T/lander" || exit 1
(warm_lander "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/work" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
fake_timeout "$T/bin" "$LG" || exit 1
git init -q -b main "$T/work" && cd "$T/work" && echo 'export const a = 1' >gen.ts && git add -A && git commit -qm base || exit 1
PATH=$T/bin:$PATH LAND_SOURCE_ONLY=1 LAND_W=$T/work LAND_G=$T/gates . "$LG"
set +e
lander_quick
eval "real_$(declare -f lander)"
lander() { printf '%s\n' "$*" >>"$T/calls"; [ -z "${CRASH:-}" ] || return "$CRASH"; real_lander "$@"; }
eval "$(grep -E '^  g\(\) \{' "$LG")" # gates() defines it
asked() { grep -c "^host-death $1 " "$T/calls"; }
# What a step prints: a red of its own code, a tool the kernel killed, or nothing. `cached` hands it to `now`, the next answer.
own() { echo "src/a.ts(1,1): error TS2322"; return 1; }
killed() { echo "PlatformError: Unknown: tsrs, signal: 'SIGKILL'"; return 1; }
cached() { "$(cat "$T/now")"; }
passes() { local n; for n in 1 2 3 4 5; do "$@" || return 1; done; } # five passes of the wait, each with the same answer
: >"$T/calls"

g_now lint own; g_now typecheck killed
check "a red of the step's own code is one on every pass" 'passes floor_static_red'
check "a killed step is one on every pass" 'passes host_death typecheck'
check "each was asked once" '[ "$(asked lint)" = 1 ] && [ "$(asked typecheck)" = 1 ]'

# On a host out of memory the question's own process dies too: 137 from the kernel, 134 from Node's heap, 1 from a throw.
: >"$T/calls"; g_now lint own; early=0
for c in 137 134 1; do CRASH=$c; floor_static_red && early=1; done; CRASH=""
check "a question that crashed says nothing of the line, and is asked again until it is answered" \
  '[ "$early" = 0 ] && passes floor_static_red && [ "$(asked lint)" = 4 ]'

: >"$T/calls"; echo own >"$T/now"; g_now typecheck cached; echo killed >"$T/now"
g_now typecheck killed; passes host_death typecheck
printf '%s\n' cached >"$G/typecheck.cmd"; echo own >"$T/now"; host_retry typecheck 2>/dev/null
check "the retry that is red by itself is asked about again, once" '! host_death typecheck && ! host_death typecheck && [ "$(asked typecheck)" = 2 ]'

# 2026-12-24: four gates ran their unit step twice, and no record said so or kept the first run's times.
echo own >"$T/now"; g_now tests cached; echo first >"$G/phases.tsv"; echo true >"$T/now"; host_retry tests 2>/dev/null
check "a unit step run again keeps the first run's phases and says who ended it" \
  '[ "$(cat "$G/phases.first.tsv")" = first ] && [ ! -f "$G/phases.tsv" ] && grep -q "^gate: tests was killed by the host" "$G/host.retries"'
check "both go into the kept folder of the gate" 'case " $GATE_KEEP_FILES " in *" phases.first.tsv host.retries "*) ;; *) false ;; esac'

# The repair's typecheck: red before by the code's fault and asked about, killed when it runs again, then green.
echo own >"$T/now"; g_now typecheck cached; host_death typecheck
: >"$T/calls"; echo 'export const a = 2' >gen.ts; git commit -qam repair; DERIVEDNOTE=""
echo killed >"$T/now"; derived_typecheck HEAD~1
wait "$!" # not a bare `wait`: bash 5.2 also waits for the warm process behind fd 9, which ends with this stub
check "the typecheck of the repaired tree ran again" '[ -s "$G/typecheck.derived" ] && [ "$(cat "$G/typecheck.rc")" = 1 ] && grep -q SIGKILL "$G/typecheck.log"'
echo true >"$T/now"; derived_typecheck_end 2>/dev/null
check "its kill is asked about anew and retried" '[ "$(asked typecheck)" = 1 ] && [ "$(cat "$G/typecheck.rc")" = 0 ]'
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
