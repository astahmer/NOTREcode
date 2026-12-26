import { Effect, Queue, Stream } from 'effect'
// The host is the one place that reads what the machine is: no Effect service lists its network interfaces, its
// physical memory or its CPU counters.
// oxlint-disable-next-line no-restricted-imports -- listNetworkAddresses, totalMemory, freeMemory, cpuTimes, loadAverage, niceness and hostname have no Effect equivalent; Bun and Node both expose node:os
import { cpus, freemem, getPriority, hostname, loadavg, networkInterfaces, totalmem } from 'node:os'
import { type HostAddress, type HostShape, type HostSignal, HostSignalFailed } from './contracts.ts'

/**
 * The Node adapter, and the single place in NOTREcode source that touches `globalThis.process`: Effect has no service
 * that lists the environment, signals a foreign pid, measures memory, listens to signals or sets the exit code. It is read through
 * `globalThis` rather than a `node:*` import, so Bun runs it too, and every read tolerates a runtime without
 * `process` (workerd, the browser), where it reports an empty environment and no live pids.
 */
const current = (): NodeJS.Process | undefined => globalThis.process

/**
 * The folders every Unix keeps its system programs in. A server or worker started by launchd or a service manager may
 * search only some of them: a fleet worker on a Mac had no `/usr/sbin`, so its `sysctl` was never found (2026-12-26).
 */
const systemFolders = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']

