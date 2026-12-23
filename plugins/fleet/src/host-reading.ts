import { Host } from '@notrecode/host'
import { Duration, Effect, FileSystem, Option, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'
import { DarwinProbes } from './host-pressure-darwin.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * What a worker reports about the machine it runs on: the free bytes on the volume its runs land on and the memory it
 * could hand out. Placement reads it to refuse a machine that cannot hold the next snapshot, and `fleet.workers` shows
 * it. Three sources answer the same shape: `/proc/meminfo` and `df` on Linux, `vm_stat` and `df` on macOS, `Host.freeMemory`
 * and `statfs()` on Windows. Nothing here reads a wall clock or inspects the owner's processes.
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
  /**
   * One reading of this machine, from the source its platform has: Linux reads `/proc/meminfo` and `df -P -k <home>`,
   * macOS asks `DarwinProbes`, Windows asks `Host.freeMemory` and `statfs(<home>)`. Never fails: a machine this build cannot measure reports `None`.
   */
  live: (homeDirectory: string): Effect.Effect<Option.Option<HostReading>, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> =>
    Effect.gen(function* () {
      const host = yield* Host
      const sampledAtMs = WallClock.currentTimeMillis()
      if (host.platform === 'linux') {
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const [meminfo, df] = yield* Effect.all(
          [Effect.option(fs.readFileString('/proc/meminfo')), Effect.option(runProbe(spawner, 'df', ['-P', '-k', homeDirectory], linuxHint))],
          { concurrency: 'unbounded' },
        )
        if (Option.isNone(meminfo) || Option.isNone(df)) return Option.none<HostReading>()
        const freeMemoryBytes = memAvailableOf(meminfo.value)
        const freeDiskBytes = dfAvailableOf(df.value)
        if (freeMemoryBytes === undefined || freeDiskBytes === undefined) return Option.none<HostReading>()
        return Option.some({ freeDiskBytes, freeMemoryBytes, sampledAtMs })
      }
      if (host.platform === 'darwin') {
        const probes = yield* DarwinProbes.live
        const [memory, volume] = yield* Effect.all([Effect.option(probes.readMemory()), Effect.option(probes.readVolume(homeDirectory))], {
          concurrency: 'unbounded',
        })
        if (Option.isNone(memory) || Option.isNone(volume)) return Option.none<HostReading>()
        return Option.some({
          freeDiskBytes: volume.value.freeBytes,
          freeMemoryBytes: memory.value.availableBytes,
          sampledAtMs,
        })
      }
      if (host.platform === 'win32') {
        const freeMemoryBytes = yield* host.freeMemory
        const volume = yield* Effect.tryPromise(async () => {
          const { statfs } = await import('node:fs/promises')
          return statfs(homeDirectory)
        }).pipe(Effect.option)

        return Option.flatMap(volume, value =>
          Schema.decodeUnknownOption(HostReading)({ freeDiskBytes: value.bavail * value.bsize, freeMemoryBytes, sampledAtMs }),
        )
      }

      return Option.none<HostReading>()
    }).pipe(Effect.withSpan('fleet host reading')),
} as const
