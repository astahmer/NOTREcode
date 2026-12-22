import { Clock, Duration, Effect, FileSystem, Ref, Semaphore, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { programPaths } from '@notrecode/host/programs'
import { HostOwners, type ProcessOwner, type RecordedHarness, type SupervisedProcess } from './attribute.ts'
import type { HostMetrics, HostProcess, HostSample } from './contracts.ts'
import { HostParse, type PsRow, type Traffic } from './parse.ts'

/**
 * Reads the machine once per interval, whoever asks: the dashboard's two operations share one reading, and the history
 * grows only while somebody reads (no background sampling, so an installation nobody watches pays nothing). A process's
 * CPU is the CPU time it used since the previous reading over the time that passed, as htop computes it; the first
 * reading falls back to what `ps` reports.
 */

/** A probe that did not answer, in the user's words and with what would make it answer. */
interface ProbeFailure {
  readonly probe: string
  readonly reason: string
  readonly hint: string
}

const probeOutputLimit = 4 * 1024 * 1024
const probeTimeout = Duration.seconds(5)

/** One process table: the rows with their CPU over the last reading, and who owns each. */
export interface ProcessReading {
  readonly at: number
  readonly rows: ReadonlyArray<PsRow>
  readonly owners: ReadonlyMap<number, ProcessOwner>
}

/** One full reading: the process table, the machine's counters, and the history the dashboard draws. */
export interface Reading extends ProcessReading {
  readonly metrics: HostMetrics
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
  readonly selfPid: number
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

const psArgs = ['-Aww', '-o', 'pid=,ppid=,pcpu=,rss=,time=,stat=,args=']

const platformHint = (platform: string, program: string) =>
  platform === 'linux'
    ? `Check that \`${program}\` answers in a shell on this machine and that /proc is mounted; until then this reading stays empty.`
    : `Check that \`${program}\` answers in a shell on this machine (it ships with macOS); until then this reading stays empty.`

export const makeSampler = Effect.fn('host sampler make')(function* <R>(options: SamplerOptions<R>) {
  const run = (started: Set<number>, probe: string, command: string, args: ReadonlyArray<string>): Effect.Effect<string, ProbeFailure> =>
    Effect.gen(function* () {
      const hint = platformHint(options.platform, command)
      const handle = yield* options.spawner
        .spawn(ChildProcess.make(command, [...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', forceKillAfter: '1 second' }))
        .pipe(Effect.mapError(() => ({ probe, reason: `${command} could not be started`, hint })))
      started.add(Number(handle.pid))
      const collected = yield* Effect.all(
        [
          handle.stdout.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => '',
              (text, chunk) => (text.length >= probeOutputLimit ? text : text + chunk),
            ),
          ),
          handle.exitCode,
        ],
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.mapError(() => ({ probe, reason: `${command} could not be read`, hint })),
        Effect.timeoutOption(probeTimeout),
      )
      if (collected._tag === 'None') return yield* Effect.fail({ probe, reason: `${command} did not answer in ${Duration.format(probeTimeout)}`, hint })
      const [stdout, exitCode] = collected.value
      if (Number(exitCode) !== 0) return yield* Effect.fail({ probe, reason: `${command} exited ${Number(exitCode)}`, hint })

      return stdout
    }).pipe(Effect.scoped)

  const read = (probe: string, path: string): Effect.Effect<string, ProbeFailure> =>
    options.fs.readFileString(path).pipe(Effect.mapError(() => ({ probe, reason: `${path} could not be read`, hint: platformHint(options.platform, path) })))

  /** A probe's text, or nothing and one line in `unavailable`. */
  const attempt = (failures: Array<ProbeFailure>, effect: Effect.Effect<string, ProbeFailure>) =>
    effect.pipe(
      Effect.map((text): string | undefined => text),
      Effect.catch(failure => Effect.sync(() => (failures.push(failure), undefined))),
    )

  const previous = yield* Ref.make<Previous | undefined>(undefined)
  const history = yield* Ref.make<ReadonlyArray<HostSample>>([])
  const latest = yield* Ref.make<Reading | undefined>(undefined)
  const lock = yield* Semaphore.make(1)

  /**
   * One `ps` and one attribution: what every process-shaped operation reads. The full reading below adds the machine's
   * counters; `host.limits` and `host.endSurplus` answer from this alone, so a spawn-limit read costs one probe instead
   * of the five a full sample spends (and never the process table's bytes twice).
   */
  const processesOf = (input: { readonly psText: string | undefined; readonly probes: ReadonlySet<number> }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const before = yield* Ref.get(previous)
      const elapsedMs = before === undefined ? 0 : at - before.at
      // CPU over the last interval: htop's delta when the previous reading is recent, else what ps says.
      const parsed = HostParse.ps(input.psText ?? '')
      const rows = parsed.map(row => {
        const earlier = before?.cpuTimes.get(row.pid)
        if (earlier === undefined || elapsedMs < 200 || elapsedMs > 60_000) return row
        const cpuPercent = Math.max(0, ((row.cpuTimeMs - earlier) / elapsedMs) * 100)
        return { pid: row.pid, ppid: row.ppid, cpuPercent, memoryBytes: row.memoryBytes, cpuTimeMs: row.cpuTimeMs, command: row.command }
      })
      const supervised = yield* options.supervised
      const harnesses = yield* options.harnesses
      const owners = HostOwners.attribute({ rows, selfPid: options.selfPid, supervised, probes: input.probes, harnesses })

      return { at, before, elapsedMs, rows, owners, cpuTimes: new Map(parsed.map(row => [row.pid, row.cpuTimeMs])) }
    })

  const take = Effect.gen(function* () {
    const failures: Array<ProbeFailure> = []
    // The probes this reading runs, so the server's own sampling counts as the server in the reading it takes.
    const probes = new Set<number>()
    const linux = options.platform === 'linux'
    const [psText, dfText, machineText, memoryText, loadText, netText, nameText] = yield* Effect.all(
      [
        attempt(failures, run(probes, 'processes', programPaths.ps, psArgs)),
        attempt(failures, run(probes, 'disk', programPaths.df, ['-P', '-k', options.diskPath])),
        attempt(
          failures,
          linux ? read('cpu', '/proc/stat') : run(probes, 'cpu', programPaths.sysctl, ['-n', 'hw.ncpu', 'hw.memsize', 'kern.hostname', 'vm.loadavg']),
        ),
        attempt(failures, linux ? read('memory', '/proc/meminfo') : run(probes, 'memory', programPaths.vmStat, [])),
        linux ? attempt(failures, read('load', '/proc/loadavg')) : Effect.succeed(undefined),
        attempt(failures, linux ? read('network', '/proc/net/dev') : run(probes, 'network', programPaths.netstat.darwin, ['-ibn'])),
        linux ? attempt(failures, read('name', '/proc/sys/kernel/hostname')) : Effect.succeed(undefined),
      ],
      { concurrency: 'unbounded' },
    )
    const process = yield* processesOf({ psText, probes })
    const { at, before, elapsedMs, rows, owners } = process

    const darwinLines = linux ? [] : (machineText ?? '').split('\n')
    const cores = linux ? (machineText ?? '').split('\n').filter(line => /^cpu\d+\s/u.test(line)).length : Number(darwinLines[0])
    const coreCount = Number.isFinite(cores) && cores > 0 ? cores : 1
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
      : psText === undefined
        ? null
        : Math.min(100, rows.reduce((sum, row) => sum + row.cpuPercent, 0) / coreCount)

    const memory = linux
      ? (() => {
          const info = HostParse.meminfo(memoryText ?? '')
          return info === undefined ? null : { totalBytes: info.totalBytes, usedBytes: info.totalBytes - info.availableBytes }
        })()
      : (() => {
          const totalBytes = Number(darwinLines[1])
          const usedBytes = HostParse.vmStatUsed(memoryText ?? '')
          return Number.isFinite(totalBytes) && usedBytes !== undefined ? { totalBytes, usedBytes: Math.min(usedBytes, totalBytes) } : null
        })()
    const averages = HostParse.loadavg(linux ? (loadText ?? '') : (darwinLines[3] ?? ''))
    const load = averages === undefined ? null : { one: averages[0], five: averages[1], fifteen: averages[2] }
    const traffic = linux ? HostParse.netDev(netText ?? '') : HostParse.netstat(netText ?? '')
    const network =
      traffic === undefined || before?.traffic === undefined || elapsedMs <= 0
        ? null
        : {
            receivedPerSecond: Math.max(0, ((traffic.receivedBytes - before.traffic.receivedBytes) / elapsedMs) * 1000),
            sentPerSecond: Math.max(0, ((traffic.sentBytes - before.traffic.sentBytes) / elapsedMs) * 1000),
          }
    const volume = HostParse.df(dfText ?? '')

    const notrecode = HostOwners.usage({ rows, owners })

    const sample: HostSample = {
      at,
      cpuPercent,
      memoryUsedBytes: memory?.usedBytes ?? null,
      load1: load?.one ?? null,
      receivedPerSecond: network?.receivedPerSecond ?? null,
      sentPerSecond: network?.sentPerSecond ?? null,
      // Per core, like the CPU tile: the same scale draws both lines.
      notrecodeCpuPercent: Math.min(100, notrecode.reduce((sum, entry) => sum + entry.cpuPercent, 0) / coreCount),
      notrecodeMemoryBytes: notrecode.reduce((sum, entry) => sum + entry.memoryBytes, 0),
    }
    const points = yield* Ref.updateAndGet(history, points => [...points, sample].slice(-options.historySize))
    yield* Ref.set(previous, { at, cpuTimes: process.cpuTimes, procStat, traffic })

    const reading: Reading = {
      at,
      rows,
      owners,
      metrics: {
        host: { name: (linux ? nameText : darwinLines[2])?.trim() || 'this machine', platform: options.platform, cores: coreCount },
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

  /** The process table alone, always fresh: the reads that answer about processes and nothing else (`host.limits`). */
  const processes = lock.withPermits(1)(
    Effect.gen(function* () {
      const probes = new Set<number>()
      const psText = yield* attempt([], run(probes, 'processes', programPaths.ps, psArgs))
      const read = yield* processesOf({ psText, probes })

      return { at: read.at, rows: read.rows, owners: read.owners } satisfies ProcessReading
    }),
  )

  return { current, fresh, processes }
})

const commandLimit = 300

/** The process rows a reading holds, as `host.processes` answers them. */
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
