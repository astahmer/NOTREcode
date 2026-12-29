#!/usr/bin/env bash
# The host half of a detached test run: `ssh <host> bash -s -- <verb> …` with disk.sh and this file on stdin (detached.ts sends them).
#   status ID BASE OWNER REQUEST PROJECT LINE RANK SHA  what this host has: room, queue, whether ID exists, the newest commit
#                                     it can diff from, which runs of OWNER wait, which of them ID is a newer version of, and
#                                     which runs on their way hold the same files of the same tree (SHA, or - for no such look)
#   submit ID SHA BASE OWNER PROJECT WANT BYTES WHOLE ATTEMPT …  a run; the file list and the git pack follow on fd 0
#   raise ID landing|urgent           a run that still waits here takes this rank
#   replace ID BY                     ends a run that still waits, because BY is a newer version of it
#   started ID SECONDS                its state as soon as it no longer waits, or after SECONDS
#   release ID ATTEMPT                gives a run that still waits back to its client, which sends it to a freer host: `released RANK` or `kept`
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
# A typecheck waits for another one on this host. That is no part of the cap, and gets twice it: two checks before this one.
lock_wait_seconds=${NOTRECODE_TEST_DETACHED_LOCK_WAIT_SECONDS:-1200}
worker_mb=${NOTRECODE_TEST_DETACHED_WORKER_MB:-900}
reserve_mb=${NOTRECODE_TEST_DETACHED_RESERVE_MB:-1500}
# What a typecheck, a handover check, a precheck, a preflight or a run with browsers and servers takes at its height, whatever its workers.
heavy_mb=${NOTRECODE_TEST_DETACHED_HEAVY_MB:-3000}
# So long the memory a run has not taken yet is kept for it: it installs and starts before it grows.
grow_seconds=${NOTRECODE_TEST_DETACHED_GROW_SECONDS:-60}
sample_seconds=${NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS:-1}
starve_seconds=${NOTRECODE_TEST_DETACHED_STARVE_SECONDS:-20}
# A run of at most this many recorded seconds is short: it goes before longer ones. Any run that waited for the second goes before both;
# the file `overtake-seconds` of a host says another number there, read each time a run is picked.
short_seconds=${NOTRECODE_TEST_DETACHED_SHORT_SECONDS:-60}
overtake_seconds=${NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS:-900}
# And one that waited for so long goes once before the landing and urgent runs too (`next_run`).
patience_seconds=${NOTRECODE_TEST_DETACHED_PATIENCE_SECONDS:-2700}
# A unit run of at most this many recorded seconds may start beside the long ones of a host with no room (`short_seat`).
seat_seconds=${NOTRECODE_TEST_DETACHED_SEAT_SECONDS:-240}
# After a run in the seat has ended, no run passes the first in line for this long: the idle CPU is a mean of five seconds, so until
# then the ended run still hides the free core from it.
seat_rest_seconds=6
# Where `beside-gate` counts, only a run recorded at less than this starts beside a landing gate (`is_brief`).
brief_seconds=300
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
# `waits.tsv` gets a line at most this often, and keeps its newest three quarters when it has more than so many lines: two days
# if every line that may be written is.
note_seconds=${NOTRECODE_TEST_DETACHED_NOTE_SECONDS:-10}
note_limit=${NOTRECODE_TEST_DETACHED_NOTE_LIMIT:-20000}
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
# The same for a typecheck: one checker takes up to 3.1 GB, and with 3,000 MB some were killed or crawled (2026-12-25).
beside_typecheck_mb=${NOTRECODE_TEST_DETACHED_BESIDE_TYPECHECK_MB:-4000}
# Such a run is ended once it read back this many pages PER SECOND, over SECONDS: just below what it needs, the kernel drops
# the program's own file pages and reads them again, and nothing fails. Measured on cachyos: 90,000 a second at 2,950 MB,
# under 42,000 in a whole run with room. The kernel's memory pressure stayed at 1.35 % meanwhile, so it is no sign of this.
crawl_pages=${NOTRECODE_TEST_DETACHED_CRAWL_PAGES:-10000}
crawl_seconds=${NOTRECODE_TEST_DETACHED_CRAWL_SECONDS:-30}
groups=${NOTRECODE_TEST_DETACHED_GROUPS:-/sys/fs/cgroup}
# A run its limit ended waits this long for a moment without a gate. Then it ends and says so, rather than wait all evening.
alone_seconds=${NOTRECODE_TEST_DETACHED_ALONE_SECONDS:-1800}
gate_grows_mb=${NOTRECODE_TEST_DETACHED_GATE_GROWS_MB:-1500}
seat_fresh_seconds=60
gate_seconds=300
# Another value after every start of the machine.
boot_file=${NOTRECODE_TEST_DETACHED_BOOT:-/proc/sys/kernel/random/boot_id}
# Every submit adds a pack to repo.git; past this many, git makes one of them when nothing runs.
max_packs=${NOTRECODE_TEST_DETACHED_MAX_PACKS:-20}
mkdir -p -- "$root/runs" "$root/lanes"
runs=$root/runs
# A job of the job runner may have told its own number (job-runner.sh), and Vitest takes that before the --maxWorkers of a run here.
unset VITEST_MAX_WORKERS
# The folder of the job runner (job-runner.sh): its jobs take workers of this host too.
jobs=${NOTRECODE_TEST_DETACHED_JOBS:-$HOME/fleet/scratch/fj}
# The client writes this file under its content hash, so two versions never replace each other while one runs.
self=$root/$(basename "$0")
# When this file is the one on main: the time of main's newest commit, from the client. Empty for every other version.
main_at=${NOTRECODE_TEST_DETACHED_MAIN:-}

# The one line of a small file in `got`, or DEFAULT. A `$(cat …)` starts a process, and a status call reads five files of every run
# that waits: 354 starts on a host with 26 waiting (cachyos, 2026-12-24). The functions that say they answer in `got` do it for the same reason.
line_of() { got=; { IFS= read -r got <"$1"; } 2>/dev/null; got=${got:-${2:-}}; } # FILE [DEFAULT]
now_ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
mark() { printf '%s\t%s\n' "$2" "$(now_ms)" >>"$runs/$1/events"; }
# One process serves the runs of every checkout, whatever version each has. A run is therefore run by the script it came with
# (`script`), and it waits under a word of its own: until 2026-12-23 the word was `queued`, and a process of that age ran each
# run with its own script, which took a `preflight` for a vitest project. It does not see these; this one serves both.
# Between `take` and the next word a run has no state file: `taken` says that this host is starting it.
state_of() { local s; s=$(cat -- "$runs/$1/state" 2>/dev/null || { [[ -e $runs/$1/taken ]] && echo running || echo unknown; }); [[ $s = queued ]] && s=waiting; echo "$s"; }
# Perl for a process that waits for a caller: `gone` is true once nobody reads its output any more. ssh leaves a command without
# a terminal running after its caller is gone. Linux reports that on a pipe as an error, macOS as something to read.
reader='use IO::Poll qw(POLLIN POLLERR POLLHUP); my $reader = IO::Poll->new; my $gone = POLLERR | POLLHUP; $gone |= POLLIN if -p STDOUT;
  $reader->mask(*STDOUT => $gone); sub gone { $reader->poll(0) > 0 && $reader->events(*STDOUT) & $gone }'
