# shellcheck shell=bash
# warm-lander.sh: sourced by the stubs that run a whole fake gate, so a gate's cost is the lander's own work.
#   warm_lander_start <dir>   one Node process answers the gate's own Node commands of this stub (warm-lander.ts)
#   warm_lander <file> <arg>  the call, in a shell of its own: a fresh start's arguments, folder, environment, output and
#                             exit code; a file it does not serve, another checkout's, or no process: a real Node start
#                             WARM_LANDER_FRESH=<pattern> names commands that always start Node
#   fake_command <bin> <name> puts <name> on the stub's PATH; its text, read here from stdin, is sourced when it runs
#   fake_timeout <bin> <file> puts land-git.sh's own `timeout` there, on a host without GNU's
#   warm_pause                a stub's own poll waits with it
#   lander_quick              in the gate's shell, after land-git.sh: those commands go to that process, and the
#                             one-second polls ask ten times a second, and no step lowers its priority; with
#                             LANDER_POLLS=<path> each poll notes itself
#                             as <path>.<function>, so a stub can wait until the gate waits
# The process ends when this stub does, however it ends: it reads fd 9, which only the stub holds. Start a gate with `9>&-`.
export WARM_LANDER_TEST; WARM_LANDER_TEST=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

warm_lander_start() {
  export WARM_LANDER_DIR=$1 WARM_LANDER_PORT
  mkdir -p "$1" && mkfifo "$1/port" || return 1
  exec 9> >(exec node "$WARM_LANDER_TEST/warm-lander.ts" >"$1/port")
  read -r WARM_LANDER_PORT <"$1/port"
}

# warm_file <file>: true for this checkout's own copy of a file the process serves
warm_file() {
  case ${1##*/} in
    lander-main.ts) [ "$1" -ef "$WARM_LANDER_TEST/../../../plugins/integration-queue/src/lander-main.ts" ] ;;
    orphan-sweep.ts | setup-lander.ts | static-diff-main.ts | verdict-notes.ts) [ "$1" -ef "$WARM_LANDER_TEST/../${1##*/}" ] ;;
    *) return 1 ;;
  esac
}

# fresh_start <command>: true for a command WARM_LANDER_FRESH names (a pattern), and notes it as <command>.fresh
fresh_start() { case "$1" in "") return 1 ;; ${WARM_LANDER_FRESH:-}) : >"$WARM_LANDER_DIR/$1.fresh" ;; *) return 1 ;; esac; }

warm_lander() {
  local file=$1 id code; shift
  if [ -z "${WARM_LANDER_PORT:-}" ] || ! warm_file "$file" || fresh_start "${1:-}" || ! { exec 8<>"/dev/tcp/127.0.0.1/$WARM_LANDER_PORT"; } 2>/dev/null; then
    exec "$REAL_NODE" "$file" "$@"
  fi
  { printf '%s\0' "$#" "$PWD" "$file" "$@"; env -0; printf '\0'; } >&8
  read -r id code <&8 || { echo "warm-lander: no answer for $*" >&2; exit 70; }
  [ ! -s "$WARM_LANDER_DIR/$id.err" ] || cat "$WARM_LANDER_DIR/$id.err" >&2
  [ ! -s "$WARM_LANDER_DIR/$id.out" ] || cat "$WARM_LANDER_DIR/$id.out"
  exit "$code"
}

# warm_pause: a tenth of a second without starting a process, for a poll: nothing writes to the port's fifo again.
warm_pause() { if [ -p "$WARM_LANDER_DIR/port" ] && [ "${BASH_VERSINFO[0]}" -ge 4 ]; then read -rt 0.1 <>"$WARM_LANDER_DIR/port"; return 0; else command sleep 0.1; fi; }

# macOS scans every executable it has not seen before it starts it: 0.3 s each on the m1 lander, one at a time for the
# whole machine, against 0.03 s for one it knows. So every fake is one committed file under another name.
fake_command() { ln -sf "$WARM_LANDER_TEST/fake-command.sh" "$1/$2"; cat >"$1/$2.fake"; }

# fake_timeout <bin> <land-git.sh>: on a host without GNU timeout, land-git.sh writes its own, one new executable a gate.
# The same text, handed to perl as a file, is not one.
fake_timeout() {
  ! command -v timeout >/dev/null || return 0
  sed -n "/<<'PERL'/,/^PERL\$/p" "$2" | sed '1d;$d' >"$1/timeout.pl"
  [ -s "$1/timeout.pl" ] || { echo "warm-lander: no timeout script in $2" >&2; return 1; }
  fake_command "$1" timeout <<<'exec /usr/bin/perl "$0.pl" "$@"'
}

lander_quick() {
  node() { if warm_file "$1"; then (warm_lander "$@"); else command node "$@"; fi; }
  # A time limit starts a program, so it cannot hold a shell function: a command answered here runs without it.
  timeout() { if [ "$2" = node ] && [ -n "${WARM_LANDER_PORT:-}" ] && warm_file "$3"; then shift; "$@"; else command timeout "$@"; fi; }
  # A fake step does no work to put behind others: at the lowest priority it waited seconds for a busy host's next turn.
  # The real priority is static-nice-stub.sh's claim, which does not use this file.
  renice() { :; }
  # Only a poll is shortened, by the function that waits: the grace between a TERM and a KILL keeps its length.
  sleep() { case "${FUNCNAME[1]}" in triage | known_reds_wait | fast_wait) [ -z "${LANDER_POLLS:-}" ] || : >"$LANDER_POLLS.${FUNCNAME[1]}"; warm_pause ;; *) command sleep "$@" ;; esac; }
}
