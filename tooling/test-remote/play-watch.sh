#!/usr/bin/env bash
# play-watch.sh FILE QUEUE: the watcher of a PC someone plays on (README.md, "A PC someone plays on"). The probe prints a line
# every 10 s; under WSL it is play-watch.ps1, the first line about 12 s after its start, on any other Linux play-watch-linux.sh:
#   FULLSCREEN LOAD OWN INPUT_AGE    0 or 1, the graphics load in percent, how much of it is the PC's own Linux side (0 when nobody
#                                    can tell), seconds since the last input (`unknown` when Windows does not answer). The Linux
#                                    probe says 1 while a Steam game runs (Steam's `reaper SteamLaunch AppId=N`), and 0 for the other three.
# The watcher stores one line in FILE, `yes SINCE` or `no SINCE` (whole seconds, since when the answer holds). It prints
# no answer, so the journal of the service keeps no history of them.
# While the answer is yes it touches QUEUE/slowed and limits the slice fj.slice to one processor thread.
#   play-watch.sh answer FILE          for other programs: `yes SINCE`, `no SINCE` or `unknown`; it exits 0 for no, 1 for yes, 3 for unknown
#   play-watch.sh lift                 removes that limit (the service runs it after a kill)
#   play-watch.sh unit FILE QUEUE      prints the systemd user service unit; it installs nothing
#   play-watch.sh probe                prints which probe this machine uses: `windows` under WSL, else `linux`
# Env: NOTRECODE_PLAY_PROBE names another probe command (tests); NOTRECODE_PLAY_PROC another /proc, where the WSL kernel name is
# read (tests); NOTRECODE_PLAY_LOAD the load that counts as playing;
# NOTRECODE_PLAY_STALE_SECONDS how long a silent probe, an old FILE or a gap may last before the answer starts anew.
set -u
here=$(cd "$(dirname "$0")" && pwd)
slice=fj.slice
stale=${NOTRECODE_PLAY_STALE_SECONDS:-120}
powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
# measured: 18 to 31 % in a game, 0 to 1 % on the empty desktop. A video may count as playing too: that only keeps the host closed.
load_limit=${NOTRECODE_PLAY_LOAD:-10}
lift_limit() { systemctl --user set-property --runtime "$slice" CPUQuota= >/dev/null 2>&1; }
set_limit() { systemctl --user set-property --runtime "$slice" CPUQuota=100% >/dev/null 2>&1; }
applied=
apply() { # yes|no: only a change reaches systemd
  [ "$1" = "$applied" ] && return
  if [ "$1" = yes ]; then set_limit; else lift_limit; fi
  applied=$1
}

# WSL names itself in the kernel's release; a Mac has no such file and counts as Linux, where the probe finds no game.
probe_kind() { if grep -qi microsoft "${NOTRECODE_PLAY_PROC:-/proc}/sys/kernel/osrelease" 2>/dev/null; then echo windows; else echo linux; fi; }

if [ "${1:-}" = lift ]; then lift_limit; exit 0; fi
if [ "${1:-}" = probe ]; then probe_kind; exit 0; fi

if [ "${1:-}" = answer ]; then
  # shellcheck source=tooling/test-remote/disk.sh
  . "$here/disk.sh" || exit 3
  said=$(play_answer "${2:?usage: play-watch.sh answer FILE}"); echo "$said"
  case $said in no\ *) exit 0;; yes\ *) exit 1;; *) exit 3;; esac
fi

if [ "${1:-}" = unit ]; then
  file=${2:?usage: play-watch.sh unit FILE QUEUE}; queue=${3:?usage: play-watch.sh unit FILE QUEUE}
  cat <<EOF
[Unit]
Description=notrecode: a PC someone plays on closes the test queue

[Service]
ExecStart="$here/play-watch.sh" "$file" "$queue"
ExecStopPost="$here/play-watch.sh" lift
Restart=always
RestartSec=30
Nice=19
KillMode=control-group

[Install]
WantedBy=default.target
EOF
  exit 0
