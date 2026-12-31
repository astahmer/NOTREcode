import { Clock, Effect, FileSystem, Ref, Semaphore } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { HostOwners, type ProcessOwner, type RecordedHarness, type SupervisedProcess } from './attribute.ts'
import type { HostMetrics, HostProcess, HostSample } from './contracts.ts'
import { HostParse, type PsRow, type Traffic } from './parse.ts'
import { makeProbes, type ProbeFailure, unreadable } from './probe.ts'

/**
 * Reads the machine once per interval, whoever asks: the dashboard's two operations share one reading, and the history
 * grows only while somebody reads (no background sampling, so an installation nobody watches pays nothing). A process's
 * CPU is the CPU time it used since the previous reading over the time that passed, as htop computes it; the first
 * reading falls back to what `ps` reports.
 */

/** One process table: the rows with their CPU over the last reading, and who owns each. */
export interface ProcessReading {
  readonly at: number
  readonly rows: ReadonlyArray<PsRow>
  readonly owners: ReadonlyMap<number, ProcessOwner>
  /** The agents among them and what they run under: `machine.endSurplus` leaves these alone. */
  readonly agents: ReadonlySet<number>
  /** Why the table is empty when it could not be read: unknown processes, never "no process". */
  readonly unread: ProbeFailure | undefined
}

/** One full reading: the process table, the machine's counters, and the history the dashboard draws. */
export interface Reading extends ProcessReading {
  readonly metrics: HostMetrics
}

interface ProcessTable {
  readonly rows: ReadonlyArray<PsRow>
  readonly unread: ProbeFailure | undefined
}

interface Previous {
  readonly at: number
  readonly cpuTimes: ReadonlyMap<number, number>
  readonly procStat: { readonly busy: number; readonly total: number } | undefined
  readonly traffic: Traffic | undefined
}

/** `R` is what reading the supervised processes and harnesses needs: the kernel in a server, nothing on a fleet worker. */
export interface SamplerOptions<R> {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly platform: string
  /** What this machine is called; undefined where it says nothing. */
  readonly hostname: Effect.Effect<string | undefined>
  readonly selfPid: number
  /** This installation's home, which its session helpers name; null where none is known (a fleet worker). */
  readonly home: Effect.Effect<string | null, never, R>
  /** The volume whose space the Disk tile shows: the installation home's. */
  readonly diskPath: string
  /** Two reads closer than this share one reading. */
  readonly intervalMs: number
  /** Points of history kept. */
  readonly historySize: number
  /** The processes the supervisor runs, with the thread that started each; empty when the processes plugin is off. */
  readonly supervised: Effect.Effect<ReadonlyArray<SupervisedProcess>, never, R>
  /** The harness CLIs the agent runtimes run, with their threads; empty when no runtime is loaded. */
  readonly harnesses: Effect.Effect<ReadonlyArray<RecordedHarness>, never, R>
}

/** How long a process's own memory is reused on macOS; a process started since then shows what `ps` counts until the next one. */
const ownMemoryMs = 10_000

const psArgs = ['-Aww', '-o', 'pid=,ppid=,pcpu=,rss=,time=,stat=,args=']

