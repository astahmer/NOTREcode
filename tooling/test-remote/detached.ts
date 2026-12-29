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

/** A run on a host that holds an earlier version of the change a request is about. */
interface OlderPart {
  readonly id: string
  readonly waiting: boolean
  /** Every file of this part is asked for again. */
  readonly covered: boolean
  readonly files: number
  /** The files of all its parts, on every host. */
  readonly whole: number
}

/**
 * The recording switches of a run travel as one comma-joined list (`NAME=value,NAME=value`), so a value holding a comma would split
 * into a bogus switch on the host. Such a value is refused here, with the sentence that says what to send instead; undefined when it travels whole.
 */
export const recordingSwitchRefusal = (name: string, value: string): string | undefined =>
  value.includes(',')
    ? `${name} holds a comma-separated list (${value}), and a recording run carries one value per switch, so the list cannot travel whole. Send one value, such as ${name}=1, or record the names one run at a time.`
    : undefined

/** What a submit says to someone about to check the whole tree before a handover, where the shorter check does. It refuses nothing. */
export const wholeTreeNotice = (input: { readonly project: string; readonly landing: boolean }): string | undefined => {
  if (input.landing) return undefined
  const handover = '`node --run test:remote -- handover`'
  if (input.project === 'typecheck')
    return `[remote] before a handover run ${handover} instead: it holds the typecheck, the lint, the unused exports and the tree rules`
  if (input.project !== 'precheck' && input.project !== 'preflight') return undefined

  return `[remote] a handover needs no preflight: ${handover} is enough. The preflight is for the final version of a change to a registration, operation, flag, setting, feature entry or generated file, and then replaces it`
}

/** What one host answered to `status`: its room now, what it already has, and the times it recorded. */
export interface HostStatus {
  readonly workerId: string
  readonly cores: number
  /** Whole workers it has idle CPU and memory for now. */
  readonly room: number
  readonly runningWorkers: number
  readonly queued: number
  /** Seconds before a run sent now would start here, by the times this host recorded: a short run waits for short ones only. */
  readonly ahead: { readonly short: number; readonly any: number }
  /** A landing gate keeps it: nothing starts there now. */
  readonly gated: boolean
  /** Seconds this host's part of the request has waited, while a gate keeps the host. */
  readonly behindGate: number
  /** Why nothing starts there now, in words: a restart nobody has opened it after, its hours, or a disk that is short. */
  readonly closed: string | undefined
  /** Under its free-disk floor: a run would wait there until somebody makes room. */
  readonly diskFull: boolean
  /** The tool this host is without; the queue needs it, so nothing may be sent there. */
  readonly lacks: string | undefined
  /** The version of each tool it was asked about, `none` when it has no such tool. */
  readonly tools: ReadonlyMap<string, string>
  /** This host's part of the same request, when it holds one. */
  readonly known: KnownPart | undefined
  readonly hasBase: boolean
  readonly tip: string
  readonly durations: ReadonlyMap<string, number>
  /** The owner's runs that wait there for other commands. A long batch is several runs of one `request`. */
  readonly waiting: ReadonlyArray<{ readonly id: string; readonly request: string }>
  /** So many commands of one owner may wait there. */
  readonly waitingLimit: number
  readonly older: ReadonlyArray<OlderPart>
  /** Other runs on their way that test the same tree, with how many of the requested files their part here holds. */
  readonly sameTree: ReadonlyArray<{ readonly id: string; readonly attempt: number; readonly files: number }>
  /** The sender word (see `senderWordOf`) of each run that waits here and has one. */
  readonly senders: ReadonlyArray<{ readonly id: string; readonly from: string }>
}

