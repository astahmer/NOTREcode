import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host/host'
import { Effect, FileSystem, Path, Schema, Stdio, Stream } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Host pressure beside a red Vitest case: the 1 m load average, divided by the CPUs this process is actually allowed to
 * use, recorded as one JSON line per failure.
 *
 * It measures load, not cause. A case that fails only while the machine is oversubscribed looks identical to a real
 * regression a minute later; with the ratio written next to the failure, the two are comparable, and a quarantine can
 * cite evidence instead of a hunch. One snapshot is never proof of anything, so no rule acts on a single line.
 *
 * Nothing here is read on the success path: a green run takes no sample at all. A read that fails records null and says
 * why in `outcome` — an invented zero would make a loaded machine look idle, which is worse than no number. The reporter
 * reaches this module on the first failure only (`tooling/vitest/load-reporter.ts`), so a green run never loads it.
 */

export const FailureKind = Schema.Literals(['timeout', 'other', 'unknown'])

export type FailureKind = typeof FailureKind.Type

export const HostLoadSchema = Schema.Struct({
  /** How the sample went: `sampled` and `unbounded` carry a ratio, the other three never pretend to. */
  outcome: Schema.Literals(['sampled', 'unbounded', 'topology-unknown', 'unreadable', 'unavailable']),
  /** The kernel's 1 m load average, or null when it could not be read. */
  load1m: Schema.NullOr(Schema.Number),
  /** `cpu.max` of the process's cgroup, the smallest on its chain, in CPUs; null when unbounded or unreadable. */
  quota: Schema.NullOr(Schema.Number),
  /** The CPUs `/proc/self/status` lets this process run on; null when it says nothing. */
  allowedCpus: Schema.NullOr(Schema.Number),
  /** The effective limit: the smaller of the quota and the allowed CPUs. */
  cpus: Schema.NullOr(Schema.Number),
  /** `load1m / cpus`, or null when either side is unknown. */
  normalized: Schema.NullOr(Schema.Number),
})

export type HostLoad = typeof HostLoadSchema.Type

/** The three ways a run goes red: a failed case, a suite with none, and a run that ended on an unhandled error. */
const failureEvents = ['failed-case', 'failed-suite', 'failed-run'] as const

type FailureEvent = (typeof failureEvents)[number]

/** A case, a suite that failed without one, or a run that ended with an unhandled error: the same fields, one line each. */
const FailureEvidence = Schema.Struct({
  event: Schema.Literals(failureEvents),
  /** The Vitest project, so two projects' same-named file stay apart. */
  project: Schema.String,
  /** Repo-relative, bounded: never an absolute path or a home directory. */
  file: Schema.String,
  /** The bounded test id; a suite or run names its file or is empty. */
  test: Schema.String,
  kind: FailureKind,
  /** UTC epoch milliseconds. */
  at: Schema.Number,
  load: HostLoadSchema,
})

/** The line that follows the cap: how many failures were not recorded, and nothing about them. */
const DroppedEvidence = Schema.Struct({
  event: Schema.Literal('failures-dropped'),
  count: Schema.Number,
  at: Schema.Number,
})

/** Everything the reporter writes to stderr, decodable line by line. */
export const EvidenceLine = Schema.Union([FailureEvidence, DroppedEvidence])

export type EvidenceLine = typeof EvidenceLine.Type

/**
 * One failed case's line, as a reader narrows it after the discriminant check. The intersection rather than `Extract`:
 * one struct carries all three events, so `Extract<EvidenceLine, { event: 'failed-case' }>` is `never`.
 */
export type CaseEvidence = typeof FailureEvidence.Type & { readonly event: 'failed-case' }

/** What a failure records before the sample joins it: the fields the reporter reads off Vitest, already bounded. */
export interface EvidenceInput {
  readonly event: FailureEvent
  readonly project: string
  readonly file: string
  readonly test: string
  readonly kind: FailureKind
}

export interface SampleInput {
  /** Raw `/proc/loadavg`, or null when it could not be read. */
  readonly loadavg: string | null
  /** Raw `/proc/self/status`, or null. */
  readonly status: string | null
  /** Raw `/proc/self/cgroup`, or null. */
  readonly selfCgroup: string | null
  /** Raw `/proc/self/mountinfo`, or null. */
  readonly mountinfo: string | null
  /** The `cpu.max` of the process's cgroup and of each ancestor up to the mount root; empty when there is no v2 mount. */
  readonly cpuMax: ReadonlyArray<{ readonly dir: string; readonly text: string | null }>
}

/** No kernel load average to divide: another platform, or one without `/proc`. Recorded as such, never as zero load. */
const unavailable: HostLoad = { outcome: 'unavailable', load1m: null, quota: null, allowedCpus: null, cpus: null, normalized: null }

/** Characters of a test id or file a line keeps: enough to find the case, never a whole assertion body. */
const idLimit = 200

const finite = (text: string): number | null => {
  const value = Number.parseFloat(text)
  return Number.isFinite(value) ? value : null
}