fi

file=${1:?usage: play-watch.sh FILE QUEUE}; queue=${2:?usage: play-watch.sh FILE QUEUE}
case $load_limit in '' | *[!0-9]*) echo "play-watch: NOTRECODE_PLAY_LOAD must be a whole number, not \"$load_limit\"" >&2; exit 2;; esac
dir=$(dirname "$file"); mkdir -p "$dir" "$queue" || exit 1
probe_pid= fifo=

cleanup() {
  [ -z "$probe_pid" ] || { kill "$probe_pid" 2>/dev/null; wait "$probe_pid" 2>/dev/null; }
  lift_limit
}
trap 'exit 143' TERM INT HUP
trap cleanup EXIT

# The probe writes into a FIFO this shell reads, so its pid is ours to end. Under WSL the default one reads play-watch.ps1 as its
# input; elsewhere it is play-watch-linux.sh.
fifo=$dir/play-watch.probe.$$
rm -f "$fifo"; mkfifo "$fifo" || exit 1
if [ -n "${NOTRECODE_PLAY_PROBE:-}" ]; then
  $NOTRECODE_PLAY_PROBE </dev/null >"$fifo" 2>/dev/null &
elif [ "$(probe_kind)" = linux ]; then
  bash "$here/play-watch-linux.sh" </dev/null >"$fifo" 2>/dev/null &
else
  "$powershell" -NoProfile -NonInteractive -Command '[scriptblock]::Create([Console]::In.ReadToEnd()).Invoke()' <"$here/play-watch.ps1" >"$fifo" 2>/dev/null &
fi
probe_pid=$!
exec 3<"$fifo"
rm -f "$fifo"
apply no

re='^([01]) ([0-9]+) ([0-9]+) ([0-9]+)$'
read_at=$(date +%s)
while :; do
  rc=0; IFS= read -r -t "$stale" line <&3 || rc=$?
  if [ "$rc" -ne 0 ]; then
    if [ "$rc" -gt 128 ]; then echo "play-watch: the probe said nothing for $stale s" >&2; else echo "play-watch: the probe ended" >&2; fi
    exit 1
  fi
  line=${line%$'\r'}
  # Anything else, `unknown` included, is an unreadable line: the file is not touched, so it grows old. When only such lines
  # come, the watcher ends as with a silent probe: nothing may stay limited for good.
  if [[ ! $line =~ $re ]] || [ $((10#${BASH_REMATCH[3]})) -gt $((10#${BASH_REMATCH[2]})) ]; then
    [ $(($(date +%s) - read_at)) -lt "$stale" ] || { echo "play-watch: no readable line for $stale s" >&2; exit 1; }
    continue
  fi
  read_at=$(date +%s)
  fullscreen=${BASH_REMATCH[1]}; load=$((10#${BASH_REMATCH[2]} - 10#${BASH_REMATCH[3]})); input=$((10#${BASH_REMATCH[4]}))
  answer=no
  if [ "$input" -lt 7200 ] && { [ "$fullscreen" = 1 ] || [ "$load" -ge "$load_limit" ]; }; then answer=yes; fi

  now=$(date +%s)
  age=$(perl -e 'my @s = stat $ARGV[0] or exit 1; print time - $s[9]' "$file" 2>/dev/null) || age=
  prev= prev_since=
  { read -r prev prev_since; } 2>/dev/null <"$file"
  since=$now
  # The answer keeps its start while it stays the same and the file was changed within the last $stale seconds.
  if [ "$prev" = "$answer" ] && [ -n "$age" ] && [ "$age" -lt "$stale" ]; then
    case $prev_since in '' | *[!0-9]*) ;; *) since=$prev_since;; esac
  fi
  if printf '%s %s\n' "$answer" "$since" >"$file.next" && mv -- "$file.next" "$file"; then :
  else echo "play-watch: cannot write $file: it is not written this time" >&2; fi
  apply "$answer"
  [ "$answer" = yes ] && touch "$queue/slowed"
done
