#!/usr/bin/env bash
# landq.sh — the fleet's landing queue, a launcher for plugins/integration-queue/src/landing-ledger-main.ts.
#
#   landq.sh enqueue <branch>... [--by <who>]   queue lines (pushed fleet branches); prints `QUEUED <seq> <branch>`
#   landq.sh status [--json] [--all]            queued and running entries, the consumer, the lander it picked
#   landq.sh cancel <seq|branch> hold|replaced  cancel a queued entry; a running one is withdrawn: no later gate takes
#                                               it, and a green one lands it only with `replaced`
#   landq.sh cancel <seq|branch> drop <why>     cancel it as `hold` does and give its commits up, with the reason
#   landq.sh drop <seq|branch> <why> [--commit <sha>]  give up the commits (or one) of an entry that already stopped
#   landq.sh open-lines                         compare the stopped lines with main now
#   landq.sh wait <seq> [--timeout <s>]         block until the entry is pushed, refused, cancelled or failed
#   landq.sh log <seq>                          the full output of each red step of an entry's last refusal
#   landq.sh run                                the consumer: drain the queue through land-git.sh on the landers
#   landq.sh unlock                             remove a consumer lock whose owner is gone, unreachable or silent
#   landq.sh share | unshare                    several hosts land from one queue, through landq.conf's landing_store
#   landq.sh stats [args]                       gate times, through landq.conf's stats_cmd
#   landq.sh landers                            probe each candidate and print whether it can land, and why not
#   landq.sh system-run                         one system-test run on main (tooling/land-queue/main-system.ts)
#   landq.sh base-status                        main's tip's static steps and base-status record (main-check.ts --static-only)
#   landq.sh deferred-system                    the system files gates left out, on a lander with no gate (main-check.ts --deferred-system)
#   landq.sh post-merge                         X1 scoped post-merge backstop on main (post_merge=shadow by default)
#
# Everything the queue does lives in that TypeScript tool (the plugin README, "The landing queue CLI"); this file only
# finds it. LANDQ_CONFIG names landq.conf (default: beside this script, else the main checkout's; written by
# tooling/land-queue/setup-lander.ts --queue); its `checkout=` key, or LANDQ_CHECKOUT, is a main checkout with its dependencies installed. `run` execs node,
# so the consumer lock names node's pid.
set -uo pipefail
self=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")
CONF=${LANDQ_CONFIG:-$(dirname "$self")/landq.conf}
# A thread worktree has no landq.conf of its own: read the main checkout's (git's common dir, else jj's default workspace).
main_conf() {
  local dir rel common root
  dir=$(dirname "$self") rel=tooling/land-queue/landq.conf
  common=$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && [ -f "${common%/.git}/$rel" ] && { echo "${common%/.git}/$rel"; return; }
  root=$(cd "$dir" && jj --no-pager --color=never workspace root --name default 2>/dev/null) && [ -f "$root/$rel" ] && echo "$root/$rel"
}
[ -n "${LANDQ_CONFIG:-}" ] || [ -f "$CONF" ] || CONF=$(main_conf) || CONF=$(dirname "$self")/landq.conf
[ -f "$CONF" ] || {
  echo "landq: no $CONF, nor one in the main checkout: from a thread, queue with the landing.enqueue tool (id: the 12-hex commit, bookmark); a lander writes landq.conf with node tooling/land-queue/setup-lander.ts --queue --config $CONF --checkout <main checkout> …" >&2
  exit 78
}
checkout=${LANDQ_CHECKOUT:-}
if [ -z "$checkout" ]; then
  line=$(grep -m1 '^checkout=' "$CONF") && eval "conf_$line" && checkout=${conf_checkout:-}
fi
main=${checkout:+$checkout/plugins/integration-queue/src/landing-ledger-main.ts}
[ -n "$main" ] && [ -f "$main" ] || {
  echo "landq: no main checkout (${checkout:-unset}): add one with node tooling/land-queue/setup-lander.ts --queue --config $CONF --checkout <dir> … (or set LANDQ_CHECKOUT)" >&2
  exit 78
}
export LANDQ_CONFIG=$CONF LANDQ_LAUNCHER=$self
# A landing asks GitHub about ten short questions, and opening a connection is 1.4 of the 2.1 s each took: every git the
# queue starts shares one, closed 2 minutes after its last use. One that goes silent is dropped after about 20 s and git
# opens its own (2026-12-23).
export GIT_SSH_COMMAND=${GIT_SSH_COMMAND:-ssh -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -o ControlMaster=auto -o ControlPersist=120 -o ControlPath=~/.ssh/landq-%C}
[ $# = 0 ] && set -- status
[ "${1:-}" = run ] && exec node "$main" --conf "$CONF" run --pid "$$"
[ "${1:-}" = system-run ] && { shift; exec node "$checkout/tooling/land-queue/main-system.ts" "$@"; }
[ "${1:-}" = base-status ] && { shift; exec node "$checkout/tooling/land-queue/main-check.ts" --static-only "$@"; }
[ "${1:-}" = deferred-system ] && { shift; exec node "$checkout/tooling/land-queue/main-check.ts" --deferred-system "$@"; }
exec node "$main" --conf "$CONF" "$@"
