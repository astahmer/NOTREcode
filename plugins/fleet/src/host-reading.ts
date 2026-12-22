import { Host } from '@notrecode/host'
import { programPaths } from '@notrecode/host/programs'
import { Duration, Effect, FileSystem, Option, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'
import { DarwinProbes } from './host-pressure-darwin.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * What a worker reports about the machine it runs on: the free bytes on the volume its runs land on and the memory it
 * could hand out. Placement reads it to refuse a machine that cannot hold the next snapshot, and `fleet.workers` shows
 * it. Two sources answer the same shape: `/proc/meminfo` and `df` on Linux, `vm_stat` and `df` on macOS. Nothing here
 * reads a wall clock or inspects the owner's processes.
 */

/** A count of bytes or milliseconds a malformed frame cannot sneak a NaN or a negative into. */
const measured = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const HostReading = Schema.Struct({
  /** Free bytes on the volume `homeDirectory` lives on, where a worker materializes its runs. */
  freeDiskBytes: measured,
  /** Bytes the machine could hand out without reclaiming: `MemAvailable` on Linux, free plus reclaimable pages on macOS. */
  freeMemoryBytes: measured,
  sampledAtMs: measured,
})
export type HostReading = typeof HostReading.Type

/** A probe that did not answer, in the user's words and with the one step that would make it answer. */
export interface ProbeFailure {
  readonly reason: string
  readonly hint: string
}

/**
 * One attempt at this machine's reading: what it measured, and when it measured nothing, why. The reason is carried, not
 * dropped, because the one place it is worth anything is the reader's table: a worker that reports no free disk or memory
 * shows a dash, and a dash with a reason says what to fix on that machine.
 */
export interface HostReadingAttempt {
  readonly reading: Option.Option<HostReading>
  /** Why there is no reading, and the one step that would get one; null when `reading` says something. */
  readonly unavailable: ProbeFailure | null
}

/** A probe's output is a page or two of counters: anything longer is not an answer this build understands. */
const probeOutputLimit = 64 * 1024
const probeTimeout = Duration.seconds(5)

/**
 * One bounded probe command: no stdin, capped output, five seconds, and a non-zero exit is no answer at all. `hint` is
 * what the failing caller tells its user, so each operating system names the programs it expects to answer.
 */
export const runProbe = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: string,
  args: ReadonlyArray<string>,
  hint: string,
): Effect.Effect<string, ProbeFailure> =>
  Effect.gen(function* () {
    const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => '',
          (text, chunk) => (text.length >= probeOutputLimit ? text : (text + chunk).slice(0, probeOutputLimit)),
        ),
      )
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(command, [...args], {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'ignore',
          forceKillAfter: '1 second',
        }),
      )
      .pipe(Effect.mapError(() => ({ reason: `${command} could not be started`, hint })))
    const answered = yield* Effect.all([collect(handle.stdout), handle.exitCode], { concurrency: 'unbounded' }).pipe(
      Effect.mapError(() => ({ reason: `${command} could not be read`, hint })),
      Effect.timeoutOption(probeTimeout),
    )
    if (answered._tag === 'None')
      return yield* Effect.fail({
        reason: `${command} did not answer in ${Duration.format(probeTimeout)}`,
        hint,
      } satisfies ProbeFailure)
    const [stdout, exitCode] = answered.value
    if (Number(exitCode) !== 0) return yield* Effect.fail({ reason: `${command} ${args.join(' ')} exited ${Number(exitCode)}`, hint } satisfies ProbeFailure)

    return stdout
  }).pipe(Effect.scoped)

const kib = 1024

/**
 * `MemAvailable:    8123456 kB`, times 1024: what the kernel says it can hand out without reclaiming, which is the room a
 * new job has. `MemFree` alone is what a machine has, not what it could give, so a `/proc/meminfo` without the line is no
 * reading rather than a smaller one.
 */
const memAvailableOf = (procMeminfo: string): number | undefined => {
  const match = /^MemAvailable:\s+(\d+)\s+kB\s*$/mu.exec(procMeminfo)
  const amount = match?.[1]
  if (amount === undefined) return undefined
  const bytes = Number(amount) * kib
  return Number.isFinite(bytes) ? bytes : undefined
}

