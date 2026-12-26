#!/usr/bin/env bash
# job-runner-stub.sh <part>: the real job-runner.sh in a home of its own, with a real git repository. `df` answers what the
# part wrote, `pnpm` only says it ran, and the programs that would touch this machine's own jobs do nothing.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(cd "$(mktemp -d)" && pwd -P) || exit 1
S=$T/h/fleet/scratch
bash "$HERE/test/ends-with-stub.sh" "$T" $$ & disown $!
# A job has a process group of its own, so the end of a stub that is cut does not reach it, and it would wait for ever.
leave() { local d p; for d in "$S"/fj/*-*; do [ -f "$d/pid" ] && [ ! -f "$d/rc" ] || continue
  p=$(cat "$d/pid"); case "$(ps -o command= -p "$p")" in *"$d"*) kill -TERM -- "-$p";; esac; done
  p=$(jobs -p); [ -z "$p" ] || kill $p 2>/dev/null; rm -rf "$T"; }
trap leave EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T/h XDG_RUNTIME_DIR=$T FJ_PROC=$T/proc FJ_QUEUE=$T/queue FJ_GATE_LOCK=$T/gate FJ_GATE_SHARDS=$T/shards GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
unset XDG_CACHE_HOME LANDER_CLONE FJ_MIN_DISK_MB VITEST_MAX_WORKERS NOTRECODE_TYPECHECK_CHECKERS
bin=$HOME/.nix-profile/bin
mkdir -p "$bin" "$S" "$T/proc/self"; echo "MemAvailable: 9000000 kB" >"$T/proc/meminfo"
printf '#!/bin/sh\necho head; echo "x x x $(cat "%s/free") x x"\n' "$T" >"$bin/df"
printf '#!/bin/sh\necho "pnpm $*"\n' >"$bin/pnpm"
printf '#!/bin/sh\necho "$*" >>"%s/boxed"\nwhile [ "${1#-}" != "$1" ]; do shift; done\nexec "$@"\n' "$T" >"$bin/systemd-run"
printf '#!/bin/sh\n' | tee "$bin/systemctl" >"$bin/taskpolicy"
chmod +x "$bin"/*
command -v flock >/dev/null && ln -s "$(command -v flock)" "$bin/flock"
cp "$HERE/job-runner.sh" "$S/fjbin"; cp "$HERE/disk.sh" "$S/disk.sh"
fj() { "$S/fjbin" "$@" 2>"$T/err"; }
room() { echo "$1" >"$T/free"; }
one=11111111-1111-4111-8111-111111111111 two=22222222-2222-4222-8222-222222222222

case ${1:-} in
floor)
  mkdir -p "$S/speed/big"; echo "thread:$one" >"$S/speed/big/.owner"; dd if=/dev/zero of="$S/speed/big/data" bs=1048576 count=5 2>/dev/null
  mkdir -p "$S/linked"; ln "$S/speed/big/data" "$S/linked/data"; dd if=/dev/zero of="$S/speed/big/own" bs=1048576 count=3 2>/dev/null
  room 20000; id=$(fj run ok -- echo hello); fj wait "$id" 20 >"$T/out"
  check "with room a job runs" 'grep -q "done rc=0" "$T/out" && grep -q hello "$T/out"'
  room 9999; out=$(fj run no -- echo never); rc=$?
  check "under 10 GB no job starts, and the answer is 75" '[ $rc = 75 ] && [ -z "$out" ] && grep -q "9999 MB of disk free, and nothing starts under 10000 MB" "$T/err"'
  check "it names the largest folder first, with its thread" 'grep " MB  /" "$T/err" | head -1 | grep -q "  3 MB  $S/speed/big  (thread:$one)"'
  check "a file with a second name counts for nobody" 'grep -q "  0 MB  $S/linked  (owner not recorded)" "$T/err"'
  room 20000; exec 5>"$S/fj/turn"; flock 5; id=$(fj run late -- echo never); room 9999; flock -u 5; exec 5>&-; fj wait "$id" 20 >"$T/out"
  check "a job that waited while the disk filled does not start either" 'grep -q "refused: the disk is nearly full" "$T/out" && ! grep -q "^never" "$T/out" && [ "$(cat "$S/fj/$id/rc")" = 75 ]'
  ;;
wait)
  room 20000; id=$(fj run held -- sh -c "until [ -e $T/go ]; do sleep 0.1; done; echo over; exit 3")
  check "a started job names the one command that ends with it" 'grep -q "fjbin wait $id, over ssh, ends with the job" "$T/err"'
  fj wait "$id" 0 >"$T/out"; rc=$?
  check "a wait that ends first says so: 75" '[ $rc = 75 ] && grep -q "Still going" "$T/err"'
  fj wait "$id" 5 | true; rc=${PIPESTATUS[0]}
  check "one whose caller is gone ends at once, not at its limit" '[ $rc = 3 ]'
  before=$(ls "$S/fj" | wc -l); answers=; for words in --help "--soon x -- true" "x true" "x --" ""; do fj run $words >"$T/out"; answers="$answers$?:$(grep -c "usage: .*NAME -- COMMAND" "$T/err") "; done
  check "an unknown option, no name or no command is answered with the usage, and queues nothing" '[ "$answers" = "2:1 2:1 2:1 2:1 2:1 " ] && [ "$(ls "$S/fj" | wc -l)" = "$before" ]'
  touch "$T/go"; fj wait "$id" >"$T/out"; rc=$?
  check "one without a limit ends with the job, and gives its exit code in words" '[ $rc = 0 ] && grep -q "done rc=3" "$T/out" && grep -q "^over" "$T/out"'
  fj wait 000000-none-1 >"$T/out"; rc=$?
  check "a job nobody knows is not waited for" '[ $rc = 2 ] && grep -q "no job 000000-none-1" "$T/err"'
  mkdir "$S/fj/000000-lost-1"; sh -c 'echo $$' >"$S/fj/000000-lost-1/pid"; echo running >"$S/fj/000000-lost-1/state"; fj wait 000000-lost-1 >"$T/out"; rc=$?
  check "nor one whose process is gone" '[ $rc = 1 ] && grep -q "process is gone" "$T/err"'
  ;;
shard)
  room 20000; mkdir "$T/shards"; : >"$T/shards/999999999"
  # This shell's number, on a file from before it started: a dead shard's number that came round.
  touch -t 202001010000 "$T/shards/$$"
  state() { cat "$S/fj/$1/state"; }
  settle() { for _ in $(seq 1 100); do [ "$(state "$1")" = running ] && return; sleep 0.1; done; return 1; }
  hold() { fj run "$1" -- sh -c "while [ ! -e $T/go ]; do sleep 0.1; done"; }
  one_job=$(hold one); settle "$one_job"; two_job=$(hold two)
  check "a marker whose shard has ended holds nothing back, also when a later process has its number" 'settle "$two_job"'
  touch "$T/go"; fj wait "$one_job" 20 >/dev/null; fj wait "$two_job" 20 >/dev/null; rm "$T/go"
  sleep 300 & shard=$!; : >"$T/shards/$shard"
  first_job=$(hold first); second_job=$(hold second)
  # One of them holds the turn, so the wait is reached and not only not yet begun.
  turn_taken() { for _ in $(seq 1 100); do flock -n "$S/fj/turn" true || break; sleep 0.1; done; sleep 2; }
  running() { cat "$S/fj/$first_job/state" "$S/fj/$second_job/state" | grep -c running; }
  turn_taken
  check "beside a shard of a gate elsewhere that is not in gate.slice no job runs" '[ "$(running)" = 0 ]'
  kill "$shard"; wait "$shard" 2>/dev/null
  check "once the shard ends the waiting jobs start, without a memory limit" 'settle "$first_job" && settle "$second_job" && ! grep -q MemoryMax "$T/boxed" 2>/dev/null'
  touch "$T/go"; fj wait "$first_job" 20 >/dev/null; fj wait "$second_job" 20 >/dev/null; rm "$T/go"
  beside=1; [ "$(uname)" = Darwin ] && beside=0
  sleep 300 & shard=$!; mkdir -p "$T/proc/$shard"; echo "0::/user.slice/gate.slice/x.scope" >"$T/proc/$shard/cgroup"; echo "MemAvailable: 9000000 kB" >"$T/proc/meminfo"; : >"$T/shards/$shard"
  first_job=$(hold first); [ $beside = 0 ] || settle "$first_job"; second_job=$(hold second); turn_taken
  check "beside one in gate.slice one job runs, under a memory limit, and none on a Mac" '[ "$(running)" = $beside ] && [ "$(cat "$T/boxed" 2>/dev/null | grep -c MemoryMax=3000M)" = $beside ]'
  kill "$shard"; wait "$shard" 2>/dev/null
  touch "$T/go"; fj wait "$first_job" 20 >/dev/null; fj wait "$second_job" 20 >/dev/null
  ;;
memory)
  # A Mac swaps and has no groups, so there a job starts and only the last check says something.
  room 20000; linux=1; [ "$(uname)" = Darwin ] && linux=0
  echo "MemAvailable: 2000000 kB" >"$T/proc/meminfo"; id=$(fj run low -- true)
  for _ in $(seq 1 100); do flock -n "$S/fj/turn" true || break; sleep 0.1; done; [ $linux = 0 ] || sleep 2
  check "with 2 GB of memory free no job starts, also when no gate runs" '[ $linux = 0 ] || [ ! -e "$S/fj/$id/start" ]'
  echo "MemAvailable: 9000000 kB" >"$T/proc/meminfo"; fj wait "$id" 20 >"$T/out"
  check "it starts once there is room, in a group that ends as a whole and before the programs of the user" 'grep -q "done rc=0" "$T/out" && { [ $linux = 0 ] || { grep -q "OOMPolicy=kill" "$T/boxed" && [ "$(cat "$T/proc/self/oom_score_adj")" = 800 ]; }; }'
  id=$(fj run killed -- sh -c 'kill -KILL $$'); fj wait "$id" 20 >"$T/out"
  check "a killed job says that this was no error of its own" 'grep -q "done rc=137 .*memory was short" "$T/out"'
  ;;
workers)
  room 20000; mkdir -p "$T/queue"
  has() { for _ in $(seq 1 100); do [ -s "$1" ] && return; sleep 0.1; done; return 1; }
  counted() { cat "$S/fj/$1/workers" 2>/dev/null; }
  # It says what it was told, then goes on until its own file is there.
  told() { local name=$1; shift; fj run "$@" "$name" -- sh -c "echo \"\${VITEST_MAX_WORKERS:-none}\" >$T/$name.told; until [ -e $T/$name.go ]; do sleep 0.1; done; : --maxWorkers=3"; }
  ended() { touch "$T/$1.go"; fj wait "$2" 20 >/dev/null; }
  place=$(. "$S/disk.sh"; full_place)
  a=$(fj run says -- echo vitest --maxWorkers=1 --maxWorkers 2); b=$(fj run silent -- true); fj wait "$a" 20 >/dev/null; fj wait "$b" 20 >/dev/null
  check "a job writes the workers its command names, and a full place when it names none" '[ "$(counted "$a")" = 2 ] && [ "$(counted "$b")" = "$place" ]'
  a=$(told free); has "$T/free.told"; b=$(told set --workers 1); has "$T/set.told"
  check "without a limit a command keeps its own number, and --workers is told to it" '[ "$(cat "$T/free.told")" = none ] && [ "$(counted "$b")" = 1 ] && [ "$(cat "$T/set.told")" = 1 ]'
  check "nor is it held to a number of cores" '! grep -qs CPUQuota "$T/boxed"'
  ended free "$a"; ended set "$b"; fj run --workers 0 none -- true >/dev/null; rc=$?
  check "--workers 0 is refused" '[ $rc = 2 ] && grep -q "from 1" "$T/err"'
  # A run of the queue has one of two workers, so the job that asks for three gets the other, and the next one waits.
  echo 'workers 2' >"$T/queue/host-limits"; mkdir -p "$T/queue/runs/r"; echo 1 >"$T/queue/runs/r/workers"; echo $$ >"$T/queue/runs/r/pid"; echo running >"$T/queue/runs/r/state"
  a=$(told part); has "$T/part.told"
  check "under a limit a job starts with what the queue's runs leave, and tells its command" '[ "$(counted "$a")" = 1 ] && [ "$(cat "$T/part.told")" = 1 ]'
  # A Mac has no groups to hold a job to its cores.
  capped=1; [ "$(uname)" = Darwin ] && capped=0
  check "there it gets two cores per worker, whatever it starts" '[ "$(cat "$T/boxed" 2>/dev/null | grep -c "CPUQuota=200%")" = $capped ]'
  check "a job does not keep the lock" 'flock -n "$T/queue/workers.lock" true'
  b=$(told next); for _ in $(seq 1 100); do flock -n "$S/fj/turn" true || break; sleep 0.1; done; sleep 2
  check "with nothing left the next job waits" '[ ! -e "$S/fj/$b/start" ] && [ "$(cat "$S/fj/$b/state")" = waiting ]'
  ended part "$a"; has "$T/next.told"
  check "it starts when a worker is free again" '[ "$(counted "$b")" = 1 ]'
  ended next "$b"
  # The queue holds the lock and starts a run before it lets go: the job counts again and finds the place taken.
  echo 'workers 1' >"$T/queue/host-limits"; echo done >"$T/queue/runs/r/state"; exec 5>>"$T/queue/workers.lock"; flock 5
  a=$(told late 5>&-); for _ in $(seq 1 100); do flock -n "$S/fj/turn" true || break; sleep 0.1; done; sleep 1
  echo running >"$T/queue/runs/r/state"; exec 5>&-; sleep 2
  check "a run that starts while the job waits for the lock keeps the place" '[ ! -e "$S/fj/$a/start" ]'
  rm "$T/queue/host-limits"; has "$T/late.told"
  check "without the limit it starts with all it asked for" '[ "$(counted "$a")" = 3 ]'
  ended late "$a"
  ;;
keeps)
  # Two runs of the queue have both workers. A job that has waited its time gets the first one that is free.
  room 20000; Q=$T/queue; mkdir -p "$Q"; echo 'workers 2' >"$Q/host-limits"; export FJ_KEEP_AFTER=0
  for r in r1 r2; do mkdir -p "$Q/runs/$r"; echo 1 >"$Q/runs/$r/workers"; echo $$ >"$Q/runs/$r/pid"; echo running >"$Q/runs/$r/state"; done
  taken() { (. "$S/disk.sh"; taken_workers "$Q" "$S/fj"); }
  marks() { ls "$Q/other-workers" 2>/dev/null | tr '\n' ' '; }
  until_ok() { for _ in $(seq 1 100); do eval "$1" && return; sleep 0.1; done; return 1; }
  a=$(FJ_KEEP_AFTER=600 fj run early -- true); sleep 2
  check "a job that has not waited its time keeps nothing" '[ -z "$(marks)" ] && [ "$(taken)" = 2 ]'
  fj stop "$a"; a=$(fj run waits -- sh -c "until [ -e $T/go ]; do sleep 0.1; done")
  until_ok '[ -n "$(marks)" ]'; pid=$(cat "$S/fj/$a/pid")
  check "one that has waited it counts one worker, under its own pid" '[ "$(marks)" = "$pid " ] && [ "$(cat "$Q/other-workers/$pid")" = 1 ] && [ "$(taken)" = 3 ]'
  b=$(fj run --first second -- true); sleep 2
  check "a second one does not count itself too" '[ "$(marks)" = "$pid " ]'
  exec 5>>"$Q/workers.lock"; flock 5; echo done >"$Q/runs/r1/state"; n=$(taken); exec 5>&-
  check "when a run ends the queue finds no free worker" '[ "$n" = 2 ]'
  until_ok '[ -e "$S/fj/$a/start" ]'
  check "the job starts with that one, and its mark is gone" '[ "$(cat "$S/fj/$a/workers")" = 1 ] && ! grep -qs . "$Q/other-workers/$pid"'
  until_ok '[ -n "$(marks)" ]'
  check "the next one that waits is counted then" '[ "$(marks)" = "$(cat "$S/fj/$b/pid") " ]'
  fj stop "$b"
  check "a job that is stopped while it waits leaves no mark" '[ -z "$(marks)" ]'
  touch "$T/go"; fj wait "$a" 20 >/dev/null
  # A gate holds the job back: the queue may use the worker meanwhile.
  echo running >"$Q/runs/r1/state"; a=$(fj run gated -- true); until_ok '[ -n "$(marks)" ]'
  mkdir -p "$T/gate"; echo $$ >"$T/gate/pid"; until_ok '[ -z "$(marks)" ]'
  check "a job that a gate holds back keeps no worker" '[ -z "$(marks)" ]'
  fj stop "$a"
  ;;
closed)
  # The file `boot` is the machine's start id: another word in it is a restart.
  room 20000; Q=$T/queue; mkdir -p "$Q"; export FJ_BOOT=$T/boot; echo first >"$T/boot"
  opened_for() { printf 'workers 2\nboot %s\n' "$1" >"$Q/host-limits"; }
  opened_for first; id=$(fj run open -- true); said=$(cat "$T/err"); fj wait "$id" 20 >"$T/out"
  check "on a host opened for this start a job runs, and nothing is said" 'grep -q "done rc=0" "$T/out" && ! grep -q closed <<<"$said"'
  echo second >"$T/boot"; id=$(fj run --first shut -- true); said=$(cat "$T/err"); fj wait "$id" 3 >"$T/out"; rc=$?
  check "after a restart no job starts, not even the first lane" '[ $rc = 75 ] && [ ! -e "$S/fj/$id/start" ] && [ "$(cat "$S/fj/$id/state")" = waiting ]'
  check "run and wait say since when the host is closed" 'grep -q "closed (it restarted at 20" <<<"$said" && grep -q "closed (it restarted at 20" "$T/err"'
  opened_for second; fj wait "$id" 20 >"$T/out"
  check "opened again, the job that waited starts" 'grep -q "done rc=0" "$T/out"'
  echo 'free-disk 30000 /' >"$Q/host-limits"; id=$(fj run short -- true); said=$(cat "$T/err"); fj wait "$id" 3 >"$T/out"; rc=$?
  check "a disk under the limit of its line holds a job too, and run says which" '[ $rc = 75 ] && [ ! -e "$S/fj/$id/start" ] && grep -q "closed (/ has 20000 MB free of the 30000 MB it must keep)" <<<"$said"'
  room 30000; fj wait "$id" 20 >"$T/out"
  check "with that room again the job starts" 'grep -q "done rc=0" "$T/out"'
  ;;
outlives)
  # A process in a session of its own, as a typecheck has: the end of the job's process group does not reach it.
  room 20000; export OWN_NODE; OWN_NODE=$(command -v node)
  cat >"$T/own.sh" <<'E'
perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec @ARGV' "$OWN_NODE" -e 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)' "$1" </dev/null >/dev/null 2>&1
until [ -s "$1" ]; do sleep 0.1; done
[ -z "$2" ] || sleep 60
E
  written() { for _ in $(seq 1 100); do [ -s "$1" ] && return; sleep 0.1; done; return 1; }
  ended() { [ -s "$1" ] || return 1; for _ in $(seq 1 100); do kill -0 "$(cat "$1")" 2>/dev/null || return 0; sleep 0.1; done; kill "$(cat "$1")"; return 1; }
  id=$(fj run kept -- bash "$T/own.sh" "$T/kept" ""); fj wait "$id" 20 >/dev/null
  id=$(fj run --max 2 cut -- bash "$T/own.sh" "$T/cut" hold); fj wait "$id" 40 >/dev/null
  check "a job cut at its time limit ends the process it started in a session of its own" '[ "$(cat "$S/fj/$id/rc")" = 124 ] && ended "$T/cut"'
  id=$(fj run stopped -- bash "$T/own.sh" "$T/stopped" hold); written "$T/stopped"; fj stop "$id"
  check "so does a stopped one" 'ended "$T/stopped"'
  check "what a job that ended by itself left running, a server for the next jobs, stays" 'kill -0 "$(cat "$T/kept")"'
  kill "$(cat "$T/kept")"
  ;;
held)
  # Only for the part below: one job that runs and one that waits for it, held until this stub is cut.
  room 20000; fj run runs -- sh -c "echo \$\$ >$T/inner; while :; do sleep 0.1; done" >/dev/null
  until [ -s "$T/inner" ]; do sleep 0.1; done
  fj run --alone waits -- true >/dev/null; until [ "$(cat "$S"/fj/*-waits-*/pid 2>/dev/null)" ]; do sleep 0.1; done
  echo "$(cat "$S"/fj/*-*/pid "$T/inner" | xargs)" >"$2"; while :; do sleep 0.1; done
  ;;