# Looks at a run's state ten times a second until it no longer matches STAYS (a Perl pattern) or END has come. One process for
# the whole wait: a shell loop starts six for each look, and fifteen waiting calls kept a Mac at 960 starts a second.
# It ends with its caller, so a call that is killed leaves nothing behind. While the run waits it looks every 5 s whether the
# queue that serves it still lives, and starts one when none does.
watch_state() { # ID END STAYS
  while :; do
    perl -MTime::HiRes=sleep -MFcntl=:flock -e "$reader"' my ($dir, $end, $stays, $lock) = @ARGV; my $caller = getppid; my $look = time + 5;
      while (time < $end && getppid == $caller) { my $state = -e "$dir/taken" ? "running" : "unknown";
        if (open(my $file, "<", "$dir/state")) { $state = <$file> // ""; chomp $state }
        $state = "waiting" if $state eq "queued"; last if $state !~ /$stays/; exit 3 if gone();
        if ($state eq "waiting" && time >= $look) { $look = time + 5; my $held; exit 4 if open($held, ">>", $lock) && flock($held, LOCK_EX | LOCK_NB) }
        sleep 0.1 }' "$runs/$1" "$2" "$3" "$root/drain.lock"
    case $? in 3) exit 3;; 4) start_drain;; *) return 0;; esac
  done
}
set_state() { printf '%s\n' "$2" >"$runs/$1/state.next" && mv -- "$runs/$1/state.next" "$runs/$1/state"; }
# A run that waits is started here or given back, never both: a rename of its state succeeds once.
take() { mv -- "$runs/$1/state" "$runs/$1/$2" 2>/dev/null; }
# Opened read-write, a FIFO never blocks its writer when nothing reads it.
wake() { [[ -p $root/wake ]] && { exec 7<>"$root/wake"; echo x >&7; exec 7>&-; }; return 0; }
valid_id() { [[ $1 =~ ^[a-z0-9-]{6,64}$ ]] || { echo "bad run id" >&2; exit 2; }; }
alive() { [[ ${1:-} =~ ^[0-9]+$ ]] && kill -0 "$1" 2>/dev/null; }
gate_holder() { local pid; pid=$(cat "$gate_lock/pid" 2>/dev/null); writer_lives "$gate_lock/pid" "$pid" && echo "$pid"; }
gate_shells() {
  local marker
  gate_holder
  for marker in "$gate_shards"/*; do writer_lives "$marker" "${marker##*/}" && echo "${marker##*/}"; done
  return 0
}
gate_runs() { [[ -n $(gate_shells) ]]; }
# Every part of the gate here is in its slice, so it gets the CPU before a run does.
gate_fenced() {
  local pid
  [[ -n $run_slice ]] || return 1
  for pid in $(gate_shells); do grep -q "/$gate_slice/" "$proc/$pid/cgroup" 2>/dev/null || return 1; done
}
# The switch of a host that cannot fence a gate (a Mac): the file `beside-gate` names the MB, past the reserve, that must be free
# for one brief unit or system run to start beside one. No file, no whole number from 1 in it, or a file older than `seat_fresh_seconds`:
# off, so it ends with whoever keeps it fresh, also when that one is killed or the host restarts. Answers in `got`.
seat_mb() { line_of "$root/beside-gate"; [[ $got =~ ^[1-9][0-9]*$ ]] && ! gate_fenced && seat_fresh; }
seat_fresh() { perl -e 'my $t = (stat $ARGV[0])[9]; exit !(defined $t && time - $t <= $ARGV[1])' "$root/beside-gate" "$seat_fresh_seconds"; }
takes_seat() { [[ $1 = unit || $1 = system ]]; } # PROJECT
# Beside a gate nothing starts, with three exceptions, each while no other run is there: one run when the gate is fenced, one
# brief unit or system run where `beside-gate` allows it, and one after each gate that ended while runs waited (`owed`), so gates
# back to back do not hold a run for ever. Where `beside-gate` counts, the third is off: a long run beside the next gate is what
# it keeps out, and a typecheck has no recorded time.
beside_gate() { # PROJECT BRIEF (yes or empty)
  local spare got
  [[ -z $(ids running) ]] || return 1
  spare=$(spare_mb)
  if seat_mb; then [[ -n $2 && $spare -ge $got ]] && takes_seat "$1"; return; fi
  if [[ -e $root/owed ]]; then [[ $spare -gt $worker_mb ]]; else gate_fenced && [[ $spare -ge $((beside_mb + gate_grows_mb)) ]]; fi
}
# Whether such a run waits for the one beside the gate, not for the gate: its end is the next start.
after_neighbour() { local got; [[ -n $2 ]] && takes_seat "$1" && seat_mb && [[ -n $(ids running) ]]; } # PROJECT BRIEF
# Whether a run that starts beside a gate gets a memory limit: only Linux has the slices for one.
limits_memory() { [[ -n $run_slice && -d $proc/self ]]; }
# Moves a process, and what it starts from then on, into a group of its own in the runs' slice. A `whole` group ends as one
# when the kernel ends any of it, so no half of a run is left to report a red; with MEMORY_MB it also ends at that limit.
enter_slice() { # PID [whole [MEMORY_MB]]
  local looks=0 count=3 unit slice group; local -a more; more=()
  # A host without slices has nothing to enter, but a limit that cannot be set is a refusal.
  [[ -n $run_slice ]] && command -v busctl >/dev/null || { [[ -z ${3:-} ]]; return; }
  export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
  [[ -n ${2:-} ]] && { count=4; more=(OOMPolicy s kill); }
  [[ -n ${3:-} ]] && { count=6; more+=(MemoryMax t $(($3 * 1048576)) MemorySwapMax t 0); }
  unit=notrecode-run-$1-$RANDOM.scope
  busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' \
    "$unit" fail "$count" PIDs au 1 "$1" Slice s "$run_slice" CollectMode s inactive-or-failed ${more[@]+"${more[@]}"} 0 >/dev/null || return 1
  # The answer comes before the move, and a child started in between would stay behind. It waits for this very group: a run's
  # command starts inside the slice already, and three of twelve got away from their limit that way (2026-12-24).
  while ! grep -qF "/$run_slice/$unit" "$proc/$1/cgroup" 2>/dev/null; do looks=$((looks + 1)); [[ $looks -lt 100 ]] || return 1; sleep 0.02; done
  group=$(cut -d: -f3- "$proc/$1/cgroup"); slice=${group%"/$run_slice/"*}/$run_slice
  [[ $(cat "/sys/fs/cgroup$slice/cpu.idle" 2>/dev/null) = 1 ]] || systemctl --user set-property --runtime "$run_slice" CPUWeight=idle
}
# Ends a process that crawls at the memory limit of its group, as the kernel ends one that asks for more. It stays outside
# that group, and ends with the process.
end_crawl() { # PID
  perl -e 'my ($pid, $proc, $groups, $pages, $seconds) = @ARGV; my @read;
    my $of = sub { open my $f, "<", $_[0] or return ""; local $/; <$f> // "" };
    while (kill 0, $pid) { select undef, undef, undef, 1;
      my ($group) = $of->("$proc/$pid/cgroup") =~ /^0::(.*)$/m or next;
      $of->("$groups$group/memory.max") =~ /^\d/ && $of->("$groups$group/memory.stat") =~ /^workingset_refault_file (\d+)/m or next;
      push @read, $1; shift @read if @read > $seconds + 1;
      if (@read > $seconds && $read[-1] - $read[0] >= $pages * $seconds) { kill "KILL", $pid; last } }' "$1" "$proc" "$groups" "$crawl_pages" "$crawl_seconds"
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
# A test names the free memory: that of a busy host changes while it looks.
free_mb() { if [[ -n ${NOTRECODE_TEST_DETACHED_FREE_MB:-} ]]; then echo "$NOTRECODE_TEST_DETACHED_FREE_MB"; else free_memory_mb; fi; }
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
# Workers of the runs and jobs too young to show in a measurement.
young() { taken_workers "$root" "$jobs" 6 "$(ids running)"; }
is_heavy() { [[ $1 != unit ]]; } # PROJECT
heavy_kind() { case $1 in unit) got=unit;; typecheck | handover) got=typecheck;; *) got=tests;; esac; } # PROJECT; answers in `got`
# The free memory nothing else needs: less the reserve, and less what the runs that just started have yet to take.
spare_mb() {
  local id start now need has kept=0
  now=$(date +%s)
  for id in $(ids running); do
    line_of "$runs/$id/start" "$now"; start=$got
    [[ $((now - start)) -lt $grow_seconds ]] || continue
    line_of "$runs/$id/workers" 1; need=$((got * worker_mb))
    line_of "$runs/$id/project"; is_heavy "$got" && [[ $need -lt $heavy_mb ]] && need=$heavy_mb
    # A run is a session of its own, so its process group is the run.
    has=$(ps -A -o pgid= -o rss= | awk -v group="$(cat "$runs/$id/pid" 2>/dev/null || echo 0)" '$1==group{s+=$2} END{print int(s/1024)}')
    [[ $has -lt $need ]] && kept=$((kept + need - has))
  done
  echo $(( $(free_mb) - reserve_mb - kept ))
}
# Whether as many heavy runs go here as the file `heavy-limit` allows. No file is no limit; anything but a whole number from 1 reads as 1.
# Typechecks are counted apart from the rest: one takes half a minute, and it waited behind browser tests of many minutes.
heavy_full() { # PROJECT
  local limit r kind got running=0
  [[ -e $root/heavy-limit ]] || return 1
  line_of "$root/heavy-limit"; limit=$got; [[ $limit =~ ^[1-9][0-9]*$ ]] || limit=1
  heavy_kind "$1"; kind=$got
  for r in $(ids running); do line_of "$runs/$r/project"; heavy_kind "$got"; [[ $got = "$kind" ]] && running=$((running + 1)); done
  [[ $running -ge $limit ]]
}
# A heavy run starts only in memory that is free for all of it, and only while the host's `heavy-limit` has a place.
heavy_waits() { # PROJECT
  is_heavy "$1" || return 1
  heavy_full "$1" && return 0
  [[ $(spare_mb) -lt $heavy_mb ]]
}
# The host's limit (disk.sh) counts the runs of this queue, the jobs of the job runner and what else said so. It holds for the
# next start, and ends nothing.
within_limit() { # WORKERS; prints how many of them may start
  local limit left
  limit=$(worker_limit "$root"); [[ -n $limit ]] || { echo "$1"; return; }
  left=$((limit - $(taken_workers "$root" "$jobs" 0 "$(ids running)")))
  [[ $left -gt 0 ]] || left=0
  if [[ $left -lt $1 ]]; then echo "$left"; else echo "$1"; fi
}
# Held by the fleet's hold.sh (its heat watch, or a landing that wants the machine): it keeps drain.lock, so nothing starts, and
# writes `hold` as "PID NAME since HH:MM:SS …" while it lives. Unread, a held host said it had room for an hour while runs waited
# there (cachyos, 2026-12-29).
held_by() { local pid name since; read -r pid name _ since _ 2>/dev/null <"$root/hold" && alive "$pid" && echo "held by $name since $since"; }
# Closed by a hold, a restart, its hours or a short disk (disk.sh)? Prints which.
closed() { held_by || { [[ -e $root/host-limits ]] && closed_by "$root" "$boot_file"; }; }
# Whole workers this host has room for now: measured idle CPU less the young runs and jobs, and spare memory.
room() { local room_is spare_is; measure_room "$1" "$2"; echo "$room_is"; } # PROJECT BRIEF
# The same for the process that serves the queue, without a subshell: answers in `room_is`, and the memory it read in `spare_is`.
measure_room() { # PROJECT BRIEF, which count beside a gate only
  local idle young mem spare
  # Readings from the last time the queue ran say nothing about now.
  [[ -z $(find "$root/idle" -mmin +1 2>/dev/null) ]] || rm -f -- "$root/idle"
  idle=$(cat "$root/idle" 2>/dev/null | awk '{s+=$1} END{print int((s + 30*(5-NR))/5)}')
  young=$(young)
  spare=$(spare_mb); spare_is=$spare; mem=$((spare / worker_mb))
  local cpu=$(( $(cores) * idle / 100 - young ))
  [[ $mem -lt $cpu ]] && cpu=$mem
  [[ $cpu -lt 0 ]] && cpu=0
  # A landing gate has the host.
  if gate_runs; then if beside_gate "$1" "$2"; then cpu=1; else cpu=0; fi; fi
  room_is=$cpu
  [[ ! -e $root/host-limits ]] || room_is=$(within_limit "$cpu")
  ! closed >/dev/null || room_is=0
}
# The runs that have not ended, as `state order id`, oldest first (a submit writes `order` once), and before them the newest
# ENDED of the ended ones. A host keeps thousands of those, so one process reads the states: with grep, and the shell for each
# `order`, one `ls` took 0.4 to 0.7 s for this alone (2026-12-26). A state that is being renamed right now is a run nobody lists.
walk() { # [ENDED]
  perl -e 'my ($runs, $ended) = @ARGV; chdir $runs or exit; opendir(my $all, ".") or exit; my (@open, @done);
    sub line { open(my $f, "<", $_[0]) or return; my $line = <$f>; chomp $line if defined $line; $line }
    while (defined(my $id = readdir $all)) { next if $id =~ /^\./; my $state = line("$id/state"); next if !defined $state;
      next if $state eq "done" && !$ended; $state = "waiting" if $state eq "queued";
      push @{$state eq "done" ? \@done : \@open}, [$state, line("$id/order") // "", $id] }
    sub oldest { sort { ($a->[1] || 0) <=> ($b->[1] || 0) || $a->[2] cmp $b->[2] } @_ }
    @done = oldest(@done); splice(@done, 0, @done - $ended) if @done > $ended;
    print join("\t", @$_), "\n" for @done, oldest(@open)' "$runs" "${1:-0}"
}
# Run ids in a state, oldest first. `walked` holds the answer for whoever asks many times about one moment: `status`, `ls`, and
# the process that serves the queue, which walks again for each look because its runs change while it works.
ids() {
  local row rows
  if [[ -n ${walked+set} ]]; then rows=$walked; else rows=$(walk); fi
  # Read here, not by awk: one answer to a client asks ten times.
  while IFS= read -r row; do [[ $row = "$1"$'\t'* ]] && printf '%s\n' "${row##*$'\t'}"; done <<<"$rows"
  return 0
}
# What this host recorded for the test files a LIST names, in whole seconds, UNKNOWN for each it never saw, and on a second line
# how many those are. No files (a typecheck) is one unknown.
time_files() { # LIST UNKNOWN
  touch "$root/durations.tsv"
  # By name, not NR==FNR: a run with no files would read every recorded time as asked for.
  awk -F'\t' -v unknown="$2" 'FILENAME==ARGV[1]{if($1!="")want[$1]=1;next} $1 in want{ms[$1]=$2} END{for(f in want){n++;if(f in ms)s+=ms[f]/1000;else{s+=unknown;u++}} print int(n?s:unknown); print n?u+0:1}' "$1" "$root/durations.tsv"
}
# The seconds of a run, in `got`. Counted once: `durations.tsv` only grows.
seconds_of() {
  local dir=$runs/$1 unknown=300
  if [[ ! -s $dir/seconds ]]; then
    line_of "$dir/project"; case $got in unit) unknown=3;; system | acceptance) unknown=40;; esac
    time_files "$dir/files" "$unknown" >"$dir/seconds"
  fi
  line_of "$dir/seconds" "$unknown"
}
# Whether each of a run's files has a recorded time and together they stay below `brief_seconds`: lines of `time_files` on fd 0.
brief_time() { local seconds= unknown=; { read -r seconds; read -r unknown; }; [[ $unknown = 0 && $seconds -lt $brief_seconds ]]; }
is_brief() { local got; seconds_of "$1"; brief_time 2>/dev/null <"$runs/$1/seconds"; }
is_short() { local got; seconds_of "$1"; [[ $got -le ${2:-$short_seconds} ]]; }
# A unit run of a few minutes may start beside the long ones of a host with no room, so nobody waits ten minutes for a one-minute
# answer. One at a time, and only in memory that is free.
short_seat() { local got; line_of "$runs/$1/project"; [[ $got = unit ]] && is_short "$1" "$seat_seconds" && seat_free; }
seat_free() {
  local r
  gate_runs && return 1
  [[ $(within_limit 1) = 1 ]] || return 1
  for r in $(ids running); do is_short "$r" "$seat_seconds" && return 1; done
  [[ $(spare_mb) -gt $worker_mb ]]
}
is_landing() { [[ -e $runs/$1/landing ]]; }
# Which runs go before which, as their senders said it: landing runs and fixes of a red main, then runs named urgent, then the rest.
# Answers in `got`.
rank_of() { if is_landing "$1"; then got=0; elif [[ -e $runs/$1/urgent ]]; then got=1; else got=2; fi; }
# The runs of an owner that wait here, each with the command it belongs to: a long batch is several runs of one command. A
# landing run is not counted, and neither is one of the command that asks.
waiting_of() { # OWNER REQUEST
  local id got
  for id in $(ids waiting); do
    line_of "$runs/$id/owner"; [[ $got = "$1" ]] && ! is_landing "$id" || continue
    line_of "$runs/$id/request" "$id"
    [[ $got = "$2" ]] || echo "$id $got"
  done
}
# The runs that hold an earlier version of the same change for the same owner and project, and whether the files on fd 0 cover
# this part of them. One that has started is named too: its other parts must stay. A preflight of a workspace (LINE is the word
# `preflight`) asks about the workspace as it is now, so any older one is covered, small or full.
older_of() { # ID OWNER PROJECT LINE REQUEST
  local id wanted covered got
  wanted=$(cat)
  [[ $4 = - ]] && return 0
  for id in $(ids waiting) $(ids running); do
    line_of "$runs/$id/line"; [[ $id != "$1" && $got = "$4" ]] || continue
    line_of "$runs/$id/owner"; [[ $got = "$2" ]] || continue
    line_of "$runs/$id/project"; [[ $4 = preflight || $got = "$3" ]] || continue
    [[ $(cat "$runs/$id/request" 2>/dev/null) != "$5" ]] || continue
    covered=yes; [[ $4 = preflight || -z $(printf '%s\n' "$wanted" | awk 'NR==FNR{have[$0]=1;next} !($0 in have)' - "$runs/$id/files") ]] || covered=no
    echo "older $id $(state_of "$id") $covered $(wc -l <"$runs/$id/files" | tr -d ' ') $(cat "$runs/$id/whole")"
  done
}
# The runs on their way that test the same tree and hold some of the files on fd 0: how many, of which attempt.
same_tree() { # ID PROJECT SHA
  local id wanted count got
  wanted=$(cat)
  [[ $3 = - ]] && return 0
  for id in $(ids waiting) $(ids running); do
    line_of "$runs/$id/sha"; [[ $id != "$1" && $got = "$3" ]] || continue
    line_of "$runs/$id/project"; [[ $got = "$2" && ! -s $runs/$id/recording && ! -e $runs/$id/stop ]] || continue
    count=$(printf '%s\n' "$wanted" | awk 'NR==FNR{want[$0]=1;next} $0 in want{n++} END{print n+0}' - "$runs/$id/files")
    [[ $count = 0 ]] || echo "same $id $(cat "$runs/$id/attempt") $count"
  done
}
# Seconds before a run sent now would start here: the work that waits before it, each at the workers it asked for, and with
# no room the running one that ends first. A run waits for every one of a higher rank and for none of a lower; among the
# unranked a short one waits for short ones only. A run that is here already (ID) counts what came before it. One that
# `next_run` passes over, because the host has as many of its kind as it takes, is before runs of its own kind only.
ahead() { # short|any ROOM ID RANK (landing, urgent or -) PROJECT BRIEF
  local id now order total=0 first= left own=2 mine kind seconds got over=" " places
  heavy_kind "${5:-unit}"; mine=$got
  for kind in typecheck tests; do [[ $kind != "$mine" ]] && heavy_full "$kind" && over="$over$kind "; done
  case ${4:--} in landing) own=0;; urgent) own=1;; esac
  # Under a limit the runs share its workers whatever each asks for, and beside a gate there is one.
  places=$(worker_limit "$root"); ! gate_runs || places=1
  now=$(date +%s); line_of "$runs/${3:-none}/order" 0; order=$got
  for id in $(ids waiting); do
    [[ $id = "${3:-}" ]] && continue
    line_of "$runs/$id/project"; heavy_kind "$got"
    [[ $over = *" $got "* ]] && continue
    rank_of "$id"
    [[ $got -gt $own ]] && continue
    if [[ $got = "$own" ]]; then
      line_of "$runs/$id/order" 0
      [[ $order != 0 && $got -gt $order ]] && continue
      [[ $own != 2 || $1 = any ]] || is_short "$id" || continue
    fi
    seconds_of "$id"; seconds=$got; line_of "$runs/$id/want" 1; got=${places:-$got}
    total=$((total + seconds / got + 4))
  done
  # Every checkout taken holds a run back like no room does, and there no short one gets a seat either.
  if [[ $(ids running | wc -l) -ge $lanes ]] || { [[ $2 -lt 1 ]] && ! { [[ $1 = short ]] && seat_free; }; }; then
    for id in $(ids running); do
      seconds_of "$id"; left=$got; line_of "$runs/$id/workers" 1; left=$((left / got - now)); line_of "$runs/$id/start" "$now"; left=$((left + got))
      [[ $left -lt 5 ]] && left=5
      [[ -z $first || $left -lt $first ]] && first=$left
    done
    total=$((total + ${first:-20}))
  fi
  # A gate that keeps this host says nothing about its end; it is here five to ten minutes.
  [[ $2 -lt 1 ]] && gate_runs && ! after_neighbour "${5:-unit}" "${6:-}" && total=$((total + gate_seconds))
  echo "$total"
}
# The next run: the oldest one that waited past `patience_seconds`, if no other unranked run is going on and no landing or
# urgent run that waits was `passed` by one before: so they keep every place but one, and wait for one such run at most. It
# has to be able to start now, or they would wait for its memory as well.
# Then a landing run, in the order they were sent, because a line on main ends the runs other lines still need. Then
# one named urgent, in that order too. Then one that waited past the bound, short or long, the oldest first: by turns alone an
# owner whose other runs start goes to the back each time (the nightly run has no bound: it gives way). Then the short ones,
# then the rest. Among those the fair one: fewest running workers for its owner, then the owner served longest ago, then submit order.
# An owner never served here takes its place from when its run was sent: a new name is not a way to the front.
# A heavy run that has to wait is passed over when waiting for this queue's own runs cannot help it, or while as many
# heavy runs of its kind as the host takes are running; else it keeps its turn, so small runs do not take its memory for ever.
next_run() {
  local id project owner order busy r workers last seconds class now rank got overtake patient=yes spare= taken= pass=" " seat= only=${1:-}
  now=$(date +%s)
  line_of "$root/overtake-seconds"; overtake=$got; [[ $overtake =~ ^(0|[1-9][0-9]*)$ ]] || overtake=$overtake_seconds
  # Read once, not for each run that waits: this is asked every second, and a look goes through every run the host keeps.
  for r in $(ids running); do { read -r owner <"$runs/$r/owner" && read -r workers <"$runs/$r/workers"; } 2>/dev/null && taken="$taken $owner $workers"; rank_of "$r"; [[ $got != 2 ]] || patient=; done
  [[ -z $patient ]] || for r in $(ids waiting); do rank_of "$r"; [[ $got = 2 || ! -e $runs/$r/passed ]] || { patient=; break; }; done
  if [[ -z $taken ]]; then [[ $(spare_mb) -lt $heavy_mb ]] && pass=" typecheck tests "
  else for r in typecheck tests; do heavy_full "$r" && pass="$pass$r "; done; fi
  # Beside a gate a typecheck waits for all the memory its limit allows it, and the runs behind it go on.
  limits_memory && gate_runs && [[ $(spare_mb) -lt $((beside_typecheck_mb + gate_grows_mb)) ]] && pass="$pass typecheck "
  # Where `beside-gate` counts, a run that may never start beside a gate is passed over for one that may.
  [[ -z ${gate:-} ]] || ! seat_mb || seat=yes
  ids waiting | while read -r id; do
    # Its client may take it back this moment.
    { read -r project <"$runs/$id/project" && read -r owner <"$runs/$id/owner" && read -r order <"$runs/$id/order"; } 2>/dev/null || continue
    # Under the same limit it would end the same way.
    [[ -n ${gate:-} && -e $runs/$id/alone ]] && continue
    # The seat (`drain`) goes only to a short unit run of anyone but the nightly one.
    if [[ $only = seat ]]; then [[ $project = unit && $owner != nightly-main ]] && is_short "$id" "$seat_seconds" || continue; fi
    [[ -z $seat ]] || { takes_seat "$project" && is_brief "$id"; } || continue
    heavy_kind "$project"; [[ $pass = *" $got "* ]] && continue
    busy=0; set -- $taken; while [[ $# -gt 0 ]]; do [[ $1 = "$owner" ]] && busy=$((busy + $2)); shift 2; done
    last=$order; { read -r last <"$root/served/$owner"; } 2>/dev/null
    class=4; rank_of "$id"; rank=$got
    if [[ $rank != 2 ]]; then class=$rank busy=0 last=0; elif [[ $owner != nightly-main && $((now - order / 1000)) -ge $overtake ]]; then class=2 busy=0 last=0; elif is_short "$id"; then class=3; fi
    # The oldest is read first, so the first one that may is the one.
    if [[ -n $patient && $rank = 2 && $owner != nightly-main && $((now - order / 1000)) -ge $patience_seconds ]]; then
      ! is_heavy "$project" || spare=${spare:-$(spare_mb)}
      if ! is_heavy "$project" || [[ $spare -ge $heavy_mb ]]; then class=-1 busy=0 last=0 patient=; fi
    fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$class" "$busy" "$last" "$order" "$id"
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

# A try that the host ended says nothing about the change, also not the reds it wrote before. Its words about files get another
# name of the same length: the process that writes the log has it open, and a client counts the lines it has shown.
forget_results() { perl -e 'open my $log, "+<", $ARGV[0] or exit 1; my $at = 0; while (<$log>) { my $next = tell $log;
  if (/^\@\@notre-file /) { seek $log, $at, 0; print $log "\@\@ended-file "; seek $log, $next, 0 } $at = $next }' "$1"; }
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
    # The snapshot is one commit on main, so its parent is what the change is read against.
    if [[ $project = precheck ]]; then
      command=(node tooling/preflight/quick.ts --small --base 'HEAD^' --concurrency "$workers")
      # A host that is a lander has the recorded test map and the speed of the landers; without them their line says unknown.
      local lander=${LANDER_CONFIG:-$HOME/.config/notrecode/lander.conf}
      command=(env "NOTRECODE_TEST_MAP=$(sed -n 's/^LANDER_TEST_MAP=//p' "$lander" 2>/dev/null)" "SHARD_HOSTS_FILE=$(sed -n 's/^LANDER_SHARD_HOSTS=//p' "$lander" 2>/dev/null)" "${command[@]}")
    fi
    # It puts main into the checkout to compare a red with it, and a lane is this run's alone.
    [[ $project = handover ]] && command=(node tooling/preflight/handover.ts --lane --base 'HEAD^' --concurrency "$workers")
    [[ $project = preflight ]] && command=(node tooling/preflight/main.ts --at-once "$workers")
    local -a limited; limited=()
    limits_memory && limited=(bash "$0" _limited "$(cat "$dir/limit" 2>/dev/null || echo 0)")
    local began started; began=$(now_ms); started=$(date +%s)
    local held_up=$dir/held-up; rm -f -- "$held_up"
    # The run is one process group, and what leaves that group still has the mark: the cap, a stop and a normal end all
    # leave nothing of it behind.
    local mark_of_run="NOTRECODE_QUEUE_RUN=$root/$id/$$"
    ${limited[@]+"${limited[@]}"} env "$mark_of_run" CI=1 NOTRECODE_HOST_SLICES=off NOTRECODE_HEAVY_QUEUE=off NOTRECODE_TYPECHECK_CHECKERS="$workers" NOTRECODE_TYPECHECK_WAITS_FILE="$held_up" ${recording[@]+"${recording[@]}"} nice -n 19 perl -e '
      my ($m, $most, $held, $stop) = (shift, shift, shift, shift); my ($p, $asked); my ($ran, $waited) = (0, 0);
      my $end = sub { kill "TERM", -$p; sleep 2; kill "KILL", -$p; exit shift };
      $SIG{TERM} = $SIG{INT} = sub { $p ? $end->(143) : ($asked = 1) };
      $SIG{ALRM} = sub { -e $held ? $waited++ : $ran++; $end->(124) if $ran >= $m || $waited >= $most; alarm 1 };
      exit 143 if $asked || -e $stop;
      my $child = fork; if (!$child) { setpgrp(0,0); $SIG{$_} = "DEFAULT" for qw(TERM INT ALRM); exec @ARGV; exit 127 }
      $p = $child; $end->(143) if $asked;
      alarm 1; waitpid $p, 0; my $s = $?; kill "KILL", -$p; exit($s & 127 ? 128 + ($s & 127) : $s >> 8)' "$cap" "$lock_wait_seconds" "$held_up" "$dir/stop" "${command[@]}"
    rc=$?; end_marked "$mark_of_run"
    [[ $rc = 124 && -e $held_up ]] && echo "[queue] ended: it waited $lock_wait_seconds s for the typecheck of $(head -n 1 "$held_up"). Nothing was checked: run it again"
    rm -f -- "$held_up"
    # play-watch.sh limited this host while it ran, so it had one processor thread: a red says nothing about the change. The results it
    # wrote are forgotten, as after a kill, and the sender is told in one line. A stop of the sender keeps its code (143).
    if [[ $rc != 0 && $rc != 137 && $rc != 74 && $rc != 143 ]] && was_limited "$root" "$started"; then
      forget_results "$dir/log"
      echo "[queue] not finished: this host was needed for something else, so this run had one processor thread. Not a red test: send it again"
      rc=76
    fi
    # Killed (137) or never let in (74): the queue takes it as a run whose process died, so it goes back once by itself. What
    # ended under the limit beside a gate starts again only when no gate runs, so without that limit (`alone`).
    if [[ $rc = 137 || $rc = 74 ]] && [[ ! -e $dir/stop ]]; then
      forget_results "$dir/log"
      [[ -s $dir/limit ]] && date +%s >"$dir/alone"
      if [[ $rc = 137 && -s $dir/limit ]]; then echo "[queue] ended: this run needs more than $(cat "$dir/limit") MB, all it may take beside a landing gate. Not a red test"
      elif [[ $rc = 137 ]]; then echo "[queue] killed from outside, most likely because this host was short of memory: not a red test"; fi
      local what=killed; [[ $rc = 137 ]] || what='not started'
      if [[ -e $dir/requeued ]]; then echo "[queue] $what again after it was repeated once, so it stops here without a result"
      else echo "[queue] $what, repeated once: it goes back in the queue by itself$([[ ! -e $dir/alone ]] || echo ", and starts when no landing gate runs here")"; fi
      mark "$id" ended; echo "$rc" >"$dir/lost"; wake
      return
    fi
    # These have no reporter: the exit code is the one result. Any other code than 0 and 1 says it did not finish.
    if [[ $project = typecheck || $project = handover || $project = precheck || $project = preflight ]] && [[ $rc = [01] ]]; then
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
  local now lane; now=$(boot_id "$boot_file")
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

# Why the next run is not started, for a replay of a day under another rule: a run notes the host's idle CPU only when it starts,
# never while it waits. One line, by tabs: seconds, reason, run (- when each one that waits is a heavy run passed over), its
# project, idle cores, spare MB in steps of 500 (- when not read), runs that wait, runs that run, their workers, this script. It
# writes what the look has read already and starts no process, and nothing when the same is true as in the last line.
note_start() {
  noted='' noted_at=0 clock=$(($(date +%s) - SECONDS)) cores_is=$(cores)
  note_lines=0; [[ ! -e $root/waits.tsv ]] || note_lines=$(wc -l <"$root/waits.tsv")
}
note_wait() { # REASON [ID]
  local now=$((clock + SECONDS)) project=- idle=- spare=- sum=0 count=0 waiting=0 running=0 workers=0 id state text got
  [[ $((now - noted_at)) -ge $note_seconds ]] || return 0
  [[ -z ${2:-} ]] || line_of "$runs/$2/project" -; [[ -z ${2:-} ]] || project=$got
  while read -r got; do sum=$((sum + got)) count=$((count + 1)); done 2>/dev/null <"$root/idle"
  [[ $count = 0 ]] || idle=$((cores_is * sum / count / 100))
  [[ -z $spare_is ]] || spare=$((spare_is / 500 * 500))
  while read -r state _ id; do
    case $state in
      waiting) waiting=$((waiting + 1));;
      running) running=$((running + 1)); line_of "$runs/$id/workers" 1; workers=$((workers + got));;
    esac
  done <<<"$walked"
  text="$1	${2:--}	$project	$idle	$spare	$waiting	$running	$workers	${self##*/}"
  [[ $text != "$noted" ]] || return 0
  printf '%s\t%s\n' "$now" "$text" >>"$root/waits.tsv" || return 0
  noted=$text noted_at=$now note_lines=$((note_lines + 1))
  [[ $note_lines -gt $note_limit ]] || return 0
  note_lines=$((note_limit * 3 / 4))
  tail -n "$note_lines" "$root/waits.tsv" >"$root/waits.next" && mv -- "$root/waits.next" "$root/waits.tsv"
}
stop_sampling() { pkill -P "$sampler" 2>/dev/null; kill "$sampler" 2>/dev/null; }
drain() {
  # `queue_free` holds the lock for an instant to look at it, so a queue that starts just then waits rather than ending with
  # nobody to serve the run. `submit` refused a host without flock, so after a second this is "held".
  exec 9>"$root/drain.lock"; flock -w 1 9 || return 0
  [[ -p $root/wake ]] || mkfifo "$root/wake"
  exec 8<>"$root/wake"
  mkdir -p -- "$root/served"
  sample_cpu 8>&- 9>&- & sampler=$!
  trap stop_sampling EXIT
  # Asked to end, it ends between two looks at the queue, never between a run's start and the note of its pid.
  local ending=; trap 'ending=yes' TERM
  local id lane l r used free want waited brief oldest disk gate last_gate='' holder got held room_is spare_is noted noted_at clock cores_is note_lines
  local behind= seat_run= seat_ended=0 other
  prune; lanes_after_restart 8>&- 9>&- >>"$root/drain.log" 2>&1; let_lanes_go 8>&- 9>&- >>"$root/drain.log" 2>&1
  # Only this process takes runs, so one that is taken and has no state was left by a queue killed in between. An empty state
  # is the same: a machine that went down with the write not on its disk (emi, 2026-12-24).
  for l in "$runs"/*/taken; do [[ ! -e $l || -s ${l%taken}state ]] || mv -- "$l" "${l%taken}state"; done
  local walked
  note_start
  while :; do
    [[ -z $ending ]] || exit 0
    # A run that ends, or is taken back, during a look is seen by the next one, a second later at most: `take` still decides.
    walked=$(walk)
    # A run whose process died with the host (a reboot) or that ended for lack of memory (`lost`) goes back to the queue once.
    for id in $(ids running); do
      if ! alive "$(cat "$runs/$id/pid" 2>/dev/null)" && [[ $(state_of "$id") = running ]]; then
        # What its client stopped is over, whatever ended its process.
        if [[ -e $runs/$id/stop ]]; then echo 143 >"$runs/$id/rc"; set_state "$id" done; wake
        elif [[ -f $runs/$id/requeued ]]; then line_of "$runs/$id/lost" 72; echo "$got" >"$runs/$id/rc"; set_state "$id" done
        else line_of "$runs/$id/lost" 72; echo "$got" >"$runs/$id/requeued"; rm -f -- "$runs/$id/taken"; set_state "$id" waiting; fi
        walked=$(walk)
      fi
    done
    gate=; if gate_runs; then holder=$(gate_holder); gate=${holder:-shards}; for r in $(ids running); do : >"$runs/$r/gate"; done; fi
    # Another gate, or none: the last one ended. Shards of one from elsewhere are not known apart.
    if [[ -n $last_gate && $gate != "$last_gate" && ( $last_gate != shards || -z $gate ) && -n $(ids waiting) ]]; then : >"$root/owed"; fi
    last_gate=$gate
    for id in $([[ -z $gate ]] || ids waiting); do
      { read -r oldest <"$runs/$id/alone"; } 2>/dev/null && [[ $(( $(date +%s) - oldest )) -ge $alone_seconds ]] && take "$id" taken || continue
      echo "[queue] landing gates left no moment here in $((alone_seconds / 60)) minutes to repeat it without the limit, so it ends: not a red test, send it again" >>"$runs/$id/log"
      echo 76 >"$runs/$id/rc"; set_state "$id" 'done'; wake
    done
    id=$(next_run); spare_is=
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
      # Its client may take it back at any moment, and a sum with nothing in it would end this queue.
      line_of "$runs/$id/order" ''; [[ -n $got ]] || continue
      oldest=$((got / 1000)); line_of "$runs/$id/project"; brief=; ! is_brief "$id" || brief=yes; measure_room "$got" "$brief"; free=$room_is
      want=$(cat "$runs/$id/want")
      waited=$(( $(date +%s) - oldest ))
      # A machine that is always busy still serves: one worker at low priority, memory permitting.
      [[ $free -lt 1 && -z $gate && $waited -ge $starve_seconds && $(spare_mb) -gt $worker_mb && $used = " " ]] && free=1
      behind=; other=
      [[ $free -lt 1 ]] && short_seat "$id" && free=1 other=$id
      held=; heavy_waits "$(cat "$runs/$id/project")" && free=0 held=heavy
      # After the two rules above, which start a run on a host with no room.
      closed >/dev/null && free=0 held=closed
      # Where the host's file `seat-behind-long` is, the seat goes to a short run behind when the first in line cannot start. Only beside
      # a long run (`seat_free` wants no short one): once the long ones have ended the first in line waits for one short run at most.
      if [[ -e $root/seat-behind-long && $free -lt 1 && $held != closed && -z $gate && -n $lane && $used != " " ]]; then
        if [[ -n $seat_run && $(state_of "$seat_run") != running ]]; then seat_run=; seat_ended=$(date +%s); fi
        if [[ -z $seat_run && $(( $(date +%s) - seat_ended )) -ge $seat_rest_seconds ]] && seat_free; then
          other=$(next_run seat); [[ -z $other ]] || { id=$other free=1 behind=yes; want=1; }
        fi
      fi
      if [[ -n $lane && $free -ge 1 ]]; then
        [[ $free -gt $want ]] && free=$want
        # The gate may have ended since this look began, and the room is then that of a free machine. The limit holds one
        # worker: of 116 runs under it, 2 of the 12 with more were ended by it, and none of the 104 with one (2026-12-24).
        [[ -z $gate ]] || free=1
        # The job runner may have started a job since this look counted. A lock that does not come is no reason to stand still.
        if [[ -e $root/host-limits ]]; then
          exec 7>>"$root/workers.lock"; flock -w 5 7 || true; free=$(within_limit "$free")
          if [[ $free -lt 1 ]]; then exec 7>&-; note_wait limit "$id"; read -r -t 1 -u 8 _ || true; continue; fi
        fi
        take "$id" taken || { exec 7>&-; continue; } # its client took it back this moment
        rm -f -- "$root/owed" "$runs/$id"/{limit,lost}
        [[ -z $other ]] || seat_run=$id
        # One in the seat takes nobody's turn, so it leaves no mark.
        rank_of "$id"; [[ $got != 2 || -n $behind ]] || for r in $(ids waiting); do rank_of "$r"; [[ $got = 2 ]] || : >"$runs/$r/passed"; done
        # A gate that ended since this look at the queue owes its start to this run, not to a second one.
        last_gate=
        if [[ -n $gate ]] && limits_memory; then
          line_of "$runs/$id/project"
          if [[ $got = typecheck || $got = handover ]]; then echo "$beside_typecheck_mb"; else echo "$beside_mb"; fi >"$runs/$id/limit"
        fi
        echo "$free" >"$runs/$id/workers"; echo "$lane" >"$runs/$id/lane"; date +%s >"$runs/$id/start"; uptime >"$runs/$id/load"
        echo "idle $(paste -sd' ' "$root/idle" 2>/dev/null) free-mb $(free_mb) $(gate_runs && echo gate || echo no-gate)" >"$runs/$id/measured"
        [[ -d $root/lanes/$lane ]] && touch "$root/lanes/$lane"
        now_ms >"$root/served/$(cat "$runs/$id/owner")"
        mark "$id" picked
        set_state "$id" running
        perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash "$root/$(cat "$runs/$id/script" 2>/dev/null || basename "$self")" _run "$id" "$lane" "$free" </dev/null >/dev/null 2>&1 7>&- 8>&- 9>&- &
        echo $! >"$runs/$id/pid"; exec 7>&-
        continue
      fi
      if [[ $held = closed ]]; then :
      elif [[ $disk -lt $min_disk_mb ]]; then held=disk
      elif [[ $free -lt 1 && -n $gate ]]; then held=gate
      elif [[ -z $lane ]]; then held=lanes
      elif [[ $free -lt 1 && -z $held && $(within_limit 1) = 0 ]]; then held=limit
      elif [[ -z $held && $spare_is -lt $worker_mb ]]; then held=memory
      fi
      note_wait "${held:-cpu}" "$id"
    elif [[ $walked = *waiting* ]]; then
      # Passed over: a heavy run, one that waits for a moment without a gate to be repeated, or one `beside-gate` does not name.
      held=heavy; [[ -z $gate ]] || while read -r r _ id; do [[ $r != waiting || ! -e $runs/$id/alone ]] || held=gate; done <<<"$walked"
      [[ -z $gate ]] || ! seat_mb || held=gate
      note_wait "$held"
    fi
    read -r -t 1 -u 8 _ || true
  done
  unset walked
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
  printf '%s %s\n' "$main_at" "${self##*/}" >"$root/newest.$$" && mv -- "$root/newest.$$" "$root/newest"
  was_of_main || printf '%s\n' "${self##*/}" >>"$root/of-main"
}
# Whether main had this script at some time: the name of each one that took `newest` is kept.
was_of_main() { local name; while read -r name; do [[ $name = "${self##*/}" ]] && return 0; done 2>/dev/null <"$root/of-main"; return 1; }
# A checkout that has not rebased for a day asks with the script of that day, so what is made cheaper here would reach the hosts
# only as fast as threads rebase: on 2026-12-24 such calls started 45 % of the processes on cachyos. A verb that only asks
# goes on in main's newest script. That one must therefore go on taking the words, and giving the lines, of the older ones.
# A script main never had, of a branch or a test, answers for itself.
go_on_in_newest() { # VERB ARGS
  local script
  claim_newest; script=$(serving_script)
  [[ $script = "$self" ]] || ! was_of_main || NOTRECODE_TEST_DETACHED_MAIN='' exec bash "$script" "$@"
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
    # It returns once the queue has a session of its own: what ends with the caller's group would else take the queue along.
    perl -MPOSIX -e 'pipe my $r, my $w; if (fork) { close $w; <$r>; exit } POSIX::setsid(); close $w; exec @ARGV' ${awake[@]+"${awake[@]}"} bash "$script" drain </dev/null >>"$root/drain.log" 2>&1
  fi
  wake
}