/**
 * `df -P -k <path>`, second line, fourth column (available 1024-byte blocks), times 1024. `-P` guarantees one line per
 * volume with no wrapping, so the header is the only line before the answer. A mount point holding spaces cannot shift
 * the counted columns, which all come before it.
 */
const dfAvailableOf = (dfPk: string): number | undefined => {
  const line = dfPk.split('\n')[1]
  if (line === undefined) return undefined
  const available = line.trim().split(/\s+/u)[3]
  if (available === undefined) return undefined
  const bytes = Number(available) * kib
  return Number.isFinite(bytes) ? bytes : undefined
}

const linuxHint =
  'Check that `/proc/meminfo` is readable and `df -P -k <dir>` answers in a shell on this machine: while they do not, this worker reports no reading and its disk is treated as unknown.'

/**
 * The readings, and the two ways to get one: the pure parsers a fixture proves, and `live`, which is what a running
 * worker samples. A probe that fails, a platform this build cannot read, or a value it cannot parse is `None` — a worker
 * with no reading is admitted, because refusing every machine it cannot measure would take the fleet down with the
 * measurement.
 */
export const HostReadings = {
  parse: { memAvailable: memAvailableOf, dfAvailable: dfAvailableOf },
  /** Decodes a reading that arrived over a socket; a malformed one is no reading, never half trusted. */
  decode: (raw: Schema.Json): Option.Option<HostReading> => Schema.decodeUnknownOption(HostReading)(raw),
  /** The reading alone, for a caller with nowhere to say why a machine measured nothing. */
  live: (homeDirectory: string) => Effect.map(HostReadings.liveAttempt(homeDirectory), attempt => attempt.reading),
  /**
   * One attempt at this machine, from the source its platform has: Linux reads `/proc/meminfo` and `df -P -k <home>`,
   * macOS asks `DarwinProbes`. Never fails: a machine this build cannot measure is an attempt whose `unavailable` names
   * what to fix, so the caller that has somewhere to say it keeps it instead of turning it into a bare dash.
   */
  liveAttempt: (homeDirectory: string): Effect.Effect<HostReadingAttempt, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> =>
    Effect.gen(function* () {
      const host = yield* Host
      const sampledAtMs = WallClock.currentTimeMillis()
      const unread = (unavailable: ProbeFailure): HostReadingAttempt => ({ reading: Option.none<HostReading>(), unavailable })
      const read = (reading: HostReading): HostReadingAttempt => ({ reading: Option.some(reading), unavailable: null })
      if (host.platform === 'linux') {
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const [meminfo, df] = yield* Effect.all(
          [Effect.result(fs.readFileString('/proc/meminfo')), Effect.result(runProbe(spawner, programPaths.df, ['-P', '-k', homeDirectory], linuxHint))],
          { concurrency: 'unbounded' },
        )
        if (meminfo._tag === 'Failure') return unread({ reason: '/proc/meminfo could not be read', hint: linuxHint })
        if (df._tag === 'Failure') return unread(df.failure)
        const freeMemoryBytes = memAvailableOf(meminfo.success)
        if (freeMemoryBytes === undefined) return unread({ reason: '/proc/meminfo has no `MemAvailable` line', hint: linuxHint })
        const freeDiskBytes = dfAvailableOf(df.success)
        if (freeDiskBytes === undefined)
          return unread({ reason: `\`${programPaths.df} -P -k ${homeDirectory}\` reported no available blocks`, hint: linuxHint })

        return read({ freeDiskBytes, freeMemoryBytes, sampledAtMs })
      }
      if (host.platform === 'darwin') {
        const probes = yield* DarwinProbes.live
        const [memory, volume] = yield* Effect.all([Effect.result(probes.readMemory()), Effect.result(probes.readVolume(homeDirectory))], {
          concurrency: 'unbounded',
        })
        if (memory._tag === 'Failure') return unread(memory.failure)
        if (volume._tag === 'Failure') return unread(volume.failure)

        return read({ freeDiskBytes: volume.success.freeBytes, freeMemoryBytes: memory.success.availableBytes, sampledAtMs })
      }

      return unread({
        reason: `this build has no probe for ${host.platform}, so it cannot measure this machine`,
        hint: 'Run this worker on macOS or Linux: elsewhere it is admitted unmeasured, which is why its table shows a dash instead of numbers.',
      })
    }).pipe(Effect.withSpan('fleet host reading')),
} as const
