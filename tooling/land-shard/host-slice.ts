/**
 * Puts a remote shell, and all it starts from then on, into a slice of the user's own systemd, so the kernel shares the CPU
 * between a landing gate and the work beside it by weight. Weights count only between neighbours: a gate left in its login
 * session is not one of the fleet jobs' slice, and their idle weight then does nothing for it.
 *
 * The text holds in bash and zsh, whichever is the login shell over there. It does nothing on a host without `busctl`, and a
 * refused move leaves the shell where it is. `/proc/self/stat` names the shell that reads it, also where `$$` is its parent
 * (`Runner.withClient` runs the command in a subshell); both move, because the gate's marker file is named by `$$`.
 * `NOTRECODE_HOST_SLICES=off` marks all below it as placed: a test there that plays a gate stays where its run is.
 * systemd answers before it has moved the process, so the shell waits until it sees itself in that very group.
 *
 * `killScore` says who ends first when the host is short of memory: a fleet job (800), then a gate (500), and only then the
 * user's own desktop and services (200). The group ends as a whole, so no half of it is left to report a red.
 */
const enter = (slice: string, killScore: number) =>
  'if [ "${NOTRECODE_HOST_SLICES:-}" != off ] && command -v busctl >/dev/null; then export NOTRECODE_HOST_SLICES=off; export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; read -r self rest </proc/self/stat; ' +
  "for pid in $(printf '%s\\n' $$ $self | sort -u); do " +
  `{ echo ${String(killScore)} >/proc/$pid/oom_score_adj; } 2>/dev/null; unit=notrecode-$pid-$(date +%s).scope; ` +
  "busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' " +
  `$unit fail 4 PIDs au 1 $pid Slice s ${slice} CollectMode s inactive-or-failed OOMPolicy s kill 0 >/dev/null 2>&1 || continue; ` +
  `for look in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do grep -qF /${slice}/$unit /proc/$pid/cgroup && break; sleep 0.05; done; done; slices=here; fi; `

/** A part of a landing gate: before every fleet job on that host. */
const gate = enter('gate.slice', 500)

export const HostSlice = { gate }