# Seconds a run has waited on this host, asked while a gate holds it. Not from `order`, which counts the host it moved from.
behind_gate() { echo $(( ($(now_ms) - $(awk '$1 == "submitted" {print $2; exit}' "$runs/$1/events")) / 1000 )); }
report() { # ID
  local id=$1 dir=$runs/$1 since
  echo "state $(state_of "$id")"
  [[ -f $dir/rc ]] && echo "rc $(cat "$dir/rc")"
  [[ -f $dir/workers ]] && echo "workers $(cat "$dir/workers")"
  [[ -f $dir/load ]] && echo "load $(sed 's/.*average[s]*: *//' "$dir/load")"
  echo "whole $(cat "$dir/whole")"; echo "attempt $(cat "$dir/attempt")"; echo "project $(cat "$dir/project")"; echo "note $(cat "$dir/note" 2>/dev/null || echo -)"
  [[ -f $dir/replaced ]] && echo "replaced $(cat "$dir/replaced")"
  [[ -e $dir/gate ]] && echo 'gate yes'
  [[ -e $dir/requeued ]] && echo "repeated $(cat "$dir/requeued")"
  if [[ $(state_of "$id") = waiting ]] && gate_runs; then
    if { read -r since <"$dir/alone"; } 2>/dev/null; then since=$((since + alone_seconds - $(date +%s))); echo "ends-in $((since > 0 ? since : 0))"
    elif ! beside_gate "$(cat "$dir/project")" "$(is_brief "$id" && echo yes)"; then echo "behind-gate $(behind_gate "$id")"; fi
  fi
  [[ $(state_of "$id") = waiting ]] && since=$(closed) && echo "closed $since"
  sed 's/^/event /' "$dir/events"
  echo "queued-before $(ids waiting | grep -n -x "$id" | cut -d: -f1)"
  sed 's/^/want /' "$dir/files"
  [[ -s $dir/recorded ]] && echo "recorded $(grep -a -c '^diff --git ' "$dir/recorded")"
  grep -a -o '@@notre-file .*' "$dir/log" 2>/dev/null
  # A preflight or a handover check says what each step answered: up to 40 lines for each of its eight when red, one for each when green.
  local tail=120
  case $(cat "$dir/project") in pre* | handover) tail=400;; esac
  if [[ -f $dir/rc && $(cat "$dir/rc") = 0 ]]; then if [[ $tail = 400 ]]; then tail=10; else tail=0; fi; fi
  if [[ -f $dir/rc && $tail != 0 ]]; then echo '@@log'; grep -a -v -E '@@(notre|ended)-file' "$dir/log" | tail -n "$tail" | cut -c1-400; fi
  # An empty log is an answer too, not a failed command.
  return 0
}

