#!/usr/bin/env bash
# fj: detached fleet jobs that wait their turn and are never cut by the caller's own time limit.
#   fj run [--alone|--first] [--max SECONDS] [--workers N] NAME -- COMMAND...   prints the job id at once
#   fj wait ID [SECONDS]    wait until it has ended, SECONDS at most (default 3600: a dropped connection is not noticed by every
#                           client), print state and the log's end: 0 ended, 75 still going, 1 its process is gone, 2 no such job
#   fj log ID | fj ls | fj stop ID
#   fj checkout [--more] THREAD REVISION [FOLDER]   a free checkout of the thread on this host, moved to REVISION; made when it has none.
#                           --more adds another one. FOLDER is a name under ~/fleet/scratch/speed (default: the thread's first 8 characters).
# Installed as ~/fleet/scratch/fjbin with disk.sh next to it (README.md has the command). Under 10 GB of free disk no job
# starts and no checkout is made: `run` ends with 75 and says who holds the space.
# Three jobs run together (two on a Mac), a --first job counted among them; --alone runs with no
# other fj job (for timings), once no ordinary job waits. --first is the landing lead's lane: it passes every waiting job, one at a time, and waits
# only for a gate and an --alone run. Default cap 600 s once started.
# No job starts beside a landing gate (its own, or files a gate elsewhere sent here), with two exceptions: a gate that ended
# while the job waited lets it start though the next gate is there, and a gate in gate.slice (Linux) has one job beside it,
# under a memory limit. On Linux none starts under 3000 MB of free memory, and a shortage ends a job as a whole.
# A job counts in the host's `workers N` (host-limits of the test queue) with --workers, else the --maxWorkers in its command, else
# a full place. It starts with what is left of the limit, from one worker up, and waits while nothing is left. After 5 minutes of
# that (FJ_KEEP_AFTER) the next free worker is kept for it. Under such a limit a job on Linux gets two cores per worker, no more.
# On a host that is closed (`boot`, `hours` and `free-disk` in host-limits, README.md) every job waits until it opens.
set -uo pipefail
export PATH=$HOME/.nix-profile/bin:/run/current-system/sw/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:$PATH
S=$HOME/fleet/scratch; J=$S/fj; mkdir -p "$J"
here=$(cd "$(dirname "$0")" && pwd); gate=${FJ_GATE_LOCK:-/tmp/land-git.lock}; shards=${FJ_GATE_SHARDS:-/tmp/land-shard-gates}; floor=${FJ_MIN_DISK_MB:-10000}
proc=${FJ_PROC:-/proc}; queue=${FJ_QUEUE:-$HOME/.cache/notrecode/test-remote/detached}
[ -f "$here/disk.sh" ] || { echo "fj: $here/disk.sh is missing; copy tooling/test-remote/disk.sh of a checkout there" >&2; exit 78; }
. "$here/disk.sh"
room() { local free; free=$(free_disk_mb "$S"); [ "$free" -ge "$floor" ] || { disk_refusal "$free" "$floor"; return 1; }; }
say() { echo "fj: $*" >&2; }
# Why a checkout must stay as it is; nothing when it is free.
in_use() { local d; for d in "$J"/*/; do d=${d%/}; [ ! -f "$d/rc" ] || continue; case "$(cat "$d/cwd" 2>/dev/null)/" in "$1"/*) kill -0 "$(cat "$d/pid" 2>/dev/null)" 2>/dev/null && { echo "job $(basename "$d") uses $1; wait for it"; return; };; esac; done
  [ -z "$(git -C "$1" status --porcelain)" ] || echo "$1 has unsaved edits; save them"; }
many=3; [ "$(uname)" = Darwin ] && many=2
firstalive() { local f; for f in "$J"/lead-*; do [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null && return 0; done; return 1; }
# Jobs live in one slice with the idle CPU weight. That counts only against another slice of the user's systemd, so while a
# gate outside gate.slice runs, the slice also keeps to 4 of 12 CPUs.
slice=${FJ_SLICE:-fj.slice}
box=(); if [ "$(uname)" = Linux ]; then export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; box=(systemd-run --user --scope -q --expand-environment=no --slice=$slice --property=OOMPolicy=kill); fi
# The gates that run here: the lander's shell, and the shell of a shard for a gate on another host, but not main-check's.
gates() { local p f
  if [ -d "$gate" ]; then p=$(cat "$gate/pid" 2>/dev/null); if [ -z "$p" ]; then echo starting; elif writer_lives "$gate/pid" "$p"; then echo "$p"; fi; fi
  for f in "$shards"/*; do p=${f##*/}; writer_lives "$f" "$p" || continue
    case "$(ps -o args= -p "$p")" in *main-check*) ;; *) echo "$p";; esac; done; }
