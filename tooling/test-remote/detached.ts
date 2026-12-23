/* oxlint-disable antislop/no-export-bag -- the detached run's pure half: the entry point and the tests share the split, the host's answer and the verdict. */
import { Option, Result, Schema } from 'effect'
import { Base64Url } from 'effect/encoding'

interface KnownPart {
  readonly attempt: number
  readonly files: number
  readonly ended: boolean
  /** On its way, or ended green or red with every file reported: a stopped, cut or lost run is not. */
  readonly joinable: boolean
}

/** What one host answered to `status`: its room now, what it already has, and the times it recorded. */
export interface HostStatus {
  readonly workerId: string
  readonly cores: number
  /** Whole workers it has idle CPU and memory for now. */
  readonly room: number
  readonly runningWorkers: number
  readonly queued: number
  /** Under its free-disk floor: a run would wait there until somebody makes room. */
  readonly diskFull: boolean
  /** The tool this host is without; the queue needs it, so nothing may be sent there. */
  readonly lacks: string | undefined
  /** This host's part of the same request, when it holds one. */
  readonly known: KnownPart | undefined
  readonly hasBase: boolean
  readonly tip: string
  readonly durations: ReadonlyMap<string, number>
}

export const parseStatus = (workerId: string, text: string): HostStatus => {
  const fields = new Map<string, string>()
  const durations = new Map<string, number>()
  for (const line of text.split('\n')) {
    const [key = '', ...rest] = line.split(' ')
    if (key === 'ms') durations.set(rest.slice(1).join(' '), Number(rest[0]))
    else fields.set(key, rest.join(' '))
  }
  const count = (key: string) => Number(fields.get(key) ?? 0)

  return {
    workerId,
    cores: count('cores'),
    room: count('room'),
    runningWorkers: count('running-workers'),
    queued: count('queued'),
    diskFull: count('free-disk-mb') < count('min-disk-mb'),
    lacks: fields.get('lacks'),
    known: fields.has('known')
      ? {
          attempt: count('known-attempt'),
          files: count('known-files'),
          ended: fields.get('known') === 'done',
          joinable: fields.get('joinable') === 'yes',
        }
      : undefined,
    hasBase: fields.get('has-base') === 'yes',
    tip: fields.get('tip') ?? '',
    durations,
  }
}

/**
 * Whether a request may take the run the hosts already hold: every part of it has to be there and worth joining. A part on
 * a host that lost it, or never got it, leaves a run that can only end `Incomplete`. `fresh` repeats an ended run; one
 * still on its way is as fresh as a new one.
 */
export const joins = (input: { readonly hosts: ReadonlyArray<HostStatus>; readonly files: number; readonly fresh: boolean }): boolean => {
  const parts = input.hosts.flatMap(host => host.known ?? [])

  return (
    parts.reduce((sum, part) => sum + part.files, 0) >= input.files &&
    parts.every(part => part.joinable && part.attempt === parts[0]?.attempt) &&
    !(input.fresh && parts.every(part => part.ended))
  )
}

export interface Part {
  readonly workerId: string
  readonly files: ReadonlyArray<string>
  /** The most workers its files can use. The host starts it with as many of these as it has room for then. */
  readonly workers: number
  readonly expectedSeconds: number
}

/** A second worker, or a second host, must save more than the seconds its own start costs. */
const secondsPerWorker = 12
const maxWorkersPerHost = 6
const startSeconds = 4
const unknownFileSeconds = 1.5

/**
 * Gives each file to the worker that would finish it first, longest file first, over every worker the hosts have room
 * for: all workers then end together, whatever host they are on. A short run stays on one host.
 */
