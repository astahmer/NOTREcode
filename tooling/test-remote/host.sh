#!/usr/bin/env bash
# The host half of a detached test run: `ssh <host> bash -s -- <verb> …` with disk.sh and this file on stdin (detached.ts sends them).
#   status ID BASE OWNER REQUEST PROJECT LINE LANDING  what this host has: room, queue, whether ID exists, the newest commit
#                                     it can diff from, which runs of OWNER wait, and which of them ID is a newer version of
#   submit ID SHA BASE OWNER PROJECT WANT BYTES WHOLE ATTEMPT …  a run; the file list and the git pack follow on fd 0
#   raise ID landing|urgent           a run that still waits here takes this rank
#   replace ID BY                     ends a run that still waits, because BY is a newer version of it
#   started ID SECONDS                its state as soon as it no longer waits, or after SECONDS
#   release ID ATTEMPT                gives a run that still waits back to its client, which sends it to a freer host
#   wait ID SECONDS [live SHOWN]      the run's state, and its results once it ended; `live` prints its output as it comes,
#                                     less the SHOWN lines an earlier wait printed
#   log ID LINES PATTERN              the last lines the run wrote so far, only those matching PATTERN (base64url, or -)
#   recorded ID                       what a recording run rewrote in its checkout, as a git patch
#   disk                              why this host starts nothing and who holds its space; nothing when there is room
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
# What a typecheck, a preflight or a run with browsers and servers takes at its height, whatever its workers.
heavy_mb=${NOTRECODE_TEST_DETACHED_HEAVY_MB:-3000}
# So long the memory a run has not taken yet is kept for it: it installs and starts before it grows.
grow_seconds=${NOTRECODE_TEST_DETACHED_GROW_SECONDS:-60}
sample_seconds=${NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS:-1}
starve_seconds=${NOTRECODE_TEST_DETACHED_STARVE_SECONDS:-20}
# A run of at most this many recorded seconds is short: it goes before longer ones, until one of those waited for the second.
short_seconds=${NOTRECODE_TEST_DETACHED_SHORT_SECONDS:-240}
overtake_seconds=${NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS:-300}
# So many commands of one owner may wait here; the next one is refused. A long queue of one workspace is runs it could have sent as one.
waiting_limit=2
# A lane is one checkout with its packages. Below the first, no further lane is made; below the second, nothing starts.
lane_disk_mb=${NOTRECODE_TEST_DETACHED_LANE_DISK_MB:-13000}
# Below this, a lane nobody used for this many minutes goes; the first one stays, the next run takes it.
spare_disk_mb=${NOTRECODE_TEST_DETACHED_SPARE_DISK_MB:-15000}
lane_idle_minutes=${NOTRECODE_TEST_DETACHED_LANE_IDLE_MINUTES:-240}
min_disk_mb=${NOTRECODE_TEST_DETACHED_MIN_DISK_MB:-10000}
# Lockfiles whose compiled modules a lane keeps, about 50 MB each. Below spare_disk_mb it keeps the one it uses.
kept_module_caches=4
keep_days=${NOTRECODE_TEST_DETACHED_KEEP_DAYS:-3}
# The landing gate's lock (land-git.sh): a folder with the gate's pid in it.
gate_lock=${NOTRECODE_TEST_DETACHED_GATE_LOCK:-/tmp/land-git.lock}
# A gate on another host sends shards here: one file per live shard, named by its shell's pid (shard-unit.ts).
gate_shards=${NOTRECODE_TEST_DETACHED_GATE_SHARDS:-/tmp/land-shard-gates}
# Where a run keeps its processes on a Linux host: a slice of the user's own systemd with the idle CPU weight, so whatever
# else is in a slice there goes first. A landing gate in `gate_slice` (land-git.sh, shard-unit.ts) is safe from a run beside
# it; one still in its login session is not, because weights count only between neighbours. Empty: no slices.
run_slice=${NOTRECODE_TEST_DETACHED_SLICE-fj.slice}
gate_slice=gate.slice
proc=${NOTRECODE_TEST_DETACHED_PROC:-/proc}
# All the memory a run started beside a gate may take, without swap, and what stays free for the gate to grow into.
beside_mb=${NOTRECODE_TEST_DETACHED_BESIDE_MB:-3000}
gate_grows_mb=${NOTRECODE_TEST_DETACHED_GATE_GROWS_MB:-1500}
gate_seconds=300
# Another value after every start of the machine.
boot_file=${NOTRECODE_TEST_DETACHED_BOOT:-/proc/sys/kernel/random/boot_id}
# Every submit adds a pack to repo.git; past this many, git makes one of them when nothing runs.
max_packs=${NOTRECODE_TEST_DETACHED_MAX_PACKS:-20}
mkdir -p -- "$root/runs" "$root/lanes"
runs=$root/runs
# The client writes this file under its content hash, so two versions never replace each other while one runs.
self=$root/$(basename "$0")
# When this file is the one on main: the time of main's newest commit, from the client. Empty for every other version.
main_at=${NOTRECODE_TEST_DETACHED_MAIN:-}

