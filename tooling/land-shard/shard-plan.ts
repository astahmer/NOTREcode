import { Option, Schema } from 'effect'
import { Results } from '../test-select/hold-durations.ts'

/**
 * The pure planning and answer math of shard-unit.ts, kept separate from the fleet orchestration: the same list,
 * durations, hosts and selected-file filter produce the same chunks, the same per-host static split and the same
 * Vitest-summary completeness answer the shell script's inline node programs produced.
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

/** `host-durations.json`: `results.json`'s shape with a host in the place of a project, in that host's own ms. */
const decodeHostDurations = Schema.decodeUnknownOption(Schema.fromJsonString(Results))

/** Two hosts are compared once this many files ran on both. */
const minCommonFiles = 20

const median = (values: ReadonlyArray<number>) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 1

/**
 * What a file costs on a host: the time it took there, else its time on another host by the median ratio of the files
 * both ran, else the reference duration by the table's speed. 2026-12-23: the table gave m1 4.8 times cachyos's speed
 * where the 1120 files both had run said 2.4, so m1 got twice its share and ended 13 to 22 minutes after cachyos.
 */
const hostCost = (input: { readonly text: string; readonly ms: (file: string) => number }) => {
  const decoded = decodeHostDurations(input.text)
  const hosts = Option.isSome(decoded) ? decoded.value.projects : {}
  const ratios = new Map<string, number | undefined>()
  /** How many times longer `to` takes than `from`. */
  const ratio = (from: string, to: string) => {
    const key = `${from} ${to}`
    if (ratios.has(key)) return ratios.get(key)
    const there = hosts[to]?.files ?? {}
    const both = Object.entries(hosts[from]?.files ?? {}).flatMap(([file, { duration }]) => {
      const other = there[file]?.duration
      return other !== undefined && other > 0 && duration > 0 ? [other / duration] : []
    })
    const value = both.length < minCommonFiles ? undefined : median(both)
    ratios.set(key, value)
    return value
  }

  return (file: string, host: { readonly name: string; readonly speed: number }) => {
    const own = hosts[host.name]?.files[file]?.duration
    if (own !== undefined) return own
    for (const [other, { files }] of Object.entries(hosts)) {
      const there = files[file]?.duration
      const by = there === undefined ? undefined : ratio(other, host.name)
      if (there !== undefined && by !== undefined) return there * by
    }

    return input.ms(file) / host.speed
  }
}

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
    .map(entry => (entry.file.startsWith(`${input.tree}/`) ? entry.file.slice(input.tree.length + 1) : entry.file))
    .filter(file => (only === undefined || only.test(file)) && (picked === undefined || picked.has(file)))
  const known = durationTable(input.durationsText)
  const ms = (file: string) => known[file]?.duration ?? defaultDurationMs

  return { ok: true, files, known, ms }
}

interface QueueChunk {
  readonly name: string
  readonly files: ReadonlyArray<string>
  readonly ms: number
  readonly max: number
}

interface QueuePlan {
  readonly chunks: ReadonlyArray<QueueChunk>
  readonly target: number
  readonly total: number
  readonly unique: number
  readonly planLine: string
}

/** `plan_queue`: longest first into chunks of about the target, the longest chunk named first. */
const planQueue = (input: {
  readonly listText: string
  readonly durationsText: string
  readonly hostsText: string
  readonly tree: string
  readonly chunkSeconds: number
  readonly chunkMinSeconds: number
  readonly only: string
  readonly picked: ReadonlyArray<string> | undefined
}): Option.Option<QueuePlan> => {
  const selected = selection(input)
  if (!selected.ok) return Option.none()
  const hosts = input.hostsText
    .trim()
    .split('\n')
    .filter(line => line !== '')
    .map(line => line.split(' '))
  const ms = selected.ms
  const unique = [...new Set(selected.files)].sort((a, b) => ms(b) - ms(a))
  const total = unique.reduce((sum, file) => sum + ms(file), 0)
  const workers = hosts.reduce((sum, [, w]) => sum + Number(w ?? 0), 0)
  const max = input.chunkSeconds * 1000
  const min = input.chunkMinSeconds * 1000
  const target = Math.max(min, Math.min(max, Math.round(total / (workers * 4))))
  const chunks: Array<{ files: Array<string>; ms: number; left: number; max: number }> = []
  for (const file of unique) {
    const into = chunks.find(chunk => chunk.left >= ms(file))
    if (into !== undefined) {
      into.files.push(file)
      into.ms += ms(file)
      into.left -= ms(file)
      into.max = Math.max(into.max, ms(file))
    } else chunks.push({ files: [file], ms: ms(file), left: target - ms(file), max: ms(file) })
  }
  chunks.sort((a, b) => b.ms - a.ms)
  const named: ReadonlyArray<QueueChunk> = chunks.map((chunk, index) => ({
    name: `chunk-${String(index).padStart(4, '0')}`,
    files: chunk.files,
    ms: chunk.ms,
    max: chunk.max,
  }))
  const longest = named[0]
  const planLine =
    longest === undefined
      ? 'queue 0 chunks (nothing to run)'
      : `queue ${named.length} chunks of ~${Math.round(target / 1000)}s (${unique.length} files, ${Math.round(total / 1000)}s, longest ${Math.round(longest.ms / 1000)}s)`

  return Option.some({ chunks: named, target, total: Math.round(total), unique: unique.length, planLine })
}

