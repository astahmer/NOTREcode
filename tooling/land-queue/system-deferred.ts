/**
 * The test files a landing gate left out (too slow, past its wall, or cut at its deadline), and their run on main after
 * the push. The gate writes a list per commit (`land-git.sh`, `system-deferred/<sha>` beside its known reds):
 * `branch<TAB><name>` lines, then `<kind><TAB><file><TAB><stops>` lines, and a `<day>` as a fourth cell for a file a
 * day's recorded limit left over, which goes first the next day. The gate keeps every left-out system file and at most the
 * 300 closest left-out unit files (`deferred-choice.ts`); a unit file cut from that list is kept as `skipped<TAB><file>`,
 * never run, so its name stays readable per landing. `main-check.ts --deferred-system` collects the lists, writes their
 * skipped names to a file per sha, runs the files on a lander with no gate (`deferred-system.sh`) and takes each off once
 * it ran to its end.
 */

const kinds = ['own', 'cut', 'near', 'unit', 'reached'] as const
export type DeferredKind = (typeof kinds)[number]

/** The queue configuration lines that leave a host out of the after-push run, as the configuration writes them. */
export type RestingSetting = 'never=' | 'main_check_deferred_never=' | 'spare='

/** A name list names a host when it holds the name or the host's prefix (`emi` covers `emi-wsl`). */
const listsHost = (list: string, name: string) =>
  list
    .split(/[\s,]+/u)
    .filter(word => word !== '')
    .some(word => name === word || name.startsWith(`${word}-`))

interface DeferredFile {
  /** `own`: the line changed it; `cut`: the gate's deadline stopped it; `near`: a near unit file (direct, linked or likely-red); `unit`: another unit omission; `reached`: only an import of it changed. */
  readonly kind: DeferredKind
  readonly file: string
  /** Runs a landing gate interrupted: a file that never fits a gap must not hold the ones behind it. */
  readonly stops: number
  /** The day whose recorded limit left it: empty until one did, then it runs before newer files of any kind. */
  readonly leftOver: string
}

export interface DeferredList {
  readonly sha: string
  readonly branches: ReadonlyArray<string>
  readonly files: ReadonlyArray<DeferredFile>
  /** Unit files cut from the after-push list by its cap: named, never run, never green. */
  readonly skipped: ReadonlyArray<string>
}

export interface DeferredReport {
  readonly done: ReadonlyArray<string>
  readonly cached: ReadonlyArray<string>
  readonly reds: ReadonlyArray<{ readonly file: string; readonly id: string }>
  readonly flaky: ReadonlyArray<string>
  /** Recorded seconds of the files this run started, for the daily limit. */
  readonly spent: number
  /** Files over the daily recorded limit: named as not run and kept on their lists. */
  readonly overLimit: ReadonlyArray<string>
  /** No project of this run has the file, or its own did not fit the time: neither green nor red. */
  readonly notRun: ReadonlyArray<{ readonly file: string; readonly why: string }>
  /** The file a gate or the owner's end interrupted. */
  readonly interrupted: string | undefined
  /** The run reached its own last line: without it the host or the connection failed. */
  readonly ended: boolean
}

export class SystemDeferred {
  /** The kinds in the order the runner keeps across landings. */
  static readonly kinds = kinds

  static isSha(name: string) {
    return /^[0-9a-f]{40}$/u.test(name)
  }

  static parse(sha: string, text: string): DeferredList {
    const rows = text.split('\n').map(line => line.split('\t'))
    const branches = rows.flatMap(([kind, name = '']) => (kind === 'branch' && name !== '' ? [name] : []))
    const files = rows.flatMap(([word, file = '', stops = '0', leftOver = '']) => {
      const kind = kinds.find(each => each === word)
      return kind === undefined || file === '' ? [] : [{ kind, file, stops: Number(stops) || 0, leftOver }]
    })
    const skipped = rows.flatMap(([word, file = '']) => (word === 'skipped' && file !== '' ? [file] : []))

    return { sha, branches, files, skipped }
  }

  static format(list: DeferredList) {
    return [
      ...list.branches.map(branch => `branch\t${branch}\n`),
      ...list.files.map(entry => `${entry.kind}\t${entry.file}\t${String(entry.stops)}${entry.leftOver === '' ? '' : `\t${entry.leftOver}`}\n`),
      ...list.skipped.map(file => `skipped\t${file}\n`),
    ].join('')
  }

