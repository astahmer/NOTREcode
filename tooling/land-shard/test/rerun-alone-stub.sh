#!/usr/bin/env bash
# rerun-alone-stub.sh [<land-git.sh>|-] [<part>...]: drives tooling/land-shard/rerun-alone.ts and the lander's own `triage` (sourced
# with LAND_SOURCE_ONLY=1) against a scratch fleet: `ssh`, `rsync` and `pnpm` are stubs on PATH, each host a directory
# with its load, and vitest's answer per host and file comes from a rules file. The lander tries first, but a failure it
# alone sees must not refuse: a test that passes on the least-loaded other host is a flake, one that fails on two hosts is
# new red, and the verdict line says where it reran.
# The parts share nothing, so the test runs them side by side; without one all run. One process answers rerun-alone.ts
# (warm-lander.sh), but for case 1b, the part `config` and the triage of line-y, which start it as the lander does.
set -u
PARTS=" ${*:2} "; want() { [ "$PARTS" = "  " ] || case "$PARTS" in *" $1 "*) ;; *) return 1 ;; esac; }
HERE=$(cd "$(dirname "$0")/.." && pwd)
RA=$HERE/rerun-alone.ts
export REAL_NODE; REAL_NODE=$(command -v node)
. "$HERE/../land-queue/test/warm-lander.sh"
LG=${1:--}; [ "$LG" = - ] && LG=$HERE/../land-queue/land-git.sh
LG=$(cd "$(dirname "$LG")" && pwd)/$(basename "$LG")
S=$(mktemp -d "${TMPDIR:-/tmp}/rerun-alone.XXXXXX"); trap 'rm -rf "$S"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
unset FAKE_HOST
# A Mac in French writes its load 13,92.
export LANG=fr_FR.UTF-8; unset LC_ALL LC_NUMERIC
mkdir -p "$S/bin" "$S/hosts" "$S/tree"
export FAKE_ROOT=$S SHARD_HOSTS_FILE=$S/hosts.tsv SHARD_REMOTE_ROOT=fleet/ci

cat >"$S/bin/ssh" <<'EOF'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case $1 in -n) shift ;; -o | -p) shift 2 ;; *) break ;; esac; done
target=$1; shift; home=$FAKE_ROOT/hosts/$target
[ -f "$home/load" ] || exit 255
case "$*" in *loadavg*) echo "$(cat "$home/load") 20"; exit 0 ;; esac
# Its own process group (set -m), as on a real host: killing the client's group reaches nothing over there.
lacks=""; [ -f "$home/lacks" ] && lacks="command() { [ \"\$2\" = $(cat "$home/lacks") ] && return 1; builtin command \"\$@\"; }; "
cd "$home" && set -m && { FAKE_HOST=$(cat "$home/name") HOME=$home bash -c "$lacks$*" & } && wait $!
EOF
cat >"$S/bin/rsync" <<'EOF'
#!/usr/bin/env bash
args=(); while [ $# -gt 0 ]; do case $1 in -e | --exclude) shift 2 ;; -*) shift ;; *) args+=("$1"); shift ;; esac; done
src=${args[0]}; dest=${args[1]}
case $dest in *:*) t=${dest%%:*}; [ -f "$FAKE_ROOT/hosts/$t/load" ] || exit 255; dest=$FAKE_ROOT/hosts/$t/${dest#*:} ;; esac
echo "$dest" >>"$FAKE_ROOT/rsyncs"
mkdir -p "$dest" && cp -Rf "$src"/. "$dest"/
EOF
cat >"$S/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
host=${FAKE_HOST:-local}
[ "$1" = install ] && { while [ -e "$FAKE_ROOT/hangs-$host" ]; do sleep 0.1; done; exit 0; }
files=()
[ -e "$FAKE_ROOT/dies-$host" ] && { echo "Killed"; exit 137; }; for a in "$@"; do case $a in *.test.ts) files+=("$a") ;; esac; done
echo "$host ${files[*]}" >>"$FAKE_ROOT/calls"
[ -e "$FAKE_ROOT/runs-forever-$host" ] && { echo $$ >"$FAKE_ROOT/forever.pid"; while :; do sleep 0.2; done; }
reds=()
for f in "${files[@]}"; do
  if grep -qxF "$host $f" "$FAKE_ROOT/rules" 2>/dev/null; then echo " ❯ |unit| $f (1 test | 1 failed) 3ms"; reds+=("$f"); else echo " ✓ |unit| $f (1 test) 3ms"; fi