export interface StaticPlan {
  /** `seconds`: when the host's busiest worker finishes, from the durations recorded there (`hostCost`) at its workers. */
  readonly hosts: ReadonlyArray<{ readonly name: string; readonly files: ReadonlyArray<string>; readonly seconds: number }>
}

/** `plan_static`: one run per host, longest first, each file to the host whose least busy worker finishes earliest. */
const planStatic = (input: {
  readonly listText: string
  readonly durationsText: string
  readonly hostDurationsText: string
  readonly hostsText: string
  readonly tree: string
  readonly only: string
  readonly picked: ReadonlyArray<string> | undefined
}): Option.Option<StaticPlan> => {
  const selected = selection(input)
  if (!selected.ok) return Option.none()
  const hosts = input.hostsText
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => {
      const [name = '', workers = '0', speed = '1'] = line.split(' ')
      return { name, lanes: Array<number>(Number(workers)).fill(0), speed: Number(speed), files: new Array<string>() }
    })
  const cost = hostCost({ text: input.hostDurationsText, ms: selected.ms })
  const longest = [...new Set(selected.files)]
    .map(file => ({ file, on: new Map(hosts.map(host => [host, cost(file, host)])) }))
    .map(entry => ({ ...entry, total: [...entry.on.values()].reduce((sum, ms) => sum + ms, 0) }))
    .sort((a, b) => b.total - a.total)
  for (const { file, on } of longest) {
    let best: (typeof hosts)[number] | undefined
    let bestEnd = Number.POSITIVE_INFINITY
    let bestLane = 0
    for (const host of hosts) {
      const lane = host.lanes.indexOf(Math.min(...host.lanes))
      const end = (host.lanes[lane] ?? 0) + (on.get(host) ?? 0)
      if (end < bestEnd) {
        best = host
        bestEnd = end
        bestLane = lane
      }
    }
    if (best !== undefined) {
      best.lanes[bestLane] = bestEnd
      best.files.push(file)
    }
  }

  return Option.some({
    hosts: hosts.map(host => ({ name: host.name, files: host.files, seconds: Math.round(Math.max(0, ...host.lanes) / 1000) })),
  })
}

/** The hosts whose share would still run when the run's timeout kills it: a plan with any cannot give a verdict. */
const unfit = (input: { readonly plan: StaticPlan; readonly timeoutSeconds: number }) =>
  input.plan.hosts.filter(host => host.seconds > input.timeoutSeconds).map(host => ({ name: host.name, seconds: host.seconds }))

/**
 * The hosts a record run adds, step by step, when the ones that answered cannot finish inside the timeout: those that
 * land now, then the reserve; each at 2 workers, then at its most, beside the ones before it. A host that lands joins at
 * once: its share starts no file while a gate runs, so the gate never waits for it.
 */
const reserveSteps = (input: {
  readonly reserve: ReadonlyArray<{ readonly name: string; readonly maxWorkers: number; readonly landing: boolean; readonly spare: boolean }>
}) => {
  const taken: Array<{ readonly name: string; readonly workers: number; readonly landing: boolean }> = []

  return [...input.reserve]
    .sort((left, right) => Number(left.spare) - Number(right.spare))
    .flatMap(({ name, maxWorkers, landing }) => {
      const before = [...taken]
      if (maxWorkers > 0) taken.push({ name, workers: maxWorkers, landing })

      return [...new Set([Math.min(2, maxWorkers), maxWorkers])].filter(workers => workers > 0).map(workers => [...before, { name, workers, landing }])
    })
}

/**
 * Where an incomplete static share runs again: the first host that completed its own, else the same host, except that
 * a timeout (rc 124) on the same host with the same list only times out again.
 */
const retryHost = (input: { readonly host: string; readonly firstRc: string; readonly complete: ReadonlyArray<string> }): Option.Option<string> => {
  const other = input.complete.find(name => name !== input.host)
  if (other !== undefined) return Option.some(other)

  return input.firstRc === '124' ? Option.none() : Option.some(input.host)
}

// The gate's log carries its terminal colors; a control character is exactly what this strips.
// oxlint-disable-next-line no-control-regex -- the ANSI escape is the character to remove, not a pattern mistake
const ansi = /\u001b\[[0-9;]*m/gu

const stripAnsi = (text: string) => text.replace(ansi, '')

/** `grep -c .`: the lines that hold at least one character. */
const countNonEmptyLines = (text: string) => text.split('\n').filter(line => line.length > 0).length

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

export const ShardPlan = { planQueue, planStatic, unfit, reserveSteps, retryHost, complete, stripAnsi, countNonEmptyLines }
