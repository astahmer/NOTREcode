import { Option, Schema } from 'effect'

/**
 * The gate's system step plan (plan item 51): which of the system files a stack reaches run in its gate and which go to
 * the main-system run after the push (fix forward, as Chromium's CQ leaves its slow suites to the post-submit bots). The
 * always files and the line's own changed system files (a new test is never deferred unproven) run whatever the wall;
 * every other file is packed longest first onto the least loaded of `lanes` vitest workers while each lane stays inside
 * `wallSeconds`. A file over `maxFileSeconds` on its own is `slow` and a file that no longer fits is `over-wall`; both
 * are named in the gate note. The book is `<file>\t<millis>[,<millis>…]` lines, the last `kept` runs of each file
 * folded from each gate's vitest JSON report.
 *
 * Prices are pessimistic (PR #36, 2026-12-18: 27 files planned at 300 s ran 432 s beside the unit and static steps and
 * timed the gate out three times per chunk): a file costs its slowest kept run, never only its last one (a quiet run
 * made it look cheap), times `contention` (the other steps share the host's cores), and a file no run has timed costs
 * the book's 75th percentile, not a flat guess, so it is deferred like any other file when it no longer fits.
 */

interface PlanInput {
  readonly files: ReadonlyArray<string>
  readonly always: ReadonlyArray<string>
  /** The system files the line itself changed: they run whatever the wall, like the always files. */
  readonly own: ReadonlyArray<string>
  /** The milliseconds of each file's last kept runs, from the book. */
  readonly durations: ReadonlyMap<string, ReadonlyArray<number>>
  readonly wallSeconds: number
  readonly lanes: number
  readonly maxFileSeconds: number
  /** What a file the book does not name costs on its lane; the book's 75th percentile when absent. */
  readonly unknownSeconds?: number
  /** How much slower a file runs in the gate than alone: the unit and static steps share the host. */
  readonly contention: number
}

/** The runs of each file the book keeps. */
const kept = 3
const fallbackUnknownSeconds = 60

interface Deferred {
  readonly file: string
  readonly seconds: number
  readonly why: 'slow' | 'over-wall'
}

interface Plan {
  readonly run: ReadonlyArray<string>
  readonly deferred: ReadonlyArray<Deferred>
  /** The busiest lane's predicted seconds. */
  readonly wallSeconds: number
}

const VitestReport = Schema.fromJsonString(
  Schema.Struct({
    testResults: Schema.Array(Schema.Struct({ name: Schema.String, startTime: Schema.Number, endTime: Schema.Number })),
  }),
)
const decodeReport = Schema.decodeUnknownOption(VitestReport)

export class SystemPlan {
  /** A file's price in seconds before contention: its slowest kept run, undefined when the book never timed it. */
  static price(runs: ReadonlyArray<number> | undefined) {
    if (runs === undefined || runs.length === 0) return undefined
    return Math.max(...runs) / 1000
  }

  /** The 75th percentile of the book's prices, what a file no run timed is priced at. */
  static unknownPrice(durations: ReadonlyMap<string, ReadonlyArray<number>>) {
    const prices = [...durations.values()].flatMap(runs => SystemPlan.price(runs) ?? []).sort((a, b) => a - b)
    if (prices.length === 0) return fallbackUnknownSeconds
    return prices[Math.min(prices.length - 1, Math.floor(prices.length * 0.75))] ?? fallbackUnknownSeconds
  }

  static plan(input: PlanInput): Plan {
    const unknown = input.unknownSeconds ?? SystemPlan.unknownPrice(input.durations)
    const loads = Array.from({ length: Math.max(1, input.lanes) }, () => 0)
    const place = (seconds: number) => {
      const lane = loads.indexOf(Math.min(...loads))
      loads[lane] = (loads[lane] ?? 0) + seconds
    }
    const fits = (seconds: number) => Math.min(...loads) + seconds <= input.wallSeconds
    const wanted = [...new Set([...input.always, ...input.files])]
    const mandatory = new Set([...input.always, ...input.own])
    const optional: Array<{ readonly file: string; readonly seconds: number; readonly timed: boolean }> = []
    const deferred: Array<Deferred> = []
    for (const file of wanted) {
      const timed = SystemPlan.price(input.durations.get(file))
      const seconds = (timed ?? unknown) * input.contention
      if (mandatory.has(file)) place(seconds)
      else optional.push({ file, seconds, timed: timed !== undefined })
    }
    for (const { file, seconds, timed } of [...optional].sort((a, b) => b.seconds - a.seconds)) {
      if (timed && seconds > input.maxFileSeconds * input.contention) deferred.push({ file, seconds: Math.round(seconds), why: 'slow' })
      else if (!fits(seconds)) deferred.push({ file, seconds: Math.round(seconds), why: 'over-wall' })
      else place(seconds)
    }
    const left = new Set(deferred.map(entry => entry.file))

    return { run: wanted.filter(file => !left.has(file)), deferred, wallSeconds: Math.round(Math.max(...loads)) }
  }

  /** The gate note: empty when the plan defers nothing. */
  static note(plan: Plan) {
    if (plan.deferred.length === 0) return ''
    const named = (why: Deferred['why']) =>
      plan.deferred
        .filter(entry => entry.why === why)
        .map(entry => `${entry.file} (${String(entry.seconds)} s)`)
        .join(', ')
    const parts = [named('slow') === '' ? '' : `slow: ${named('slow')}`, named('over-wall') === '' ? '' : `over the wall: ${named('over-wall')}`]

    return `; system ${String(plan.run.length)} files in ~${String(plan.wallSeconds)} s, ${String(plan.deferred.length)} to main-system, ${parts.filter(part => part !== '').join('; ')}`
  }

  static readDurations(text: string) {
    const durations = new Map<string, ReadonlyArray<number>>()
    for (const line of text.split('\n')) {
      const [file = '', millis = ''] = line.split('\t')
      const runs = millis
        .split(',')
        .filter(value => value !== '')
        .map(Number)
        .filter(value => Number.isFinite(value) && value >= 0)
      if (file !== '' && runs.length > 0) durations.set(file, runs.slice(-kept))
    }

    return durations
  }

  static writeDurations(durations: ReadonlyMap<string, ReadonlyArray<number>>) {
    return [...durations].map(([file, runs]) => `${file}\t${runs.map(millis => String(Math.round(millis))).join(',')}\n`).join('')
  }

  /** The book with one gate's report folded in: files named relative to `root`; a report that does not decode changes nothing. */
  static record(input: { readonly durations: ReadonlyMap<string, ReadonlyArray<number>>; readonly results: string; readonly root: string }) {
    const next = new Map(input.durations)
    const report = decodeReport(input.results)
    if (Option.isNone(report)) return next
    const prefix = input.root.endsWith('/') ? input.root : `${input.root}/`
    for (const result of report.value.testResults) {
      const file = result.name.startsWith(prefix) ? result.name.slice(prefix.length) : result.name
      if (result.endTime >= result.startTime) next.set(file, [...(next.get(file) ?? []), result.endTime - result.startTime].slice(-kept))
    }

    return next
  }
}
