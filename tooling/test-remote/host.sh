#!/usr/bin/env bash
# The host half of a detached test run: `ssh <host> bash -s -- <verb> …` with this file on stdin (detached.ts sends it).
#   status ID BASE                    what this host has: room, queue, whether ID exists, the newest commit it can diff from
#   submit ID SHA BASE OWNER PROJECT WANT BYTES WHOLE ATTEMPT  a run; the file list and the git pack follow on fd 0
#   wait ID SECONDS                   the run's state, and its results once it ended
#   recorded ID                       what a recording run rewrote in its checkout, as a git patch
#   stop ID | drop ID ATTEMPT | ls | drain   ATTEMPT names one submission of ID, so a drop never hits a newer one
# A run is a folder; nothing here is a service. `drain` is the one process that starts runs: every submit tries to start
# it, a lock lets one live, and it ends when nothing is queued or running. Bash 3.2 (macOS) reads this file.
set -uo pipefail
umask 077
export PATH="$HOME/.nix-profile/bin:/run/current-system/sw/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
root=${NOTRECODE_TEST_DETACHED_ROOT:-${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/test-remote/detached}
lanes=${NOTRECODE_TEST_DETACHED_LANES:-3}
cap=${NOTRECODE_TEST_DETACHED_CAP_SECONDS:-600}
worker_mb=${NOTRECODE_TEST_DETACHED_WORKER_MB:-900}
reserve_mb=${NOTRECODE_TEST_DETACHED_RESERVE_MB:-1500}
sample_seconds=${NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS:-1}
starve_seconds=${NOTRECODE_TEST_DETACHED_STARVE_SECONDS:-20}
# A run of at most this many recorded seconds is short: it goes before longer ones, until one of those waited for the second.
short_seconds=${NOTRECODE_TEST_DETACHED_SHORT_SECONDS:-240}
overtake_seconds=${NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS:-300}
# A lane is one checkout with its packages. Below the first, no further lane is made; below the second, nothing starts.
lane_disk_mb=${NOTRECODE_TEST_DETACHED_LANE_DISK_MB:-12000}
# Below this, a lane nobody used for this many minutes goes; the first one stays, the next run takes it.
spare_disk_mb=${NOTRECODE_TEST_DETACHED_SPARE_DISK_MB:-15000}
lane_idle_minutes=${NOTRECODE_TEST_DETACHED_LANE_IDLE_MINUTES:-240}
min_disk_mb=${NOTRECODE_TEST_DETACHED_MIN_DISK_MB:-3000}
keep_days=${NOTRECODE_TEST_DETACHED_KEEP_DAYS:-3}
# The landing gate's lock (land-git.sh): a folder with the gate's pid in it.
gate_lock=${NOTRECODE_TEST_DETACHED_GATE_LOCK:-/tmp/land-git.lock}
# A gate on another host sends shards here: one file per live shard, named by its shell's pid (shard-unit.ts).
gate_shards=${NOTRECODE_TEST_DETACHED_GATE_SHARDS:-/tmp/land-shard-gates}
# Every submit adds a pack to repo.git; past this many, git makes one of them when nothing runs.
max_packs=${NOTRECODE_TEST_DETACHED_MAX_PACKS:-20}
mkdir -p -- "$root/runs" "$root/lanes"
runs=$root/runs
# The client writes this file under its content hash, so two versions never replace each other while one runs.
self=$root/$(basename "$0")

now_ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
mark() { printf '%s\t%s\n' "$2" "$(now_ms)" >>"$runs/$1/events"; }
# One process serves the runs of every checkout, whatever version each has. A run is therefore run by the script it came with
# (`script`), and it waits under a word of its own: until 2026-12-23 the word was `queued`, and a process of that age ran each
# run with its own script, which took a `preflight` for a vitest project. It does not see these; this one serves both.
state_of() { local s; s=$(cat -- "$runs/$1/state" 2>/dev/null || echo unknown); [[ $s = queued ]] && s=waiting; echo "$s"; }
set_state() { printf '%s\n' "$2" >"$runs/$1/state.next" && mv -- "$runs/$1/state.next" "$runs/$1/state"; }
# Opened read-write, a FIFO never blocks its writer when nothing reads it.
wake() { [[ -p $root/wake ]] && { exec 7<>"$root/wake"; echo x >&7; exec 7>&-; }; return 0; }
valid_id() { [[ $1 =~ ^[a-z0-9-]{6,64}$ ]] || { echo "bad run id" >&2; exit 2; }; }
alive() { [[ ${1:-} =~ ^[0-9]+$ ]] && kill -0 "$1" 2>/dev/null; }
gate_runs() {
  local marker
  alive "$(cat "$gate_lock/pid" 2>/dev/null)" && return 0
  for marker in "$gate_shards"/*; do alive "${marker##*/}" && return 0; done
  return 1
}
packs() { git -C "$root/repo.git" count-objects -v 2>/dev/null | awk '/^packs:/{p=$2} /^size-pack:/{s=int($2/1024)} END{print p+0, s+0}'; }
# Whether a second identical request may take this run's answer: it is on its way, or it ended 0 or 1 with a word about
# every file it was asked for. A stopped, cut, lost or never installed run answers nothing.
joinable() {
  local dir=$runs/$1
  [[ -e $dir/stop ]] && return 1
  case $(state_of "$1") in
    waiting | running) return 0;;
    'done') [[ $(cat "$dir/rc") = [01] ]] || return 1
      perl -e 'my %h; open my $l, "<", "$ARGV[0]/log"; while (<$l>) { $h{$1} = 1 if /^\@\@notre-file \{"file":"([^"]*)","state":"(?:passed|failed)"/ }
        open my $f, "<", "$ARGV[0]/files" or exit 1; while (<$f>) { chomp; exit 1 unless $h{$_} }' "$dir";;
    *) return 1;;
  esac
}
cores() { nproc 2>/dev/null || sysctl -n hw.ncpu; }
# Megabytes the kernel can hand out without swapping.
free_mb() {
  if [[ -r /proc/meminfo ]]; then awk '/^MemAvailable/{print int($2/1024)}' /proc/meminfo
  else vm_stat | awk '/page size/{p=$8} /Pages (free|inactive|speculative|purgeable)/{gsub("\\.","",$NF); s+=$NF} END{print int(s*p/1048576)}'; fi
}
disk_mb() { df -Pm "$root" | awk 'NR==2{print $4}'; }
# The last five idle percentages in `idle`, one a second, so a start never waits for a measurement and one busy second does
# not decide how many workers a run keeps to its end. A second not measured yet, the queue just woke, counts as 30.
keep_idle() { { tail -4 "$root/idle" 2>/dev/null; echo "$1"; } >"$root/idle.next"; mv -- "$root/idle.next" "$root/idle"; }
# It ends with the process it measures for, also when that one was killed and its trap never ran.
sample_cpu() {
  if [[ -r /proc/stat ]]; then
    local a b
    a=$(head -1 /proc/stat)
    while sleep "$sample_seconds" && kill -0 $$ 2>/dev/null; do
      b=$(head -1 /proc/stat)
      keep_idle "$(printf '%s\n%s\n' "$a" "$b" | awk 'NR==1{for(i=2;i<=9;i++)x[i]=$i} NR==2{for(i=2;i<=9;i++){d=$i-x[i];t+=d;if(i==5||i==6)f+=d} print t?int(100*f/t):0}')"
      a=$b
    done
  else
    # Its first line is the average since the machine started.
    local boot=1
    iostat -n 0 -w "$sample_seconds" | while read -r _ _ idle _; do
      kill -0 $$ 2>/dev/null || break
      [[ $idle =~ ^[0-9]+$ ]] || continue
      if [[ $boot = 1 ]]; then boot=0; else keep_idle "$idle"; fi
    done
  fi
}
# Workers of the runs too young to show in a measurement.
young() {
  local id start now young=0
  now=$(date +%s)
  for id in $(ids running); do
    start=$(cat "$runs/$id/start" 2>/dev/null || echo "$now")
    [[ $((now - start)) -lt 6 ]] && young=$((young + $(cat "$runs/$id/workers" 2>/dev/null || echo 1)))
  done
  echo "$young"
}
# Whole workers this host has room for now: measured idle CPU and free memory, less the young runs.
room() {
  local idle young mem
  # Readings from the last time the queue ran say nothing about now.
  [[ -z $(find "$root/idle" -mmin +1 2>/dev/null) ]] || rm -f -- "$root/idle"
  idle=$(cat "$root/idle" 2>/dev/null | awk '{s+=$1} END{print int((s + 30*(5-NR))/5)}')
  young=$(young)
  mem=$(( ($(free_mb) - reserve_mb) / worker_mb - young ))
  local cpu=$(( $(cores) * idle / 100 - young ))
  [[ $mem -lt $cpu ]] && cpu=$mem
  [[ $cpu -lt 0 ]] && cpu=0
  # A landing gate has the host: one worker beside it, and only while the memory is there.
  if gate_runs; then
    if [[ -z $(ids running) && $(free_mb) -gt $((reserve_mb + worker_mb)) ]]; then cpu=1; else cpu=0; fi
  fi
  echo "$cpu"
}
# Run ids in a state, oldest first (a submit writes `order` once).
ids() {
  local d s
  for d in "$runs"/*/; do
    [[ -f ${d}state ]] || continue
    read -r s <"${d}state"; [[ $s = queued ]] && s=waiting
    [[ $s = "$1" ]] && printf '%s\t%s\n' "$(cat "${d}order")" "$(basename "$d")"
  done | sort -n | cut -f2
}
# What this host recorded for a run's files, in whole seconds, read once: `durations.tsv` only grows.
seconds_of() {
  local dir=$runs/$1 unknown=300
  case $(cat "$dir/project") in unit) unknown=3;; system | acceptance) unknown=40;; esac
  if [[ ! -s $dir/seconds ]]; then
    touch "$root/durations.tsv"
    # By name, not NR==FNR: a run with no files (a typecheck) would read every recorded time as asked for.
    awk -F'\t' -v unknown="$unknown" 'FILENAME==ARGV[1]{want[$1]=1;n++;next} $1 in want{ms[$1]=$2} END{for(f in want)s+=(f in ms)?ms[f]/1000:unknown; print int(n?s:unknown)}' "$dir/files" "$root/durations.tsv" >"$dir/seconds"
  fi
  cat "$dir/seconds"
}
is_short() { [[ $(seconds_of "$1") -le $short_seconds ]]; }
# A short unit run may start beside the long ones of a host with no room, so nobody waits ten minutes for a one-minute
# answer. One at a time, and only in memory that is free.
short_seat() {
  local r
  [[ $(cat "$runs/$1/project") = unit ]] && is_short "$1" || return 1
  for r in $(ids running); do is_short "$r" && return 1; done
  [[ $(free_mb) -gt $((reserve_mb + worker_mb + $(young) * worker_mb)) ]]
}
# The next run: a long one that waited past the bound (the nightly run never does: it gives way), then the short ones, then the
# rest. Among equals the fair one: fewest running workers for its owner, then the owner served longest ago, then submit order.
next_run() {
  local id owner busy r last class now
  now=$(date +%s)
  ids waiting | while read -r id; do
    owner=$(cat "$runs/$id/owner"); busy=0
    for r in $(ids running); do [[ $(cat "$runs/$r/owner") = "$owner" ]] && busy=$((busy + $(cat "$runs/$r/workers"))); done
    last=$(cat "$root/served/$owner" 2>/dev/null || echo 0)
    class=2
    if is_short "$id"; then class=1; elif [[ $owner != nightly-main && $((now - $(cat "$runs/$id/order") / 1000)) -ge $overtake_seconds ]]; then class=0; fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$class" "$busy" "$last" "$(cat "$runs/$id/order")" "$id"
  done | sort -t"$(printf '\t')" -k1,1n -k2,2n -k3,3n -k4,4n | head -1 | cut -f5
}
fingerprint() { git -C "$1" ls-tree -r HEAD | grep -E '(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.node-version)$|	patches/' | cksum; }

# The words that keep this machine awake while what follows them runs, one per line; none where no tool may. Over ssh with
# no session polkit refuses the lock, so it is asked once first.
keep_awake() {
  local tool
  if tool=$(command -v systemd-inhibit); then
    "$tool" --what=sleep:idle --mode=block true 2>/dev/null && printf '%s\n' "$tool" --what=sleep:idle --who=notrecode '--why=tests are running' --mode=block --
  elif tool=$(command -v caffeinate); then printf '%s\n' "$tool" -i; fi
  return 0
}

# One pack out of many, at low priority and beside nothing. The runs' own commits are refs, so git keeps them; what a
# submit is just sending is younger than the two hours.
repack() {
  local count size
  read -r count size < <(packs)
  [[ $count -gt $max_packs && $(disk_mb) -gt $((min_disk_mb + size)) ]] || return 0
  gate_runs && return 0
  nice -n 15 git -C "$root/repo.git" -c pack.threads=1 -c pack.windowMemory=256m gc -q --prune=2.hours.ago
  echo "$(date +%s) repacked: $count packs, $size MB; now $(packs | sed 's/ / packs, /') MB"
}

run_one() { # ID LANE WORKERS, in its own session
  local id=$1 lane=$root/lanes/$2 workers=$3 dir=$runs/$1 sha print rc=0 project
  sha=$(cat "$dir/sha"); project=$(cat "$dir/project")
  exec >>"$dir/log" 2>&1
  if [[ ! -e $lane/.git ]]; then
    git -C "$root/repo.git" worktree prune
    git -C "$root/repo.git" worktree add -q --detach "$lane" "$sha" || rc=70
  fi
  # `clean -x` drops what an earlier run generated; node_modules stays and is checked by its fingerprint.
  [[ $rc = 0 ]] && { git -C "$lane" checkout -q -f --detach "$sha" && git -C "$lane" clean -fdxq -e node_modules || rc=70; }
  cd -- "$lane" || rc=70
  print=$(fingerprint "$lane")
  if [[ $rc = 0 && $(cat "$lane.modules" 2>/dev/null) != "$print" ]]; then
    rm -f -- "$lane.modules"
    # APFS clones for free. Elsewhere pnpm fell back to copies, 2.2 GB for each lane, so it is told to link.
    local -a method; method=(--package-import-method=hardlink); [[ $(uname) = Darwin ]] && method=()
    CI=1 pnpm install --frozen-lockfile --prefer-offline --reporter=append-only ${method[@]+"${method[@]}"} | tail -n 3
    if [[ ${PIPESTATUS[0]} = 0 ]]; then echo "$print" >"$lane.modules"; else rc=71; fi
  fi
  mark "$id" synced
  if [[ $rc = 0 ]]; then
    local -a files command recording; recording=()
    while IFS= read -r file; do [[ -n $file ]] && recording+=("$file"); done <"$dir/recording"
    files=()
    while IFS= read -r file; do files+=("$file"); done <"$dir/files"
    command=(node node_modules/vitest/vitest.mjs run --project "$project" --maxWorkers="$workers" --reporter=default --reporter=./tooling/test-remote/detached-reporter.ts ${files[@]+"${files[@]}"})
    [[ $project = typecheck ]] && command=(node tooling/typecheck/main.ts --all --allow-local)
    [[ $project = preflight ]] && command=(node tooling/preflight/main.ts --at-once "$workers")
    local began; began=$(now_ms)
    # The run is one process group: the cap, a stop and a normal end all leave nothing of it behind.
    env CI=1 NOTRECODE_HEAVY_QUEUE=off NOTRECODE_TYPECHECK_CHECKERS="$workers" ${recording[@]+"${recording[@]}"} nice -n 10 perl -e '
      my ($m, $stop) = (shift, shift); my ($p, $asked);
      my $end = sub { kill "TERM", -$p; sleep 2; kill "KILL", -$p; exit shift };
      $SIG{TERM} = $SIG{INT} = sub { $p ? $end->(143) : ($asked = 1) }; $SIG{ALRM} = sub { $end->(124) };
      exit 143 if $asked || -e $stop;
      my $child = fork; if (!$child) { setpgrp(0,0); $SIG{$_} = "DEFAULT" for qw(TERM INT ALRM); exec @ARGV; exit 127 }
      $p = $child; $end->(143) if $asked;
      alarm $m; waitpid $p, 0; my $s = $?; kill "KILL", -$p; exit($s & 127 ? 128 + ($s & 127) : $s >> 8)' "$cap" "$dir/stop" "${command[@]}"
    rc=$?
    # These two have no reporter: the exit code is the one result. Any other code than 0 and 1 says it did not finish.
    if [[ $project = typecheck || $project = preflight ]] && [[ $rc = [01] ]]; then
      printf '\n@@notre-file {"file":"%s","state":"%s","at":%s,"ms":%s}\n' "$project" "$([[ $rc = 0 ]] && echo passed || echo failed)" "$began" "$(($(now_ms) - began))"
    fi
  fi
  # Taken before the run counts as ended: the next run of this lane starts by cleaning it.
  if [[ -s $dir/recording && -e $lane/.git ]]; then
    git -C "$lane" add -A && git -C "$lane" diff --cached --binary --no-renames --no-ext-diff --no-color HEAD >"$dir/recorded"
  fi
  mark "$id" ended
  echo "$rc" >"$dir/rc"
  set_state "$id" done
  # The next plan reads what this host measured, one `path<TAB>ms` line per finished file, the newest last.
  sed -n 's/^@@notre-file {"file":"\([^"]*\)","state":"[pf]a[a-z]*","at":[0-9]*,"ms":\([0-9]*\).*/\1\t\2/p' "$dir/log" >>"$root/durations.tsv"
  wake
}

