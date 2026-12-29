#!/usr/bin/env bash
# play-watch-stub.sh <part>: the watcher play-watch.sh and the `quiet` line of disk.sh, with a probe of its own (a shell script that
# prints the lines of a feed file and then ends, or stays silent with PROBE_HOLD), a fake `systemctl` that writes its arguments to
# a file, and a home of its own. Every wait is for a signal with a bound.
set -u
HERE=$(cd "$(dirname "$0")/../../.." && pwd)
T=$(cd "$(mktemp -d)" && pwd -P) || exit 1
ENDS=$HERE/tooling/test-remote/test/ends-with-stub.sh
trap 'bash "$ENDS" "$T"' EXIT
bash "$ENDS" "$T" $$ & disown $!
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; [ ! -s "$T/err" ] || sed 's/^/     said: /' "$T/err"; fail=$((fail + 1)); fi; }
mkdir -p "$T/bin" "$T/h" "$T/q"
printf '#!/bin/sh\necho "$*" >>"%s/systemctl"\n' "$T" >"$T/bin/systemctl"
# The probe: its pid is written first, so a test can see whether it still runs. `exec sleep` keeps that pid while it holds.
printf '#!/bin/sh\necho $$ >"$PROBE_PID"\ncat "$PROBE_FEED"\n[ -z "${PROBE_HOLD:-}" ] || exec sleep 1000\n' >"$T/probe.sh"
chmod +x "$T/bin/systemctl" "$T/probe.sh"
export HOME=$T/h PATH=$T/bin:$PATH NOTRECODE_PLAY_PROBE=$T/probe.sh PROBE_PID=$T/probe.pid PROBE_FEED=$T/feed
unset NOTRECODE_PLAY_STALE_SECONDS NOTRECODE_PLAY_LOAD
playing=$T/h/playing
feed() { printf '%b' "$1" >"$T/feed"; }
# The watcher with the feed: it ends when the probe ends, so it returns once every line is read.
run() { bash "$HERE/tooling/test-remote/play-watch.sh" "$playing" "$T/q" >"$T/out" 2>"$T/err" </dev/null; }
calls() { cat "$T/systemctl" 2>/dev/null; }
last_call() { calls | tail -n 1; }
inode() { perl -e 'print((stat $ARGV[0])[1])' "$1"; }
fresh() { rm -f "$playing" "$T/systemctl" "$T/q/slowed"; }
now=$(date +%s)
stamp() { printf '%s %s\n' "$1" "$2" >"$playing"; }
closes() { bash -c '. "$1"; closed_by "$2"' _ "$HERE/tooling/test-remote/disk.sh" "$T/q"; }
quiet() { printf 'quiet %s\n' "$1" >"$T/q/host-limits"; }
nobody='nobody can tell whether it is in use'

case ${1:-} in
lines)
  quiet "$playing 15"; stamp yes "$now"
  check "a PC someone plays on closes the host, and says so" '[ "$(closes)" = "it is in use" ]'
  stamp no $((now - 840))
  check "no for 14 minutes closes it, and says what opens it" '[ "$(closes)" = "it was in use a short time ago, and opens after 15 quiet minutes" ]'
  stamp no $((now - 900))
  check "no for 15 minutes opens it" '[ -z "$(closes)" ]'
  stamp no $((now - 900)); touch -t 202001010000 "$playing"
  check "a file changed more than 120 s ago closes it: nobody can tell" '[ "$(closes)" = "'"$nobody"'" ]'
  rm -f "$playing"
  check "no file closes it: nobody can tell" '[ "$(closes)" = "'"$nobody"'" ]'
  printf 'maybe 5\n' >"$playing"
  check "a line nobody can read closes it" '[ "$(closes)" = "'"$nobody"'" ]'
  printf 'no abc\n' >"$playing"
  check "an EPOCH that is not a number closes it" '[ "$(closes)" = "'"$nobody"'" ]'
  stamp no $((now + 600))
  check "an EPOCH in the future closes it" '[ "$(closes)" = "'"$nobody"'" ]'
  stamp no $((now - 900)); quiet "$playing abc"
  check "a wrong MINUTES closes it, and names the form" 'closes | grep -q "is not of the form"'
  quiet "$playing 0"
  check "a MINUTES of 0 closes it too" 'closes | grep -q "is not of the form"'
  quiet "playing 15"
  check "a file that is not an absolute path closes it" 'closes | grep -q "is not of the form"'
  quiet "$playing 15"; printf 'workers 2\nquiet %s\n' "$playing 15" >"$T/q/host-limits"
  check "beside other lines an open quiet line leaves the host open" '[ -z "$(closes)" ]'
  printf 'free-disk 1 /\nquiet %s\n' "$playing 15" >"$T/q/host-limits"; stamp yes "$now"
  check "beside an open disk line a quiet line that is closed still closes it" '[ "$(closes)" = "it is in use" ]'
  printf 'quiet %s\nfree-disk 99999999999 /\n' "$playing 15" >"$T/q/host-limits"; stamp no $((now - 900))
  check "beside a closed disk line a quiet line that is open does not open it" 'closes | grep -q "MB free"'
  ;;