export const planParts = (input: {
  readonly files: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<HostStatus>
  /** Seconds a host needs for one recorded second; 1 when unknown. */
  readonly slowness?: ReadonlyMap<string, number> | undefined
}): ReadonlyArray<Part> => {
  const mean = (file: string) => {
    const known = input.hosts.flatMap(host => host.durations.get(file) ?? [])
    return known.length === 0 ? unknownFileSeconds : known.reduce((sum, ms) => sum + ms, 0) / known.length / 1000
  }
  // What this host recorded, when it did: one host needs up to twice the other's time for the same file.
  const secondsOn = (host: HostStatus, entry: { readonly file: string; readonly seconds: number }) => {
    const ms = host.durations.get(entry.file)
    return ms === undefined ? entry.seconds * slow(host) : ms / 1000
  }
  const sized = input.files
    .map(file => ({ file, seconds: mean(file) }))
    .sort((left, right) => right.seconds - left.seconds || (left.file < right.file ? -1 : 1))
  const total = sized.reduce((sum, entry) => sum + entry.seconds, 0)
  const wanted = Math.max(1, Math.ceil(total / secondsPerWorker))
  const slow = (host: HostStatus) => input.slowness?.get(host.workerId) ?? 1
  // A host with no room still takes work, later: its queue is priced as the runs ahead of this one.
  const wait = (host: HostStatus) => (host.room >= 1 ? 0 : 20) + host.queued * 20
  const lanes = input.hosts
    .flatMap(host =>
      Array.from({ length: Math.min(maxWorkersPerHost, Math.max(1, host.room)) }, (_, index) => ({
        host,
        index,
        start: wait(host) + startSeconds * slow(host),
        end: wait(host) + startSeconds * slow(host),
        files: Array<string>(),
      })),
    )
    .sort((left, right) => left.end - right.end || left.index - right.index || right.host.room - left.host.room)
    .slice(0, wanted)
  for (const entry of sized) {
    let best = lanes[0]
    for (const lane of lanes) if (best === undefined || lane.end + secondsOn(lane.host, entry) < best.end + secondsOn(best.host, entry)) best = lane
    if (best === undefined) return []
    best.files.push(entry.file)
    best.end += secondsOn(best.host, entry)
  }

  return input.hosts.flatMap(host => {
    const mine = lanes.filter(lane => lane.host === host && lane.files.length > 0)
    if (mine.length === 0) return []
    const files = mine.flatMap(lane => lane.files)
    const work = mine.reduce((sum, lane) => sum + lane.end - lane.start, 0)
    return [
      {
        workerId: host.workerId,
        files,
        workers: Math.max(mine.length, Math.min(maxWorkersPerHost, files.length, Math.ceil(work / secondsPerWorker))),
        expectedSeconds: Math.max(...mine.map(lane => lane.end)),
      },
    ]
  })
}

const FileResult = Schema.Struct({
  file: Schema.String,
  state: Schema.Literals(['started', 'passed', 'failed']),
  at: Schema.Number,
  ms: Schema.optional(Schema.Number),
  passed: Schema.optional(Schema.Number),
  failed: Schema.optional(Schema.Number),
  skipped: Schema.optional(Schema.Number),
  reds: Schema.optional(Schema.Array(Schema.String)),
})
export type FileReport = typeof FileResult.Type
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(FileResult))

export interface PartReport {
  readonly workerId: string
  readonly state: 'unknown' | 'waiting' | 'running' | 'done'
  readonly exitCode: number | undefined
  readonly workers: number
  readonly load: string
  readonly events: ReadonlyMap<string, number>
  readonly wanted: ReadonlyArray<string>
  /** The files of the whole request, every host's part together. */
  readonly whole: number
  readonly project: string
  /** Counts the times this request was sent again; a part of an older one says nothing about the newest. */
  readonly attempt: number
  /** What a narrowed run left out and why; empty for a run of exactly the files somebody named. */
  readonly note: string
  /** Files a recording run rewrote on the host; they wait there as a patch. */
  readonly recorded: number
  readonly results: ReadonlyArray<FileReport>
  readonly log: ReadonlyArray<string>
}

const marker = '@@notre-file '