done
red=${#reds[@]}
# vitest names a red only in its failure summary, opened by the header the lander's parser reads.
[ "$red" = 0 ] || { echo "⎯⎯⎯ Failed Tests $red ⎯⎯⎯"; for f in "${reds[@]}"; do echo " FAIL  |unit| $f > it works"; done; }
echo " Test Files  $red failed | $((${#files[@]} - red)) passed (${#files[@]})"
# The JSON report: a file of `skips` has a test this host skips, whatever the rules say of the file.
report=""; for a in "$@"; do case $a in --outputFile.json=*) report=${a#*=} ;; esac; done
[ -z "$report" ] || for f in "${files[@]}"; do
  status=passed; grep -qxF "$host $f" "$FAKE_ROOT/skips" 2>/dev/null && status=skipped
  echo "{\"name\":\"$PWD/$f\",\"assertionResults\":[{\"ancestorTitles\":[],\"title\":\"it works\",\"status\":\"$status\"}]}"
done | paste -sd, - | sed 's/^/{"testResults":[/; s/$/]}/' >"$report"
[ "$red" = 0 ]
EOF
# The stub's "remote" shells run here: a macOS host has no coreutils `timeout`, which every Linux fleet host has.
command -v timeout >/dev/null || printf '#!/usr/bin/env bash\nshift\nexec "$@"\n' >"$S/bin/timeout"
chmod +x "$S/bin/"*
export PATH=$S/bin:$PATH
host() { mkdir -p "$S/hosts/$2"; echo "$1" >"$S/hosts/$2/name"; [ -n "${3:-}" ] && echo "$3" >"$S/hosts/$2/load"; }
host wsl-box wsl-box@wsl-box 2; host build-box me@build-box 1
printf '# name target port cores max-workers speed\nm1 local 22 10 4 4.8\nwsl-box wsl-box@wsl-box 2222 16 8 1.2\nbuild-box me@build-box 22 12 10 1.0\n' >"$S/hosts.tsv"
printf 'm1 local 22 10 4 4.8\n' >"$S/hosts-local.tsv"
until_ok() { local n=$(($1 * 10)); while [ "$n" -gt 0 ]; do eval "$2" && return 0; sleep 0.1; n=$((n - 1)); done; return 1; }
warm_lander_start "$S/warm" || exit 1
node() { if warm_file "$1"; then (warm_lander "$@"); else command node "$@"; fi; }

if want alone; then
# 1. A file red only on the loaded lander passes on the least-loaded other host (build-box, 1/12) and runs nowhere else.
echo "local a.test.ts" >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r1.log" a.test.ts); rc=$?
check "a lander-only failure passes alone: exit 0" '[ "$rc" = 0 ]'
check "it reran here, then on the least-loaded other host, build-box" '[ "$out" = "RERAN m1,build-box" ]'
check "wsl-box ran nothing" '! grep -q "^wsl-box" "$S/calls"'
check "the answer log names no failing test" '! grep -q FAIL "$S/r1.log"'
echo pnpm >"$S/hosts/me@build-box/lacks"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r1b.log" a.test.ts); rm "$S/hosts/me@build-box/lacks"
check "a host without a needed program is named with it, and the next one answers" 'grep -q "^RERAN m1,wsl-box (build-box has no pnpm on its PATH)" <<<"$out" && ! grep -q "^build-box" "$S/calls"'

# 1b. A file that passes here alone waits for no other host: build-box's install never ends in this case. A real start:
# a success ends by itself only when nothing holds the process, which an answer from the test's process cannot show.
: >"$S/rules"; : >"$S/calls"; touch "$S/hangs-build-box"
out=$("$REAL_NODE" "$RA" "$S/tree" "$S/r1b.log" a.test.ts); rc=$?
rm "$S/hangs-build-box"
check "a pass here ends the rerun without another host" '[ "$rc" = 0 ] && [ "$out" = "RERAN m1" ] && [ "$(cat "$S/calls")" = "local a.test.ts" ]'

# 2. A file red everywhere fails on two hosts; the second try runs only what the first left red.
printf 'build-box b.test.ts\nwsl-box b.test.ts\nlocal b.test.ts\n' >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r2.log" a.test.ts b.test.ts); rc=$?
check "red on every try: exit 1" '[ "$rc" = 1 ]'
check "two tries, on two hosts" '[ "$out" = "RERAN m1,build-box" ]'
check "the second try ran only the file still red" 'grep -qx "build-box b.test.ts" "$S/calls"'
check "the answer names the test red on both" 'grep -q "FAIL  |unit| b.test.ts > it works" "$S/r2.log"'
fi

if want hosts; then
# 3. An unreachable host is skipped, not counted as a try.
rm "$S/hosts/me@build-box/load"; echo "local a.test.ts" >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r3.log" a.test.ts); rc=$?
check "build-box unreachable: wsl-box reruns it" '[ "$rc" = 0 ] && echo "$out" | grep -q "^RERAN m1,wsl-box (skip build-box unreachable)"'
# 3b. A lander whose run dies is no try either: two other hosts must both see the red.
host build-box me@build-box 1; touch "$S/dies-local"; printf 'build-box a.test.ts\n' >"$S/rules"
out=$(node "$RA" "$S/tree" "$S/r3b.log" a.test.ts); rc=$?
rm "$S/dies-local" "$S/hosts/me@build-box/load"
check "a run here that dies is no try: the next two hosts decide" '[ "$rc" = 0 ] && echo "$out" | grep -q "^RERAN build-box,wsl-box (m1 gave no summary"'

# 4. No host completes a run: exit 75 and a log naming no test, so the caller keeps every failure.
rm "$S/hosts/wsl-box@wsl-box/load"
touch "$S/dies-local"
out=$(SHARD_HOSTS_FILE=$S/hosts-local.tsv node "$RA" "$S/tree" "$S/r4.log" a.test.ts); rc=$?
rm "$S/dies-local"
check "no completed run: exit 75" '[ "$rc" = 75 ]'
check "and the log names no test" '! grep -q FAIL "$S/r4.log"'
fi

if want skips; then
# 4a. A test this host skips is not answered by its green file here (2026-12-23: a red only cascade can have passed "alone"
# on m1, where the case is skipped, and the gate called it a flake).
printf 'a.test.ts > it works\nb.test.ts > it works\n' >"$S/ids"; export RERUN_RED_IDS=$S/ids
echo "local a.test.ts" >"$S/skips"; echo "build-box a.test.ts" >"$S/rules"; : >"$S/calls"
RERUN_TRIES=1 node "$RA" "$S/tree" "$S/r5.log" a.test.ts b.test.ts >"$S/r5.out"; rc=$?
check "a red this host skips is asked elsewhere, and is red when it fails there" '[ "$rc" = 1 ] && grep -qx "build-box a.test.ts" "$S/calls" && grep -q "FAIL  |unit| a.test.ts > it works" "$S/r5.log" && ! grep -q "FAIL.*b.test.ts" "$S/r5.log"'
: >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r6.log" a.test.ts b.test.ts); rc=$?
check "it is a flake when it passes on a host that runs it" '[ "$rc" = 0 ] && [ "$out" = "RERAN m1,build-box" ] && ! grep -q FAIL "$S/r6.log"'
out=$(SHARD_HOSTS_FILE=$S/hosts-local.tsv node "$RA" "$S/tree" "$S/r7.log" a.test.ts b.test.ts); rc=$?
check "no host that runs it answers: it stays red and the note says why" '[ "$rc" = 1 ] && [ "$out" = "RERAN m1 (skipped on m1, still red: a.test.ts)" ] && grep -q "FAIL  |unit| a.test.ts > it works" "$S/r7.log" && ! grep -q "FAIL.*b.test.ts" "$S/r7.log"'
fi

if want shards; then
# 4b. While the gate's shards run, their folder is theirs: nothing is shipped there, and a host counts once its shard runs.
shipped() { grep -qs . "$S/rsyncs"; }
beside() { : >"$S/calls"; rm -rf "$S/shards" "$S/over" "$S/rsyncs" "$S/ans"; mkdir -p "$S/shards"; printf 'local a.test.ts\nbuild-box a.test.ts\n' >"$S/rules"
  ( RERUN_SHARDS=$S/shards RERUN_SHARDS_OVER=$S/over RERUN_SHARDS_WAIT=${WAIT:-120} node "$RA" "$S/tree" "$S/r4b.log" a.test.ts >"$S/ans.tmp"; mv "$S/ans.tmp" "$S/ans" ) & }
# The gate shipped the tree to its shards' folders before they started.
printf 'local a.test.ts\nbuild-box a.test.ts\n' >"$S/rules"; node "$RA" "$S/tree" "$S/r4b.log" a.test.ts >/dev/null
echo "wsl-box a.test.ts" >>"$S/rules"; mv "$S/hosts/me@build-box/load" "$S/load"; node "$RA" "$S/tree" "$S/r4b.log" a.test.ts >/dev/null; mv "$S/load" "$S/hosts/me@build-box/load"
beside; until_ok 20 'grep -q "^local" "$S/calls"'
check "a shard still installing: nothing is shipped into its folder and no answer yet" '! shipped && [ ! -e "$S/ans" ]'
printf 'Progress: done\n' >"$S/shards/build-box.log"; printf '\n\033[1m\033[46m RUN \033[49m\033[22m v5 fleet\n' >"$S/shards/build-box.log.batch"
check "its shard runs: the second try goes there, still shipping nothing" 'until_ok 20 "[ -e $S/ans ]" && [ "$(cat "$S/ans")" = "RERAN m1,build-box" ] && ! shipped'
beside; until_ok 20 'grep -q "^local" "$S/calls"'; : >"$S/over"
check "the tests step ended without a shard there: the tree is shipped as always" 'until_ok 20 "[ -e $S/ans ]" && [ "$(cat "$S/ans")" = "RERAN m1,build-box" ] && shipped'
# The wait ends without the tests step: a dead shard's host is no try, another host or this one answers.
beside; : >"$S/shards/build-box.failed"; until_ok 20 'grep -q "^local" "$S/calls"'
check "one shard failed, the other still installs: no answer yet" '! shipped && [ ! -e "$S/ans" ]'
printf ' RUN  v5\n' >"$S/shards/wsl-box.log"; printf 'local a.test.ts\nwsl-box a.test.ts\n' >"$S/rules"
check "the second try goes to the host whose shard runs" 'until_ok 20 "[ -e $S/ans ]" && [ "$(cat "$S/ans")" = "RERAN m1,wsl-box" ] && ! shipped'
beside; : >"$S/shards/build-box.failed"; : >"$S/shards/wsl-box.failed"
check "every shard failed: the second try runs here, nothing is shipped" 'until_ok 20 "[ -e $S/ans ]" && grep -qx "RERAN m1,m1.*" "$S/ans" && ! shipped'
WAIT=1; beside; unset WAIT
check "a shard that shows no test in time holds nothing: the second try runs here" 'until_ok 20 "[ -e $S/ans ]" && grep -qx "RERAN m1,m1.*" "$S/ans" && ! shipped'
fi

if want killed; then
# 4c. A killed ssh client ends the run it started over there, which would hold the folder the next gate ships to.
echo "local a.test.ts" >"$S/rules"; touch "$S/runs-forever-build-box"
node "$RA" "$S/tree" "$S/r4c.log" a.test.ts >/dev/null 2>&1 & ra=$!
until_ok 20 '[ -s "$S/forever.pid" ]'
over_there=$(cat "$S/forever.pid"); client=$(pgrep -f "$S/bin/ssh .*vitest run" | head -1)
check "the run is alive while its client is" '[ -n "$client" ] && kill -0 "$over_there"'
kill -KILL "$client"
check "it ends once the client is gone" 'until_ok 20 "! kill -0 $over_there 2>/dev/null"'
rm -f "$S/runs-forever-build-box"; wait "$ra"
# The run's first process ends first, which must not stop the sweep before the others: Vitest's workers would live on.
# Straight on withClient: under `timeout`, which passes TERM to its whole group, the case would hide that.
kids_cmd=$(node --input-type=module -e "import { Runner } from '$HERE/runner.ts'; console.log(Runner.withClient(process.argv[1]))" \
  'bash -c '"'"'for i in $(seq 60); do sleep 97 & echo $!; done >"$S/kids.tmp"; mv "$S/kids.tmp" "$S/kids"; wait'"'")
export S
bash -c 'set -m; { bash -c "$0" & } && wait $!' "$kids_cmd" & client=$!
until_ok 20 '[ -s "$S/kids" ]'; kill -KILL "$client"
kids_left() { local p n=0; while read -r p; do kill -0 "$p" 2>/dev/null && n=$((n + 1)); done <"$S/kids"; echo "$n"; }
check "none of a run's 60 children outlives the client" '[ "$(grep -c . "$S/kids")" = 60 ] && until_ok 5 "[ \"\$(kids_left)\" = 0 ]"'
xargs kill -TERM <"$S/kids" 2>/dev/null
fi

if want triage; then
# 5. The lander's triage: a flake passes, a real red refuses, and both say where they reran.
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$S/origin.git"; git init -q -b main "$S/w" && cd "$S/w" || exit 1
touch a.test.ts b.test.ts && git add -A && git commit -qm base && git remote add origin "$S/origin.git" && git push -q origin main && git fetch -q origin
node "$(dirname "$LG")/setup-lander.ts" --config "$S/lander.conf" --clone "$S/w" --wt "$S/w" --main-wt "$S/main" --gates "$S/g" \
  --gate-logs "$S/logs" --test-map "$S/map" --known-reds "$S/home/fleet/known-reds.txt" --flakes "$S/home/fleet/flakes.txt" \
  --gates-file "$S/gates.jsonl" --shard-hosts "$S/hosts.tsv" --shard-remote-root fleet/ci >/dev/null
export LANDER_CONFIG=$S/lander.conf
mkdir -p "$S/home/fleet"; printf 'main %s now\nchecked *\n' "$(git rev-parse origin/main)" >"$S/home/fleet/known-reds.txt"
# Each triage has its own fleet (`$S/<line>`) and gate folder, so the two run side by side; they share the lander's flake record.
triage_run() { # triage_run <line> <rules> → TESTNOTE / rc / new / flakes
  local root=$S/$1 g=$S/$1/g
  mkdir -p "$g" && cp -R "$S/hosts" "$root/" && printf '%s' "$2" >"$root/rules"
  printf '⎯⎯⎯ Failed Tests 2 ⎯⎯⎯\n FAIL  |unit| a.test.ts > it works\n FAIL  |unit| b.test.ts > it works\n Test Files  2 failed (2)\n' >"$g/tests.log"; echo 1 >"$g/tests.rc"
  FAKE_ROOT=$root HOME=$S/home LAND_SOURCE_ONLY=1 LAND_G=$g LAND_RERUN_ALONE=$RA LAND_KNOWN_FLAKES=off bash -c ". '$LG'; [ $1 = line-y ] || { . '$HERE/../land-queue/test/warm-lander.sh'; lander_quick; }; MEMBERS=($1); TESTNOTE=''; triage tests >/dev/null; echo \"NOTE=\$TESTNOTE\"; echo \"RC=\$(cat \$G/tests.rc)\"; echo \"LINE=\$(lander red-line tests \$G)\"" >"$root/out" 2>&1
}
mkdir -p "$S/line-z"; echo "local a.test.ts" >"$S/line-z/skips"
pids=()
triage_run line-z $'build-box a.test.ts\nwsl-box a.test.ts\n' & pids+=($!)
triage_run line-x $'local a.test.ts\nlocal b.test.ts\n' & pids+=($!)
triage_run line-w '' & pids+=($!)
triage_run line-y $'local a.test.ts\nlocal b.test.ts\nbuild-box b.test.ts\n' & pids+=($!)
wait "${pids[@]}"
out=$(cat "$S/line-x/out")
check "lander-only failures pass the gate" 'echo "$out" | grep -qx "RC=0"'
check "the verdict note names the host they are red on" 'echo "$out" | grep -q "tests: HOST RED 2 fails alone on m1, passes on build-box"'
check "a host's red is never written down as a flake" '! grep -q "line=line-x" "$S/home/fleet/flakes.txt"'
out=$(cat "$S/line-w/out")
check "failures that pass alone here are flakes, and pass the gate" 'echo "$out" | grep -qx "RC=0"'
check "the verdict note says where they passed alone" 'echo "$out" | grep -q "tests: FLAKY 2 passed alone on m1 "'
check "the flakes are written down" '[ "$(grep -c "line=line-w" "$S/home/fleet/flakes.txt")" = 2 ]'
out=$(cat "$S/line-y/out")
check "a test red on both rerun hosts keeps the gate red" 'echo "$out" | grep -qx "RC=1"'
check "only that test is new red" '[ "$(cat "$S/line-y/g/tests.new")" = "b.test.ts > it works" ]'
check "a red the lander only skips keeps the gate red" 'grep -qx "RC=1" "$S/line-z/out" && [ "$(cat "$S/line-z/g/tests.new")" = "a.test.ts > it works" ]'
check "the refusal can name both rerun hosts" 'echo "$out" | grep -q "^LINE=.*reran alone on m1,build-box"'
fi

if want config; then
# Without a config, both helpers stop as a host failure that names setup-lander.ts, never a guessed home folder.
out=$(env -u SHARD_HOSTS_FILE -u SHARD_REMOTE_ROOT -u LANDER_CONFIG "$REAL_NODE" "$RA" "$S/tree" "$S/r9.log" a.test.ts); rc=$?
check "rerun-alone without a hosts file: rc 75, names setup-lander.ts" '[ $rc = 75 ] && echo "$out" | grep -q "RERAN none (missing config: .*setup-lander.ts"'
out=$(env -u SHARD_REMOTE_ROOT -u LANDER_CONFIG "$REAL_NODE" "$RA" "$S/tree" "$S/r10.log" a.test.ts); rc=$?
check "rerun-alone with a remote host and no remote root: rc 75" '[ $rc = 75 ] && echo "$out" | grep -q "no SHARD_REMOTE_ROOT"'
env -u SHARD_HOSTS_FILE -u SHARD_REMOTE_ROOT -u LANDER_CONFIG node "$HERE/shard-unit.ts" "$S/tree" "$S/su" >/dev/null 2>&1; rc=$?
check "shard-unit without a config: rc 75 and the note names setup-lander.ts" '[ $rc = 75 ] && grep -q "missing config: no SHARD_HOSTS_FILE.*setup-lander.ts" "$S/su/shards.note"'
fi

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
