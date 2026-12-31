import { Option, Schema } from 'effect'
import { HostSpeed } from './host-speed.ts'

/**
 * The pure planning and answer math of shard-unit.ts, kept separate from the fleet orchestration: the same list,
 * durations, hosts and selected-file filter give the same claims from the queue and the same Vitest-summary completeness
 * answer.
 */

const ListEntry = Schema.Struct({ file: Schema.String })
const List = Schema.Array(ListEntry)

const Durations = Schema.Struct({
  projects: Schema.Struct({
    unit: Schema.Struct({
      files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.optionalKey(Schema.Number) })),
    }),
  }),
})

const decodeList = Schema.decodeUnknownOption(Schema.fromJsonString(List))
const decodeDurations = Schema.decodeUnknownOption(Schema.fromJsonString(Durations))

const defaultDurationMs = 3000

const durationTable = (text: string): Readonly<Record<string, { readonly duration?: number }>> => {
  const decoded = decodeDurations(text)
  return Option.isSome(decoded) ? decoded.value.projects.unit.files : {}
}

/**
 * What a file costs on a host: the time it took there, else its time on another host by the median ratio of the files
 * both ran, else the reference duration by the table's speed. 2026-12-23: the table gave m1 4.8 times cascade's speed
 * where the 1120 files both had run said 2.4, so m1 got twice its share and ended 13 to 22 minutes after cascade.
 */
const hostCost = (input: { readonly text: string; readonly ms: (file: string) => number }) => {
  const hosts = HostSpeed.parse(input.text)
  const ratios = new Map<string, number | undefined>()
  const ratio = (from: string, to: string) => {
    const key = `${from} ${to}`
    if (!ratios.has(key)) ratios.set(key, HostSpeed.ratio({ from: hosts[from]?.files, to: hosts[to]?.files }))
    return ratios.get(key)
  }

  const of = (file: string, host: { readonly name: string; readonly speed: number }) => {
    const own = hosts[host.name]?.files[file]?.duration
    if (own !== undefined) return own
    for (const [other, { files }] of Object.entries(hosts)) {
      const there = files[file]?.duration
      const by = there === undefined ? undefined : ratio(other, host.name)
      if (there !== undefined && by !== undefined) return there * by
    }

    return input.ms(file) / host.speed
  }

  /** The host a file took longest on, for that host's pace; undefined while fewer than two hosts say. */
  const longestOn = (file: string, on: ReadonlyArray<{ readonly name: string }>) => {
    const times = on.flatMap(({ name }) => {
      const ms = hosts[name]?.files[file]?.duration
      return ms === undefined ? [] : [{ name, ms }]
    })
    const [first, ...others] = times
    if (first === undefined || others.length === 0) return undefined

    return others.reduce((most, next) => (next.ms > most.ms * (ratio(most.name, next.name) ?? 1) ? next : most), first).name
  }

  return { of, longestOn }
}

const relative = (tree: string, file: string) => (file.startsWith(`${tree}/`) ? file.slice(tree.length + 1) : file)

/** The files `vitest list` named, by their path in the tree. */
const listedFiles = (input: { readonly listText: string; readonly tree: string }) =>
  Option.getOrElse(decodeList(input.listText), (): typeof List.Type => []).map(entry => relative(input.tree, entry.file))

const selection = (input: {
  readonly listText: string
  readonly durationsText: string
  readonly tree: string
  readonly only: string
  readonly picked: ReadonlyArray<string> | undefined
}):
  | {
      readonly ok: true
      readonly files: ReadonlyArray<string>
      readonly known: Readonly<Record<string, { readonly duration?: number }>>
      readonly ms: (file: string) => number
    }
  | { readonly ok: false } => {
  const decoded = decodeList(input.listText)
  if (Option.isNone(decoded)) return { ok: false }
  let only: RegExp | undefined
  if (input.only !== '') {
    try {
      only = new RegExp(input.only)
    } catch {
      return { ok: false }
    }
  }
  const picked = input.picked === undefined ? undefined : new Set(input.picked)
  const files = decoded.value
    .map(entry => relative(input.tree, entry.file))
    .filter(file => (only === undefined || only.test(file)) && (picked === undefined || picked.has(file)))
  const known = durationTable(input.durationsText)
  const ms = (file: string) => known[file]?.duration ?? defaultDurationMs

  return { ok: true, files, known, ms }
}

/** A file to run and what it costs on each host, in ms there. */
interface PricedFile {
  readonly file: string
  readonly on: ReadonlyMap<string, number>
  /** The one host that runs all of it, for a file whose tests ask for a platform or a tool; every host when undefined. */
  readonly home?: string | undefined
  /** Planned before every longer file: a landing gate's likely reds, which its deadline must not reach. */
  readonly first?: boolean
}

/**
 * The `first` files, then longest first, each file to the host whose least busy worker finishes it earliest. `lanes` holds
 * when each worker is free and is filled in place; the answer is each host's files with their start.
 */