/** `path` (default: this process's own) with the system folders it lacks at its end; undefined on Windows, which has none. */
export const systemPath = (path = current()?.env['PATH']): string | undefined => {
  if (current()?.platform === 'win32') return path
  const folders = (path ?? '').split(':').filter(folder => folder !== '')

  return [...folders, ...systemFolders.filter(folder => !folders.includes(folder))].join(':')
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Every interface address Node reports, keeping the interface order; tolerates a runtime without `node:os` (throws there). */
const addresses = (): ReadonlyArray<HostAddress> => {
  try {
    return Object.values(networkInterfaces()).flatMap(entries =>
      (entries ?? []).flatMap(entry =>
        entry.family === 'IPv4' || entry.family === 'IPv6' ? [{ address: entry.address, family: entry.family, internal: entry.internal } as const] : [],
      ),
    )
  } catch {
    return []
  }
}

/**
 * What this machine is called in a test run, so no page, picture or recorded output names the one it ran on: every process
 * with a test's owner pid (`test-owner.ts`) says `my-machine`. `NOTRECODE_TEST_MACHINE_NAME` says another name, or empty
 * for the true one. Undefined outside a test run.
 */
const testMachineName = (env: Readonly<Record<string, string | undefined>>): string | undefined =>
  env['NOTRECODE_TEST_MACHINE_NAME'] ?? (env['NOTRECODE_TEST_OWNER_PID'] ? 'my-machine' : undefined)

const probe = (pid: number): boolean => {
  try {
    current()?.kill(pid, 0)
    return current() !== undefined
  } catch {
    // ESRCH: gone. EPERM: owned by another user, or a zombie group on macOS; either way not signalable.
    return false
  }
}

export const nodeHost: HostShape = {
  env: Effect.sync(() => ({ ...current()?.env })),
  get pid() {
    return current()?.pid ?? 0
  },
  get execPath() {
    return current()?.execPath ?? 'node'
  },
  get script() {
    return current()?.argv[1]
  },
  get platform() {
    return current()?.platform ?? 'unknown'
  },
  get arch() {
    return current()?.arch ?? 'unknown'
  },
  get nodeVersion() {
    return current()?.versions.node
  },
  memory: Effect.sync(() => {
    const usage = current()?.memoryUsage()
    return { rss: usage?.rss ?? 0, heapUsed: usage?.heapUsed ?? 0, external: usage?.external ?? 0 }
  }),
  totalMemory: Effect.sync(() => {
    try {
      return totalmem()
    } catch {
      return 0
    }
  }),
  freeMemory: Effect.sync(() => {
    try {
      return freemem()
    } catch {
      return 0
    }
  }),
  cpuTimes: Effect.sync(() => {
    try {
      const cores = cpus()
      const totalMs = cores.reduce((sum, { times }) => sum + times.user + times.nice + times.sys + times.idle + times.irq, 0)
      return { cores: cores.length, busyMs: totalMs - cores.reduce((sum, { times }) => sum + times.idle, 0), totalMs }
    } catch {
      return { cores: 0, busyMs: 0, totalMs: 0 }
    }
  }),
  loadAverage: Effect.sync(() => {
    try {
      const [one, five, fifteen] = loadavg()
      if (one === undefined || five === undefined || fifteen === undefined || current()?.platform === 'win32') return undefined
      return [one, five, fifteen] as const
    } catch {
      return undefined
    }
  }),
  activeResources: Effect.sync(() => {
    try {
      return current()?.getActiveResourcesInfo()
    } catch {
      return undefined
    }
  }),
  processUse: Effect.sync(() => {
    try {
      const host = current()
      if (host === undefined) return undefined
      const thread = host.threadCpuUsage()
      const whole = host.resourceUsage()
      return {
        cpuMs: (thread.user + thread.system) / 1_000,
        systemMs: thread.system / 1_000,
        waits: whole.voluntaryContextSwitches,
        takenOff: whole.involuntaryContextSwitches,
        diskReads: host.platform === 'darwin' ? null : whole.fsRead,
        pageFaults: whole.majorPageFault,
      }
    } catch {
      // Bun and workerd have no `threadCpuUsage`.
      return undefined
    }
  }),
  onCollection: heard =>
    Effect.acquireRelease(
      Effect.sync(() => {
        try {
          const observer = new PerformanceObserver(list => {
            for (const { startTime, duration } of list.getEntries()) heard({ startMs: startTime, ms: duration })
          })
          observer.observe({ entryTypes: ['gc'] })
          return observer
        } catch {
          return undefined
        }
      }),
      observer => Effect.sync(() => observer?.disconnect()),
    ).pipe(Effect.asVoid),
  niceness: pid =>
    Effect.sync(() => {
      try {
        return getPriority(pid)
      } catch {
        return undefined
      }
    }),
  networkAddresses: Effect.sync(addresses),
  hostname: Effect.sync(() => {
    try {
      return testMachineName(current()?.env ?? {}) || hostname() || undefined
    } catch {
      return undefined
    }
  }),
  isAlive: pid => Effect.sync(() => probe(pid)),
  // A negative pid addresses the group, which is what reaches the grandchildren of `pnpm dev`.
  isGroupAlive: pid => Effect.sync(() => probe(-pid)),
  signal: input =>
    Effect.try({
      try: () => {
        current()?.kill(input.pid, input.signal)
      },
      catch: error => new HostSignalFailed({ pid: input.pid, signal: input.signal, message: messageOf(error) }),
    }),
  signalGroup: input =>
    Effect.try({
      try: () => {
        current()?.kill(-input.pid, input.signal)
      },
      catch: error => new HostSignalFailed({ pid: input.pid, signal: input.signal, message: messageOf(error) }),
    }),
  onSignal: (signal: HostSignal) =>
    Stream.callback<HostSignal>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const handler = () => Queue.offerUnsafe(queue, signal)
          current()?.on(signal, handler)
          return handler
        }),
        handler => Effect.sync(() => current()?.off(signal, handler)),
      ),
    ),
  setExitCode: code =>
    Effect.sync(() => {
      const host = current()
      if (host !== undefined) host.exitCode = code
    }),
}

/**
 * Drops process warnings that match, keeping Node's default printer for the rest. A CLI calls it once at its entry
 * point, for example to hide the ExperimentalWarning `node:sqlite` emits on every call.
 */
export const silenceWarnings = (matches: (warning: Error) => boolean): Effect.Effect<void> =>
  Effect.sync(() => {
    const host = current()
    const [defaultListener] = host?.listeners('warning') ?? []
    if (host === undefined || defaultListener === undefined) return
    host.off('warning', defaultListener)
    host.on('warning', warning => {
      if (!matches(warning)) defaultListener(warning)
    })
  })
