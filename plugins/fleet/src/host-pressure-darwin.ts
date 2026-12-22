import { Effect, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { programPaths } from '@notrecode/host/programs'
import { runProbe } from './host-reading.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The host-pressure sample H2 places work on, measured on macOS. Placement asks two questions of the machine a workspace
 * would move to: does the kernel say it is under memory pressure, and is the volume the work writes to able to hold it.
 * macOS has no cgroup to hold a process group to a limit, so this reports what the kernel reports, refuses work it cannot
 * admit, and never claims a hard isolation it cannot enforce. Nothing here inspects or kills the owner's processes.
 */

/** The three levels macOS reports through `kern.memorystatus_vm_pressure_level`. */
const PressureLevel = Schema.Literals(['normal', 'warning', 'critical'])
type PressureLevel = typeof PressureLevel.Type

/** A count of bytes, inodes or milliseconds that a malformed probe cannot sneak a NaN or a negative into. */
const measured = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * One reading of the host a workspace would run on. `state: 'unknown'` is a first-class answer, not an error: a machine
 * that cannot be measured is a machine that takes no new work, and the reason names what to fix.
 */
export const HostPressureSample = Schema.Union([
  Schema.Struct({
    state: Schema.Literal('measured'),
    platform: Schema.Literal('darwin'),
    /** The directory the work writes to; its volume is the one measured. */
    scratchPath: Schema.String,
    /** The volume that path resolves to, as `df` named it — never the installation home's by assumption. */
    scratchMount: Schema.String,
    sampledAtMs: measured,
    level: PressureLevel,
    memoryAvailableBytes: measured,
    memoryInstalledBytes: measured,
    scratchFreeBytes: measured,
    scratchFreeInodes: measured,
  }),
  Schema.Struct({
    state: Schema.Literal('unknown'),
    platform: Schema.Literal('darwin'),
    scratchPath: Schema.String,
    sampledAtMs: measured,
    /** What could not be measured, in the user's words. */
    reason: Schema.String,
    /** The one thing that would make it measurable. */
    hint: Schema.String,
  }),
])
export type HostPressureSample = typeof HostPressureSample.Type

/** A measured reading, the shape most code passes around. */
export type MeasuredHostPressure = Extract<HostPressureSample, { state: 'measured' }>

/** Why a machine took no work: a broken, old, or malformed sample is `unknown` or `stale`, never an admission. */
type HostPressureBlocker = 'unknown' | 'stale' | 'pressure' | 'memory' | 'scratch' | 'inodes'

export type HostPressureDecision =
  | {
      readonly admit: true
      /** How much work this machine takes at once, from the bytes it has left after its headroom. */
      readonly concurrency: number
      readonly reason: string
    }
  | {
      readonly admit: false
      readonly blocked: HostPressureBlocker
      readonly reason: string
      readonly hint: string
    }

/** What one unit of work needs on the machine: memory while it runs, and room on the scratch volume. */
export interface HostPressureRequirement {
  readonly memoryBytes: number
  readonly scratchBytes: number
  /** Free inodes it needs; defaults to `inodesPerJob`. */
  readonly inodes?: number | undefined
}

/** The headroom and ceiling of one machine, every part configurable per installation, project or thread. */
export interface DarwinPressureOptions {
  /** A sample older than this is unknown again: a machine's pressure is a moment, not a fact. Default 30 s. */
  readonly maxSampleAgeMs?: number | undefined
  /** The share of installed memory kept for the owner. Default 15 %. */
  readonly memoryHeadroomFraction?: number | undefined
  /** A floor for that headroom, so a small machine still keeps a real reserve. Default 1 GiB. */
  readonly memoryHeadroomBytes?: number | undefined
  /** The share of the scratch volume kept free. Default 5 %. */
  readonly scratchHeadroomFraction?: number | undefined
  /** A floor for the scratch headroom. Default 2 GiB. */
  readonly scratchHeadroomBytes?: number | undefined
  /** Reserved free inodes one job needs. Default 1024. */
  readonly inodesPerJob?: number | undefined
  /**
   * The most jobs this machine takes at once. macOS enforces no per-job memory limit, so this ceiling is the whole guard:
   * it is deliberately conservative (default 2) and is not a cgroup claim.
   */
  readonly maxConcurrent?: number | undefined
}

const mib = 1024 * 1024
const gib = 1024 * mib

const resolvedOptions = (options: DarwinPressureOptions) => ({
  maxSampleAgeMs: options.maxSampleAgeMs ?? 30_000,
  memoryHeadroomFraction: options.memoryHeadroomFraction ?? 0.15,
  memoryHeadroomBytes: options.memoryHeadroomBytes ?? 1 * gib,
  scratchHeadroomFraction: options.scratchHeadroomFraction ?? 0.05,
  scratchHeadroomBytes: options.scratchHeadroomBytes ?? 2 * gib,
  inodesPerJob: options.inodesPerJob ?? 1024,
  maxConcurrent: Math.max(1, options.maxConcurrent ?? 2),
})

/** A size as a refusal reads it: whole bytes, whole KB, or one decimal of GB. */
const sizeLabel = (bytes: number) =>
  bytes < 1024 ? `${Math.round(bytes)} B` : bytes < mib ? `${Math.round(bytes / 1024)} KB` : `${(bytes / gib).toFixed(1)} GB`

const secondsLabel = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)} s`)

/** What the two macOS probes answer, already parsed. */
interface DarwinMemoryReading {
  readonly level: PressureLevel
  readonly availableBytes: number
  readonly installedBytes: number
}

interface DarwinVolumeReading {
  /** The volume the probed path resolves to, as `df` named it. */
  readonly mount: string
  readonly freeBytes: number
  readonly freeInodes: number
}

/** A probe that did not answer, in the user's words and with the one step that would make it answer. */
interface DarwinProbeFailure {
  readonly reason: string
  readonly hint: string
}

/**
 * The probe input a sample is built from: the clock, and the two programs that read what macOS has no service for. A
 * test hands in its own source, so the reading, its age and its malformation are all decided, never waited for.
 */
export interface DarwinProbeSource {
  readonly nowMs: () => number
  readonly readMemory: () => Effect.Effect<DarwinMemoryReading, DarwinProbeFailure>
  readonly readVolume: (path: string) => Effect.Effect<DarwinVolumeReading, DarwinProbeFailure>
}

/** The paths, not the bare names: a machine whose PATH misses `/usr/sbin` is exactly the one that needs them spelled out. */
const unmeasurableHint = `Check that \`${programPaths.sysctl}\`, \`${programPaths.vmStat}\` and \`${programPaths.df}\` answer in a terminal on this machine: while they do not, this machine reports no reading and takes no new work.`