# One line for `ls` for each run id on fd 0: what it runs, how far it is, and since when it has been in that state. One process
# reads the files of them all: a command for each file made 550 starts for one `ls` of a busy host.
summaries() {
  perl -MTime::HiRes=time -e 'my ($runs, $now) = (shift, time * 1000);
    sub file { open(my $f, "<", "$runs/$_[0]") or return; local $/; my $all = <$f> // ""; $all =~ s/\n+\z//; $all }
    sub ago { my $s = int(($now - shift) / 1000); $s < 120 ? "${s}s" : $s < 7200 ? int($s / 60) . "min" : int($s / 3600) . "h" }
    while (my $id = <STDIN>) { chomp $id;
      my $state = file("$id/state") // (-e "$runs/$id/taken" ? "running" : "unknown"); $state = "waiting" if $state eq "queued";
      my $name = {running => "picked", done => "ended"}->{$state} // "submitted"; my ($since, $wanted, $ended, $red) = ("", 0, 0, 0);
      for (split /\n/, file("$id/events") // "") { my ($event, $at) = split; $since = $at if ($event // "") eq $name }
      if (open(my $files, "<", "$runs/$id/files")) { $wanted++ while <$files> }
      if (open(my $log, "<", "$runs/$id/log")) { while (<$log>) { next unless /^\@\@notre-file .*"state":"(passed|failed)"/; $ended++; $red++ if $1 eq "failed" } }
      my $rank = -e "$runs/$id/landing" ? " landing" : -e "$runs/$id/urgent" ? " urgent" : "";
      print "$id $state ", file("$id/owner") // "", " ", file("$id/project") // "", " $ended/$wanted files, $red red, rc=", file("$id/rc") // "", $since eq "" ? "" : ", for " . ago($since), "$rank\n" }' "$runs"
}

verb=${1:-ls}; [[ $# -gt 0 ]] && shift
# Before anything of fd 0 is read, and with no process in between: `wait` ends with its caller.
case $verb in status | started | wait | log | ls) go_on_in_newest "$verb" "$@";; esac
case $verb in
  # Main's newest script answers the older checkouts of main too (go_on_in_newest): in `status`, `started`, `wait`, `log` and
  # `ls` an argument or a line may be added at the end, never removed or moved.
  status)
    walked=$(walk)
    # The requested files arrive on fd 0.
    wanted=$(cat); brief=; ! time_files <(printf '%s\n' "$wanted") 0 | brief_time || brief=yes
    space=$(room "${5:-unit}" "$brief"); landing=${7:--}; heavy_waits "${5:-unit}" && space=0
    echo "cores $(cores)"; echo "room $space"; echo "ahead-short $(ahead short "$space" "${1:-}" "$landing" "${5:-unit}" "$brief")"; echo "ahead-any $(ahead any "$space" "${1:-}" "$landing" "${5:-unit}" "$brief")"; echo "free-disk-mb $(disk_mb)"; echo "min-disk-mb $min_disk_mb"; echo "free-mb $(free_mb)"; echo "queued $(ids waiting | wc -l | tr -d ' ')"
    echo "running-workers $(for r in $(ids running); do cat "$runs/$r/workers"; done | awk '{s+=$1} END{print s+0}')"
    command -v flock >/dev/null || echo "lacks flock"
    if [[ -f $runs/${1:-none}/state ]]; then
      echo "known $(state_of "$1")"; echo "known-attempt $(cat "$runs/$1/attempt")"; echo "known-files $(wc -l <"$runs/$1/files" | tr -d ' ')"
      joinable "$1" && echo "joinable yes"
      [[ $(state_of "$1") = waiting ]] && gate_runs && [[ $space -lt 1 ]] && ! after_neighbour "${5:-unit}" "$brief" && echo "behind-gate $(behind_gate "$1")"
    fi
    [[ -d $root/repo.git ]] && echo "tip $(git -C "$root/repo.git" rev-parse -q --verify refs/heads/main 2>/dev/null)"
    [[ -n ${2:-} ]] && git -C "$root/repo.git" cat-file -e "$2^{commit}" 2>/dev/null && echo "has-base yes"
    gate_runs && ! beside_gate "${5:-unit}" "$brief" && echo "gate yes"
    echo "waiting-limit $waiting_limit"
    space=$(closed) && echo "closed $space"
    waiting_of "${3:-}" "${4:-}" | sed 's/^/mine /'
    # The times this host recorded for them go back.
    printf '%s\n' "$wanted" | older_of "${1:-}" "${3:-}" "${5:-}" "${6:--}" "${4:-}"
    same=$(printf '%s\n' "$wanted" | same_tree "${1:-}" "${5:-}" "${8:--}"); [[ -z $same ]] || echo "$same"
    # Another workspace may join these now, so the end of the first sender's folder no longer ends them (`gone`).
    while read -r _ r _; do
      [[ -n $r && -f $runs/$r/state ]] || continue
      line_of "$runs/$r/owner"; [[ $got = "${3:-}" ]] || : >"$runs/$r/shared"
    done <<<"known ${1:-} -"$'\n'"$same"
    # Which folder each run that waits came from: the machine it is on looks whether it is still there.
    [[ ! -e $root/leave-when-gone ]] || for r in $(ids waiting); do
      line_of "$runs/$r/from" -; [[ $got = - || -e $runs/$r/shared ]] || is_landing "$r" || echo "from $r $got"
    done
    printf '%s\n' "$wanted" | awk -F'\t' 'NR==FNR{want[$1]=1;next} $1 in want{ms[$1]=$2} END{for(f in ms)print "ms " ms[f] " " f}' - "$root/durations.tsv"
    # The client sends no test that runs jj to a host with another version of it than its own (tools.ts).
    space=$(jj --no-pager --color=never --version 2>/dev/null); [[ $space =~ [0-9]+\.[0-9]+\.[0-9]+ ]]; echo "tool jj ${BASH_REMATCH[0]:-none}"
    exit 0;;
  submit)
    # ID SHA BASE OWNER PROJECT WANT FILES_BYTES WHOLE (the files of every host's part together) ATTEMPT NOTE (base64url, or -) RECORDING (NAME=value,… or -)
    # REQUEST (the command it belongs to) LINE (the change it is a version of, or -) RANK (landing, urgent or -) FREES (the runs it will replace, with commas, or `any`: admit it whatever waits)
    # WAITED (the milliseconds it waited on the host it moved from: its place in the queue counts them)
    # FROM (base64url of the sending machine's own id, a tab and the workspace folder, or -)
    # stdin: the file list, then the pack.
    # Without it the queue's lock reads as held: the run would wait for a process that is not there.
    command -v flock >/dev/null || { echo "this host has no flock, which the queue needs: install it (util-linux; on macOS \`brew install flock\`), then submit again" >&2; exit 69; }
    id=$1; valid_id "$id"; dir=$runs/$id
    [[ $4 =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad owner" >&2; exit 2; }
    [[ ${11:--} =~ ^(-|[A-Z_]+=[A-Za-z0-9_.-]+(,[A-Z_]+=[A-Za-z0-9_.-]+)*)$ ]] || { echo "bad recording switch" >&2; exit 2; }
    [[ ${12:-$id}${13:--} =~ ^[A-Za-z0-9-]+$ ]] || { echo "bad request" >&2; exit 2; }
    [[ ${16:-0} =~ ^[0-9]+$ ]] || { echo "bad waiting time" >&2; exit 2; }
    [[ ${17:--} =~ ^(-|[A-Za-z0-9_-]+)$ ]] || { echo "bad sender" >&2; exit 2; }
    [[ -d $root/repo.git ]] || git init -q --bare "$root/repo.git"
    mkdir -p -- "$root/incoming"; part=$(mktemp -d "$root/incoming/XXXXXXXX"); trap 'rm -rf -- "$part"' EXIT
    perl -e 'binmode STDIN; my $n = shift; while ($n > 0) { my $r = sysread(STDIN, my $b, $n); exit 1 unless $r; syswrite(STDOUT, $b); $n -= $r }' "$7" >"$part/files" || exit 74
    git -C "$root/repo.git" index-pack --stdin --fix-thin >/dev/null || exit 73
    git -C "$root/repo.git" update-ref "refs/runs/$id" "$2" || exit 73
    git -C "$root/repo.git" merge-base --is-ancestor refs/heads/main "$3" 2>/dev/null || ! git -C "$root/repo.git" rev-parse -q --verify refs/heads/main >/dev/null && git -C "$root/repo.git" update-ref refs/heads/main "$3"
    printf '%s\n' "$2" >"$part/sha"; printf '%s\n' "$4" >"$part/owner"; printf '%s\n' "$5" >"$part/project"; printf '%s\n' "$6" >"$part/want"; printf '%s\n' "$8" >"$part/whole"; printf '%s\n' "$9" >"$part/attempt"; printf '%s\n' "${10:--}" >"$part/note"
    printf '%s\n' "${11:--}" | tr ',' '\n' | grep -v '^-$' >"$part/recording"
    # FROM: the sender's machine and workspace folder, or -.
    printf '%s\n' "${17:--}" >"$part/from"
    now=$(now_ms); echo $((now - ${16:-0})) >"$part/order"; printf 'submitted\t%s\n' "$now" >"$part/events"; : >"$part/log"; echo waiting >"$part/state"; basename "$self" >"$part/script"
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
    [[ $(state_of "$1") != waiting ]] || watch_state "$1" "$end" '^waiting$'
    state_of "$1";;
  release)
    valid_id "$1"; dir=$runs/$1
    # One that waits for its repeat stays: elsewhere nothing would know that it was repeated, and it could go round for ever.
    if [[ ! -e $dir/alone && $(cat "$dir/attempt" 2>/dev/null) = "${2:-}" && $(state_of "$1") = waiting ]] && take "$1" released; then
      # Stopped between the look and the rename: it has an answer, which stays.
      # Its rank is the one it has here: `raise` may have given it one after it was sent.
      case $(cat "$dir/released") in waiting | queued)
        rank_of "$1"; case $got in 0) got=landing;; 1) got=urgent;; *) got=-;; esac
        rm -rf -- "${runs:?}/$1"; echo "released $got"; exit 0;;
      esac
      mv -- "$dir/released" "$dir/state"
    fi
    echo kept;;
  wait)
    valid_id "$1"; end=$(( $(date +%s) + ${2:-0} ))
    [[ -d $runs/$1 ]] || { echo 'state unknown'; exit 0; }
    [[ $(state_of "$1") = done ]] || start_drain
    # A run still waiting may have been submitted to a process that has ended since, or that is of an older version.
    before=$(state_of "$1")
    if [[ ${3:-} = live && $before != done && $(cat "$runs/$1/project") != typecheck && $(cat "$runs/$1/project") != handover && $(cat "$runs/$1/project") != pre* ]]; then
      [[ $(state_of "$1") != waiting ]] || watch_state "$1" "$end" '^waiting$'
      # Whole lines only. `rc` is looked at before the read, so the lines written up to it are never missed.
      perl -MTime::HiRes=sleep -e "$reader"' $| = 1; my ($dir, $end, $shown) = @ARGV; open(my $log, "<", "$dir/log") or exit; my $rest = "";
        while (1) { my $ended = -e "$dir/rc"; while (sysread($log, my $part, 65536)) { $rest .= $part }
          while ($rest =~ s/^([^\n]*)\n//) { my $line = $1; next if $line =~ /^\@\@(?:notre|ended)-file / || $shown-- > 0; print "\@\@live $line\n" }
          last if $ended || time >= $end; exit 3 if gone(); sleep 0.1 }' "$runs/$1" "$end" "${4:-0}"
      [[ $? != 3 ]] || exit 3
    fi
    [[ $(state_of "$1") = done ]] || watch_state "$1" "$end" '^(?!done$)'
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
    grep -a -v -E '@@(notre|ended)-file' "$dir/log" | perl -pe 's/\e\[[0-9;]*[A-Za-z]//g' | grep -a -E -e "$pattern" | tail -n "$2" | cut -c1-400
    exit 0;;
  raise)
    # A run asked for again with a rank is the one that waits here already: it moves up instead of being sent twice.
    valid_id "$1"; [[ $2 = landing || $2 = urgent ]] || { echo "bad rank" >&2; exit 2; }
    [[ $(state_of "$1") = waiting ]] && : >"$runs/$1/$2" && echo raised;;
  gone)
    # ID FROM: the machine that sent this run says that the workspace folder is no longer there. It leaves only while it waits and
    # the host's file `leave-when-gone` is there, never as a landing run, one another workspace may have joined or one that is waited for.
    valid_id "$1"; dir=$runs/$1
    if [[ ! -e $root/leave-when-gone || ${2:--} = - || $(state_of "$1") != waiting || -e $dir/landing || -e $dir/shared || $(cat "$dir/from" 2>/dev/null) != "${2:-}" ]]; then echo kept; exit 0; fi
    # Not `grep -q`: under pipefail it ends `ps` early, and that reads as no match.
    if ps -eo args= | grep -E " (wait|started) $1( |\$)" >/dev/null; then echo kept; exit 0; fi
    # Taken first, so a run the queue has started stays. A landing or a shared mark that came in meanwhile puts it back.
    take "$1" leaving || { echo kept; exit 0; }
    if [[ -e $dir/landing || -e $dir/shared ]]; then mv -- "$dir/leaving" "$dir/state"; echo kept; exit 0; fi
    echo "[queue] the workspace that sent this is gone, so it left the queue before it started: not a red test" >>"$dir/log"
    echo 77 >"$dir/rc"; set_state "$1" 'done'; rm -f -- "$dir/leaving"; wake; echo left;;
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
    walked=$(walk 10)
    read -r count size < <(packs); echo "repo.git: $size MB in $count packs; $(disk_mb) MB of disk free$(gate_runs && echo '; a landing gate runs here')"
    echo "machine: load$(uptime | sed 's/.*average[s]*://'), $(cores) cores, $(free_mb) MB of memory free, room for $(room unit yes) workers"
    since=$(closed) && echo "closed ($since): nothing starts here"
    disk_short
    # Not a pipe: with no ended run `ids` answers 1, and the client takes that for a host that did not answer.
    summaries < <(ids running; ids waiting; ids 'done');;
  disk) start_drain; disk_short;; # a queue start is what lets idle lanes go
  drain) drain;;
  _run) run_one "$@";;
  _limited) # MEMORY_MB COMMAND...: a process of its own, so a shortage ends the command and not the shell that notes the result. 0: no limit
    { echo "$run_kill_score" >"$proc/self/oom_score_adj"; } 2>/dev/null
    [[ $1 = 0 ]] || end_crawl $$ </dev/null >/dev/null 2>&1 &
    if ! enter_slice $$ whole "${1#0}"; then
      [[ $1 = 0 ]] || { echo "[queue] not started: its limit of $1 MB beside a landing gate could not be set (is the user's systemd answering?)"; exit 74; }
      echo "[queue] this run has no group of its own, so a shortage of memory may end only a part of it"
    fi
    shift; exec "$@";;
  *) echo "unknown verb $verb" >&2; exit 2;;
esac