/** The 1 m field of `/proc/loadavg`: `1.00 0.00 0.00 1/100 4242`. */
const parseLoadavg = (text: string | null): number | null => {
  if (text === null) return null
  const [first] = text.trim().split(/\s+/u)
  const value = first === undefined ? null : finite(first)
  return value !== null && value >= 0 ? value : null
}

/**
 * `cpu.max` → CPUs: `25000 100000` is a quarter core, `max 100000` is unbounded. Quota and period are both microseconds,
 * so the ratio is the CPU count. Malformed, zero or unreadable is null: an unknown limit is not a limit of zero.
 */
const parseCpuMax = (text: string | null): number | null => {
  if (text === null) return null
  const [quota, period] = text.trim().split(/\s+/u)
  if (quota === undefined || quota === 'max') return null
  const quotaMicros = finite(quota)
  const periodMicros = period === undefined ? null : finite(period)
  if (quotaMicros === null || periodMicros === null || quotaMicros <= 0 || periodMicros <= 0) return null
  return quotaMicros / periodMicros
}

/** A `cpu.max` line that says `max`: readable, and it means this level of the chain limits nothing. */
const isUnbounded = (text: string | null): boolean => (text === null ? false : text.trim().split(/\s+/u)[0] === 'max')

/** A CPU list (`0-3,8`) → how many: a malformed list is null rather than a smaller number. */
const parseCpuList = (text: string | null): number | null => {
  if (text === null) return null
  const parts = text
    .trim()
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '')
  if (parts.length === 0) return null
  let total = 0
  for (const part of parts) {
    const [first, last] = part.split('-')
    const from = first === undefined ? null : finite(first)
    const to = last === undefined ? from : finite(last)
    if (from === null || to === null || !Number.isInteger(from) || !Number.isInteger(to) || to < from) return null
    total += to - from + 1
  }
  return total > 0 ? total : null
}

const cpusAllowedPrefix = 'Cpus_allowed_list:'

/** The CPUs this process may run on, from `/proc/self/status`; a container narrows it far below the host's count. */
const parseStatusCpus = (text: string | null): number | null => {
  if (text === null) return null
  const line = text.split('\n').find(candidate => candidate.startsWith(cpusAllowedPrefix))
  if (line === undefined) return null
  return parseCpuList(line.slice(cpusAllowedPrefix.length))
}

/**
 * The process's cgroup v2 path from `/proc/self/cgroup` — the `0::` line. A cgroup v1 file has a controller in the middle
 * field and no v2 hierarchy at all, so it yields null.
 */
const parseCgroupPath = (text: string | null): string | null => {
  if (text === null) return null
  for (const line of text.split('\n')) {
    const fields = line.split(':')
    if (fields.length < 3 || fields[1] !== '') continue
    const path = fields.slice(2).join(':').trim()
    if (path !== '') return path
  }
  return null
}

/**
 * Where the cgroup v2 hierarchy is mounted, from `/proc/self/mountinfo`: the fifth field of a line whose filesystem type
 * (`- cgroup2`) is v2. Mounted anywhere, including a container's own namespace, so the path built from it is the one the
 * kernel will answer for.
 */
const parseCgroup2Mount = (text: string | null): string | null => {
  if (text === null) return null
  for (const line of text.split('\n')) {
    const fields = line.trim().split(' ')
    const separator = fields.indexOf('-')
    if (separator < 0 || fields[separator + 1] !== 'cgroup2') continue
    const point = fields[4]
    if (point !== undefined) return point
  }
  return null
}

/** The directory and every ancestor up to the mount root, deepest first, capped so a deep path cannot read forever. */
const ancestors = (deepest: string, root: string): ReadonlyArray<string> => {
  const stop = root.length > 1 && root.endsWith('/') ? root.slice(0, -1) : root
  const chain: Array<string> = []
  let current = deepest
  for (let depth = 0; depth < 16; depth += 1) {
    chain.push(current)
    if (current === stop) break
    const trimmed = current.replace(/\/[^/]+$/u, '')
    const parent = trimmed === '' ? '/' : trimmed
    if (parent === current || parent.length < stop.length) break
    current = parent
  }
  return chain
}

const readText = Effect.fn('failure load read text')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  // Unreadable is a recorded fact (`outcome`), not a reason to fail a test run that already failed.
  return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => null))
})

const round = (value: number): number => Math.round(value * 1000) / 1000

/** `/proc` on this machine right now: `/proc` on Linux, `unavailable` elsewhere. Only a failure ever asks for it. */
const readHostLoad = Effect.gen(function* () {
  const host = yield* Host
  if (host.platform !== 'linux') return unavailable
  const path = yield* Path.Path
  const [loadavg, status, selfCgroup, mountinfo] = yield* Effect.all(
    [readText('/proc/loadavg'), readText('/proc/self/status'), readText('/proc/self/cgroup'), readText('/proc/self/mountinfo')],
    { concurrency: 'unbounded' },
  )
  const mount = parseCgroup2Mount(mountinfo)
  const cgroup = parseCgroupPath(selfCgroup)
  const chain = mount === null || cgroup === null ? [] : ancestors(path.join(mount, cgroup), mount)
  const cpuMax = yield* Effect.forEach(chain, dir => readText(path.join(dir, 'cpu.max')).pipe(Effect.map(text => ({ dir, text }))), {
    concurrency: 'unbounded',
  })

  return FailureLoad.sample({ loadavg, status, selfCgroup, mountinfo, cpuMax })
})