const unknownSample = (sampledAtMs: number, scratchPath: string, failure: DarwinProbeFailure): HostPressureSample => ({
  state: 'unknown',
  platform: 'darwin',
  scratchPath,
  sampledAtMs,
  reason: failure.reason,
  hint: failure.hint,
})

/**
 * The sample a machine reports, and the answer placement gives it. Both are pure over their inputs — a sample and a
 * clock in, a decision out — so a coordinator, a CLI and a test all read the same machine the same way.
 */
export class HostPressure {
  /** Decodes a sample that arrived over a process or machine boundary; a malformed one is unknown, never half trusted. */
  static readonly decode = Schema.decodeUnknownOption(HostPressureSample)

  /** One sample of the machine, from the injected probes; never fails, because an unreadable machine is `unknown`. */
  static measure(source: DarwinProbeSource, input: { readonly scratchPath: string }): Effect.Effect<HostPressureSample> {
    return Effect.gen(function* () {
      const sampledAtMs = source.nowMs()
      const [memory, volume] = yield* Effect.all([Effect.result(source.readMemory()), Effect.result(source.readVolume(input.scratchPath))], {
        concurrency: 'unbounded',
      })

      if (memory._tag === 'Failure') return unknownSample(sampledAtMs, input.scratchPath, memory.failure)
      if (volume._tag === 'Failure') return unknownSample(sampledAtMs, input.scratchPath, volume.failure)
      return {
        state: 'measured',
        platform: 'darwin',
        scratchPath: input.scratchPath,
        scratchMount: volume.success.mount,
        sampledAtMs,
        level: memory.success.level,
        memoryAvailableBytes: memory.success.availableBytes,
        memoryInstalledBytes: memory.success.installedBytes,
        scratchFreeBytes: volume.success.freeBytes,
        scratchFreeInodes: volume.success.freeInodes,
      } satisfies HostPressureSample
    }).pipe(Effect.withSpan('fleet host-pressure darwin measure'))
  }