export const parseReport = (workerId: string, text: string): PartReport => {
  const fields = new Map<string, string>()
  const events = new Map<string, number>()
  const wanted: Array<string> = []
  const results: Array<FileReport> = []
  const lines = text.split('\n')
  const logAt = lines.indexOf('@@log')
  for (const line of logAt === -1 ? lines : lines.slice(0, logAt)) {
    if (line.startsWith(marker)) {
      const decoded = decodeFile(line.slice(marker.length))
      if (Option.isSome(decoded)) results.push(decoded.value)
      continue
    }
    const cut = line.indexOf(' ')
    const key = cut === -1 ? line : line.slice(0, cut)
    const value = cut === -1 ? '' : line.slice(cut + 1)
    if (key === 'event') {
      const [name = '', at = ''] = value.split('\t')
      events.set(name, Number(at))
    } else if (key === 'want') wanted.push(value)
    else fields.set(key, value)
  }
  const state = fields.get('state')
  const rc = fields.get('rc')

  return {
    workerId,
    state: state === 'waiting' || state === 'running' || state === 'done' ? state : 'unknown',
    exitCode: rc === undefined ? undefined : Number(rc),
    workers: Number(fields.get('workers') ?? 0),
    load: fields.get('load') ?? '',
    events,
    wanted,
    whole: Number(fields.get('whole') ?? 0),
    project: fields.get('project') ?? '',
    attempt: Number(fields.get('attempt') ?? 0),
    note: Result.getOrElse(Base64Url.decodeString((fields.get('note') ?? '-').replace(/^-$/u, '')), () => ''),
    recorded: Number(fields.get('recorded') ?? 0),
    results,
    log: logAt === -1 ? [] : lines.slice(logAt + 1),
  }
}

export interface Verdict {
  readonly _tag: 'Green' | 'Red' | 'Incomplete' | 'Waiting' | 'Unknown'
  readonly files: number
  readonly tests: number
  readonly reds: ReadonlyArray<string>
  /** Requested files no host reported finished: never counted as green, whatever the exit code said. */
  readonly missing: ReadonlyArray<string>
  /** Files of parts no answering host holds: a host that is off or lost its part. */
  readonly unheard: number
}

/** The parts of the newest attempt: a host that was away when a run was sent again may still hold an older one. */
export const newestParts = (reports: ReadonlyArray<PartReport>): ReadonlyArray<PartReport> => {
  const held = reports.filter(report => report.state !== 'unknown')
  const newest = Math.max(0, ...held.map(part => part.attempt))

  return held.filter(part => part.attempt === newest)
}

/** The red tests of one finished file, by name; the bare file when it failed without one. */
export const redsOf = (result: FileReport): ReadonlyArray<string> => {
  if (result.state !== 'failed') return []

  return result.reds?.length ? result.reds.map(name => `${result.file} > ${name}`) : [result.file]
}

/** Green needs every part ended with code 0, every requested file reported (over all hosts), and none red. */
export const verdictOf = (reports: ReadonlyArray<PartReport>): Verdict => {
  const parts = newestParts(reports)
  const finished = parts.flatMap(part => part.results.filter(result => result.state !== 'started'))
  const done = new Set(finished.map(result => result.file))
  const wanted = new Set(parts.flatMap(part => part.wanted))
  const missing = [...wanted].filter(file => !done.has(file))
  const reds = finished.flatMap(redsOf)
  const unheard = Math.max(0, Math.max(0, ...parts.map(part => part.whole)) - wanted.size)
  const base = { files: done.size, tests: finished.reduce((sum, result) => sum + (result.passed ?? 0) + (result.failed ?? 0), 0), reds, missing, unheard }
  if (parts.length === 0) return { _tag: 'Unknown', ...base }
  if (parts.some(part => part.state !== 'done')) return { _tag: 'Waiting', ...base }
  if (reds.length > 0) return { _tag: 'Red', ...base }
  if (missing.length > 0 || unheard > 0) return { _tag: 'Incomplete', ...base }

  return { _tag: parts.every(part => part.exitCode === 0) ? 'Green' : 'Red', ...base }
}