const assign = (input: {
  readonly files: ReadonlyArray<PricedFile>
  readonly hosts: ReadonlyArray<{ readonly name: string; readonly lanes: Array<number> }>
}) => {
  const share = new Map(input.hosts.map(host => [host.name, new Array<{ readonly file: string; readonly start: number }>()]))
  const longest = input.files
    .map(entry => ({ ...entry, total: input.hosts.reduce((sum, host) => sum + (entry.on.get(host.name) ?? 0), 0) }))
    .sort((a, b) => Number(b.first ?? false) - Number(a.first ?? false) || b.total - a.total)
  for (const { file, on, home } of longest) {
    const allowed = home !== undefined && share.has(home) ? input.hosts.filter(host => host.name === home) : input.hosts
    let best: (typeof input.hosts)[number] | undefined
    let bestEnd = Number.POSITIVE_INFINITY
    let bestLane = 0
    for (const host of allowed) {
      const lane = host.lanes.indexOf(Math.min(...host.lanes))
      const end = (host.lanes[lane] ?? 0) + (on.get(host.name) ?? 0)
      if (end < bestEnd) {
        best = host
        bestEnd = end
        bestLane = lane
      }
    }
    if (best === undefined) continue
    share.get(best.name)?.push({ file, start: best.lanes[bestLane] ?? 0 })
    best.lanes[bestLane] = bestEnd
  }

  return share
}

const parseHosts = (text: string) =>
  text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => {
      const [name = '', workers = '0', speed = '1'] = line.split(' ')
      return { name, workers: Number(workers), speed: Number(speed) }
    })

/**
 * Every selected file once, priced per host. A file in `bound` has tests that skip where their platform or tool is
 * missing, and a skipped test is cheap: priced like the others it would go where it proves nothing. Its home is the host
 * where it took longest for that host's pace.
 */
const price = (input: {
  readonly selected: { readonly files: ReadonlyArray<string>; readonly ms: (file: string) => number }
  readonly hostDurationsText: string
  readonly hosts: ReturnType<typeof parseHosts>
  readonly bound: ReadonlySet<string>
}): ReadonlyArray<PricedFile> => {
  const cost = hostCost({ text: input.hostDurationsText, ms: input.selected.ms })

  return [...new Set(input.selected.files)].map(file => ({
    file,
    on: new Map(input.hosts.map(host => [host.name, cost.of(file, host)])),
    home: input.bound.has(file) ? cost.longestOn(file, input.hosts) : undefined,
  }))
}

interface QueuePlan {
  readonly files: ReadonlyArray<PricedFile>
  readonly planLine: string
}

/** The gate's queue: what is left to run, for `claim`. */
const planQueue = (input: {
  readonly listText: string
  readonly durationsText: string
  readonly hostDurationsText: string
  readonly hostsText: string
  readonly tree: string
  readonly only: string
  readonly picked: ReadonlyArray<string> | undefined
  readonly bound: ReadonlySet<string>
  readonly first: ReadonlySet<string>
}): Option.Option<QueuePlan> => {
  const selected = selection(input)
  if (!selected.ok) return Option.none()
  const files = price({ selected, hostDurationsText: input.hostDurationsText, hosts: parseHosts(input.hostsText), bound: input.bound }).map(entry => ({
    ...entry,
    first: input.first.has(entry.file),
  }))
  const longest = Math.max(0, ...files.map(({ on }) => Math.min(...on.values())))

  return Option.some({ files, planLine: `queue ${String(files.length)} files, longest ${String(Math.round(longest / 1000))}s` })
}

interface QueueHost {
  readonly name: string
  readonly workers: number
  /** ms until it can claim: 0 for one that is free, or that nobody knows more of. */
  readonly freeIn: number
  /** ms one round spends before and after its tests (Vitest's start, the trip there). */
  readonly roundCost: number
  /** How many times its recorded times its files take now. */
  readonly load: number
}

/** A round shorter than this spends more on Vitest's start than it gains by planning again. */
const roundMs = 10_000
/** ... and so does one under this many times what a round costs on that host. */
const roundCosts = 2.5
/** The longest run the last host takes in one piece: a third of what ends a batch (`SHARD_BATCH_TIMEOUT`), for a host slower than its record. */
const aloneMs = 300_000

/**
 * What `host` runs next: every file left is planned over every host from when each is free, and the host takes the part of
 * its own share that starts in the first `1/rounds` of it, or all of a short one. Nothing when the others finish
 * everything left sooner without it. The last host takes everything: planning again only pays when another host could
 * take a file, and m1 alone spent up to seven Vitest starts, each waiting for its slowest worker (gates of 2026-12-24).
 */