  /** `true` when a sample still describes this moment; `admit` applies the same rule to the same options. */
  static isFresh(sample: HostPressureSample, nowMs: number, options: DarwinPressureOptions = {}): boolean {
    const age = nowMs - sample.sampledAtMs
    return age >= 0 && age <= resolvedOptions(options).maxSampleAgeMs
  }

  /**
   * Whether one sample admits one unit of work, and how much. A critical sample refuses even when the free bytes look
   * plentiful: the kernel is already reclaiming, so the next allocation is the one that swaps or gets a process killed. A
   * stale, futuristic or malformed sample is unknown. The caller passes the clock, so nothing here reads a wall clock.
   */
  static admit(sample: HostPressureSample, requirement: HostPressureRequirement, nowMs: number, options: DarwinPressureOptions = {}): HostPressureDecision {
    const limits = resolvedOptions(options)
    const needs = {
      memoryBytes: Math.max(1, requirement.memoryBytes),
      scratchBytes: Math.max(1, requirement.scratchBytes),
      inodes: Math.max(1, requirement.inodes ?? limits.inodesPerJob),
    }
    if (sample.state === 'unknown')
      return { admit: false, blocked: 'unknown', reason: `this machine could not be measured: ${sample.reason}`, hint: sample.hint }
    const age = nowMs - sample.sampledAtMs
    if (!(age >= 0) || age > limits.maxSampleAgeMs)
      return {
        admit: false,
        blocked: 'stale',
        reason:
          age < 0
            ? `the reading of ${sample.scratchMount} is ${secondsLabel(-age)} in the future, so its clock cannot be trusted`
            : `the last reading of ${sample.scratchMount} is ${secondsLabel(age)} old, over the ${secondsLabel(limits.maxSampleAgeMs)} a reading is good for`,
        hint: 'Take a fresh reading before moving work here: pressure is a moment, and an old one says nothing about now.',
      }
    if (sample.level === 'critical')
      return {
        admit: false,
        blocked: 'pressure',
        reason: `macOS reports critical memory pressure with ${sizeLabel(sample.memoryAvailableBytes)} free, so this machine takes no new work`,
        hint: 'Let the work already running here finish, or free memory yourself: nothing on this machine is killed for you.',
      }
    // Under a warning the reserve doubles, so a machine that is already reclaiming is asked for twice the room.
    const warning = sample.level === 'warning'
    const memoryHeadroom = Math.max(limits.memoryHeadroomBytes, sample.memoryInstalledBytes * limits.memoryHeadroomFraction) * (warning ? 2 : 1)
    const memoryLeft = sample.memoryAvailableBytes - memoryHeadroom
    if (memoryLeft < needs.memoryBytes)
      return {
        admit: false,
        blocked: 'memory',
        reason:
          `this machine keeps ${sizeLabel(memoryHeadroom)} of its ${sizeLabel(sample.memoryAvailableBytes)} free memory for its owner` +
          (warning ? ' (doubled under memory pressure)' : '') +
          `, leaving ${sizeLabel(Math.max(0, memoryLeft))} of the ${sizeLabel(needs.memoryBytes)} this work needs`,
        hint: 'Wait for the work on this machine to finish, lower the memory headroom setting, or move the work to another machine.',
      }
    const scratchHeadroom = Math.max(limits.scratchHeadroomBytes, sample.scratchFreeBytes * limits.scratchHeadroomFraction)
    const scratchLeft = sample.scratchFreeBytes - scratchHeadroom
    if (scratchLeft < needs.scratchBytes)
      return {
        admit: false,
        blocked: 'scratch',
        reason:
          `the scratch volume ${sample.scratchMount} has ${sizeLabel(sample.scratchFreeBytes)} free, and this machine keeps ` +
          `${sizeLabel(scratchHeadroom)} of it in reserve, less than the ${sizeLabel(needs.scratchBytes)} this work needs`,
        hint: 'Free space on that volume, lower the scratch headroom setting, or move the work to another machine.',
      }
    if (sample.scratchFreeInodes < needs.inodes)
      return {
        admit: false,
        blocked: 'inodes',
        reason: `the scratch volume ${sample.scratchMount} has ${Math.round(sample.scratchFreeInodes)} free inodes, under the ${needs.inodes} this work needs`,
        hint: 'Free files (not bytes) on that volume, or move the work to another machine.',
      }
    const concurrency = Math.max(1, Math.min(limits.maxConcurrent, Math.floor(memoryLeft / needs.memoryBytes), Math.floor(scratchLeft / needs.scratchBytes)))
    return {
      admit: true,
      concurrency,
      reason:
        `${sample.level} pressure, ${sizeLabel(sample.memoryAvailableBytes)} free memory and ${sizeLabel(sample.scratchFreeBytes)} on ` +
        `${sample.scratchMount} admit up to ${concurrency} at once; macOS enforces no per-job memory cap, so the ceiling is conservative`,
    }
  }
}

