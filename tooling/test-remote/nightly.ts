import { Array, Schema } from 'effect'
import { type PartReport, newestParts, redsOf } from './detached.ts'

/**
 * The nightly run of every system file on main, as a report on disk that short runs of the hosts' queue fill in. It is
 * saved after each run, so a cut command goes on where it stopped: a run still to do keeps its files, and so its id, and
 * the hosts answer it from what they already ran.
 */

/** `cut`: it met the host's time limit alone, so it has no answer until somebody splits it. */
const FileResult = Schema.Struct({
  file: Schema.String,
  state: Schema.Literals(['passed', 'failed', 'cut']),
  reds: Schema.Array(Schema.String),
})

const Report = Schema.Struct({
  sha: Schema.String,
  files: Schema.Array(Schema.String),
  results: Schema.Array(FileResult),
  /** The runs still to do. A file is in one of them or has a result. */
  runs: Schema.Array(Schema.Array(Schema.String)),
  /** Milliseconds per file, kept from one main to the next: they size the runs. */
  durations: Schema.Record(Schema.String, Schema.Number),
})
export type NightlyReport = typeof Report.Type

/**
 * A run ends at the host's 10-minute limit. 400 recorded seconds on two workers are 200 s alone, which leaves room for a
 * host at a third of its speed. Without a record a system file counts as 40 s (757 files recorded by 2026-12-23: 36 s on average).
 */
const secondsPerRun = 400
const filesPerRun = 12
const unknownFileSeconds = 40
/** What the host's own `timeout` answers when a run met its limit. */
const limitExitCode = 124
/** Recorded for a file that met it, so the next main gives that file a run of its own from the start. */
const limitMilliseconds = 600_000

const packed = (files: ReadonlyArray<string>, durations: NightlyReport['durations']): ReadonlyArray<ReadonlyArray<string>> => {
  const sized = files
    .map(file => ({ file, seconds: (durations[file] ?? unknownFileSeconds * 1000) / 1000 }))
    .sort((left, right) => right.seconds - left.seconds || (left.file < right.file ? -1 : 1))
  const runs: Array<{ seconds: number; readonly files: Array<string> }> = []
  for (const { file, seconds } of sized) {
    const fits = runs.find(run => run.files.length < filesPerRun && run.seconds + seconds <= secondsPerRun)
    if (fits === undefined) runs.push({ seconds, files: [file] })
    else {
      fits.files.push(file)
      fits.seconds += seconds
    }
  }

  return runs.map(run => run.files.toSorted())
}

interface Recorded {
  readonly report: NightlyReport
  /** Runs of one file each, to try before the command ends. */
  readonly alone: ReadonlyArray<ReadonlyArray<string>>
}

const fileOf = (red: string) => red.split(' > ')[0] ?? red

export class Nightly {
  static readonly Json = Schema.fromJsonString(Report)

  /** The report to go on with: the earlier one when it is about this sha, else a new one that keeps the recorded times. */
  static start(input: {
    readonly sha: string
    readonly files: ReadonlyArray<string>
    readonly earlier: NightlyReport | undefined
    readonly fresh: boolean
  }): NightlyReport {
    const { sha, files, earlier } = input
    if (earlier?.sha === sha && !input.fresh) return earlier
    const durations = earlier?.durations ?? {}

    return { sha, files, results: [], runs: packed(files, durations), durations }
  }

  /**
   * The report after one run. Files without an answer stay to do: each alone when the run met the time limit or ended
   * red without naming one, so the next try shows which file it is, and together when the host was lost.
   */
  static record(input: { readonly report: NightlyReport; readonly run: ReadonlyArray<string>; readonly parts: ReadonlyArray<PartReport> }): Recorded {
    const { report, run } = input
    const parts = newestParts(input.parts)
    // Vitest ended red and named no file (an error outside every test): only a run of one file can say whose it is.
    const unnamed = parts.some(part => part.exitCode === 1 && !part.results.some(result => result.state === 'failed'))
    const finished = new Map(parts.flatMap(part => part.results.flatMap(result => (result.state === 'started' ? [] : [[result.file, result] as const]))))
    if (unnamed && run.length > 1) finished.clear()
    const left = run.filter(file => !finished.has(file))
    const limited = parts.some(part => part.exitCode === limitExitCode)
    const [only] = run
    const cut = limited && run.length === 1 && left.length === 1 && only !== undefined ? [only] : []
    const alone = (limited || unnamed) && cut.length === 0 && run.length > 1 ? Array.chunksOf(left, 1) : []
    const next = cut.length > 0 || left.length === 0 ? [] : alone.length > 0 ? alone : [left]
    const results = run.flatMap((file): ReadonlyArray<typeof FileResult.Type> => {
      const result = finished.get(file)
      if (result !== undefined && unnamed) return [{ file, state: 'failed', reds: [file] }]
      if (result !== undefined) return [{ file, state: result.state === 'passed' ? 'passed' : 'failed', reds: redsOf(result) }]

      return cut.includes(file) ? [{ file, state: 'cut', reds: [] }] : []
    })
    const measured = run.flatMap(file => {
      const ms = cut.includes(file) ? limitMilliseconds : finished.get(file)?.ms

      return ms === undefined ? [] : [[file, ms] as const]
    })

    return {
      alone,
      report: {
        ...report,
        results: [...report.results.filter(result => !run.includes(result.file)), ...results],
        runs: [...report.runs.filter(other => other.join('\n') !== run.join('\n')), ...next],
        durations: { ...report.durations, ...Object.fromEntries(measured) },
      },
    }
  }

  static filesIn(report: NightlyReport, state: (typeof FileResult.Type)['state']): ReadonlyArray<string> {
    return report.results
      .filter(result => result.state === state)
      .map(result => result.file)
      .toSorted()
  }

  static unfinished(report: NightlyReport): ReadonlyArray<string> {
    return report.runs.flat().toSorted()
  }

  /** Main's red system tests: what finished files said, and the earlier reds of files that gave no answer this time. */
  static reds(input: { readonly report: NightlyReport; readonly earlier: ReadonlyArray<string> }): ReadonlyArray<string> {
    const silent = new Set([...Nightly.unfinished(input.report), ...Nightly.filesIn(input.report, 'cut')])

    return [...new Set([...input.report.results.flatMap(result => result.reds), ...input.earlier.filter(red => silent.has(fileOf(red)))])].toSorted()
  }

  static summary(report: NightlyReport): string {
    const count = (state: (typeof FileResult.Type)['state']) => String(Nightly.filesIn(report, state).length)

    return `${String(report.files.length)} system files: ${count('passed')} passed, ${count('failed')} red, ${count('cut')} need splitting, ${String(Nightly.unfinished(report).length)} not finished`
  }
}