export const parseStatus = (workerId: string, text: string): HostStatus => {
  const fields = new Map<string, string>()
  const durations = new Map<string, number>()
  const tools = new Map<string, string>()
  const waiting: Array<{ readonly id: string; readonly request: string }> = []
  const older: Array<OlderPart> = []
  const sameTree: Array<HostStatus['sameTree'][number]> = []
  const senders: Array<HostStatus['senders'][number]> = []
  for (const line of text.split('\n')) {
    const [key = '', ...rest] = line.split(' ')
    const [id = '', second = '', covered, files, whole] = rest
    if (key === 'mine') waiting.push({ id, request: second })
    else if (key === 'older') older.push({ id, waiting: second === 'waiting', covered: covered === 'yes', files: Number(files), whole: Number(whole) })
    else if (key === 'same') sameTree.push({ id, attempt: Number(second), files: Number(covered) })
    else if (key === 'from') senders.push({ id, from: second })
    else if (key === 'tool') tools.set(id, second)
    else if (key === 'ms') durations.set(rest.slice(1).join(' '), Number(rest[0]))
    else fields.set(key, rest.join(' '))
  }
  const count = (key: string) => Number(fields.get(key) ?? 0)

  return {
    workerId,
    cores: count('cores'),
    room: count('room'),
    runningWorkers: count('running-workers'),
    queued: count('queued'),
    ahead: { short: count('ahead-short'), any: count('ahead-any') },
    gated: fields.get('gate') === 'yes',
    behindGate: count('behind-gate'),
    closed: fields.get('closed'),
    diskFull: count('free-disk-mb') < count('min-disk-mb'),
    lacks: fields.get('lacks'),
    tools,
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
    waiting,
    waitingLimit: fields.has('waiting-limit') ? count('waiting-limit') : Number.POSITIVE_INFINITY,
    older,
    sameTree,
    senders,
  }
}

/** The word a sender gives with its runs: its machine and its workspace folder, so a host can tell whose folder is gone. */
export const senderWordOf = (machine: string, folder: string): string => Base64Url.encode(`${machine}\t${folder}`)

export type FolderState = 'there' | 'missing' | 'unknown'

/** The folder a sender word names on this machine and the folder above it; nothing for another machine or a word that is not one. */
export const watchedFolders = (machine: string, from: string): ReadonlyArray<string> => {
  const [word = '', folder = ''] = Result.getOrElse(Base64Url.decodeString(from), () => '').split('\t')
  if (machine === '' || word !== machine || !folder.startsWith('/') || folder === '/') return []

  return [folder, folder.slice(0, folder.lastIndexOf('/')) || '/']
}

/**
 * The waiting runs whose sender is gone. Proof only: the word names this machine, the workspace folder is missing while its
 * parent is there. Silence, another machine, a folder that cannot be seen, a missing parent or no word all leave the run be.
 */
export const goneSenders = (input: {
  readonly machine: string
  readonly senders: ReadonlyArray<{ readonly host: string; readonly id: string; readonly from: string }>
  readonly stateOf: (folder: string) => FolderState
}): ReadonlyArray<{ readonly host: string; readonly id: string; readonly from: string; readonly folder: string }> =>
  input.senders.flatMap(sender => {
    const [folder = '', parent = ''] = watchedFolders(input.machine, sender.from)

    return folder !== '' && input.stateOf(folder) === 'missing' && input.stateOf(parent) === 'there' ? [{ ...sender, folder }] : []
  })

/**
 * The runs a request takes the place of: an earlier version of the same change whose every file is asked for again, with
 * every part seen and none started. A part on a host that did not answer may be running, so that run stays.
 */
export const replacedBy = (hosts: ReadonlyArray<HostStatus>): ReadonlyArray<string> => {
  const parts = hosts.flatMap(host => host.older)

  return [...new Set(parts.map(part => part.id))].filter(id => {
    const all = parts.filter(part => part.id === id)

    return all.every(part => part.waiting && part.covered) && all.reduce((sum, part) => sum + part.files, 0) >= (all[0]?.whole ?? 0)
  })
}

/** The owner's runs that keep a place on this host, once the replaced ones have gone. */
const keptWaiting = (host: HostStatus, replaced: ReadonlyArray<string>) => host.waiting.filter(run => !replaced.includes(run.id))

/** Whether one more command of this owner may wait there. */
export const hasPlace = (host: HostStatus, replaced: ReadonlyArray<string>): boolean =>
  new Set(keptWaiting(host, replaced).map(run => run.request)).size < host.waitingLimit