now_ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
mark() { printf '%s\t%s\n' "$2" "$(now_ms)" >>"$runs/$1/events"; }
# One process serves the runs of every checkout, whatever version each has. A run is therefore run by the script it came with
# (`script`), and it waits under a word of its own: until 2026-12-23 the word was `queued`, and a process of that age ran each
# run with its own script, which took a `preflight` for a vitest project. It does not see these; this one serves both.
# Between `take` and the next word a run has no state file: `taken` says that this host is starting it.
state_of() { local s; s=$(cat -- "$runs/$1/state" 2>/dev/null || { [[ -e $runs/$1/taken ]] && echo running || echo unknown; }); [[ $s = queued ]] && s=waiting; echo "$s"; }
set_state() { printf '%s\n' "$2" >"$runs/$1/state.next" && mv -- "$runs/$1/state.next" "$runs/$1/state"; }
# A run that waits is started here or given back, never both: a rename of its state succeeds once.
take() { mv -- "$runs/$1/state" "$runs/$1/$2" 2>/dev/null; }
# Opened read-write, a FIFO never blocks its writer when nothing reads it.
wake() { [[ -p $root/wake ]] && { exec 7<>"$root/wake"; echo x >&7; exec 7>&-; }; return 0; }
valid_id() { [[ $1 =~ ^[a-z0-9-]{6,64}$ ]] || { echo "bad run id" >&2; exit 2; }; }
alive() { [[ ${1:-} =~ ^[0-9]+$ ]] && kill -0 "$1" 2>/dev/null; }
gate_holder() { local pid; pid=$(cat "$gate_lock/pid" 2>/dev/null); alive "$pid" && echo "$pid"; }
gate_shells() {
  local marker
  gate_holder
  for marker in "$gate_shards"/*; do alive "${marker##*/}" && echo "${marker##*/}"; done
  return 0
}
gate_runs() { [[ -n $(gate_shells) ]]; }
# Every part of the gate here is in its slice, so it gets the CPU before a run does.
gate_fenced() {
  local pid
  [[ -n $run_slice ]] || return 1
  for pid in $(gate_shells); do grep -q "/$gate_slice/" "$proc/$pid/cgroup" 2>/dev/null || return 1; done
}
# Beside a gate nothing starts, with two exceptions, each while no other run is there: one run when the gate is fenced, and
# one after each gate that ended while runs waited (`owed`), so gates back to back do not hold a run for ever.
beside_gate() {
  local spare
  [[ -z $(ids running) ]] || return 1
  spare=$(spare_mb)
  if [[ -e $root/owed ]]; then [[ $spare -gt $worker_mb ]]; else gate_fenced && [[ $spare -ge $((beside_mb + gate_grows_mb)) ]]; fi
}
# Moves a process, and what it starts from then on, into the runs' slice; with MEMORY_MB it ends as a whole at that limit.
enter_slice() { # PID [MEMORY_MB]
  local looks=0 count=3 slice group; local -a limit; limit=()
  [[ -n $run_slice ]] && command -v busctl >/dev/null || return 0
  export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
  [[ -n ${2:-} ]] && { count=6; limit=(MemoryMax t $(($2 * 1048576)) MemorySwapMax t 0 OOMPolicy s kill); }
  busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' \
    "notrecode-run-$1-$RANDOM.scope" fail "$count" PIDs au 1 "$1" Slice s "$run_slice" CollectMode s inactive-or-failed ${limit[@]+"${limit[@]}"} 0 >/dev/null || return 1
  # The answer comes before the move, and a child started in between would stay behind.
  while ! grep -q "/$run_slice/" "$proc/$1/cgroup" 2>/dev/null; do looks=$((looks + 1)); [[ $looks -lt 100 ]] || return 1; sleep 0.02; done
  group=$(cut -d: -f3- "$proc/$1/cgroup"); slice=${group%"/$run_slice/"*}/$run_slice
  [[ $(cat "/sys/fs/cgroup$slice/cpu.idle" 2>/dev/null) = 1 ]] || systemctl --user set-property --runtime "$run_slice" CPUWeight=idle
}
disk_short() { local free; free=$(disk_mb); [[ $free -ge $min_disk_mb ]] || disk_refusal "$free" "$min_disk_mb"; }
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
# Megabytes the kernel can hand out without swapping. A test names them: those of a busy host change while it looks.
free_mb() {
  if [[ -n ${NOTRECODE_TEST_DETACHED_FREE_MB:-} ]]; then echo "$NOTRECODE_TEST_DETACHED_FREE_MB"
  elif [[ -r /proc/meminfo ]]; then awk '/^MemAvailable/{print int($2/1024)}' /proc/meminfo
  else vm_stat | awk '/page size/{p=$8} /Pages (free|inactive|speculative|purgeable)/{gsub("\\.","",$NF); s+=$NF} END{print int(s*p/1048576)}'; fi
}
disk_mb() { free_disk_mb "$root"; }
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
is_heavy() { [[ $1 != unit ]]; } # PROJECT
# The free memory nothing else needs: less the reserve, and less what the runs that just started have yet to take.
spare_mb() {
  local id start now need has kept=0
  now=$(date +%s)
  for id in $(ids running); do
    start=$(cat "$runs/$id/start" 2>/dev/null || echo "$now")
    [[ $((now - start)) -lt $grow_seconds ]] || continue
    need=$(( $(cat "$runs/$id/workers" 2>/dev/null || echo 1) * worker_mb ))
    is_heavy "$(cat "$runs/$id/project")" && [[ $need -lt $heavy_mb ]] && need=$heavy_mb
    # A run is a session of its own, so its process group is the run.
    has=$(ps -A -o pgid= -o rss= | awk -v group="$(cat "$runs/$id/pid" 2>/dev/null || echo 0)" '$1==group{s+=$2} END{print int(s/1024)}')
    [[ $has -lt $need ]] && kept=$((kept + need - has))
  done
  echo $(( $(free_mb) - reserve_mb - kept ))
}
# Whether as many heavy runs go here as the file `heavy-limit` allows. No file is no limit; anything but a whole number from 1 reads as 1.
heavy_full() {
  local limit r running=0
  [[ -e $root/heavy-limit ]] || return 1
  limit=$(cat "$root/heavy-limit"); [[ $limit =~ ^[1-9][0-9]*$ ]] || limit=1
  for r in $(ids running); do is_heavy "$(cat "$runs/$r/project")" && running=$((running + 1)); done
  [[ $running -ge $limit ]]
}
# A heavy run starts only in memory that is free for all of it, and only while the host's `heavy-limit` has a place.
heavy_waits() { # PROJECT
  is_heavy "$1" || return 1
  heavy_full && return 0
  [[ $(spare_mb) -lt $heavy_mb ]]
}
# Whole workers this host has room for now: measured idle CPU less the young runs, and spare memory.
room() {
  local idle young mem spare
  # Readings from the last time the queue ran say nothing about now.
  [[ -z $(find "$root/idle" -mmin +1 2>/dev/null) ]] || rm -f -- "$root/idle"
  idle=$(cat "$root/idle" 2>/dev/null | awk '{s+=$1} END{print int((s + 30*(5-NR))/5)}')
  young=$(young)
  spare=$(spare_mb); mem=$((spare / worker_mb))
  local cpu=$(( $(cores) * idle / 100 - young ))
  [[ $mem -lt $cpu ]] && cpu=$mem
  [[ $cpu -lt 0 ]] && cpu=0
  # A landing gate has the host.
  if gate_runs; then if beside_gate; then cpu=1; else cpu=0; fi; fi
  echo "$cpu"
}
# The runs in the states grep's words name, as `state order id`, oldest first (a submit writes `order` once). A host keeps
# thousands of ended runs, so grep reads the states and the shell looks only at the runs asked for. xargs, because their
# names may not fit one command line. A state that is being renamed right now is a run nobody lists.
walk() { # GREP_WORDS…
  local d s at
  (cd "$runs" && printf '%s\0' */state | xargs -0 grep -H -x "$@" 2>/dev/null) | while IFS=: read -r d s; do
    d=${d%/state}; [[ $s = queued ]] && s=waiting
    at=; { read -r at <"$runs/$d/order"; } 2>/dev/null
    printf '%s\t%s\t%s\n' "$s" "$at" "$d"
  done | sort -t"$(printf '\t')" -k2,2n -k3,3
}
# Run ids in a state, oldest first. `walked` holds the answer for a verb that asks many times about one moment (`status`, `ls`);
# the process that serves the queue never sets it, because its runs change while it works.
ids() { if [[ $1 = 'done' ]]; then walk 'done'; elif [[ -n ${walked+set} ]]; then printf '%s\n' "$walked"; else walk -v 'done'; fi | awk -F'\t' -v state="$1" '$1==state{print $3}'; }
# What this host recorded for a run's files, in whole seconds, read once: `durations.tsv` only grows.
seconds_of() {
  local dir=$runs/$1 unknown=300 seconds
  if [[ ! -s $dir/seconds ]]; then
    case $(cat "$dir/project") in unit) unknown=3;; system | acceptance) unknown=40;; esac
    touch "$root/durations.tsv"
    # By name, not NR==FNR: a run with no files (a typecheck) would read every recorded time as asked for.
    awk -F'\t' -v unknown="$unknown" 'FILENAME==ARGV[1]{want[$1]=1;n++;next} $1 in want{ms[$1]=$2} END{for(f in want)s+=(f in ms)?ms[f]/1000:unknown; print int(n?s:unknown)}' "$dir/files" "$root/durations.tsv" >"$dir/seconds"
  fi
  read -r seconds <"$dir/seconds" && echo "$seconds"
}
is_short() { [[ $(seconds_of "$1") -le $short_seconds ]]; }
# A short unit run may start beside the long ones of a host with no room, so nobody waits ten minutes for a one-minute
# answer. One at a time, and only in memory that is free.
short_seat() { [[ $(cat "$runs/$1/project") = unit ]] && is_short "$1" && seat_free; }
seat_free() {
  local r
  gate_runs && return 1
  for r in $(ids running); do is_short "$r" && return 1; done
  [[ $(spare_mb) -gt $worker_mb ]]
}
is_landing() { [[ -e $runs/$1/landing ]]; }
# Which runs go before which, as their senders said it: landing runs and fixes of a red main, then runs named urgent, then the rest.
rank_of() { if is_landing "$1"; then echo 0; elif [[ -e $runs/$1/urgent ]]; then echo 1; else echo 2; fi; }
# The runs of an owner that wait here, each with the command it belongs to: a long batch is several runs of one command. A
# landing run is not counted, and neither is one of the command that asks.
waiting_of() { # OWNER REQUEST
  local id request
  for id in $(ids waiting); do
    [[ $(cat "$runs/$id/owner") = "$1" ]] && ! is_landing "$id" || continue
    request=$(cat "$runs/$id/request" 2>/dev/null || echo "$id")
    [[ $request = "$2" ]] || echo "$id $request"
  done
}
# The runs that hold an earlier version of the same change for the same owner and project, and whether the files on fd 0 cover
# this part of them. One that has started is named too: its other parts must stay.
older_of() { # ID OWNER PROJECT LINE REQUEST
  local id wanted covered
  wanted=$(cat)
  [[ $4 = - ]] && return 0
  for id in $(ids waiting) $(ids running); do
    [[ $id != "$1" && $(cat "$runs/$id/line" 2>/dev/null) = "$4" && $(cat "$runs/$id/owner") = "$2" && $(cat "$runs/$id/project") = "$3" ]] || continue
    [[ $(cat "$runs/$id/request" 2>/dev/null) != "$5" ]] || continue
    covered=yes; [[ -z $(printf '%s\n' "$wanted" | awk 'NR==FNR{have[$0]=1;next} !($0 in have)' - "$runs/$id/files") ]] || covered=no
    echo "older $id $(state_of "$id") $covered $(wc -l <"$runs/$id/files" | tr -d ' ') $(cat "$runs/$id/whole")"
  done
}
# Seconds before a run sent now would start here: the work that waits before it, each at the workers it asked for, and with
# no room the running one that ends first. A run waits for every one of a higher rank and for none of a lower; among the
# unranked a short one waits for short ones only. A run that is here already (ID) counts what came before it.
ahead() { # short|any ROOM ID RANK (landing, urgent or -)
  local id now order total=0 first= left rank own=2
  case ${4:--} in landing) own=0;; urgent) own=1;; esac
  now=$(date +%s); order=$(cat "$runs/${3:-none}/order" 2>/dev/null || echo 0)
  for id in $(ids waiting); do
    [[ $id = "${3:-}" ]] && continue
    rank=$(rank_of "$id")
    [[ $rank -gt $own ]] && continue
    if [[ $rank = "$own" ]]; then
      [[ $order != 0 && $(cat "$runs/$id/order") -gt $order ]] && continue
      [[ $own != 2 || $1 = any ]] || is_short "$id" || continue
    fi
    total=$((total + $(seconds_of "$id") / $(cat "$runs/$id/want") + 4))
  done
  # Every checkout taken holds a run back like no room does, and there no short one gets a seat either.
  if [[ $(ids running | wc -l) -ge $lanes ]] || { [[ $2 -lt 1 ]] && ! { [[ $1 = short ]] && seat_free; }; }; then
    for id in $(ids running); do
      left=$(( $(seconds_of "$id") / $(cat "$runs/$id/workers") - now + $(cat "$runs/$id/start") ))
      [[ $left -lt 5 ]] && left=5
      [[ -z $first || $left -lt $first ]] && first=$left
    done
    total=$((total + ${first:-20}))
  fi
  # A gate that keeps this host says nothing about its end; it is here five to ten minutes.
  [[ $2 -lt 1 ]] && gate_runs && total=$((total + gate_seconds))
  echo "$total"
}
# The next run: a landing run, in the order they were sent, because a line on main ends the runs other lines still need. Then
# one named urgent, in that order too. Then a long one that waited past the bound (the nightly run never does: it gives way), then the short ones, then the
# rest. Among equals the fair one: fewest running workers for its owner, then the owner served longest ago, then submit order.
# An owner never served here takes its place from when its run was sent: a new name is not a way to the front.
# A heavy run that has to wait is passed over when waiting for this queue's own runs cannot help it, or while as many
# heavy runs as the host takes are running; else it keeps its turn, so small runs do not take its memory for ever.
next_run() {
  local id owner busy r last class now rank pass=no
  now=$(date +%s)
  if [[ -z $(ids running) ]]; then [[ $(spare_mb) -lt $heavy_mb ]] && pass=yes
  elif heavy_full; then pass=yes; fi
  ids waiting | while read -r id; do
    [[ $pass = yes ]] && is_heavy "$(cat "$runs/$id/project")" && continue
    owner=$(cat "$runs/$id/owner"); busy=0
    for r in $(ids running); do [[ $(cat "$runs/$r/owner") = "$owner" ]] && busy=$((busy + $(cat "$runs/$r/workers"))); done
    last=$(cat "$root/served/$owner" 2>/dev/null || cat "$runs/$id/order")
    class=4; rank=$(rank_of "$id")
    if [[ $rank != 2 ]]; then class=$rank busy=0 last=0; elif is_short "$id"; then class=3; elif [[ $owner != nightly-main && $((now - $(cat "$runs/$id/order") / 1000)) -ge $overtake_seconds ]]; then class=2; fi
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

# Where a run of this lane keeps the modules Vitest compiled, made and printed; nothing when it cannot be, and the run then
# uses Vitest's own folder. Vitest empties that one whenever the installed lockfile is not the last run's, and a lane tests
# one branch after another. So each lockfile has a folder, and the ones used last stay: four, or one on a disk short of
# room. The lockfile fixes Vitest, Vite and every patch; Node is no part of it, nor of Vitest's keys, so the name adds it.
# A lane has one run at a time, so nothing else reads the folders this deletes.
module_cache() { # LANE
  local modules=$1/node_modules node name folder keep=$kept_module_caches old
  local base=$modules/.notrecode-module-cache
  [[ -s $modules/.pnpm/lock.yaml && ! -L $modules && ! -L $base ]] || return 0
  node=$(node -p 'process.version + " " + process.arch') && [[ -n $node ]] || return 0
  name=$({ echo "$node"; cat -- "$modules/.pnpm/lock.yaml"; } | git hash-object --stdin) && [[ $name =~ ^[0-9a-f]{40}$ ]] || return 0
  folder=$base/lock-$name
  [[ ! -L $folder ]] && mkdir -p -- "$folder" 2>/dev/null && touch -- "$folder" 2>/dev/null || return 0
  [[ $(disk_mb) -ge $spare_disk_mb ]] || keep=1
  # The touch above is the last use this sorts by.
  ls -t -- "$base" | grep -E '^lock-[0-9a-f]{40}$' | grep -vxF "lock-$name" | tail -n +"$keep" | while IFS= read -r old; do
    [[ -d $base/$old && ! -L $base/$old ]] && rm -rf -- "${base:?}/$old"
  done
  echo "$folder"
}

run_one() { # ID LANE WORKERS, in its own session
  local id=$1 lane=$root/lanes/$2 workers=$3 dir=$runs/$1 sha print rc=0 project
  # The end of a run whose result finds no room on the disk, written while there is some: a rename needs none.
  echo 73 >"$dir/rc.lost"; echo 'done' >"$dir/state.lost"
  sha=$(cat "$dir/sha"); project=$(cat "$dir/project")
  exec >>"$dir/log" 2>&1
  enter_slice $$ || echo "[queue] this run is not in $run_slice, so it has the same CPU weight as a gate here"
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
    local compiled=; [[ $project = unit || $project = system ]] && compiled=$(module_cache "$lane")
    command=(node node_modules/vitest/vitest.mjs run --project "$project" --maxWorkers="$workers" ${compiled:+"--fsModuleCachePath=$compiled"} --reporter=default --reporter=./tooling/test-remote/detached-reporter.ts ${files[@]+"${files[@]}"})
    [[ $project = typecheck ]] && command=(node tooling/typecheck/main.ts --all --allow-local)
    [[ $project = preflight ]] && command=(node tooling/preflight/main.ts --at-once "$workers")
    local -a limited; limited=()
    [[ -s $dir/limit ]] && limited=(bash "$0" _limited "$(cat "$dir/limit")")
    local began; began=$(now_ms)
    # The run is one process group: the cap, a stop and a normal end all leave nothing of it behind.
    ${limited[@]+"${limited[@]}"} env CI=1 NOTRECODE_HOST_SLICES=off NOTRECODE_HEAVY_QUEUE=off NOTRECODE_TYPECHECK_CHECKERS="$workers" ${recording[@]+"${recording[@]}"} nice -n 19 perl -e '
      my ($m, $stop) = (shift, shift); my ($p, $asked);
      my $end = sub { kill "TERM", -$p; sleep 2; kill "KILL", -$p; exit shift };
      $SIG{TERM} = $SIG{INT} = sub { $p ? $end->(143) : ($asked = 1) }; $SIG{ALRM} = sub { $end->(124) };
      exit 143 if $asked || -e $stop;
      my $child = fork; if (!$child) { setpgrp(0,0); $SIG{$_} = "DEFAULT" for qw(TERM INT ALRM); exec @ARGV; exit 127 }
      $p = $child; $end->(143) if $asked;
      alarm $m; waitpid $p, 0; my $s = $?; kill "KILL", -$p; exit($s & 127 ? 128 + ($s & 127) : $s >> 8)' "$cap" "$dir/stop" "${command[@]}"
    rc=$?
    [[ $rc = 137 && -s $dir/limit ]] && echo "[queue] ended at the $(cat "$dir/limit") MB a run may take beside a landing gate: not a red test, send it again"
    # These two have no reporter: the exit code is the one result. Any other code than 0 and 1 says it did not finish.
    if [[ $project = typecheck || $project = preflight ]] && [[ $rc = [01] ]]; then
      printf '\n@@notre-file {"file":"%s","state":"%s","at":%s,"ms":%s}\n' "$project" "$([[ $rc = 0 ]] && echo passed || echo failed)" "$began" "$(($(now_ms) - began))" || rc=73
    fi
  fi
  # Taken before the run counts as ended: the next run of this lane starts by cleaning it.
  if [[ -s $dir/recording && -e $lane/.git ]]; then
    git -C "$lane" add -A && git -C "$lane" diff --cached --binary --no-renames --no-ext-diff --no-color HEAD >"$dir/recorded"
  fi
  mark "$id" ended
  if echo "$rc" >"$dir/rc.next" && mv -- "$dir/rc.next" "$dir/rc" && set_state "$id" 'done'; then rm -f -- "$dir"/{rc,state}.lost
  else mv -- "$dir/rc.lost" "$dir/rc"; mv -- "$dir/state.lost" "$dir/state"; fi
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

# A host that went down without closing its files leaves some of the last written ones empty: packages of a lane, which its
# fingerprint still calls installed, and refs of repo.git (emi, 2026-12-24: 209 files of one package). After a restart, clean
# or not, every lane is therefore made anew by its next run. No run of before the restart is alive then.
lanes_after_restart() {
  local now lane; now=$(cat "$boot_file" 2>/dev/null || sysctl -n kern.bootsessionuuid 2>/dev/null)
  [[ -n $now ]] || return 0
  if [[ -e $root/boot && $(tr -d '\0' <"$root/boot") != "$now" ]]; then
    for lane in "$root"/lanes/*/; do
      lane=$(basename "$lane"); [[ $lane =~ ^[0-9]+$ ]] || continue
      rm -f -- "$root/lanes/$lane.modules"; mv -- "$root/lanes/$lane" "$root/gone-$lane-$$" || continue
      echo "$(date +%s) lane $lane went: this host restarted"
    done
    [[ -d $root/repo.git/refs ]] && find "$root/repo.git/refs" -type f -size 0 -delete
    rm -rf -- "${root:?}"/gone-* &
  fi
  printf '%s\n' "$now" >"$root/boot"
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
  # Asked to end, it ends between two looks at the queue, never between a run's start and the note of its pid.
  local ending=; trap 'ending=yes' TERM
  local id lane l r used free want waited oldest disk gate last_gate='' holder
  prune; lanes_after_restart 8>&- 9>&- >>"$root/drain.log" 2>&1; let_lanes_go 8>&- 9>&- >>"$root/drain.log" 2>&1
  # Only this process takes runs, so one that is taken and has no state was left by a queue killed in between. An empty state
  # is the same: a machine that went down with the write not on its disk (emi, 2026-12-24).
  for l in "$runs"/*/taken; do [[ ! -e $l || -s ${l%taken}state ]] || mv -- "$l" "${l%taken}state"; done
  while :; do
    [[ -z $ending ]] || exit 0
    # A run whose process died with the host (a reboot) goes back to the queue once.
    for id in $(ids running); do
      if ! alive "$(cat "$runs/$id/pid" 2>/dev/null)" && [[ $(state_of "$id") = running ]]; then
        if [[ -f $runs/$id/requeued ]]; then echo 72 >"$runs/$id/rc"; set_state "$id" done
        else : >"$runs/$id/requeued"; rm -f -- "$runs/$id/taken"; set_state "$id" waiting; fi
      fi
    done
    gate=; if gate_runs; then holder=$(gate_holder); gate=${holder:-shards}; for r in $(ids running); do : >"$runs/$r/gate"; done; fi
    # Another gate, or none: the last one ended. Shards of one from elsewhere are not known apart.
    if [[ -n $last_gate && $gate != "$last_gate" && ( $last_gate != shards || -z $gate ) && -n $(ids waiting) ]]; then : >"$root/owed"; fi
    last_gate=$gate
    id=$(next_run)
    if [[ -z $id && -z $(ids running) && -z $(ids waiting) ]]; then rm -f -- "$root/owed"; break; fi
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
      # A machine that is always busy still serves: one worker at low priority, memory permitting.
      [[ $free -lt 1 && -z $gate && $waited -ge $starve_seconds && $(spare_mb) -gt $worker_mb && $used = " " ]] && free=1
      [[ $free -lt 1 ]] && short_seat "$id" && free=1
      heavy_waits "$(cat "$runs/$id/project")" && free=0
      if [[ -n $lane && $free -ge 1 ]]; then
        [[ $free -gt $want ]] && free=$want
        take "$id" taken || continue # its client took it back this moment
        rm -f -- "$root/owed" "$runs/$id/limit"
        # A gate that ended since this look at the queue owes its start to this run, not to a second one.
        last_gate=
        [[ -n $gate && -n $run_slice && -d $proc/self ]] && echo "$beside_mb" >"$runs/$id/limit"
        echo "$free" >"$runs/$id/workers"; echo "$lane" >"$runs/$id/lane"; date +%s >"$runs/$id/start"; uptime >"$runs/$id/load"
        echo "idle $(paste -sd' ' "$root/idle" 2>/dev/null) free-mb $(free_mb) $(gate_runs && echo gate || echo no-gate)" >"$runs/$id/measured"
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

# Which version serves the queue: the one last seen on main (`newest`: that time and the file), whoever submits. So neither
# an older checkout nor a version still in the making brings its own; without a word from main it is the caller's.
serving_script() {
  local at name=
  read -r at name 2>/dev/null <"$root/newest"
  if [[ $name =~ ^host-[a-z0-9-]+\.sh$ && -f $root/$name ]]; then echo "$root/$name"; else echo "$self"; fi
}
claim_newest() {
  local at=0
  [[ $main_at =~ ^[0-9]+$ ]] || return 0
  read -r at _ 2>/dev/null <"$root/newest"
  [[ $main_at -gt ${at:-0} ]] || return 0
  printf '%s %s\n' "$main_at" "$(basename "$self")" >"$root/newest.$$" && mv -- "$root/newest.$$" "$root/newest"
}
queue_free() { (exec 9>"$root/drain.lock"; flock -n 9); }
# The queue processes of another version than SCRIPT. A subshell shows its parent's command line and is left out.
other_queues() { # SCRIPT
  ps -axo pid=,ppid=,args= | awk -v from="$root/host-" -v keep="$1" '
    NF == 5 && $3 ~ /bash$/ && index($4, from) == 1 && $5 == "drain" { parent[$1] = $2; script[$1] = $4 }
    END { for (p in parent) if (!(parent[p] in parent) && script[p] != keep) print p }'
}
start_drain() {
  local script pid
  claim_newest; script=$(serving_script)
  # Held means one is alive, and it looks at the queue again before it ends. One of another version gives way: what runs goes
  # on without it, and what waits is files.
  if ! queue_free; then
    [[ -e $root/newest && -n $(other_queues "$script") ]] || return 0
    exec 6>"$root/admit.lock"; flock 6
    for pid in $(other_queues "$script"); do kill -TERM "$pid" 2>/dev/null; done
    for _ in $(seq 1 100); do queue_free && break; [[ -n $(other_queues "$script") ]] || break; sleep 0.1; done
    exec 6>&-
    queue_free || return 0
  fi
  if [[ -n ${NOTRECODE_TEST_DETACHED_LAUNCHER:-} ]]; then $NOTRECODE_TEST_DETACHED_LAUNCHER bash "$script" drain >/dev/null 2>&1 </dev/null
  else
    local -a awake; awake=()
    while IFS= read -r word; do awake+=("$word"); done < <(keep_awake)
    perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec @ARGV' ${awake[@]+"${awake[@]}"} bash "$script" drain </dev/null >>"$root/drain.log" 2>&1
  fi
  wake
}

# Seconds a run has waited, asked while a gate holds this host.
behind_gate() { echo $(( ($(now_ms) - $(cat "$runs/$1/order")) / 1000 )); }
report() { # ID
  local id=$1 dir=$runs/$1
  echo "state $(state_of "$id")"
  [[ -f $dir/rc ]] && echo "rc $(cat "$dir/rc")"
  [[ -f $dir/workers ]] && echo "workers $(cat "$dir/workers")"
  [[ -f $dir/load ]] && echo "load $(sed 's/.*average[s]*: *//' "$dir/load")"
  echo "whole $(cat "$dir/whole")"; echo "attempt $(cat "$dir/attempt")"; echo "project $(cat "$dir/project")"; echo "note $(cat "$dir/note" 2>/dev/null || echo -)"
  [[ -f $dir/replaced ]] && echo "replaced $(cat "$dir/replaced")"
  [[ -e $dir/gate ]] && echo 'gate yes'
  [[ $(state_of "$id") = waiting ]] && gate_runs && ! beside_gate && echo "behind-gate $(behind_gate "$id")"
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

# How long ago, in the one unit a reader needs.
ago() { local s=$(( ($(now_ms) - $1) / 1000 )); if [[ $s -lt 120 ]]; then echo "${s}s"; elif [[ $s -lt 7200 ]]; then echo "$((s / 60))min"; else echo "$((s / 3600))h"; fi; }
# One line for `ls`: what it runs, how far it is, and since when it has been in that state.
summary() {
  local id=$1 dir=$runs/$1 state since finished red
  state=$(state_of "$id")
  case $state in running) since=picked;; 'done') since=ended;; *) since=submitted;; esac
  since=$(awk -v name="$since" '$1 == name {at=$2} END{print at}' "$dir/events")
  finished=$(grep -a -c -E '^@@notre-file .*"state":"(passed|failed)"' "$dir/log"); red=$(grep -a -c '^@@notre-file .*"state":"failed"' "$dir/log")
  echo "$id $state $(cat "$dir/owner") $(cat "$dir/project") $finished/$(wc -l <"$dir/files" | tr -d ' ') files, $red red, rc=$(cat "$dir/rc" 2>/dev/null)${since:+, for $(ago "$since")}$(case $(rank_of "$id") in 0) echo ' landing';; 1) echo ' urgent';; esac)"
}

verb=${1:-ls}; [[ $# -gt 0 ]] && shift
case $verb in
  status)
    walked=$(walk -v 'done')
    space=$(room); landing=${7:--}; heavy_waits "${5:-unit}" && space=0
    echo "cores $(cores)"; echo "room $space"; echo "ahead-short $(ahead short "$space" "${1:-}" "$landing")"; echo "ahead-any $(ahead any "$space" "${1:-}" "$landing")"; echo "free-disk-mb $(disk_mb)"; echo "min-disk-mb $min_disk_mb"; echo "free-mb $(free_mb)"; echo "queued $(ids waiting | wc -l | tr -d ' ')"
    echo "running-workers $(for r in $(ids running); do cat "$runs/$r/workers"; done | awk '{s+=$1} END{print s+0}')"
    command -v flock >/dev/null || echo "lacks flock"
    if [[ -f $runs/${1:-none}/state ]]; then
      echo "known $(state_of "$1")"; echo "known-attempt $(cat "$runs/$1/attempt")"; echo "known-files $(wc -l <"$runs/$1/files" | tr -d ' ')"
      joinable "$1" && echo "joinable yes"
      [[ $(state_of "$1") = waiting ]] && gate_runs && [[ $space -lt 1 ]] && echo "behind-gate $(behind_gate "$1")"
    fi
    [[ -d $root/repo.git ]] && echo "tip $(git -C "$root/repo.git" rev-parse -q --verify refs/heads/main 2>/dev/null)"
    [[ -n ${2:-} ]] && git -C "$root/repo.git" cat-file -e "$2^{commit}" 2>/dev/null && echo "has-base yes"
    gate_runs && ! beside_gate && echo "gate yes"
    echo "waiting-limit $waiting_limit"
    waiting_of "${3:-}" "${4:-}" | sed 's/^/mine /'
    # The requested files arrive on fd 0; the times this host recorded for them go back.
    wanted=$(cat); touch "$root/durations.tsv"
    printf '%s\n' "$wanted" | older_of "${1:-}" "${3:-}" "${5:-}" "${6:--}" "${4:-}"
    printf '%s\n' "$wanted" | awk -F'\t' 'NR==FNR{want[$1]=1;next} $1 in want{ms[$1]=$2} END{for(f in ms)print "ms " ms[f] " " f}' - "$root/durations.tsv"
    exit 0;;
  submit)
    # ID SHA BASE OWNER PROJECT WANT FILES_BYTES WHOLE (the files of every host's part together) ATTEMPT NOTE (base64url, or -) RECORDING (NAME=value,… or -)
    # REQUEST (the command it belongs to) LINE (the change it is a version of, or -) RANK (landing, urgent or -) FREES (the runs it will replace, with commas, or `any`: admit it whatever waits)
    # stdin: the file list, then the pack.
    # Without it the queue's lock reads as held: the run would wait for a process that is not there.
    command -v flock >/dev/null || { echo "this host has no flock, which the queue needs: install it (util-linux; on macOS \`brew install flock\`), then submit again" >&2; exit 69; }
    id=$1; valid_id "$id"; dir=$runs/$id
    [[ $4 =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad owner" >&2; exit 2; }
    [[ ${11:--} =~ ^(-|[A-Z_]+=[A-Za-z0-9_.-]+(,[A-Z_]+=[A-Za-z0-9_.-]+)*)$ ]] || { echo "bad recording switch" >&2; exit 2; }
    [[ ${12:-$id}${13:--} =~ ^[A-Za-z0-9-]+$ ]] || { echo "bad request" >&2; exit 2; }
    [[ -d $root/repo.git ]] || git init -q --bare "$root/repo.git"
    mkdir -p -- "$root/incoming"; part=$(mktemp -d "$root/incoming/XXXXXXXX"); trap 'rm -rf -- "$part"' EXIT
    perl -e 'binmode STDIN; my $n = shift; while ($n > 0) { my $r = sysread(STDIN, my $b, $n); exit 1 unless $r; syswrite(STDOUT, $b); $n -= $r }' "$7" >"$part/files" || exit 74
    git -C "$root/repo.git" index-pack --stdin --fix-thin >/dev/null || exit 73
    git -C "$root/repo.git" update-ref "refs/runs/$id" "$2" || exit 73
    git -C "$root/repo.git" merge-base --is-ancestor refs/heads/main "$3" 2>/dev/null || ! git -C "$root/repo.git" rev-parse -q --verify refs/heads/main >/dev/null && git -C "$root/repo.git" update-ref refs/heads/main "$3"
    printf '%s\n' "$2" >"$part/sha"; printf '%s\n' "$4" >"$part/owner"; printf '%s\n' "$5" >"$part/project"; printf '%s\n' "$6" >"$part/want"; printf '%s\n' "$8" >"$part/whole"; printf '%s\n' "$9" >"$part/attempt"; printf '%s\n' "${10:--}" >"$part/note"
    printf '%s\n' "${11:--}" | tr ',' '\n' | grep -v '^-$' >"$part/recording"
    now_ms >"$part/order"; printf 'submitted\t%s\n' "$(cat "$part/order")" >"$part/events"; : >"$part/log"; echo waiting >"$part/state"; basename "$self" >"$part/script"
    printf '%s\n' "${12:-$id}" >"$part/request"; printf '%s\n' "${13:--}" >"$part/line"; [[ ${14:--} = landing || ${14:--} = urgent ]] && : >"$part/${14}"
    # Counted again here, one submit at a time: two commands sent together each saw a free place.
    exec 6>"$root/admit.lock"; flock 6
    if [[ ! -e $dir && ${14:--} != landing && ${15:--} != any ]]; then
      others=$(waiting_of "$4" "${12:-$id}" | awk -v frees=",${15:--}," 'index(frees, "," $1 ",") == 0' )
      if [[ $(printf '%s' "$others" | awk '{print $2}' | sort -u | grep -c .) -ge $waiting_limit ]]; then
        echo "$waiting_limit runs of $4 already wait here ($(printf '%s\n' "$others" | awk '{print $1}' | paste -sd' ' -)): put the files into one run instead of sending another" >&2; exit 75
      fi
    fi
    # The rename is the admission: a second identical request finds the folder and joins it. `mv -T` is GNU only.
    if perl -e 'exit(rename($ARGV[0], $ARGV[1]) ? 0 : 1)' "$part" "$dir"; then echo submitted
    elif joinable "$id"; then echo joined
    else echo "an earlier run of $id is still ending here: submit again in a few seconds" >&2; exit 75; fi
    exec 6>&-
    start_drain;;
  started)
    valid_id "$1"; end=$(( $(date +%s) + ${2:-0} ))
    [[ $(state_of "$1") = waiting ]] && start_drain
    while [[ $(state_of "$1") = waiting && $(date +%s) -lt $end ]]; do sleep 0.1; done
    state_of "$1";;
  release)
    valid_id "$1"; dir=$runs/$1
    if [[ $(cat "$dir/attempt" 2>/dev/null) = "${2:-}" && $(state_of "$1") = waiting ]] && take "$1" released; then
      # Stopped between the look and the rename: it has an answer, which stays.
      case $(cat "$dir/released") in waiting | queued) rm -rf -- "${runs:?}/$1"; echo released; exit 0;; esac
      mv -- "$dir/released" "$dir/state"
    fi
    echo kept;;
  wait)
    valid_id "$1"; end=$(( $(date +%s) + ${2:-0} ))
    [[ -d $runs/$1 ]] || { echo 'state unknown'; exit 0; }
    [[ $(state_of "$1") = done ]] || start_drain
    # A run still waiting may have been submitted to a process that has ended since, or that is of an older version.
    turn=0 before=$(state_of "$1")
    if [[ ${3:-} = live && $before != done && $(cat "$runs/$1/project") != typecheck && $(cat "$runs/$1/project") != preflight ]]; then
      while [[ $(state_of "$1") = waiting && $(date +%s) -lt $end ]]; do
        sleep 0.1; turn=$((turn + 1)); [[ $((turn % 50)) = 0 ]] && start_drain
      done
      # Whole lines only. `rc` is looked at before the read, so the lines written up to it are never missed.
      perl -MTime::HiRes=sleep -e '$| = 1; my ($dir, $end, $shown) = @ARGV; open(my $log, "<", "$dir/log") or exit; my $rest = "";
        while (1) { my $ended = -e "$dir/rc"; while (sysread($log, my $part, 65536)) { $rest .= $part }
          while ($rest =~ s/^([^\n]*)\n//) { my $line = $1; next if $line =~ /^\@\@notre-file / || $shown-- > 0; print "\@\@live $line\n" }
          last if $ended || time >= $end; sleep 0.1 }' "$runs/$1" "$end" "${4:-0}"
    fi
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
  log)
    valid_id "$1"; dir=$runs/$1; [[ -d $dir ]] || { echo 'state unknown'; exit 0; }
    [[ ${2:-} =~ ^[0-9]+$ ]] || { echo "bad line count" >&2; exit 2; }
    pattern=.; [[ ${3:--} = - ]] || pattern=$(perl -MMIME::Base64 -e '(my $p = shift) =~ tr{-_}{+/}; print decode_base64($p)' -- "$3")
    grep -E -e "$pattern" </dev/null >/dev/null 2>&1; [[ $? = 2 ]] && { echo 'state bad-pattern'; exit 0; }
    echo "state $(state_of "$1")"; echo '@@log'
    # Colours go first, so a pattern matches what a reader sees.
    grep -a -v '@@notre-file' "$dir/log" | perl -pe 's/\e\[[0-9;]*[A-Za-z]//g' | grep -a -E -e "$pattern" | tail -n "$2" | cut -c1-400
    exit 0;;
  raise)
    # A run asked for again with a rank is the one that waits here already: it moves up instead of being sent twice.
    valid_id "$1"; [[ $2 = landing || $2 = urgent ]] || { echo "bad rank" >&2; exit 2; }
    [[ $(state_of "$1") = waiting ]] && : >"$runs/$1/$2" && echo raised;;
  replace)
    # Its state goes first, by the rename that only one can win: what the queue has started stays.
    valid_id "$1"; valid_id "$2"; dir=$runs/$1
    [[ $(state_of "$1") = waiting ]] && take "$1" replacing || { echo kept; exit 0; }
    echo "$2" >"$dir/replaced"; echo 143 >"$dir/rc"; set_state "$1" 'done'; rm -f -- "$dir/replacing"
    echo replaced;;
  recorded) valid_id "$1"; cat -- "$runs/$1/recorded";;
  drop)
    # A request that reached only some hosts must leave nothing to join. One already started is stopped by its own id.
    valid_id "$1"; [[ $(cat "$runs/$1/attempt" 2>/dev/null) = "${2:-}" ]] || { state_of "$1"; exit 0; }
    bash "$self" stop "$1" >/dev/null
    for _ in $(seq 1 50); do [[ $(state_of "$1") = running ]] || break; sleep 0.1; done
    [[ $(state_of "$1") = done ]] && rm -rf -- "${runs:?}/$1"
    state_of "$1";;
  ls)
    walked=$(walk -v 'done')
    read -r count size < <(packs); echo "repo.git: $size MB in $count packs; $(disk_mb) MB of disk free$(gate_runs && echo '; a landing gate runs here')"
    echo "machine: load$(uptime | sed 's/.*average[s]*://'), $(cores) cores, $(free_mb) MB of memory free, room for $(room) workers"
    disk_short
    for id in $(ids running) $(ids waiting) $(ids 'done' | tail -n 10); do summary "$id"; done;;
  disk) start_drain; disk_short;; # a queue start is what lets idle lanes go
  drain) drain;;
  _run) run_one "$@";;
  _limited) # MEMORY_MB COMMAND...: a process of its own, so the limit ends the command and not the shell that notes the result
    enter_slice $$ "$1" || echo "[queue] this run has no memory limit beside the gate"
    shift; exec "$@";;
  *) echo "unknown verb $verb" >&2; exit 2;;
esac