const pagesOf = (text: string, name: string): number | undefined => {
  const match = new RegExp(`^Pages ${name}:\\s+(\\d+)\\.?\\s*$`, 'mu').exec(text)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

/** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. Anything else is a level this build cannot read. */
const pressureLevelOf = (text: string): PressureLevel | undefined => {
  switch (text.trim()) {
    case '1':
      return 'normal'
    case '2':
      return 'warning'
    case '4':
      return 'critical'
    default:
      return undefined
  }
}

/**
 * What `vm_stat` says is free: free, inactive and speculative pages, times the page size from its header. Inactive and
 * speculative pages are the ones macOS reclaims without a write, which is the room a new job actually has.
 */
const availableBytesOf = (text: string): number | undefined => {
  const pageSize = /page size of (\d+) bytes/u.exec(text)?.[1]
  if (pageSize === undefined) return undefined
  const free = pagesOf(text, 'free')
  const inactive = pagesOf(text, 'inactive')
  const speculative = pagesOf(text, 'speculative')
  if (free === undefined || inactive === undefined || speculative === undefined) return undefined
  return (free + inactive + speculative) * Number(pageSize)
}

/**
 * The volume a path lives on, from `df -k -P <path>` then `df -i <path>`: 1024-byte blocks free (the first table with
 * an `Available` column), free inodes (the first with an `ifree` column) and the mount point `df` named. Read by header,
 * not by position: up to macOS 26 `df -i` prints 512-byte blocks and inodes in one table (and `-P` drops the inodes),
 * macOS 27 prints `-i` as inodes alone. The mount point
 * may hold spaces, so it is the rest of the line from the `Mounted` column.
 */
const volumeOf = (text: string): DarwinVolumeReading | undefined => {
  let header: ReadonlyArray<string> = []
  let freeBlocks: number | undefined
  let freeInodes: number | undefined
  let mount: string | undefined
  for (const line of text.split('\n')) {
    const tokens = line.trim().split(/\s+/u)
    if (tokens[0] === 'Filesystem') {
      header = tokens.map(token => token.toLowerCase())
      continue
    }
    const mountAt = header.indexOf('mounted')
    if (header.length === 0 || mountAt === -1 || tokens.length <= mountAt) continue
    const column = (name: string) => {
      const at = header.indexOf(name)
      const value = at === -1 ? Number.NaN : Number(tokens[at])
      return Number.isFinite(value) ? value : undefined
    }
    freeBlocks ??= column('available')
    freeInodes ??= column('ifree')
    mount ??= tokens.slice(mountAt).join(' ')
  }
  if (freeBlocks === undefined || freeInodes === undefined || mount === undefined || mount === '') return undefined
  return { mount, freeBytes: freeBlocks * 1024, freeInodes }
}

/**
 * The real macOS probes: `sysctl` for the pressure level and installed memory, `vm_stat` for free pages, `df` for the
 * volume the scratch path lives on. Read-only, bounded, and never a privileged install or a permanent watcher.
 */
export class DarwinProbes {
  /** The parsers, exposed so a fixture can prove what this build reads without running a command. */
  static readonly parse = { level: pressureLevelOf, availableBytes: availableBytesOf, volume: volumeOf } as const

  /** The probe source the running machine answers through; `ChildProcessSpawner` is the only thing it needs. */
  static readonly live: Effect.Effect<DarwinProbeSource, never, ChildProcessSpawner.ChildProcessSpawner> = Effect.map(
    ChildProcessSpawner.ChildProcessSpawner,
    spawner => ({
      nowMs: () => WallClock.currentTimeMillis(),
      readMemory: () =>
        Effect.gen(function* () {
          const [levelText, installedText, vmStatText] = yield* Effect.all(
            [
              runProbe(spawner, programPaths.sysctl, ['-n', 'kern.memorystatus_vm_pressure_level'], unmeasurableHint),
              runProbe(spawner, programPaths.sysctl, ['-n', 'hw.memsize'], unmeasurableHint),
              runProbe(spawner, programPaths.vmStat, [], unmeasurableHint),
            ],
            { concurrency: 'unbounded' },
          )
          const level = pressureLevelOf(levelText)
          if (level === undefined)
            return yield* Effect.fail({
              reason: `macOS reported the memory pressure level ${JSON.stringify(levelText.trim().slice(0, 16))}, which this build does not know`,
              hint: unmeasurableHint,
            } satisfies DarwinProbeFailure)
          const installedBytes = Number(installedText.trim())
          if (!Number.isFinite(installedBytes) || installedBytes <= 0)
            return yield* Effect.fail({ reason: 'macOS did not report the installed memory', hint: unmeasurableHint } satisfies DarwinProbeFailure)
          const availableBytes = availableBytesOf(vmStatText)
          if (availableBytes === undefined)
            return yield* Effect.fail({
              reason: 'vm_stat did not report its free, inactive and speculative pages',
              hint: unmeasurableHint,
            } satisfies DarwinProbeFailure)

          return { level, availableBytes, installedBytes }
        }).pipe(Effect.withSpan('fleet host-pressure darwin memory')),
      readVolume: (path: string) =>
        Effect.flatMap(
          Effect.all([
            runProbe(spawner, programPaths.df, ['-k', '-P', path], unmeasurableHint),
            runProbe(spawner, programPaths.df, ['-i', path], unmeasurableHint),
          ]),
          ([blocks, inodes]) => {
            const reading = volumeOf(`${blocks}\n${inodes}`)
            return reading === undefined
              ? Effect.fail({ reason: `df did not report a volume for ${path}`, hint: unmeasurableHint } satisfies DarwinProbeFailure)
              : Effect.succeed(reading)
          },
        ).pipe(Effect.withSpan('fleet host-pressure darwin volume')),
    }),
  )
}