/** Which runs hold the places, per host, for the message that refuses another. */
export const placesTaken = (hosts: ReadonlyArray<HostStatus>, replaced: ReadonlyArray<string>): string =>
  hosts
    .map(
      host =>
        `${host.workerId}: ${keptWaiting(host, replaced)
          .map(run => run.id)
          .join(' ')}`,
    )
    .join('; ')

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

/**
 * The run on its way that already holds every requested file on the same tree, whoever sent it: a request joins it, so the
 * hosts test no file of one tree twice. Parts of an older attempt do not count. The one with the lowest id, so that two
 * requests choose alike.
 */
export const heldBy = (input: { readonly hosts: ReadonlyArray<HostStatus>; readonly files: number }): string | undefined => {
  const parts = input.hosts.flatMap(host => host.sameTree)

  return [...new Set(parts.map(part => part.id))].sort().find(id => {
    const mine = parts.filter(part => part.id === id)
    const newest = Math.max(...mine.map(part => part.attempt))

    return mine.filter(part => part.attempt === newest).reduce((sum, part) => sum + part.files, 0) >= input.files
  })
}

/** A tool that some of a run's files start, with the version the machine that sends them has. */
export interface Need {
  readonly tool: string
  readonly version: string
  readonly files: ReadonlyArray<string>
}

/** Whether this file runs a tool of which the host has another version: its result there says nothing about the sender's. */
export const lacksVersion = (host: HostStatus, needs: ReadonlyArray<Need>, file: string): boolean =>
  needs.some(need => (host.tools.get(need.tool) ?? need.version) !== need.version && need.files.includes(file))

export interface Part {
  readonly workerId: string
  readonly files: ReadonlyArray<string>
  /** The most workers its files can use. The host starts it with as many of these as it has room for then. */
  readonly workers: number
  readonly expectedSeconds: number
}

/** host.sh's `short_seconds`: a run of at most this many recorded seconds goes before longer ones. */
const shortSeconds = 60
/** So long a run waits behind a landing gate before it takes any host without one, however long the queue there. */
export const behindGateSeconds = 600
/** A run that waits moves only when it would start at least this much sooner elsewhere. */
const worthMoving = (waitSeconds: number) => Math.max(5, waitSeconds * 0.05)

/** The seconds a run of this many recorded seconds would wait on a host before it starts. */
const waitOn = (host: HostStatus, seconds: number) => (seconds <= shortSeconds ? host.ahead.short : host.ahead.any)

const secondsOf = (host: HostStatus, files: ReadonlyArray<string>) =>
  files.reduce((sum, file) => sum + (host.durations.get(file) ?? unknownFileSeconds * 1000) / 1000, 0)

/**
 * Where a part that still waits on `from` would start sooner, or `undefined` to leave it. A host that holds another part of
 * the same run is no candidate: a run is one folder there.
 */