# Results older than the keep time, and the commits only they held.
prune() {
  local d id
  find "$runs" -mindepth 1 -maxdepth 1 -type d -mtime +"$keep_days" | while read -r d; do
    id=$(basename "$d"); valid_id "$id"
    [[ $(state_of "$id") = done ]] || continue
    git -C "$root/repo.git" update-ref -d "refs/runs/$id"; rm -rf -- "${runs:?}/$id"
  done
}

# Renamed first, so a run never takes a lane that is half gone.
let_lanes_go() {
  local lane used=" " id
  [[ $(disk_mb) -lt $spare_disk_mb ]] || return 0
  for id in $(ids running); do used="$used$(cat "$runs/$id/lane") "; done
  for lane in "$root"/lanes/*/; do
    lane=$(basename "$lane")
    [[ $lane =~ ^[0-9]+$ && $lane != 1 && $used != *" $lane "* ]] || continue
    [[ -n $(find "$root/lanes/$lane" -maxdepth 0 -mmin +"$lane_idle_minutes") ]] || continue
    rm -f -- "$root/lanes/$lane.modules"; mv -- "$root/lanes/$lane" "$root/gone-$lane-$$" || continue
    echo "$(date +%s) lane $lane went: idle, and the disk is short"
  done
  rm -rf -- "${root:?}"/gone-* &
}

stop_sampling() { pkill -P "$sampler" 2>/dev/null; kill "$sampler" 2>/dev/null; }
drain() {
  exec 9>"$root/drain.lock"; flock -n 9 || return 0 # `submit` refused a host without flock, so this is "held"
  [[ -p $root/wake ]] || mkfifo "$root/wake"
  exec 8<>"$root/wake"
  mkdir -p -- "$root/served"
  sample_cpu 8>&- 9>&- & sampler=$!
  trap stop_sampling EXIT
  local id lane l r used free want waited oldest disk
  prune; let_lanes_go 8>&- 9>&- >>"$root/drain.log" 2>&1
  while :; do
    # A run whose process died with the host (a reboot) goes back to the queue once.
    for id in $(ids running); do
      if ! alive "$(cat "$runs/$id/pid" 2>/dev/null)" && [[ $(state_of "$id") = running ]]; then
        if [[ -f $runs/$id/requeued ]]; then echo 72 >"$runs/$id/rc"; set_state "$id" done
        else : >"$runs/$id/requeued"; set_state "$id" waiting; fi
      fi
    done
    id=$(next_run)
    if [[ -z $id && -z $(ids running) ]]; then break; fi
    if [[ -n $id ]]; then
      lane=; used=" "
      for r in $(ids running); do used="$used$(cat "$runs/$r/lane") "; done
      disk=$(disk_mb)
      for l in $(seq 1 "$lanes"); do
        [[ $used = *" $l "* ]] && continue
        [[ -e $root/lanes/$l/.git || $l = 1 || $disk -ge $lane_disk_mb ]] && lane=$l
        break
      done
      [[ $disk -lt $min_disk_mb ]] && lane=
      free=$(room); want=$(cat "$runs/$id/want")
      oldest=$(( $(cat "$runs/$id/order") / 1000 )); waited=$(( $(date +%s) - oldest ))
      # A machine that is always busy (a gate all night) still serves: one worker at low priority, memory permitting.
      [[ $free -lt 1 && $waited -ge $starve_seconds && $(free_mb) -gt $((reserve_mb + worker_mb)) && $used = " " ]] && free=1
      [[ $free -lt 1 ]] && short_seat "$id" && free=1
      if [[ -n $lane && $free -ge 1 ]]; then
        [[ $free -gt $want ]] && free=$want
        echo "$free" >"$runs/$id/workers"; echo "$lane" >"$runs/$id/lane"; date +%s >"$runs/$id/start"; uptime >"$runs/$id/load"
        echo "idle $(paste -sd' ' "$root/idle" 2>/dev/null) free-mb $(free_mb)" >"$runs/$id/measured"
        [[ -d $root/lanes/$lane ]] && touch "$root/lanes/$lane"
        now_ms >"$root/served/$(cat "$runs/$id/owner")"
        mark "$id" picked
        set_state "$id" running
        perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash "$root/$(cat "$runs/$id/script" 2>/dev/null || basename "$self")" _run "$id" "$lane" "$free" </dev/null >/dev/null 2>&1 8>&- 9>&- &
        echo $! >"$runs/$id/pid"
        continue
      fi
    fi
    read -r -t 1 -u 8 _ || true
  done
  repack 8>&- 9>&- >>"$root/drain.log" 2>&1 &
  flock -u 9; exec 9>&-
  # A submit that lost the lock to this process just before it let go.
  if [[ -n $(ids waiting) ]]; then stop_sampling; drain; fi
  return 0
}

start_drain() {
  # Held means one is alive, and it looks at the queue again before it ends.
  if ! (exec 9>"$root/drain.lock"; flock -n 9); then return 0; fi
  if [[ -n ${NOTRECODE_TEST_DETACHED_LAUNCHER:-} ]]; then $NOTRECODE_TEST_DETACHED_LAUNCHER bash "$self" drain >/dev/null 2>&1 </dev/null
  else
    local -a awake; awake=()
    while IFS= read -r word; do awake+=("$word"); done < <(keep_awake)
    perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec @ARGV' ${awake[@]+"${awake[@]}"} bash "$self" drain </dev/null >>"$root/drain.log" 2>&1
  fi
  wake
}

report() { # ID
  local id=$1 dir=$runs/$1
  echo "state $(state_of "$id")"
  [[ -f $dir/rc ]] && echo "rc $(cat "$dir/rc")"
  [[ -f $dir/workers ]] && echo "workers $(cat "$dir/workers")"
  [[ -f $dir/load ]] && echo "load $(sed 's/.*average[s]*: *//' "$dir/load")"
  echo "whole $(cat "$dir/whole")"; echo "attempt $(cat "$dir/attempt")"; echo "project $(cat "$dir/project")"; echo "note $(cat "$dir/note" 2>/dev/null || echo -)"
  sed 's/^/event /' "$dir/events"
  echo "queued-before $(ids waiting | grep -n -x "$id" | cut -d: -f1)"
  sed 's/^/want /' "$dir/files"
  [[ -s $dir/recorded ]] && echo "recorded $(grep -a -c '^diff --git ' "$dir/recorded")"
  grep -a -o '@@notre-file .*' "$dir/log" 2>/dev/null
  # A preflight says what each step answered: up to 40 lines for each of its eight when red, one for each when green.
  local tail=120
  [[ $(cat "$dir/project") = preflight ]] && tail=400
  if [[ -f $dir/rc && $(cat "$dir/rc") = 0 ]]; then if [[ $tail = 400 ]]; then tail=10; else tail=0; fi; fi
  if [[ -f $dir/rc && $tail != 0 ]]; then echo '@@log'; grep -a -v '@@notre-file' "$dir/log" | tail -n "$tail" | cut -c1-400; fi
  # An empty log is an answer too, not a failed command.
  return 0
}

