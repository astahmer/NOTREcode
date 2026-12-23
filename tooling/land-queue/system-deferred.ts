/**
 * The system files a landing gate left out (too slow, past its wall, or cut at its deadline), and their one run on main
 * after the push. The gate writes a list per commit (`land-git.sh`, `system-deferred/<sha>` beside its known reds):
 * `branch<TAB><name>` lines, then `<kind><TAB><file>` lines. `main-check.ts --deferred-system` collects the lists, runs
 * the files on a lander with no gate (`deferred-system.sh`) and takes each off once it ran to its end.
 */

const kinds = ['own', 'cut', 'reached'] as const
type Kind = (typeof kinds)[number]

interface DeferredFile {
  /** `own`: the line changed it; `cut`: the gate's deadline stopped it; `reached`: only an import of it changed. */
  readonly kind: Kind
  readonly file: string
  /** Runs a landing gate interrupted: a file that never fits a gap must not hold the ones behind it. */
  readonly stops: number
}

export interface DeferredList {
  readonly sha: string
  readonly branches: ReadonlyArray<string>
  readonly files: ReadonlyArray<DeferredFile>
}

export interface DeferredReport {
  readonly done: ReadonlyArray<string>
  readonly reds: ReadonlyArray<{ readonly file: string; readonly id: string }>
  readonly flaky: ReadonlyArray<string>
  /** No project of this run has the file, or its own did not fit the time: neither green nor red. */
  readonly notRun: ReadonlyArray<{ readonly file: string; readonly why: string }>
  /** The file a gate or the owner's end interrupted. */
  readonly interrupted: string | undefined
  /** The run reached its own last line: without it the host or the connection failed. */
  readonly ended: boolean
}

export class SystemDeferred {
  static isSha(name: string) {
    return /^[0-9a-f]{40}$/u.test(name)
  }

  static parse(sha: string, text: string): DeferredList {
    const rows = text.split('\n').map(line => line.split('\t'))
    const branches = rows.flatMap(([kind, name = '']) => (kind === 'branch' && name !== '' ? [name] : []))
    const files = rows.flatMap(([word, file = '', stops = '0']) => {
      const kind = kinds.find(each => each === word)
      return kind === undefined || file === '' ? [] : [{ kind, file, stops: Number(stops) || 0 }]
    })

    return { sha, branches, files }
  }

  static format(list: DeferredList) {
    return [...list.branches.map(branch => `branch\t${branch}\n`), ...list.files.map(entry => `${entry.kind}\t${entry.file}\t${String(entry.stops)}\n`)].join(
      '',
    )
  }

  /** The files of every list once each: the least interrupted first, then what the lines changed themselves. */
  static queue(lists: ReadonlyArray<DeferredList>) {
    const best = new Map<string, DeferredFile>()
    for (const entry of lists.flatMap(list => list.files)) {
      const seen = best.get(entry.file)
      const kind = seen !== undefined && kinds.indexOf(seen.kind) < kinds.indexOf(entry.kind) ? seen.kind : entry.kind
      best.set(entry.file, { file: entry.file, kind, stops: Math.max(seen?.stops ?? 0, entry.stops) })
    }

    return [...best.values()].toSorted((a, b) => a.stops - b.stops || kinds.indexOf(a.kind) - kinds.indexOf(b.kind)).map(entry => entry.file)
  }

  /** The list without the files that ran or that this run can never start, the interrupted one marked. */
  static after(list: DeferredList, report: Pick<DeferredReport, 'done' | 'interrupted' | 'notRun'>): DeferredList {
    const done = new Set([...report.done, ...report.notRun.map(entry => entry.file)])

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
      reds: of('red').map(cells => ({ file: cells[1] ?? '', id: cells[2] ?? '' })),
      flaky: of('flaky').map(cells => cells[1] ?? ''),
      notRun: of('not-run').map(cells => ({ file: cells[1] ?? '', why: cells[2] ?? '' })),
      interrupted: stopped.find(file => file !== ''),
      ended: of('end').length > 0,
    }
  }

  /** A host this run never starts on its own: a `never` name (`emi` covers `emi-wsl`) or the spare, which may be asleep. */
  static resting(input: { readonly name: string; readonly never: string; readonly spare: string }) {
    const words = `${input.never} ${input.spare}`.split(/[\s,]+/u).filter(word => word !== '')

    return words.some(word => input.name === word || input.name.startsWith(`${word}-`))
  }

  /** The reds after a run: a file that ran is judged by this run alone, one it cannot run has none, every other file keeps its reds. */
  static reds(input: { readonly before: ReadonlyArray<string>; readonly report: Pick<DeferredReport, 'done' | 'reds' | 'notRun'> }) {
    const ran = new Set([...input.report.done, ...input.report.notRun.map(entry => entry.file)])
    const kept = input.before.filter(id => !ran.has(id.split(' > ')[0] ?? id))

    return [...new Set([...kept, ...input.report.reds.map(red => red.id)])].toSorted()
  }
}