const claim = (input: {
  readonly files: ReadonlyArray<PricedFile>
  readonly hosts: ReadonlyArray<QueueHost>
  readonly host: string
  readonly rounds: number
}) => {
  const me = input.hosts.find(host => host.name === input.host)
  if (me === undefined) return { files: new Array<string>(), ms: 0 }
  const load = new Map(input.hosts.map(host => [host.name, host.load]))
  const lanes = input.hosts.map(host => ({ name: host.name, lanes: Array<number>(host.workers).fill(host.freeIn + host.roundCost) }))
  const files = input.files.map(entry => ({ ...entry, on: new Map([...entry.on].map(([name, ms]) => [name, ms * (load.get(name) ?? 1)])) }))
  const mine = assign({ files, hosts: lanes }).get(me.name) ?? []
  const begin = me.freeIn + me.roundCost
  const span = Math.max(begin, ...(lanes.find(host => host.name === me.name)?.lanes ?? [])) - begin
  const least = Math.max(roundMs, roundCosts * me.roundCost)
  const whole = span <= 1.5 * least || (input.hosts.length === 1 && span <= aloneMs)
  const until = !whole ? begin + Math.max(least, span / input.rounds) : Number.POSITIVE_INFINITY
  const taken = mine.filter(({ start }) => start < until).map(({ file }) => file)
  const alone = [{ name: me.name, lanes: Array<number>(me.workers).fill(0) }]
  const wanted = new Set(taken)
  assign({ files: files.filter(({ file }) => wanted.has(file)), hosts: alone })

  /** `ms`: how long the tests of the claim take at the host's present load. */
  return { files: taken, ms: Math.max(0, ...(alone[0]?.lanes ?? [])) }
}

/**
 * `claim` with the files of `first` planned before the others: a host takes one of the others only once the hosts finish
 * the first ones sooner without it. A host alone that orders its own run (`ordered`) takes its share of everything at once.
 */
const claimFirst = (input: Parameters<typeof claim>[0] & { readonly first: ReadonlySet<string>; readonly ordered: boolean }) => {
  const early = input.files.filter(({ file }) => input.first.has(file))
  if (early.length === 0 || (input.ordered && input.hosts.length === 1)) return claim(input)
  const claimed = claim({ ...input, files: early })

  return claimed.files.length > 0 ? claimed : claim({ ...input, files: input.files.filter(({ file }) => !input.first.has(file)) })
}

/**
 * Whether a free `host` should run the files of a batch that is `overdueMs` past its planned end: once it is late by what
 * running them again costs there. Nobody knows when a late batch ends, and this rule waits at most twice what the better
 * choice would have cost.
 */
const late = (input: { readonly files: ReadonlyArray<PricedFile>; readonly host: QueueHost; readonly overdueMs: number }) => {
  const again = claim({ files: input.files, hosts: [input.host], host: input.host.name, rounds: 1 })

  return input.overdueMs >= again.ms + input.host.roundCost
}

// The gate's log carries its terminal colors; a control character is exactly what this strips.
// oxlint-disable-next-line no-control-regex -- the ANSI escape is the character to remove, not a pattern mistake
const ansi = /\u001b\[[0-9;]*m/gu

const stripAnsi = (text: string) => text.replace(ansi, '')

const lacking = /has no \S+ on its PATH|command not found: \S+|\S+: command not found/u

/**
 * The program a host says it lacks, in its own words. Only short lines are searched: a failed test can print one line of
 * many million characters, and the search overflowed on it, so the gate ended without naming the red test.
 */
const lacks = (log: string): string | undefined => {
  const line = log.split('\n').find(text => text.length < 2_000 && lacking.test(text))

  return line === undefined ? undefined : lacking.exec(line)?.[0]
}

/**
 * `complete <log> <files>`: Vitest's own summary is its LAST `Test Files` line, and it counts every file the run was
 * given (tests that spawn vitest print summaries of their own mid-log, so "a summary exists" proves nothing).
 */
const complete = (input: { readonly log: string; readonly expected: number }): boolean => {
  const lines = stripAnsi(input.log).split('\n')
  let count: number | undefined
  for (const line of lines) {
    if (!/^ +Test Files /u.test(line)) continue
    const match = /\((\d+)\)[ \t]*$/u.exec(line)
    if (match !== null) count = Number(match[1])
  }

  return count !== undefined && count >= input.expected
}

/**
 * How many times its recorded times a host's files take now, from its last batch: a host busier than when it was recorded
 * gets less of the next one. A batch of a few seconds says nothing, and it stays between half and 4 times. With `stored`
 * the batch may have been served instead of run, so a short one does not make its host fast.
 */
const measuredLoad = (input: { readonly load: number; readonly expectedMs: number; readonly tookMs: number; readonly stored: boolean }) =>
  input.expectedMs < 3000 ? input.load : Math.min(4, Math.max(input.stored ? input.load : 0.5, (input.load * input.tookMs) / input.expectedMs))

export const ShardPlan = {
  planQueue,
  claim,
  claimFirst,
  late,
  measuredLoad,
  listedFiles,
  complete,
  lacks,
  stripAnsi,
}