watch)
  fresh; feed '1 0 0 100\n'; run
  check "full screen is playing: yes, with the start of the answer" 'grep -Eq "^yes [0-9]+$" "$playing"'
  fresh; feed '0 18 0 100\n'; run
  check "a game in a window, measured at a load of 18, is playing" 'grep -Eq "^yes " "$playing"'
  fresh; feed '0 1 0 100\n'; run
  check "the empty desktop, measured at a load of 1, is not" 'grep -Eq "^no " "$playing"'
  fresh; feed '0 10 0 100\n'; run
  check "a load of 10 is playing" 'grep -Eq "^yes " "$playing"'
  fresh; feed '0 9 0 100\n'; run
  check "a load of 9 without full screen is not" 'grep -Eq "^no " "$playing"'
  fresh; feed '0 97 97 100\n'; run
  check "a load that is all of the PC's own Linux side is not playing" 'grep -Eq "^no " "$playing"'
  fresh; feed '0 97 79 100\n'; run
  check "a game beside that load, 18 of the 97, is playing" 'grep -Eq "^yes " "$playing"'
  fresh; feed '1 97 97 100\n'; run
  check "full screen beside that load is playing" 'grep -Eq "^yes " "$playing"'
  fresh; feed '0 97 0 100\n'; run
  check "a load nobody can tell apart counts whole: playing" 'grep -Eq "^yes " "$playing"'
  stamp no 1000000; ino=$(inode "$playing"); feed '0 20 21 100\n0 20 100\n'; run
  check "an own part above the whole, or a line without it, is unreadable: the file is not touched" '[ "$(cat "$playing")" = "no 1000000" ] && [ "$(inode "$playing")" = "$ino" ]'
  fresh; feed '1 0 0 7199\n'; run
  check "input 7199 s ago still counts" 'grep -Eq "^yes " "$playing"'
  fresh; feed '1 0 0 7200\n'; run
  check "input 7200 s ago does not" 'grep -Eq "^no " "$playing"'
  stamp no 1000000; feed '0 0 0 100\n'; run
  check "while the answer stays the same, its start is kept" '[ "$(cat "$playing")" = "no 1000000" ]'
  stamp no 1000000; touch -t 202001010000 "$playing"; start=$(date +%s); feed '0 0 0 100\n'; run
  check "after a gap of more than 120 s a no starts anew" 'since=$(cut -d" " -f2 "$playing"); grep -q "^no " "$playing" && [ "$since" -ge "$start" ]'
  stamp no 1000000; feed '1 0 0 100\n'; run
  check "a changed answer starts anew" '! grep -q 1000000 "$playing" && grep -q "^yes " "$playing"'
  stamp no 1000000; ino=$(inode "$playing"); feed 'maybe\nunknown\n'; run
  check "an unreadable line does not touch the file" '[ "$(cat "$playing")" = "no 1000000" ] && [ "$(inode "$playing")" = "$ino" ]'
  feed '0 25 0 3\r\n'; fresh; run
  check "lines that end in CR and LF are read" 'grep -Eq "^yes [0-9]+$" "$playing"'
  fresh; feed '1 50 0 10\n1 50 0 10\n'; run
  check "only the one line is stored, and only yes or no with its since" '[ "$(wc -l <"$playing" | tr -d " ")" = 1 ] && grep -Eq "^yes [0-9]+$" "$playing"'
  fresh; feed '0 0 0 1\n'; run
  check "the watcher prints no answer, so the journal keeps no history" '[ -s "$playing" ] && [ ! -s "$T/out" ]'
  ;;