const timeoutPattern = /timed out|timeout/iu

/** The directory this run started in, so a file in a line is relative to it: read through `Path`, never a Node global. */
const runRoot = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve('.')
})

/** A path as a reader can use it: relative to the run's directory, never an absolute path into a home directory. */
const relativeFile = (file: string, root: string): string => {
  const prefix = `${root}/`
  return FailureLoad.bound(file.startsWith(prefix) ? file.slice(prefix.length) : file)
}

/**
 * One line on stderr, through `Stdio`: the sink stays open, so the default reporter's own output keeps flowing. The two
 * structs rather than `EvidenceLine`, so a built line of either shape is a legal argument without a cast.
 */
const writeLine = Effect.fn('failure load write line')(function* (line: typeof FailureEvidence.Type | typeof DroppedEvidence.Type) {
  const stdio = yield* Stdio.Stdio
  yield* Stream.run(Stream.make(`${JSON.stringify(line)}\n`), stdio.stderr())
})

/** What a run's failures are recorded with: the cap, the bounded ids, the failure kinds, and the sample itself. */
export class FailureLoad {
  /** The most failures one run records; the rest collapse into one counted line. */
  static readonly cappedAt = 50

  /** A test id flattened to one bounded line: names carry no path, no assertion body and no newline. */
  static bound(text: string): string {
    const flat = text.replace(/\s+/gu, ' ').trim()
    return flat.length <= idLimit ? flat : `${flat.slice(0, idLimit)}…`
  }

  /**
   * How a failure failed, from the messages Vitest reports: a timeout is the one kind whose own cause can be the machine,
   * `unknown` is a suite or a runner that failed with nothing to read, and `other` is an assertion.
   */
  static kind(messages: ReadonlyArray<string>): FailureKind {
    return messages.length === 0 ? 'unknown' : messages.some(message => timeoutPattern.test(message)) ? 'timeout' : 'other'
  }

  /**
   * One sample from raw `/proc` text. The minimum along the chain is the limit that binds: a parent slice with a quarter
   * of a core starves a leaf whose own `cpu.max` is unbounded.
   */
  static sample(input: SampleInput): HostLoad {
    const load1m = parseLoadavg(input.loadavg)
    const allowedCpus = parseStatusCpus(input.status)
    const quotas = input.cpuMax.flatMap(entry => {
      const quota = parseCpuMax(entry.text)
      return quota === null ? [] : [quota]
    })
    const quota = quotas.length === 0 ? null : Math.min(...quotas)
    const cpus = quota !== null && allowedCpus !== null ? Math.min(quota, allowedCpus) : (quota ?? allowedCpus)
    // A chain where nothing was even readable is a topology this process cannot see, not an unbounded one.
    const readable = quotas.length > 0 || input.cpuMax.some(entry => isUnbounded(entry.text))
    if (load1m === null) return { outcome: 'unreadable', load1m: null, quota, allowedCpus, cpus, normalized: null }
    if (!readable || cpus === null || cpus <= 0) return { outcome: 'topology-unknown', load1m, quota, allowedCpus, cpus: null, normalized: null }
    return { outcome: quota === null ? 'unbounded' : 'sampled', load1m, quota, allowedCpus, cpus, normalized: round(load1m / cpus) }
  }

  /**
   * One failure's evidence: the sample at this moment, the run's directory, and the line on stderr, in one Effect run on
   * the Node layers this repository's tooling already runs on. The platform, the directory and the write are services
   * (`Host`, `Path`, `Stdio`), so nothing here reads the Node `process` global. A line that cannot be written leaves no
   * evidence and never turns a red run into a crashed one, which is the whole contract of a reporter.
   */
  static record(input: EvidenceInput): Promise<void> {
    const program = Effect.gen(function* () {
      const root = yield* runRoot
      const load = yield* readHostLoad
      yield* writeLine({
        event: input.event,
        project: input.project,
        file: relativeFile(input.file, root),
        test: FailureLoad.bound(input.test),
        kind: input.kind,
        at: WallClock.currentTimeMillis(),
        load,
      })
    })
    return Effect.runPromise(Effect.provide(Effect.ignoreCause(program, { log: false }), NodeServices.layer))
  }

  /** The failures the cap did not record: how many, and nothing about them. */
  static dropped(count: number): Promise<void> {
    return Effect.runPromise(
      Effect.provide(
        Effect.ignoreCause(writeLine({ event: 'failures-dropped', count, at: WallClock.currentTimeMillis() }), { log: false }),
        NodeServices.layer,
      ),
    )
  }
}