  /**
   * The files of every list once each: what a day's limit left over first, then the least interrupted, then what the
   * lines changed themselves.
   */
  static queue(lists: ReadonlyArray<DeferredList>) {
    const best = new Map<string, DeferredFile>()
    for (const entry of lists.flatMap(list => list.files)) {
      const seen = best.get(entry.file)
      const kind = seen !== undefined && kinds.indexOf(seen.kind) < kinds.indexOf(entry.kind) ? seen.kind : entry.kind
      best.set(entry.file, { file: entry.file, kind, stops: Math.max(seen?.stops ?? 0, entry.stops), leftOver: seen?.leftOver || entry.leftOver })
    }

    return [...best.values()]
      .toSorted((a, b) => Number(b.leftOver !== '') - Number(a.leftOver !== '') || a.stops - b.stops || kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
      .map(entry => entry.file)
  }

  /** The lists with these files marked as what `day`'s limit left over: they go first on the day after. */
  static leftOver(lists: ReadonlyArray<DeferredList>, files: ReadonlyArray<string>, day: string) {
    const marked = new Set(files)

    return lists.map(list => ({ ...list, files: list.files.map(entry => (marked.has(entry.file) ? { ...entry, leftOver: day } : entry)) }))
  }

  /** The list without the files that ran, were served from a pass, or that this run can never start, the interrupted one marked. */
  static after(list: DeferredList, report: Pick<DeferredReport, 'cached' | 'done' | 'interrupted' | 'notRun'>): DeferredList {
    const done = new Set([...report.done, ...report.cached, ...report.notRun.map(entry => entry.file)])

    return {
      ...list,
      files: list.files.filter(entry => !done.has(entry.file)).map(entry => (entry.file === report.interrupted ? { ...entry, stops: entry.stops + 1 } : entry)),
    }
  }

  /** What `deferred-system.sh` printed: `DEFERRED<TAB><word><TAB>…` lines among anything else. */
  static report(stdout: string): DeferredReport {
    const rows = stdout.split('\n').flatMap(line => {
      const [mark, ...cells] = line.split('\t')
      return mark === 'DEFERRED' ? [cells] : []
    })
    const of = (word: string) => rows.filter(cells => cells[0] === word)
    const stopped = of('stopped').map(cells => cells[2] ?? '')

    return {
      done: of('done').map(cells => cells[1] ?? ''),
      cached: of('cached').map(cells => cells[1] ?? ''),
      reds: of('red').map(cells => ({ file: cells[1] ?? '', id: cells[2] ?? '' })),
      flaky: of('flaky').map(cells => cells[1] ?? ''),
      spent: of('spent').reduce((sum, cells) => sum + (Number(cells[2]) || 0), 0),
      overLimit: of('over-limit').map(cells => cells[1] ?? ''),
      notRun: of('not-run').map(cells => ({ file: cells[1] ?? '', why: cells[2] ?? '' })),
      interrupted: stopped.find(file => file !== ''),
      ended: of('end').length > 0,
    }
  }

  /**
   * The queue configuration setting that leaves a host out of the after-push run, in the order the run reads them, or
   * undefined when none does: `never=`, `main_check_deferred_never=` and `spare=`.
   */
  static exclusion(input: {
    readonly name: string
    readonly never: string
    readonly mainCheckDeferredNever: string
    readonly spare: string
  }): RestingSetting | undefined {
    const settings: ReadonlyArray<readonly [RestingSetting, string]> = [
      ['never=', input.never],
      ['main_check_deferred_never=', input.mainCheckDeferredNever],
      ['spare=', input.spare],
    ]

    return settings.find(([, list]) => listsHost(list, input.name))?.[0]
  }

  /** The reds after a run: a file that ran is judged by this run alone, one it cannot run has none, every other file keeps its reds. */
  static reds(input: { readonly before: ReadonlyArray<string>; readonly report: Pick<DeferredReport, 'cached' | 'done' | 'reds' | 'notRun'> }) {
    const ran = new Set([...input.report.done, ...input.report.cached, ...input.report.notRun.map(entry => entry.file)])
    const kept = input.before.filter(id => !ran.has(id.split(' > ')[0] ?? id))

    return [...new Set([...kept, ...input.report.reds.map(red => red.id)])].toSorted()
  }
}