export const freerHost = (input: {
  readonly from: string
  readonly files: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<HostStatus>
  /** A landing run waits wherever it starts first. */
  readonly landing?: boolean | undefined
  readonly needs?: ReadonlyArray<Need> | undefined
}): HostStatus | undefined => {
  const here = input.hosts.find(host => host.workerId === input.from)
  if (here === undefined) return undefined
  const needs = input.needs ?? []
  const seconds = Math.max(...input.hosts.map(host => secondsOf(host, input.files)))
  const candidates = input.hosts
    .filter(
      host =>
        host.workerId !== input.from &&
        host.known === undefined &&
        !host.diskFull &&
        host.closed === undefined &&
        host.lacks === undefined &&
        !input.files.some(file => lacksVersion(host, needs, file)) &&
        (input.landing === true || hasPlace(host, [])),
    )
    .sort((left, right) => waitOn(left, seconds) - waitOn(right, seconds) || right.room - left.room)
  const [best] = candidates

  // A closed host can hold a long queue. Its runs fill the room elsewhere and never the line there: the rest waits until it is opened.
  if (here.closed !== undefined) return input.landing === true ? best : candidates.find(host => host.room >= 1 && waitOn(host, seconds) === 0)
  const wait = waitOn(here, seconds)
  if (best !== undefined && waitOn(best, seconds) + worthMoving(wait) <= wait) return best

  return here.behindGate >= behindGateSeconds ? candidates.find(host => !host.gated) : undefined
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
  /** The host may not get this file. */
  readonly refuses?: ((host: HostStatus, file: string) => boolean) | undefined
}): ReadonlyArray<Part> => {
  const refuses = input.refuses ?? (() => false)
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
  // A host with no room still takes work, later. One lane's own work decides between hosts that are equally free.
  const wait = (host: HostStatus) => waitOn(host, total)
  const own = (host: HostStatus) => sized.reduce((sum, entry) => sum + secondsOn(host, entry), 0) / wanted
  const every = input.hosts
    .flatMap(host =>
      Array.from({ length: Math.min(maxWorkersPerHost, Math.max(1, host.room)) }, (_, index) => ({
        host,
        index,
        start: wait(host) + startSeconds * slow(host),
        end: wait(host) + startSeconds * slow(host),
        files: Array<string>(),
      })),
    )
    .sort((left, right) => left.end + own(left.host) - right.end - own(right.host) || left.index - right.index || right.host.room - left.host.room)
  const lanes = every.slice(0, wanted)
  // A file none of these may take brings the best lane that may.
  for (const { file } of sized) if (lanes.every(lane => refuses(lane.host, file))) lanes.push(...every.filter(lane => !refuses(lane.host, file)).slice(0, 1))
  for (const entry of sized) {
    let best: (typeof lanes)[number] | undefined
    for (const lane of lanes)
      if (!refuses(lane.host, entry.file) && (best === undefined || lane.end + secondsOn(lane.host, entry) < best.end + secondsOn(best.host, entry)))
        best = lane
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
  /** How many of the reds are nothing but a time limit. */
  slow: Schema.optional(Schema.Number),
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
  /** The run of a newer version that took this one's place before it started; empty for every other run. */
  readonly replacedBy: string
  /** A landing gate ran on the host during some of this run. */
  readonly besideGate: boolean
  /** Why the host ran it a second time by itself, in words; empty for a run that was not repeated. */
  readonly repeated: string
  /** Seconds it has waited on a host that a landing gate holds now; `undefined` when none keeps it. */
  readonly behindGate: number | undefined
  /** Why its host is closed, in words; `undefined` on an open one. */
  readonly closed: string | undefined
  /** Its memory limit beside a gate ended it, and its repeat waits there for a moment without one: the seconds until it gives up. */
  readonly endsIn: number | undefined
  readonly results: ReadonlyArray<FileReport>
  readonly log: ReadonlyArray<string>
}

const marker = '@@notre-file '

/** The exit code of the first try of a run its host repeated. */
const repeats: ReadonlyMap<string | undefined, string> = new Map([
  ['137', 'killed for lack of memory, repeated once'],
  ['74', 'not started because its memory limit could not be set, repeated once'],
])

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
    // A host that went down or has a full disk may leave the file empty, or full of zero bytes; `Number('')` would read it as 0.
    exitCode: rc !== undefined && /^\d+$/u.test(rc) ? Number(rc) : undefined,
    workers: Number(fields.get('workers') ?? 0),
    load: fields.get('load') ?? '',
    events,
    wanted,
    whole: Number(fields.get('whole') ?? 0),
    project: fields.get('project') ?? '',
    attempt: Number(fields.get('attempt') ?? 0),
    note: Result.getOrElse(Base64Url.decodeString((fields.get('note') ?? '-').replace(/^-$/u, '')), () => ''),
    recorded: Number(fields.get('recorded') ?? 0),
    replacedBy: fields.get('replaced') ?? '',
    besideGate: fields.get('gate') === 'yes',
    repeated: fields.has('repeated') ? (repeats.get(fields.get('repeated')) ?? 'ended without a result, repeated once') : '',
    behindGate: fields.has('behind-gate') ? Number(fields.get('behind-gate')) : undefined,
    closed: fields.get('closed'),
    endsIn: fields.has('ends-in') ? Number(fields.get('ends-in')) : undefined,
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

/** The exit code host.sh writes for a waiting run that left the queue because its workspace folder is gone. */
const leftTheQueue = 77

/** Whether a part of this run never started because the workspace that sent it is gone. */
export const neverRan = (reports: ReadonlyArray<PartReport>): boolean =>
  newestParts(reports).some(part => part.state === 'done' && part.exitCode === leftTheQueue)

/** What host.sh writes as the exit code of a run it has no result of, in words. */
const lostResults: ReadonlyMap<number | undefined, string> = new Map([
  [undefined, 'it ended without an exit code'],
  [70, 'the checkout of the sent commit failed'],
  [71, 'the install of the packages failed'],
  [72, 'its process ended twice without a result, as after a restart of the host'],
  [73, 'its disk was full, so the result could not be written down'],
  [137, 'it was killed for lack of memory, also when it was repeated: that is not a red test'],
  [
    76,
    'its memory limit beside a landing gate stopped it, and in 30 minutes no moment without a gate came to repeat it; or its host was needed for something else and limited it (the log says which): that is not a red test, send it again',
  ],
  [leftTheQueue, 'the workspace that sent it is gone, so it left the queue before it started: that is not a red test'],
])

/** Why an ended part says nothing about the change, or `undefined` when its exit code is that of the tests. */
export const withoutResult = (part: PartReport): string | undefined => (part.state === 'done' ? lostResults.get(part.exitCode) : undefined)

/** Vitest reports a count of tests for each file, a typecheck, a handover check, a precheck and a preflight do not. Files with counts and no test that ran prove nothing. */
const ranNoTest = (finished: ReadonlyArray<FileReport>): boolean => {
  const counted = finished.filter(result => result.passed !== undefined)

  return counted.length > 0 && counted.every(result => (result.passed ?? 0) + (result.failed ?? 0) === 0)
}

/** Green needs every part ended with code 0, every requested file reported (over all hosts), at least one test run, and none red. */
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
  // A part without a result, or without its file list, lost it with its host: nothing says it was green.
  const lost = parts.some(part => withoutResult(part) !== undefined || part.exitCode === undefined || part.wanted.length === 0)
  if (missing.length > 0 || unheard > 0 || lost || ranNoTest(finished)) return { _tag: 'Incomplete', ...base }

  return { _tag: parts.every(part => part.exitCode === 0) ? 'Green' : 'Red', ...base }
}

