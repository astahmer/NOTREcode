# What both queues of a fleet host ask alike: the free-disk floor, who holds the space when it is reached, the free memory,
# how many workers run, and whether the gate that left a file still runs. Two programs read this file: the test queue (detached-main.ts sends it in front of
# host.sh) and the job runner (job-runner.sh, which finds it next to itself). Bash 3.2 (macOS) reads it. A folder names its
# thread in the first line of its `.owner` file.

# Does the process that wrote FILE with its number still run? One that started after the file was written only has the number
# again: a Mac that starts a thousand processes a second gives each number out about once a minute. `ps` has no start time
# that both systems print alike, so the age counts, and 5 s are left for the clocks.
writer_lives() { # FILE PID
  case ${2:-} in '' | *[!0-9]*) return 1;; esac
  kill -0 "$2" 2>/dev/null && ps -o etime= -p "$2" | perl -e '
    my @s = stat $ARGV[0]; my ($days, @t) = (<STDIN> // "") =~ /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/;
    exit 1 if !@s || !@t; $_ //= 0 for $days, @t;
    exit(($days * 86400 + $t[0] * 3600 + $t[1] * 60 + $t[2]) + 5 < time - $s[9])' "$1"
}
# The processes that have NAME=VALUE in their environment, whoever their parent is and whatever session they are in: a
# typecheck starts one of its own, so the end of a run's process group does not reach it (cachyos, 2026-12-24: one held 3 GB
# beside two landing gates after its job was cut). The caller must not have the variable exported itself.
marked() {
  if [ -d /proc/self ]; then grep -lzxF -- "$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3
  else local all; all=$(ps -axEww -o pid=,command=); awk -v mark=" $1 " 'index($0 " ", mark) {print $1}' <<<"$all"; fi
}
end_marked() { # NAME=VALUE
  local left; left=$(marked "$1"); [ -n "$left" ] || return 0
  kill -TERM $left 2>/dev/null
  for _ in 1 2 3; do sleep 1; left=$(marked "$1"); [ -n "$left" ] || return 0; done
  kill -KILL $left 2>/dev/null; return 0
}
free_disk_mb() { df -Pm "$1" | awk 'NR==2{print $4}'; }
# Megabytes the kernel can hand out without swapping.
free_memory_mb() { # [PROC]
  if [ -r "${1:-/proc}/meminfo" ]; then awk '/^MemAvailable/{print int($2/1024)}' "${1:-/proc}/meminfo"
  else vm_stat | awk '/page size/{p=$8} /Pages (free|inactive|speculative|purgeable)/{gsub("\\.","",$NF); s+=$NF} END{print int(s*p/1048576)}'; fi
}
cores() { nproc 2>/dev/null || sysctl -n hw.ncpu; }
# What a job counts as that does not say how many workers it takes: its share of the cores when every place of the job runner is
# taken, three of them and two on a Mac.
full_place() { local places=3; [ "$(uname)" != Darwin ] || places=2; echo $(( $(cores) / places )); }
# The line `workers N` in QUEUE/host-limits: the most workers that runs and jobs have together. Nothing without the line;
# anything but a whole number from 1 reads as 1. Whoever starts work holds QUEUE/workers.lock (flock) from its count until its
# own folder says how many workers it takes and that it runs, so two programs never give the last place away twice.
worker_limit() { # QUEUE
  local name value limit=''
  while read -r name value || [ -n "$name" ]; do [ "$name" != workers ] || limit=${value:--}; done 2>/dev/null <"$1/host-limits"
  case $limit in '') ;; 0* | *[!0-9]*) echo 1;; *) echo "$limit";; esac
}
# The workers in use on this host, or only those started in the last SECONDS (0 is all): of the runs in QUEUE/runs, of the jobs in
# JOBS, and of anything else that left a file in QUEUE/other-workers, named by its pid, with its number of workers in it. What
# does not say its number is a full place (a run: one worker), and what no longer runs is nothing. A caller that knows which
# runs go on names them in RUNS, since a host keeps thousands of ended ones. A landing gate is not counted.
taken_workers() { # QUEUE JOBS [SECONDS] [RUNS]
  perl -e '
    my ($queue, $jobs, $place, $young, $known) = @ARGV; my ($now, $sum, @found, %age) = (time, 0);
    my $line = sub { open my $f, "<", $_[0] or return ""; my $l = <$f> // ""; $l =~ s/\s+$//; $l };
    my $names = sub { opendir my $d, $_[0] or return; grep { !/^\./ } readdir $d };
    my @runs = defined $known ? split " ", $known : $names->("$queue/runs");
    for (["$queue/runs", 1, @runs], [$jobs, $place, $names->($jobs)]) {
      my ($at, $unsaid, @names) = @$_;
      for my $dir (map { "$at/$_" } @names) {
        next if $line->("$dir/state") ne "running" || -e "$dir/rc";
        push @found, ["$dir/pid", $line->("$dir/pid"), $line->("$dir/workers"), $unsaid, $line->("$dir/start") || $now];
      }
    }
    for my $pid ($names->("$queue/other-workers")) {
      my $file = "$queue/other-workers/$pid"; push @found, [$file, $pid, $line->($file), $place, (stat $file)[9] || $now];
    }
    @found = grep { $_->[1] =~ /^\d+$/ && (!$young || $now - $_->[4] < $young) } @found;
    # One `ps` for all of them, with the rule of writer_lives.
    if (my $pids = join ",", map { $_->[1] } @found) {
      for (split /\n/, qx(ps -o pid=,etime= -p $pids)) {
        /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/ and $age{$1} = (($2 // 0) * 24 + ($3 // 0)) * 3600 + $4 * 60 + $5;
      }
    }
    for (@found) {
      my ($file, $pid, $said, $unsaid) = @$_; my $wrote = (stat $file)[9];
      next if !$wrote || !defined $age{$pid} || $age{$pid} + 5 < $now - $wrote;
      $sum += $said =~ /^[1-9]\d*$/ ? $said : $unsaid;
    }
    print "$sum\n"' "$1" "$2" "$(full_place)" "${3:-0}" ${4+"$4"}
}
# Short of memory, the kernel ends the program with the highest score. A user's desktop and services have 200 and what ssh
# starts has 0, so on 2026-12-24 a gate and three runs took cachyos' memory and the kernel ended the desktop. A run and a job
# say this score of themselves, a landing gate 500 (land-git.sh, land-shard/host-slice.ts): runs go first, then a gate.
run_kill_score=800

# What deleting each folder would give back, the largest first: a file with a second name elsewhere (a package from the pnpm
# store) gives nothing. It counts for at most 8 s, the newest folder first, and one answer serves two minutes of refusals.
disk_holders() {
  local scratch=$HOME/fleet/scratch kept=${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/disk-holders
  mkdir -p -- "${kept%/*}"
  if [ -z "$(find "$kept" -mmin -2 2>/dev/null)" ]; then
    { ls -1dt "$scratch"/*/ "$scratch"/speed/*/ 2>/dev/null || :; } | grep -vxF "$scratch/speed/" |
      nice -n 19 perl -MFile::Find -e '
        my ($end, $left, @held) = (time + 8, 0);
        while (my $dir = <STDIN>) {
          chomp $dir; $dir =~ s{/$}{};
          if (time >= $end) { $left++; next }
          my $mb = 0;
          eval { find({ no_chdir => 1, wanted => sub {
            die "late\n" if time >= $end;
            my @s = lstat $_; $mb += $s[12] / 2048 if @s && (-d _ || $s[3] == 1);
          } }, $dir) };
          my $owner = ""; if (open my $f, "<", "$dir/.owner") { $owner = <$f> // ""; $owner =~ s/[^\w:.-]//g }
          push @held, [$mb, sprintf("  %s%d MB  %s  (%s)", $@ ? "at least " : "", $mb, $dir, $owner || "owner not recorded")];
        }
        my @first = sort { $b->[0] <=> $a->[0] } @held;
        print "$_->[1]\n" for grep { defined } @first[0 .. 5];
        print "  and $left older folders nobody counted\n" if $left;
      ' >"$kept.$$"
    mv -- "$kept.$$" "$kept"
  fi
  cat -- "$kept"
}

disk_refusal() { # FREE_MB FLOOR_MB
  echo "$1 MB of disk free, and nothing starts under $2 MB. What the largest folders hold:"
  disk_holders
  echo "Delete what is yours there, or ask the owner of a folder."
}
