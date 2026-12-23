# Sourced. Says whether a landing gate or a main-check runs on this host, and runs one command only while none does.
# The lock file alone is not enough: main-check does not take it, and a stopped process (SIGSTOP) keeps its memory.
# Reads all of ps: an early exit would end ps by a signal, and under pipefail that hid a main-check that was running.
busy() { # 0 and what it found, or 1; `clear` below takes nothing but 1 for a no
  [ -z "${BUSY_TEST:-}" ] || { [ -e "$BUSY_TEST" ]; return; }
  [ ! -e /tmp/land-git.lock ] || { echo "land-git.lock"; return 0; }
  local list; list=$(ps -axww -o pid=,command=) && [ -n "$list" ] || { echo "ps gave no list"; return 2; }
  printf '%s\n' "$list" | awk '/awk/{next} /bin\/land-git\.sh|\/_main-check|\/_lander|land-shard\/|lander\.conf/{if(!f)print substr($0,1,90); f=1} END{exit !f}'
}
clear_host() { local code=0; busy || code=$?; [ $code = 1 ]; }
quiet() { # waits until nothing was seen for 20 s; notes each wait once
  local n=0 what said=
  while [ $n -lt "${QUIET_LOOKS:-4}" ]; do
    if what=$(clear_host); then n=$((n+1)); else n=0; [ -n "$said" ] || { echo "$(date +%T) waits for: $what"; said=1; }; fi
    sleep "${QUIET_STEP:-5}"
  done
  [ -z "$said" ] || echo "$(date +%T) quiet"
}
# Runs a command (its output to a file) and ends it as soon as a gate or main-check shows: 75 = ended, run it again later.
while_quiet() { # OUT COMMAND...
  local out=$1 pid; shift
  "$@" > "$out" < "${INPUT:-/dev/null}" & pid=$!
  trap 'kill $pid 2>/dev/null' EXIT
  while kill -0 $pid 2>/dev/null; do
    if ! clear_host >/dev/null; then kill $pid 2>/dev/null; wait $pid 2>/dev/null; trap - EXIT; return 75; fi
    sleep 1
  done
  trap - EXIT; wait $pid
}