/** The hosts where a landing gate ran beside a run that is red by time limits alone; empty when any red says more. */
export const slowedByGate = (reports: ReadonlyArray<PartReport>): ReadonlyArray<string> => {
  const parts = newestParts(reports)
  const red = parts.filter(part => part.results.some(result => result.state === 'failed'))
  const limitsAlone = red
    .flatMap(part => part.results)
    .every(result => result.state !== 'failed' || ((result.failed ?? 0) > 0 && result.slow === result.failed))

  return limitsAlone && red.every(part => part.besideGate) ? red.map(part => part.workerId) : []
}

/**
 * A host's `ls` answer without the queue of the others: the host itself, what runs now, the caller's own runs, and how
 * many more there are. The host answers `<id> <state> <owner> …` per run; every other line is about the host.
 */
export const ownRuns = (answer: string, owner: string): string => {
  const others = { waiting: 0, done: 0 }
  const owners = new Set<string>()
  const kept = answer
    .trimEnd()
    .split('\n')
    .filter(line => {
      const [, state, from = ''] = /^[0-9a-f]{16} (waiting|done) (\S+) /u.exec(line) ?? []
      if ((state !== 'waiting' && state !== 'done') || from === owner) return true
      others[state] += 1
      if (state === 'waiting') owners.add(from)

      return false
    })
  const more = [
    ...(others.waiting === 0 ? [] : [`${String(others.waiting)} waiting from ${String(owners.size)} other ${owners.size === 1 ? 'workspace' : 'workspaces'}`]),
    ...(others.done === 0 ? [] : [`${String(others.done)} ended`]),
  ]

  return more.length === 0 ? kept.join('\n') : [...kept, `and ${more.join(', ')}: ls --all names them`].join('\n')
}