limit)
  fresh; feed '1 0 0 100\n1 0 0 100\n0 0 0 100\n'; run
  check "the limit is set on yes once (a second yes changes nothing), removed on no, and removed again when the watcher ends" '[ "$(calls | cut -d" " -f5 | tr "\n" " ")" = "CPUQuota= CPUQuota=100% CPUQuota= CPUQuota= " ] && grep -q "set-property --runtime fj.slice" "$T/systemctl"'
  check "while the answer is yes the queue's slowed file is touched" 'fresh; feed "1 0 0 100\n"; run; [ -e "$T/q/slowed" ]'
  fresh; feed '0 0 0 100\n'; run
  check "with no yes the slowed file is not made" '[ ! -e "$T/q/slowed" ]'
  fresh; feed '1 0 0 100\n'; PROBE_HOLD=1 NOTRECODE_PLAY_STALE_SECONDS=2 run; rc=$?
  check "a silent probe ends the watcher with an error, and the limit is removed" '[ $rc != 0 ] && grep -q "said nothing" "$T/err" && [ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ]'
  check "the silent probe is ended, nothing is left behind" '! kill -0 "$(cat "$PROBE_PID")" 2>/dev/null'
  fresh; feed '1 0 0 100\n'; run; rc=$?
  check "an ended probe ends the watcher with an error, and the limit is removed" '[ $rc != 0 ] && grep -q "the probe ended" "$T/err" && [ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ]'
  fresh; feed '1 0 0 100\n'; PROBE_HOLD=1 bash "$HERE/tooling/test-remote/play-watch.sh" "$playing" "$T/q" >"$T/out" 2>"$T/err" </dev/null & w=$!
  for _ in $(seq 1 100); do grep -q "CPUQuota=100%" "$T/systemctl" 2>/dev/null && break; sleep 0.1; done
  kill -TERM "$w"; wait "$w"; rc=$?
  check "TERM ends the watcher at once and removes the limit" '[ $rc = 143 ] && [ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ]'
  check "TERM leaves no probe behind" '! kill -0 "$(cat "$PROBE_PID")" 2>/dev/null'
  bash "$HERE/tooling/test-remote/play-watch.sh" lift; check "lift removes the limit: what the service runs after a kill" '[ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ]'
  fresh; mkfifo "$T/lines"; printf '#!/bin/sh\necho $$ >"$PROBE_PID"\necho 1 0 0 100\nwhile echo unknown; do read -r _ <"%s/lines"; done\n' "$T" >"$T/unknown.sh"; chmod +x "$T/unknown.sh"
  (while echo >"$T/lines"; do sleep 0.2; done) 2>/dev/null & feeder=$!
  NOTRECODE_PLAY_PROBE=$T/unknown.sh NOTRECODE_PLAY_STALE_SECONDS=2 run; rc=$?; kill "$feeder"
  check "a probe that only says unknown ends the watcher too, and the limit is removed" '[ $rc != 0 ] && grep -q "no readable line" "$T/err" && [ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ]'
  ;;
answer)
  ask() { said=$(bash "$HERE/tooling/test-remote/play-watch.sh" answer "$playing"); rc=$?; }
  stamp no 1000000; ask; check "nobody plays: no, and it succeeds" '[ "$said $rc" = "no 1000000 0" ]'
  stamp yes 1000000; ask; check "someone plays: yes, and it fails" '[ "$said $rc" = "yes 1000000 1" ]'
  stamp no 1000000; touch -t 202001010000 "$playing"; ask; check "an old answer is unknown, and it fails" '[ "$said $rc" = "unknown 3" ]'
  rm -f "$playing"; ask; check "no answer is unknown, and it fails" '[ "$said $rc" = "unknown 3" ]'
  ;;
unit)
  unit=$(bash "$HERE/tooling/test-remote/play-watch.sh" unit "$playing" "$T/q")
  check "the unit runs the watcher, lifts the limit after it ends, restarts it after 30 s and runs at nice 19" 'grep -Fq "ExecStart=\"$HERE/tooling/test-remote/play-watch.sh\" \"$playing\" \"$T/q\"" <<<"$unit" && grep -Eq "^ExecStopPost=.* lift\$" <<<"$unit" && grep -qx "Restart=always" <<<"$unit" && grep -qx "RestartSec=30" <<<"$unit" && grep -qx "Nice=19" <<<"$unit"'
  check "the probe looks up one program only, the WSL machine, and leaves out nothing unless it finds exactly one" 'grep -Fqx "\$wsl = @(Get-Process -Name vmmemWSL -ErrorAction SilentlyContinue)" "$HERE/tooling/test-remote/play-watch.ps1" && grep -Fqx "if (\$wsl.Count -eq 1) { [PlayWatch]::Own = \$wsl[0].Id }" "$HERE/tooling/test-remote/play-watch.ps1" && [ "$(grep -c Get-Process "$HERE/tooling/test-remote/play-watch.ps1")" = 2 ]'
  check "printing the unit installs nothing" '[ ! -e "$HOME/.config" ]'
  default_probe='"$powershell" -NoProfile -NonInteractive -Command '\''[scriptblock]::Create([Console]::In.ReadToEnd()).Invoke()'\'' <"$here/play-watch.ps1"'
  check "the default probe is the PowerShell command that reads play-watch.ps1 on stdin, as written" 'grep -Fqx "powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe" "$HERE/tooling/test-remote/play-watch.sh" && grep -Fq -- "$default_probe" "$HERE/tooling/test-remote/play-watch.sh"'
  ;;