verb=${1:-ls}; [[ $# -gt 0 ]] && shift
case $verb in
  status)
    echo "cores $(cores)"; echo "room $(room)"; echo "free-disk-mb $(disk_mb)"; echo "min-disk-mb $min_disk_mb"; echo "free-mb $(free_mb)"; echo "queued $(ids waiting | wc -l | tr -d ' ')"
    echo "running-workers $(for r in $(ids running); do cat "$runs/$r/workers"; done | awk '{s+=$1} END{print s+0}')"
    command -v flock >/dev/null || echo "lacks flock"
    if [[ -f $runs/${1:-none}/state ]]; then
      echo "known $(state_of "$1")"; echo "known-attempt $(cat "$runs/$1/attempt")"; echo "known-files $(wc -l <"$runs/$1/files" | tr -d ' ')"
      joinable "$1" && echo "joinable yes"
    fi
    [[ -d $root/repo.git ]] && echo "tip $(git -C "$root/repo.git" rev-parse -q --verify refs/heads/main 2>/dev/null)"
    [[ -n ${2:-} ]] && git -C "$root/repo.git" cat-file -e "$2^{commit}" 2>/dev/null && echo "has-base yes"
    # The requested files arrive on fd 0; the times this host recorded for them go back.
    touch "$root/durations.tsv"; awk -F'\t' 'NR==FNR{want[$1]=1;next} $1 in want{ms[$1]=$2} END{for(f in ms)print "ms " ms[f] " " f}' - "$root/durations.tsv"
    exit 0;;
  submit)
    # ID SHA BASE OWNER PROJECT WANT FILES_BYTES WHOLE (the files of every host's part together) ATTEMPT NOTE (base64url, or -) RECORDING (NAME=value,… or -); stdin: the file list, then the pack.
    # Without it the queue's lock reads as held: the run would wait for a process that is not there.
    command -v flock >/dev/null || { echo "this host has no flock, which the queue needs: install it (util-linux; on macOS \`brew install flock\`), then submit again" >&2; exit 69; }
    id=$1; valid_id "$id"; dir=$runs/$id
    [[ $4 =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad owner" >&2; exit 2; }
    [[ ${11:--} =~ ^(-|[A-Z_]+=[A-Za-z0-9_.-]+(,[A-Z_]+=[A-Za-z0-9_.-]+)*)$ ]] || { echo "bad recording switch" >&2; exit 2; }
    [[ -d $root/repo.git ]] || git init -q --bare "$root/repo.git"
    mkdir -p -- "$root/incoming"; part=$(mktemp -d "$root/incoming/XXXXXXXX"); trap 'rm -rf -- "$part"' EXIT
    perl -e 'binmode STDIN; my $n = shift; while ($n > 0) { my $r = sysread(STDIN, my $b, $n); exit 1 unless $r; syswrite(STDOUT, $b); $n -= $r }' "$7" >"$part/files" || exit 74
    git -C "$root/repo.git" index-pack --stdin --fix-thin >/dev/null || exit 73
    git -C "$root/repo.git" update-ref "refs/runs/$id" "$2" || exit 73
    git -C "$root/repo.git" merge-base --is-ancestor refs/heads/main "$3" 2>/dev/null || ! git -C "$root/repo.git" rev-parse -q --verify refs/heads/main >/dev/null && git -C "$root/repo.git" update-ref refs/heads/main "$3"
    printf '%s\n' "$2" >"$part/sha"; printf '%s\n' "$4" >"$part/owner"; printf '%s\n' "$5" >"$part/project"; printf '%s\n' "$6" >"$part/want"; printf '%s\n' "$8" >"$part/whole"; printf '%s\n' "$9" >"$part/attempt"; printf '%s\n' "${10:--}" >"$part/note"
    printf '%s\n' "${11:--}" | tr ',' '\n' | grep -v '^-$' >"$part/recording"
    now_ms >"$part/order"; printf 'submitted\t%s\n' "$(cat "$part/order")" >"$part/events"; : >"$part/log"; echo waiting >"$part/state"; basename "$self" >"$part/script"
    # The rename is the admission: a second identical request finds the folder and joins it. `mv -T` is GNU only.
    if perl -e 'exit(rename($ARGV[0], $ARGV[1]) ? 0 : 1)' "$part" "$dir"; then echo submitted
    elif joinable "$id"; then echo joined
    else echo "an earlier run of $id is still ending here: submit again in a few seconds" >&2; exit 75; fi
    start_drain;;
  wait)
    valid_id "$1"; end=$(( $(date +%s) + ${2:-0} ))
    [[ -d $runs/$1 ]] || { echo 'state unknown'; exit 0; }
    [[ $(state_of "$1") = done ]] || start_drain
    # A run still waiting may have been submitted to a process that has ended since, or that is of an older version.
    turn=0
    while [[ $(state_of "$1") != done && $(date +%s) -lt $end ]]; do
      sleep 0.2; turn=$((turn + 1)); [[ $((turn % 25)) = 0 && $(state_of "$1") = waiting ]] && start_drain
    done
    report "$1";;
  stop)
    # Written first: a run still fetching its tree has nothing to signal, and looks here before it starts a test.
    valid_id "$1"; [[ -d $runs/$1 && $(state_of "$1") != done ]] && : >"$runs/$1/stop"; pid=$(cat "$runs/$1/pid" 2>/dev/null || true)
    if [[ $(state_of "$1") = waiting ]]; then echo 143 >"$runs/$1/rc"; set_state "$1" done
    elif [[ $(state_of "$1") = running ]] && ps -o command= -p "$pid" | grep -q -- "_run $1 "; then pkill -TERM -P "$pid" perl; fi
    state_of "$1";;
  recorded) valid_id "$1"; cat -- "$runs/$1/recorded";;
  drop)
    # A request that reached only some hosts must leave nothing to join. One already started is stopped by its own id.
    valid_id "$1"; [[ $(cat "$runs/$1/attempt" 2>/dev/null) = "${2:-}" ]] || { state_of "$1"; exit 0; }
    bash "$self" stop "$1" >/dev/null
    for _ in $(seq 1 50); do [[ $(state_of "$1") = running ]] || break; sleep 0.1; done
    [[ $(state_of "$1") = done ]] && rm -rf -- "${runs:?}/$1"
    state_of "$1";;
  ls)
    read -r count size < <(packs); echo "repo.git: $size MB in $count packs; $(disk_mb) MB of disk free$(gate_runs && echo '; a landing gate runs here')"
    for id in $(ids running) $(ids waiting) $(ids 'done' | tail -n 10); do echo "$id $(state_of "$id") $(cat "$runs/$id/owner") $(wc -l <"$runs/$id/files" | tr -d ' ') files rc=$(cat "$runs/$id/rc" 2>/dev/null)"; done;;
  drain) drain;;
  _run) run_one "$@";;
  *) echo "unknown verb $verb" >&2; exit 2;;
esac
