/**
 * The absolute path of each program the fleet and host-monitor packages run. Absolute paths only, for the reason
 * `network-sandbox.ts` gives: a PATH lookup could pick a look-alike. A probe has a second reason: it may have no PATH to
 * look in at all. A fleet worker started by launchd runs with a PATH that holds neither `/usr/sbin` nor `/usr/bin`, so a
 * bare `sysctl` there dies with ENOENT and the machine reads as unmeasurable — a dash where its memory and its load go.
 *
 * Linux runs this same code. Its sampler reads `/proc/stat`, `/proc/meminfo` and `/proc/loadavg` for CPU, memory and
 * load, so `sysctl` and `vm_stat` are named for macOS alone: `sysctl` is only asked there, and `vm_stat` does not exist
 * outside it. `ps`, `df` and `netstat` are spawned on Linux too, and only `netstat` sits in another directory.
 */
export const programPaths = {
  /** The process table. `/bin/ps` on Linux and macOS both, and setuid there, so it is never a copy of itself. */
  ps: '/bin/ps',
  /** Free space and free inodes on the volume a run lands on. `/bin/df` on Linux and macOS both. */
  df: '/bin/df',
  /** Ends one process this installation started by its pid. `/bin/kill` on Linux and macOS both. */
  kill: '/bin/kill',
  /** The memory pressure level, the installed memory and the load average, on macOS. */
  sysctl: '/usr/sbin/sysctl',
  /** macOS's page counters: free, inactive and speculative pages, which is the memory a new job actually has. */
  vmStat: '/usr/bin/vm_stat',
  /** Interface octets for the network tile: util-linux ships `netstat` in `/usr/bin`, macOS in `/usr/sbin`. */
  netstat: { darwin: '/usr/sbin/netstat', linux: '/usr/bin/netstat' },
} as const