export const makeSampler = Effect.fn('host sampler make')(function* <R>(options: SamplerOptions<R>) {
  const { run, read } = makeProbes(options)

  /** A probe's answer, or nothing and one line in `unavailable`. */
  const attempt = <A>(failures: Array<ProbeFailure>, effect: Effect.Effect<A, ProbeFailure>) =>
    effect.pipe(
      Effect.map((answer): A | undefined => answer),
      Effect.catch(failure => Effect.sync(() => (failures.push(failure), undefined))),
    )

  /** The process table, or why there is none. This process is always in it, so a table with no row was not read. */
  const table = (probes: Set<number>) =>
    run(probes, 'processes', 'ps', psArgs).pipe(
      Effect.map(HostParse.ps),
      Effect.filterOrFail(
        rows => rows.length > 0,
        () => unreadable('processes', 'ps'),
      ),
      Effect.match({
        onSuccess: (rows): ProcessTable => ({ rows, unread: undefined }),
        onFailure: (unread): ProcessTable => ({ rows: [], unread }),
      }),
    )

  /** The last own-memory reading, reused for `ownMemoryMs`: `top` costs 0.15 s of CPU, five times what `ps` does (M4, 740 processes). */
  const ownKept = yield* Ref.make<{ readonly at: number; readonly own: ReadonlyMap<number, number> } | undefined>(undefined)

  /** macOS: each process's own memory. Without it a row keeps what `ps` counts, and the reading says that is too much. */
  const readOwnMemory = (probes: Set<number>) =>
    run(probes, 'process memory', 'top', ['-l', '1', '-stats', 'pid,mem']).pipe(
      Effect.flatMap(text => {
        const own = HostParse.topMemory(text)
        return own === undefined ? Effect.fail(unreadable('process memory', 'top')) : Effect.succeed(own)
      }),
      Effect.mapError(failure => ({
        ...failure,
        hint: `Check that \`top -l 1\` answers in a shell on this machine (it ships with macOS); until then memory that processes share counts in each of them.`,
      })),
    )

  const ownMemory = (probes: Set<number>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const kept = yield* Ref.get(ownKept)
      if (kept !== undefined && now - kept.at < ownMemoryMs) return kept.own
      const own = yield* readOwnMemory(probes)
      yield* Ref.set(ownKept, { at: now, own })

      return own
    })

  const previous = yield* Ref.make<Previous | undefined>(undefined)
  const history = yield* Ref.make<ReadonlyArray<HostSample>>([])
  const latest = yield* Ref.make<Reading | undefined>(undefined)
  const lock = yield* Semaphore.make(1)

  /**
   * One `ps` and one attribution: what every process-shaped operation reads. The full reading below adds the machine's
   * counters; `machine.limits` and `machine.endSurplus` answer from this alone, so a spawn-limit read costs one probe instead
   * of the five a full sample spends (and never the process table's bytes twice).
   */
  const processesOf = (input: { readonly table: ProcessTable; readonly probes: ReadonlySet<number> }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const before = yield* Ref.get(previous)
      const elapsedMs = before === undefined ? 0 : at - before.at
      // CPU over the last interval: htop's delta when the previous reading is recent, else what ps says.
      const parsed = input.table.rows
      const rows = parsed.map(row => {
        const earlier = before?.cpuTimes.get(row.pid)
        if (earlier === undefined || elapsedMs < 200 || elapsedMs > 60_000) return row
        const cpuPercent = Math.max(0, ((row.cpuTimeMs - earlier) / elapsedMs) * 100)
        return { pid: row.pid, ppid: row.ppid, cpuPercent, memoryBytes: row.memoryBytes, cpuTimeMs: row.cpuTimeMs, command: row.command }
      })
      const supervised = yield* options.supervised
      const harnesses = yield* options.harnesses
      const home = yield* options.home
      const owners = HostOwners.attribute({ rows, selfPid: options.selfPid, home, supervised, probes: input.probes, harnesses })

      const agents = HostOwners.agents({ rows, owners, harnesses })

      return { at, before, elapsedMs, rows, owners, agents, unread: input.table.unread, cpuTimes: new Map(parsed.map(row => [row.pid, row.cpuTimeMs])) }
    })

  const take = Effect.gen(function* () {
    const failures: Array<ProbeFailure> = []
    // The probes this reading runs, so the server's own sampling counts as the server in the reading it takes.
    const probes = new Set<number>()
    const linux = options.platform === 'linux'
    const [processTable, dfText, machineText, memoryText, loadText, netText, name, own] = yield* Effect.all(
      [
        table(probes),
        attempt(failures, run(probes, 'disk', 'df', ['-P', '-k', options.diskPath])),
        attempt(failures, linux ? read('cpu', '/proc/stat') : run(probes, 'cpu', 'sysctl', ['-n', 'hw.ncpu', 'hw.memsize', 'vm.loadavg'])),
        attempt(failures, linux ? read('memory', '/proc/meminfo') : run(probes, 'memory', 'vm_stat', [])),
        linux ? attempt(failures, read('load', '/proc/loadavg')) : Effect.succeed(undefined),
        attempt(failures, linux ? read('network', '/proc/net/dev') : run(probes, 'network', 'netstat', ['-ibn'])),
        options.hostname,
        linux ? Effect.succeed(undefined) : attempt(failures, ownMemory(probes)),
      ],
      { concurrency: 'unbounded' },
    )
    const process = yield* processesOf({
      table: { ...processTable, rows: processTable.rows.map(row => ({ ...row, memoryBytes: own?.get(row.pid) ?? row.memoryBytes })) },
      probes,
    })
    const { at, before, elapsedMs, rows, owners, agents, unread } = process
    if (unread !== undefined) failures.push(unread)
    /** What a probe's text says; a text that says nothing this build reads is one more line in `unavailable`. */
    const parsed = <A>(probe: string, program: string, text: string | undefined, parse: (text: string) => A | undefined): A | undefined => {
      if (text === undefined) return undefined
      const value = parse(text)
      if (value === undefined) failures.push(unreadable(probe, program))
      return value
    }

    const darwinLines = linux ? [] : (machineText ?? '').split('\n')
    const cores = parsed('cpu', linux ? '/proc/stat' : 'sysctl hw.ncpu', machineText, text => {
      const count = linux ? text.split('\n').filter(line => /^cpu\d+\s/u.test(line)).length : Number(darwinLines[0])
      return Number.isInteger(count) && count > 0 ? count : undefined
    })
    const coreCount = cores ?? 1
    const procStat = linux ? HostParse.procStat(machineText ?? '') : undefined
    const cpuPercent = linux
      ? procStat === undefined
        ? null
        : (() => {
            const base = before?.procStat
            const busy = base === undefined ? procStat.busy : procStat.busy - base.busy
            const total = base === undefined ? procStat.total : procStat.total - base.total
            return total > 0 ? Math.min(100, (busy / total) * 100) : null
          })()
      : unread !== undefined || cores === undefined
        ? null
        : Math.min(100, rows.reduce((sum, row) => sum + row.cpuPercent, 0) / coreCount)

    const memory = linux
      ? (() => {
          const info = parsed('memory', '/proc/meminfo', memoryText, HostParse.meminfo)
          return info === undefined ? null : { totalBytes: info.totalBytes, usedBytes: info.totalBytes - info.availableBytes }
        })()
      : (() => {
          const totalBytes = parsed('memory', 'sysctl hw.memsize', machineText, () => {
            const bytes = Number(darwinLines[1])
            return bytes > 0 ? bytes : undefined
          })
          const usedBytes = parsed('memory', 'vm_stat', memoryText, HostParse.vmStatUsed)
          return totalBytes !== undefined && usedBytes !== undefined ? { totalBytes, usedBytes: Math.min(usedBytes, totalBytes) } : null
        })()
    const averages = linux
      ? parsed('load', '/proc/loadavg', loadText, HostParse.loadavg)
      : parsed('load', 'sysctl vm.loadavg', machineText, () => HostParse.loadavg(darwinLines[2] ?? ''))
    const load = averages === undefined ? null : { one: averages[0], five: averages[1], fifteen: averages[2] }
    const traffic = linux ? parsed('network', '/proc/net/dev', netText, HostParse.netDev) : parsed('network', 'netstat', netText, HostParse.netstat)
    const network =
      traffic === undefined || before?.traffic === undefined || elapsedMs <= 0
        ? null
        : {
            receivedPerSecond: Math.max(0, ((traffic.receivedBytes - before.traffic.receivedBytes) / elapsedMs) * 1000),
            sentPerSecond: Math.max(0, ((traffic.sentBytes - before.traffic.sentBytes) / elapsedMs) * 1000),
          }
    const volume = parsed('disk', 'df', dfText, HostParse.df)

    const notrecode = HostOwners.usage({ rows, owners })

    const sample: HostSample = {
      at,
      cpuPercent,
      memoryUsedBytes: memory?.usedBytes ?? null,
      load1: load?.one ?? null,
      receivedPerSecond: network?.receivedPerSecond ?? null,
      sentPerSecond: network?.sentPerSecond ?? null,
      // Per core, like the CPU tile: the same scale draws both lines.
      notrecodeCpuPercent:
        unread !== undefined || cores === undefined ? null : Math.min(100, notrecode.reduce((sum, entry) => sum + entry.cpuPercent, 0) / coreCount),
      notrecodeMemoryBytes: unread === undefined ? notrecode.reduce((sum, entry) => sum + entry.memoryBytes, 0) : null,
    }
    const points = yield* Ref.updateAndGet(history, points => [...points, sample].slice(-options.historySize))
    yield* Ref.set(previous, { at, cpuTimes: process.cpuTimes, procStat, traffic })

    const reading: Reading = {
      at,
      rows,
      owners,
      agents,
      unread,
      metrics: {
        host: { name: name ?? 'this machine', platform: options.platform, cores: coreCount },
        at,
        cpuPercent,
        load,
        memory,
        disk: volume === undefined ? null : { path: options.diskPath, ...volume },
        network,
        history: points,
        notrecode,
        threads: HostOwners.threads({ rows, owners }).map(usage => ({ ...usage, title: null })),
        unavailable: failures,
      },
    }
    yield* Ref.set(latest, reading)

    return reading
  }).pipe(Effect.withSpan('host sample'))

  /** The current reading: the cached one while it is younger than the interval, else a new one (one at a time). */
  const current = lock.withPermits(1)(
    Effect.gen(function* () {
      const cached = yield* Ref.get(latest)
      const now = yield* Clock.currentTimeMillis
      if (cached !== undefined && now - cached.at < options.intervalMs) return cached
      return yield* take
    }),
  )

  /** A fresh reading regardless of the interval: what a kill checks ownership against. */
  const fresh = lock.withPermits(1)(take)

  /** The process table alone, always fresh: the reads that answer about processes and nothing else (`machine.limits`). */
  const processes = lock.withPermits(1)(
    Effect.gen(function* () {
      const probes = new Set<number>()
      const read = yield* processesOf({ table: yield* table(probes), probes })

      return { at: read.at, rows: read.rows, owners: read.owners, agents: read.agents, unread: read.unread } satisfies ProcessReading
    }),
  )

  return { current, fresh, processes }
})

const commandLimit = 300

/** The process rows a reading holds, as `machine.processes` answers them. */
export const processRows = (reading: ProcessReading): ReadonlyArray<HostProcess> =>
  reading.rows.map(row => {
    const owner = reading.owners.get(row.pid)
    return {
      pid: row.pid,
      ppid: row.ppid,
      name: HostParse.programName(row.command),
      command: row.command.length > commandLimit ? `${row.command.slice(0, commandLimit - 1)}…` : row.command,
      cpuPercent: row.cpuPercent,
      memoryBytes: row.memoryBytes,
      cpuTimeMs: row.cpuTimeMs,
      owner: owner ?? null,
      killable: HostOwners.killable(owner),
    }
  })