cut)
  bash "$0" held "$T/held" >/dev/null & stub=$!
  for _ in $(seq 1 200); do [ -s "$T/held" ] && break; sleep 0.1; done; left=$(cat "$T/held")
  check "the stub had two jobs and what one of them runs" '[ "$(echo $left | wc -w)" -eq 3 ] && kill -0 $left'
  kill "$stub"; wait "$stub" 2>/dev/null
  gone() { local p; for _ in $(seq 1 100); do for p in $left; do kill -0 "$p" 2>/dev/null && { sleep 0.1; continue 2; }; done; return 0; done; return 1; }
  check "a stub that is cut leaves none of them running" gone
  for p in $left; do kill -KILL "$p" 2>/dev/null; done
  ;;
checkout)
  room 20000
  git init -q -b main "$T/origin"; cd "$T/origin" || exit 1; echo one >file; git add file; git commit -qm one; first=$(git rev-parse HEAD)
  git clone -q "$T/origin" "$HOME/clone"; echo two >file; git commit -qam two
  fj checkout $one main >/dev/null; rc=$?
  check "a host without a clone to share says which setting names one" '[ $rc = 78 ] && grep -q "LANDER_CLONE" "$T/err"'
  mkdir -p "$HOME/.config/notrecode"; echo "LANDER_CLONE=$HOME/clone" >"$HOME/.config/notrecode/lander.conf"
  out=$(fj checkout thread:$one main); dir=$(echo "$out" | head -1); fj wait "$(echo "$out" | tail -1)" 20 >"$T/out"
  check "the first checkout has the asked revision and its owner, and is clean" '[ "$(cat "$dir/file")" = two ] && [ "$(cat "$dir/.owner")" = "thread:$one" ] && [ -z "$(git -C "$dir" status --porcelain)" ]'
  linked=1; [ "$(uname)" = Darwin ] && linked=0
  check "its packages are second names of the store, and clones on a Mac" 'grep -q "pnpm install --frozen-lockfile" "$T/out" && [ "$(grep -c -e "--package-import-method=hardlink" "$T/out")" = $linked ]'
  again=$(fj checkout $one "$first" | head -1)
  check "the thread's next checkout is the same folder at the other revision" '[ "$again" = "$dir" ] && [ "$(cat "$dir/file")" = one ]'
  fj wait "$(ls -t "$S/fj" | grep install | head -1)" 20 >/dev/null
  echo edit >"$dir/file"; fj checkout $one main >/dev/null; rc=$?
  check "unsaved edits stay" '[ $rc = 1 ] && [ "$(cat "$dir/file")" = edit ] && grep -q "unsaved edits.*--more" "$T/err"'
  more=$(fj checkout --more $one main | head -1); other=$(fj checkout $two main | head -1)
  check "another checkout, of this thread or the next, shares every commit" '[ "$more" != "$dir" ] && [ "$other" != "$more" ] && [ -f "$more/.git" ] && [ -f "$other/.git" ] && [ "$(cat "$more/file" "$other/file")" = "two