ends)
  # A watcher that is KILLed while a run is limited: the service runs `lift` after it, the run goes on, and the host stays closed.
  fresh; feed '1 0 0 100\n'; PROBE_HOLD=1 bash "$HERE/tooling/test-remote/play-watch.sh" "$playing" "$T/q" >"$T/out" 2>"$T/err" </dev/null & w=$!
  for _ in $(seq 1 100); do grep -q "CPUQuota=100%" "$T/systemctl" 2>/dev/null && break; sleep 0.1; done
  (sleep 1; echo finished >"$T/run.done") & run_pid=$!
  kill -KILL "$w"; wait "$w" 2>/dev/null; kill -KILL "$(cat "$PROBE_PID")" 2>/dev/null
  bash "$HERE/tooling/test-remote/play-watch.sh" lift
  touch -t 202001010000 "$playing"; quiet "$playing 15"
  check "after a KILL the limit is gone, and the host stays closed by its old file" '[ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ] && [ "$(closes)" = "'"$nobody"'" ]'
  wait "$run_pid"
  check "the run that was limited goes on to its end" '[ "$(cat "$T/run.done")" = finished ]'
  ;;
linux)
  # A Linux PC with Steam: the probe reads a /proc of its own, made here, and the watcher picks it when the PC is not WSL.
  proc=$T/proc; linux=$HERE/tooling/test-remote/play-watch-linux.sh
  add() { local pid=$1; shift; mkdir -p "$proc/$pid"; printf '%s\0' "$@" >"$proc/$pid/cmdline"; }
  one_line() { NOTRECODE_PLAY_PROC=$proc NOTRECODE_PLAY_EVERY=0 bash "$linux" | head -n 1; }
  rm -rf "$proc"; mkdir -p "$proc/sys/kernel"; echo 6.12.1-generic >"$proc/sys/kernel/osrelease"
  add 10 /usr/bin/steam -silent; add 11 /usr/lib/steam/steamwebhelper --type=renderer
  check "Steam alone, with no game, is not playing" '[ "$(one_line)" = "0 0 0 0" ]'
  add 12 grep SteamLaunch AppId=570
  check "a program that only names the launcher's words is not a game" '[ "$(one_line)" = "0 0 0 0" ]'
  add 13 /home/u/.steam/steam/ubuntu12_32/reaper SteamLaunch AppId=570 -- /games/proton waitforexitandrun
  check "a game Steam's launcher started is playing" '[ "$(one_line)" = "1 0 0 0" ]'
  mkdir -p "$proc/14"
  check "a process that ended between the listing and the read is left out" '[ "$(one_line)" = "1 0 0 0" ]'
  rm -rf "$proc/13"
  check "the game ended: not playing" '[ "$(one_line)" = "0 0 0 0" ]'
  check "the line names no program and no game" '! one_line | grep -Eq "[a-zA-Z]"'
  # The whole chain: the watcher with its default probe on a Linux PC that is not WSL, until it has written a yes.
  add 13 /home/u/.steam/steam/ubuntu12_32/reaper SteamLaunch AppId=570 -- /games/proton waitforexitandrun
  fresh; quiet "$playing 15"
  (unset NOTRECODE_PLAY_PROBE; NOTRECODE_PLAY_PROC=$proc NOTRECODE_PLAY_EVERY=1 exec bash "$HERE/tooling/test-remote/play-watch.sh" "$playing" "$T/q") >"$T/out" 2>"$T/err" </dev/null & w=$!
  for _ in $(seq 1 100); do grep -q "^yes " "$playing" 2>/dev/null && break; sleep 0.1; done
  check "on Linux that is not WSL the watcher reads the Steam probe: a game closes the host" 'grep -Eq "^yes [0-9]+$" "$playing" && [ "$(closes)" = "it is in use" ] && [ -e "$T/q/slowed" ]'
  kill -TERM "$w"; wait "$w" 2>/dev/null
  check "the game sets the limit, and TERM removes it" 'grep -q "CPUQuota=100%" "$T/systemctl" && [ "$(last_call | cut -d" " -f5)" = "CPUQuota=" ]'
  kind() { NOTRECODE_PLAY_PROC=$proc bash "$HERE/tooling/test-remote/play-watch.sh" probe; }
  check "a Linux PC that is not WSL uses the Steam probe" '[ "$(kind)" = linux ]'
  echo 5.15.167.4-microsoft-standard-WSL2 >"$proc/sys/kernel/osrelease"
  check "under WSL it uses the Windows probe" '[ "$(kind)" = windows ]'
  rm -f "$proc/sys/kernel/osrelease"
  check "a machine with no osrelease (a Mac) is not WSL" '[ "$(kind)" = linux ]'
  ;;
*) echo "play-watch-stub.sh: no part ${1:-}" >&2; exit 2;;
esac
echo "pass=$pass fail=$fail"; [ $fail = 0 ]