fenced() { local p; for p in $(gates); do grep -q /gate.slice/ "$proc/$p/cgroup" 2>/dev/null || return 1; done; }
# What the slice has now is in a file: every job's fence and every job's end change the same slice. A restart of the
# machine ends both, the file and the setting.
cpus() { [ "$1" = "$(cat "$XDG_RUNTIME_DIR/$slice.cpus" 2>/dev/null)" ] || { systemctl --user set-property --runtime "$slice" AllowedCPUs="$1" && echo "$1" > "$XDG_RUNTIME_DIR/$slice.cpus"; }; }
fence() { local want; systemctl --user set-property --runtime "$slice" CPUWeight=idle
  while :; do want=0-11; fenced || want=4-5,10-11
  cpus "$want"; sleep 2; done; }
# May a job start now? `seen` is what ran when this job began to wait, `limit` what it gets beside a gate.
seen=; limit=()
# Between two gates as well: what starts then is still there when the next one grows. A Mac swaps instead, and has no groups.
memory_for() { [ ${#box[@]} -eq 0 ] || [ "$(free_memory_mb "$proc")" -ge "$1" ]; }
may_start() { local now g; now=$(gates); limit=(); [ -n "$now" ] || { memory_for 3000; return; }
  [ ${#box[@]} -gt 0 ] && limit=(--property=MemoryMax=3000M --property=MemorySwapMax=0)
  [ -n "$seen" ] || seen=$now
  for g in $seen; do [ "$g" = starting ] || grep -qx "$g" <<<"$now" || { memory_for 3000; return; }; done
  [ "$seen" != starting ] || seen=$now
  [ "$1" != 1 ] && [ ${#box[@]} -gt 0 ] && fenced && memory_for 4500 &&
    ! grep -qlx running "$queue"/runs/*/state 2>/dev/null; }
# The workers a command asks for by itself: the largest --maxWorkers in it, else a full place.
asked_by() { local n; n=$(grep -oE -- '--maxWorkers[= ][1-9][0-9]*' <<<"$*" | grep -oE '[0-9]+$' | sort -n | tail -n 1); echo "${n:-$(full_place)}"; }
# Takes this job's workers from what the host has left, or fails when that is nothing. Under the lock the queue takes too
# (disk.sh), so one of them sees what the other started. A lock that does not come is no reason to stand still.
# A job that has waited long counts one worker already, in other-workers/<pid>, so the queue leaves the next free one alone. Only
# one job does so at a time: two would each count the other's and wait for ever.
short=; keep_after=${FJ_KEEP_AFTER:-300}; mark=$queue/other-workers/$$
claim() { local limit left keeper
  mkdir -p "$queue/other-workers"; exec 6>>"$queue/workers.lock"; flock -w 5 6 || true
  limit=$(worker_limit "$queue"); workers=$asked
  if [ -n "$limit" ]; then
    left=$((limit - $(taken_workers "$queue" "$J"))); [ ! -e "$mark" ] || left=$((left + 1))
    [ "$left" -ge "$workers" ] || workers=$left
  fi
  if [ "$workers" -ge 1 ]; then echo "$workers" > "$d/workers"; date +%s > "$d/start"; echo running > "$d/state"; rm -f "$mark"
  elif short=${short:-$SECONDS}; [ ! -e "$mark" ] && [ $((SECONDS - short)) -ge "$keep_after" ]; then
    keeper=$(cat "$J/keeper" 2>/dev/null)
    if [ -z "$keeper" ] || [ ! -e "$queue/other-workers/$keeper" ] || ! kill -0 "$keeper" 2>/dev/null; then echo $$ > "$J/keeper"; echo 1 > "$mark"; fi
  fi
  exec 6>&-; [ "$workers" -ge 1 ] || { sleep 1; return 1; }; }
closed() { closed_by "$queue" "${FJ_BOOT:-}"; }
tell_closed() { local since; since=$(closed) || return 0
  say "this host is closed ($since): its jobs wait until it opens (README.md, A closed host)"; }
# may_start, for a job that waits: one that a closed host, a gate or the memory holds back keeps no worker from the queue meanwhile.
free_to_start() { ! closed >/dev/null && may_start "$1" || { rm -f "$mark"; return 1; }; }
# The disk may have filled while this job waited.
begin() { room || { echo "refused: the disk is nearly full" > "$d/state"; echo 75 > "$d/rc"; exit 75; }; claim; }
# A Mac has no slices: while a gate runs, a job's processes move to the efficiency cores.
macfence() { local want have=; while kill -0 "$1" 2>/dev/null; do want=-B; [ -z "$(gates)" ] || want=-b
  if [ "$want" = -b ] || [ "$want" != "$have" ]; then ps -Ao pid=,pgid= | awk -v g="$2" '$2==g{print $1}' | while read -r p; do taskpolicy $want -p "$p" 2>/dev/null; done; have=$want; fi; sleep 3; done; }
slots() { if [ -n "$(gates)" ]; then echo 1; elif firstalive; then seq 1 $((many-1)); else seq 1 $many; fi; }
case "${1:-ls}" in
run) shift; alone=0; max=600; said=; unset FJ_PG # a job that starts another one does not take it along when it is cut
  while :; do case "${1:-}" in --alone) alone=1; shift;; --first) alone=first; shift;; --max) max=$2; shift 2;; --workers) said=$2; shift 2;; *) break;; esac; done
  case $said in 0* | *[!0-9]*) say "--workers takes a whole number from 1"; exit 2;; esac
  # Else `run --help` would be a job of that name.
  case "${1:--}" in -*) ;; *) [ "${2:-}" != -- ] || [ $# -lt 3 ];; esac && { say "usage: $0 run [--alone|--first] [--max SECONDS] [--workers N] NAME -- COMMAND..."; exit 2; }
  name=$1; shift 2
  room >&2 || exit 75
  id=$(date +%H%M%S)-$name-$RANDOM; d=$J/$id; mkdir -p "$d"; pwd > "$d/cwd"; printf '%s\n' "$*" > "$d/cmd"; echo waiting > "$d/state"
  perl -MPOSIX -e 'fork and exit; POSIX::setsid(); open STDIN,"</dev/null"; open STDOUT,">>",$ARGV[0]; open STDERR,">&STDOUT"; shift; exec @ARGV' "$d/log" "$0" _job "$d" "$alone" "$max" "$said" "$@"
  tell_closed
  # Before the id, which callers read as the last line.
  say "$0 wait $id, over ssh, ends with the job: start it as a background command and go on, its end wakes you"
  echo "$id";;
_job) d=$2; alone=$3; max=$4; said=$5; shift 5; asked=${said:-$(asked_by "$@")}; echo $$ > "$d/pid"
  trap 'rm -f "$mark"' EXIT
  exec 8>"$J/rw"
  if [ "$alone" = first ]; then echo $$ > "$J/lead-$$"; trap 'rm -f "$J/lead-$$" "$mark"' EXIT; trap 'exit 143' TERM
    exec 9>"$J/lane-first"; flock 9; until free_to_start first && begin; do sleep 1; done; flock -s 8
  else
  # A job that runs alone blocks the whole host, so it lets every ordinary waiting job go first.
  if [ "$alone" = 1 ]; then echo "waiting alone" > "$d/state"; while grep -lx waiting "$J"/*/state >/dev/null 2>&1; do sleep 5; done; fi
  exec 7>"$J/turn"; flock 7
  if [ "$alone" = 1 ]; then flock -x 8; until free_to_start 1 && begin; do sleep 1; done; else flock -s 8; got=
    until [ -n "$got" ]; do free_to_start 0 && for n in $(slots); do exec 9>"$J/slot-$n"; flock -n 9 && { begin && got=$n; break; }; done; [ -n "$got" ] || sleep 1; done; fi
  flock -u 7; exec 7>&-; fi
  # The count is only a number to whoever starts work; this holds a program with threads of its own to it.
  [ ${#box[@]} -eq 0 ] || [ -z "$(worker_limit "$queue")" ] || limit+=(--property=CPUQuota=$((workers * 200))%)
  uptime > "$d/load"
  # Told to the command only where it would else take another number: the variable goes before Vitest's own --maxWorkers.
  if [ -n "$said" ] || [ "$workers" -lt "$asked" ]; then export VITEST_MAX_WORKERS=$workers NOTRECODE_TYPECHECK_CHECKERS=$workers; fi
  f=; [ ${#box[@]} -gt 0 ] && { fence 8>&- 9>&- & f=$!; }
  export FJ_PG=$d/pgid
  if [ "$(uname)" = Darwin ]; then ( until [ -s "$FJ_PG" ]; do [ -f "$d/rc" ] && exit; sleep 1; done; macfence $$ "$(cat "$FJ_PG")" ) 8>&- 9>&- & f=$!; fi
  nice -n 19 ${box[@]+"${box[@]}"} ${limit[@]+"${limit[@]}"} perl -e 'if(open(S,">",($ENV{FJ_PROC}||"/proc")."/self/oom_score_adj")){print S shift; close S}else{shift} $m=shift; $p=fork; if(!$p){setpgrp(0,0); exec @ARGV; exit 127} if($^O eq "darwin"){open(G,">",$ENV{FJ_PG});print G $p;close G} $SIG{TERM}=$SIG{INT}=sub{kill "TERM",-$p; sleep 3; kill "KILL",-$p; exit 143}; $SIG{ALRM}=sub{kill "TERM",-$p; sleep 5; kill "KILL",-$p; exit 124}; alarm $m; waitpid $p,0; exit($? & 127 ? 128+($? & 127) : $?>>8)' "$run_kill_score" "$max" "$@" 8>&- 9>&-; rc=$?; [ -n "$f" ] && { kill "$f"; wait "$f" 2>/dev/null; [ ${#box[@]} -eq 0 ] || cpus 0-11; }
  unset FJ_PG; case $rc in 124|137|143) end_marked "FJ_PG=$d/pgid";; esac
  date +%s > "$d/end"; uptime >> "$d/load"; why=; [ "$rc" != 137 ] || why=" (killed from outside, most likely because memory was short; it is not repeated by itself)"
  echo "done rc=$rc $(( $(cat "$d/end") - $(cat "$d/start") ))s$why" > "$d/state"; echo "$rc" > "$d/rc";; # `rc` last: a wait reads the state once it is there
wait) d=$J/${2:-}; [ -n "${2:-}" ] && [ -d "$d" ] || { say "no job ${2:-} here; $0 ls names them"; exit 2; }
  # One process that looks, not two new ones a second. A job whose process ended without an exit code will never have one.
  # It ends when nobody reads its output any more: ssh leaves a command without a terminal running after the caller is gone.
  # Linux reports that on a pipe as an error, macOS as something to read.
  perl -MIO::Poll=POLLIN,POLLERR,POLLHUP -e 'my ($d, $s) = @ARGV; my $end = time + $s; my $reader = IO::Poll->new;
    my $gone = POLLERR | POLLHUP; $gone |= POLLIN if -p STDOUT; $reader->mask(*STDOUT => $gone);
    while (!-e "$d/rc") { my $pid = ""; if (open my $f, "<", "$d/pid") { $pid = <$f> // ""; chomp $pid }
      exit 1 if $pid ne "" && !kill(0, $pid) && !-e "$d/rc"; exit 75 if time >= $end;
      exit 3 if $reader->poll(0) > 0 && $reader->events(*STDOUT) & $gone; select undef, undef, undef, 0.2 }' "$d" "${3:-3600}"; ended=$?
  [ $ended != 3 ] || exit 3
  echo "$2: $(cat "$d/state")"; tail -n 40 "$d/log" 2>/dev/null
  [ $ended != 75 ] || { say "Still going, not a failure: $0 wait $2 ends with it"; [ -e "$d/start" ] || tell_closed; }
  [ $ended != 1 ] || say "its process is gone and left no exit code: the host restarted, or it was killed. Start it again"
  exit $ended;;
checkout) shift; more=; [ "${1:-}" = --more ] && { more=1; shift; }
  owner=${1#thread:}; rev=${2:-}; name=${3:-${owner:0:8}}
  [[ $owner =~ ^[0-9a-f-]{36}$ && $rev =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && $name =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { say "usage: fj checkout [--more] THREAD REVISION [FOLDER]"; exit 2; }
  room >&2 || exit 75
  exec 9>"$J/checkout"; flock 9
  # Of several checkouts the first free one is moved; a FOLDER that is one of them is the only one asked.
  mine=()
  [ -n "$more" ] || for f in "$S"/*/.owner "$S"/speed/*/.owner; do
    [ -f "$f" ] && [ "$(sed 's/^thread://;q' "$f")" = "$owner" ] || continue
    for d in "${f%/.owner}" "${f%/.owner}/repo"; do [ -e "$d/.git" ] || continue; [ -n "${3:-}" ] && [ "${f%/.owner}" = "$S/speed/$name" ] && { mine=("$d"); break 2; }; mine+=("$d"); break; done
  done
  dir=; busy=
  for c in ${mine[@]+"${mine[@]}"}; do why=$(in_use "$c"); [ -z "$why" ] && { dir=$c; break; }; busy=${busy:-$why}; done
  [ -n "$dir" ] || [ -z "$busy" ] || { say "$busy, or add a checkout with --more"; exit 1; }
  # Every checkout made here is a worktree of one repository. That one hard-links the objects of the host's own clone.
  shared=$S/repo.git
  if [ -z "$dir" ]; then
    dir=$S/speed/$name; n=1; while [ -e "$dir" ]; do n=$((n+1)); dir=$S/speed/$name-$n; done
    if [ ! -d "$shared" ]; then
      clone=${LANDER_CLONE:-$(sed -n 's/^LANDER_CLONE=//p' "$HOME/.config/notrecode/lander.conf" 2>/dev/null)}
      [ -e "$clone/.git" ] || { say "no clone to share: name one in LANDER_CLONE, or in ~/.config/notrecode/lander.conf"; exit 78; }
      git clone -q --bare "$clone" "$shared.new" && git -C "$shared.new" remote set-url origin "$(git -C "$clone" remote get-url origin)" &&
        echo /.owner >> "$shared.new/info/exclude" && mv "$shared.new" "$shared" || exit 1
    fi
    git -C "$shared" worktree prune
  fi
  from=$dir; [ -e "$from" ] || from=$shared
  if [[ $rev =~ ^[0-9a-f]{40}$ ]] && git -C "$from" cat-file -e "$rev^{commit}" 2>/dev/null; then sha=$rev
  else git -C "$from" fetch -q origin "$rev" && sha=$(git -C "$from" rev-parse FETCH_HEAD) || exit 1; fi
  if [ "$from" = "$shared" ]; then mkdir -p "$S/speed"; git -C "$shared" worktree add -q --detach "$dir" "$sha" && echo "thread:$owner" > "$dir/.owner" || exit 1
  else git -C "$dir" checkout -q --detach "$sha" || exit 1; fi
  flock -u 9; exec 9>&-
  echo "$dir"
  # A further checkout costs its own files only: APFS clones the store's files for free, elsewhere packages are second names of them.
  link=(--package-import-method=hardlink); [ "$(uname)" = Darwin ] && link=()
  cd "$dir" && "$here/$(basename "$0")" run --workers 1 install -- pnpm install --frozen-lockfile --prefer-offline ${link[@]+"${link[@]}"};;
log) cat "$J/$2/log";;
stop) d=$J/$2; [ -f "$d/rc" ] && exit 0; p=$(cat "$d/pid"); s=$(ps -o command= -p "$p"); case "$s" in *"$2"*) kill -TERM -- "-$p"
    # The runner gives the job 3 s to end; only then what left its group is ended.
    for _ in 1 2 3 4 5; do kill -0 -- "-$p" 2>/dev/null || break; sleep 1; done; unset FJ_PG; end_marked "FJ_PG=$d/pgid"; echo stopped > "$d/state"; echo 143 > "$d/rc"; [ ${#box[@]} -eq 0 ] || cpus 0-11;; esac;;
ls) for d in $(ls -1t "$J" | grep -E '^[0-9]{6}-' | head -20); do echo "$d: $(cat "$J/$d/state")"; done;;
esac