two" ]'
  id=$(cd "$more" && fj run write -- sh -c "echo planted >>file"); fj wait "$id" 20 >/dev/null
  check "a run that writes into a tracked file in place changes its own checkout only" '[ "$(cat "$more/file")" = "two
planted" ] && [ "$(cat "$other/file")" = two ] && [ "$(cat "$dir/file")" = edit ] && [ "$(cat "$HOME/clone/file")" = one ]'
  git -C "$more" checkout -q file
  git -C "$dir" checkout -q file; ids=$(cd "$dir" && fj run hold -- sh -c "while [ ! -e $T/go ]; do sleep 0.1; done")
  for _ in $(seq 1 100); do [ "$(cat "$S/fj/$ids/state")" = running ] && break; sleep 0.1; done
  fj checkout $one main "$(basename "$dir")" >/dev/null; rc=$?
  check "a checkout a job uses is not moved" '[ $rc = 1 ] && grep -q "job $ids uses $dir" "$T/err" && [ "$(cat "$dir/file")" = one ]'
  free=$(fj checkout $one "$first" | head -1); touch "$T/go"
  check "of two checkouts the free one is moved" '[ "$free" = "$more" ] && [ "$(cat "$more/file")" = one ]'
  room 9999; fj checkout --more $two main >/dev/null; rc=$?
  check "under 10 GB no checkout is made" '[ $rc = 75 ] && [ ! -e "$S/speed/22222222-2" ]'
  for id in $(ls "$S/fj" | grep '^[0-9]*-'); do fj wait "$id" 20 >/dev/null; done
  ;;
esac
echo "pass=$pass fail=$fail"; [ $fail = 0 ]
