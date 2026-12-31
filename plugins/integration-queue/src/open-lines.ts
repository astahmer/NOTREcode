import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Array, Clock, Effect, FileSystem, Option, Order, Path, Schema } from 'effect'
import { type OpenCommit, OpenLandingLine } from './contracts.ts'
import { LandingQueueFiles } from './landing-fleet.ts'
import { LedgerFormat, type LedgerRow } from './landing-ledger.ts'

/**
 * The stopped lines main does not have yet. Between 23 and 25 December 2026, 28 finished commits were lost this way: a
 * line was cancelled, held or refused, the ledger called it settled, and nobody was told its work never landed.
 *
 * A stopped line stays open until each of its commits is on main, travels in a later line, or was dropped with a written
 * reason. Its commits are kept under `refs/landq/stopped/<seq>` in the queue's clone, so a deleted branch loses nothing.
 * Comparing with main reads git, so only the consumer's background job does it (`refresh`), when main or the ledger moved;
 * every status read takes `open-lines.json`.
 */

/** One ledger event as this module reads it: a state change or a note. */
type LedgerEvent = Pick<LedgerRow, 'seq' | 'at' | 'branch' | 'detail'> & { readonly state: string }

const KeptLine = Schema.Struct({
  ...OpenLandingLine.fields,
  /** The commit the line stood at, null when no ref named it any more. */
  tip: Schema.NullOr(Schema.String),
})
type KeptLine = typeof KeptLine.Type

const OpenLinesFile = Schema.Struct({
  /** The commit of main the lines were compared with. */
  main: Schema.String,
  /** The highest sequence seen: a line stopped before the first run and without a kept ref is not looked for. */
  through: Schema.Number,
  /** What the answer was computed from; the same again needs no commit read or compared. */
  basis: Schema.String,
  lines: Schema.Array(KeptLine),
})
type OpenLinesFile = typeof OpenLinesFile.Type
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(OpenLinesFile))
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(OpenLinesFile))

/** Generated files say nothing about whose change landed, and are most of a diff. */
const generatedPaths = [':(exclude,glob)**/*.gen.*', ':(exclude,glob)**/generated/**', ':(exclude,glob)docs/reference/**', ':(exclude)pnpm-lock.yaml']

const waitingStates = new Set(['queued', 'held', 'running'])
const stoppedStates = new Set(['cancelled', 'refused', 'host-failed'])
const dropNote = /^dropped(?: ([0-9a-f]{7,40}))? by (\S+): (.+)$/u
const fullThread = /^(?:thread[-:])?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u
const threadPrefix = /^(?:thread[-:])?([0-9a-f]{8})$/u

export interface DropNote {
  readonly seq: number
  /** The commit it closes; null closes the whole line. */
  readonly commit: string | null
}

interface SeqLine {
  readonly seq: number
  readonly branch: string
  readonly state: string
  readonly at: string
  readonly reason: string
  readonly by: string | null
}

/** The longest one comparison takes: a lock older than this was left by a run that was killed. */
const comparisonSeconds = 600

export class OpenLinesRules {
  static readonly file = 'open-lines.json'

  static stopped(state: string) {
    return stoppedStates.has(state)
  }

  /** The ledger note that closes a stopped line, or one commit of it. */
  static dropped(input: { readonly by: string; readonly reason: string; readonly commit?: string | undefined }) {
    const commit = input.commit === undefined ? '' : ` ${input.commit}`

    return `dropped${commit} by ${input.by.replaceAll(/\s+/gu, '-')}: ${input.reason.replaceAll(/\s+/gu, ' ').trim()}`
  }

  static drops(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<DropNote> {
    return events.flatMap(event => {
      const found = event.state === 'note' ? dropNote.exec(event.detail) : null

      return found === null ? [] : [{ seq: event.seq, commit: found[1] ?? null }]
    })
  }

  static isDropped(drops: ReadonlyArray<DropNote>, seq: number, sha: string) {
    return drops.some(drop => drop.seq === seq && (drop.commit === null || sha.startsWith(drop.commit)))
  }

  /** What each sequence stands at, with who queued it. */
  static lines(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<SeqLine> {
    const lines = new Map<number, SeqLine>()
    for (const event of events) {
      if (event.state === 'note') continue
      const by = event.state === 'queued' ? /^by=(\S+)/u.exec(event.detail)?.[1] : undefined
      lines.set(event.seq, {
        seq: event.seq,
        branch: event.branch,
        state: event.state,
        at: event.at,
        reason: event.detail.trim(),
        by: by ?? lines.get(event.seq)?.by ?? null,
      })
    }

    return Array.sort(
      [...lines.values()],
      Order.mapInput(Order.Number, (line: SeqLine) => line.seq),
    )
  }

  /** The thread a `by=` names: ledgers hold full ids and 8-character ones, and a short one counts when one full id fits. */
  static threadOf(by: string | null, lines: ReadonlyArray<SeqLine>): string | null {
    if (by === null) return null
    const full = fullThread.exec(by)?.[1]
    if (full !== undefined) return full
    const prefix = threadPrefix.exec(by)?.[1]
    if (prefix === undefined) return null
    const fits = new Set(lines.flatMap(line => (line.by === null ? [] : [fullThread.exec(line.by)?.[1] ?? '']).filter(id => id.startsWith(prefix))))

    return fits.size === 1 ? ([...fits][0] ?? null) : null
  }

  /**
   * Whether `have` holds what `want` added. A rebase or a small repair moves a few lines, so only a fifth of the added
   * lines and at least eight of them count as missing (515 pairs compared on 2026-12-25: none that landed failed this).
   */
  static carries(want: ReadonlyArray<string>, have: ReadonlySet<string>) {
    const missing = want.filter(line => !have.has(line)).length

    return missing < 8 || missing / want.length < 0.2
  }

  /** The lines each commit of `git show --format='commit %H'` adds, by file name: a file may land in another folder. */
  static added(patch: string): ReadonlyMap<string, ReadonlyArray<string>> {
    const found = new Map<string, Array<string>>()
    let current: Array<string> = []
    let file = ''
    let header = false
    for (const line of patch.split('\n')) {
      const commit = /^commit ([0-9a-f]{40})$/u.exec(line)?.[1]
      if (commit !== undefined) {
        current = []
        file = ''
        found.set(commit, current)
      } else if (line.startsWith('diff --git ')) header = true
      else if (header && line.startsWith('+++ ')) file = line.slice(line.lastIndexOf('/') + 1)
      else if (line.startsWith('@@ ')) header = false
      else if (!header && line.startsWith('+') && line.trim().length > 12) current.push(`${file}\t${line.slice(1).trim()}`)
    }

    return found
  }

  /** Whether the background job has something to do: main or the ledger moved, or ten minutes passed, so a run that failed is made up for. */
  static due(input: { readonly last: { readonly key: string; readonly at: number }; readonly key: string; readonly now: number }) {
    const age = input.now - input.last.at

    return age >= 600 || (age >= 60 && input.last.key !== input.key)
  }

  /** The open lines a reader shows: a drop written since the last comparison counts at once. */
  static standing(lines: ReadonlyArray<OpenLandingLine>, drops: ReadonlyArray<DropNote>): ReadonlyArray<OpenLandingLine> {
    return lines.flatMap(line => {
      const commits = line.commits.filter(commit => !OpenLinesRules.isDropped(drops, line.seq, commit.sha))
      const whole = drops.some(drop => drop.seq === line.seq && drop.commit === null)

      return whole || (commits.length === 0 && line.commits.length > 0) ? [] : [{ ...line, commits }]
    })
  }

  /**
   * The withdrawn lines (`rows`, one per name) that nothing waits for: each commit is on main or in a line that is queued,
   * or was dropped with a reason. One on `hold` comes back, so it is none. A comparison says nothing about a line withdrawn
   * after it began: it takes ten minutes at most (its lock's age), so only a file written that long after counts.
   */
  static settled<Row extends Pick<LedgerRow, 'seq' | 'at' | 'branch' | 'state'>>(input: {
    readonly rows: ReadonlyArray<Row>
    readonly found: Pick<OpenLinesFile, 'through' | 'lines'>
    readonly comparedAt: number
    readonly drops: ReadonlyArray<DropNote>
  }): ReadonlyArray<Row> {
    const wanted = new Set(
      OpenLinesRules.standing(input.found.lines, input.drops).flatMap(line =>
        line.commits.length === 0 || line.commits.some(commit => commit.carriedBy === null) ? [line.bookmark] : [],
      ),
    )

    return input.rows.filter(
      row =>
        row.state === 'cancelled' &&
        row.seq <= input.found.through &&
        input.comparedAt - LedgerFormat.seconds(row.at) >= comparisonSeconds &&
        !wanted.has(row.branch),
    )
  }

  /** The rows `landq.sh status` prints below its entries. */
  static text(lines: ReadonlyArray<OpenLandingLine>): ReadonlyArray<string> {
    if (lines.length === 0) return []

    return [
      `stopped, not on main: ${String(lines.length)} (landq.sh drop <seq> <why> closes one)`,
      ...lines.flatMap(line => [
        `${String(line.seq).padStart(5)}  ${line.stoppedAt.padEnd(11)} ${line.bookmark.padEnd(28)} ${line.state}  ${line.by ?? 'nobody named'}`,
        ...(line.commits.length === 0
          ? ['       commits unknown']
          : line.commits.map(
              commit =>
                `       ${commit.sha.slice(0, 12)} ${commit.title.slice(0, 100)}${commit.carriedBy === null ? '' : ` (now in ${String(commit.carriedBy)})`}`,
            )),
      ]),
    ]
  }
}

/** What the last comparison found. A file that is missing or unreadable has no lines: the next run writes it again. */
export const readOpenLines = Effect.fn('open lines read')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(directory, OpenLinesRules.file)).pipe(Effect.option)

  return Option.flatMap(text, decodeFile)
})

/** The withdrawn lines among `rows` that nothing waits for (`OpenLinesRules.settled`); none while no comparison can say so. */
export const settledLines = Effect.fn('settled lines read')(function* <Row extends Pick<LedgerRow, 'seq' | 'at' | 'branch' | 'state'>>(input: {
  readonly directory: string
  readonly ledger: string
  readonly rows: ReadonlyArray<Row>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // The time first: a file written between the two reads then only looks older than it is.
  const written = yield* fs.stat(path.join(input.directory, OpenLinesRules.file)).pipe(
    Effect.map(info => info.mtime),
    Effect.orElseSucceed(() => Option.none<Date>()),
  )
  const found = yield* readOpenLines(input.directory)
  const text = yield* fs.readFileString(input.ledger).pipe(Effect.option)
  if (Option.isNone(written) || Option.isNone(found) || Option.isNone(text)) return []

  return OpenLinesRules.settled({
    rows: input.rows,
    found: found.value,
    comparedAt: Math.floor(written.value.getTime() / 1000),
    drops: OpenLinesRules.drops(LandingQueueFiles.notes(text.value)),
  })
})

class OpenLinesFailed extends Schema.TaggedError<OpenLinesFailed>()('OpenLinesFailed', { message: Schema.String, hint: Schema.String }) {}

interface OpenLinesInput {
  /** Where the ledger lives; `open-lines.json` goes beside it. */
  readonly directory: string
  /** The queue's own git directory. */
  readonly repo: string
  readonly origin: string
  readonly base: string
}

interface LineCommit {
  readonly sha: string
  readonly title: string
}

export const makeOpenLines = (input: OpenLinesInput) => {
  const mainRef = 'refs/landq/open-main'
  const keptRef = (seq: number) => `refs/landq/stopped/${String(seq)}`

  const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const ran = yield* captureProcess({
      command: 'git',
      args: [`--git-dir=${input.repo}`, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args],
      timeout: '2 minutes',
      maxBytes: 64 * 1024 * 1024,
    }).pipe(
      Effect.mapError(cause => new OpenLinesFailed({ message: `git ${args[0] ?? ''}: ${cause.message}`, hint: 'Check that git runs on the queue machine.' })),
    )
    // Half an answer would read as commits that are gone: nothing is written then, and the next run asks again.
    if (ran.exitCode !== 0 || ran.truncated)
      return yield* new OpenLinesFailed({
        message: `git ${args[0] ?? ''} ${ran.timedOut ? 'took over 2 minutes' : ran.truncated ? 'printed over 64 MiB' : `exited ${String(ran.exitCode)}`}: ${ran.stderr.trim().slice(-300)}`,
        hint: 'The open lines keep their last answer; `landq.sh open-lines` runs the comparison again.',
      })

    return ran.stdout
  })
  const pairs = (text: string) =>
    text.split('\n').flatMap((line): ReadonlyArray<readonly [string, string]> => {
      const at = line.search(/\s/u)

      return at === -1 ? [] : [[line.slice(0, at), line.slice(at + 1)]]
    })
  const commitsOf = (range: ReadonlyArray<string>) =>
    Effect.map(git(['log', '--no-merges', '--format=%H %s', ...range]), text => pairs(text).map(([sha, title]): LineCommit => ({ sha, title })))

  const refresh = Effect.fn('open lines refresh')(function* (events: ReadonlyArray<LedgerEvent>) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const last = yield* readOpenLines(input.directory)
    const lines = OpenLinesRules.lines(events)
    const drops = OpenLinesRules.drops(events)
    const highest = lines.at(-1)?.seq ?? 0
    const through = Option.match(last, { onNone: () => highest, onSome: file => file.through })
    const before = new Map(Option.match(last, { onNone: (): ReadonlyArray<KeptLine> => [], onSome: file => file.lines }).map(line => [line.seq, line]))

    // The kept refs are fetched straight from origin: `refs/remotes` belongs to the consumer, and two fetches of one ref fail.
    const kept = new Map(
      pairs(yield* git(['for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/landq/stopped'])).map(([seq, sha]) => [Number(seq), sha]),
    )
    const heads = new Map(pairs(yield* git(['ls-remote', '--heads', input.origin])).map(([sha, ref]) => [ref.replace(/^refs\/heads\//u, ''), sha]))
    const main = heads.get(input.base)
    if (main === undefined)
      return yield* new OpenLinesFailed({ message: `origin has no branch ${input.base}`, hint: "Check `origin` and `base` in the queue's landq.conf." })
    const wanted = lines.flatMap(line => {
      const tip = heads.get(line.branch)
      const take = waitingStates.has(line.state) ? kept.get(line.seq) !== tip : stoppedStates.has(line.state) && line.seq > through && !kept.has(line.seq)

      return take && tip !== undefined ? [{ seq: line.seq, branch: line.branch }] : []
    })
    const seen = Option.match(last, { onNone: () => '', onSome: file => file.main })
    if (wanted.length > 0 || main !== seen)
      yield* git([
        'fetch',
        '-q',
        '--no-tags',
        '--no-write-fetch-head',
        '--refmap=',
        input.origin,
        `+refs/heads/${input.base}:${mainRef}`,
        ...wanted.map(line => `+refs/heads/${line.branch}:${keptRef(line.seq)}`),
      ])
    const tips = new Map(
      pairs(yield* git(['for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/landq/stopped'])).map(([seq, sha]) => [Number(seq), sha]),
    )

    const stopped = lines.filter(line => stoppedStates.has(line.state) && (tips.has(line.seq) || line.seq > through || before.has(line.seq)))
    const waiting = lines.filter(line => waitingStates.has(line.state) && tips.has(line.seq))
    /** All an answer depends on. A ledger that moved for another reason (a gate's note, a line of other work) keeps the last answer. */
    const basisOf = (lines: typeof stopped) =>
      JSON.stringify([
        main,
        lines.map(line => [line.seq, line.at, line.reason, tips.get(line.seq) ?? null]),
        waiting.map(line => [line.seq, tips.get(line.seq) ?? null]),
        drops.filter(drop => lines.some(line => line.seq === drop.seq)),
      ])
    if (Option.isSome(last) && last.value.basis === basisOf(stopped)) return last.value

    const own = new Map<number, ReadonlyArray<LineCommit>>()
    yield* Effect.forEach(
      [...stopped, ...waiting],
      line => {
        const tip = tips.get(line.seq)
        const known = before.get(line.seq)
        // What one comparison closed stays closed, so a line only shrinks while its tip stands.
        if (tip !== undefined && known?.tip === tip) return Effect.sync(() => own.set(line.seq, known.commits))
        if (tip === undefined) return Effect.void

        return Effect.map(commitsOf([`${main}..${tip}`]), commits =>
          own.set(
            line.seq,
            commits.filter(commit => !commit.title.startsWith('chore(derived)')),
          ),
        )
      },
      { concurrency: 4, discard: true },
    )

    const open = stopped.flatMap(line => (own.get(line.seq) ?? []).filter(commit => !OpenLinesRules.isDropped(drops, line.seq, commit.sha)))
    const openTitles = new Set(open.map(commit => commit.title))
    const stoppedTips = [...new Set(stopped.flatMap(line => (own.get(line.seq)?.length ? [tips.get(line.seq) ?? ''] : [])))].filter(tip => tip !== '')
    const moved = main !== seen || stopped.some(line => !before.has(line.seq))
    const fork = stoppedTips.length === 0 || !moved ? '' : (yield* git(['merge-base', '--octopus', main, ...stoppedTips])).trim()
    const landed = fork === '' ? [] : (yield* commitsOf([`${fork}..${main}`])).filter(commit => openTitles.has(commit.title))
    const samePatch = fork === '' ? [] : yield* Effect.forEach(stoppedTips, tip => git(['cherry', main, tip]), { concurrency: 2 })
    const patched = new Set(samePatch.flatMap(text => pairs(text).flatMap(([sign, sha]) => (sign === '-' ? [sha] : []))))

    /** The other places a title stands: main, then each line queued later. */
    const later = (seq: number, title: string) =>
      [...stopped, ...waiting].flatMap(line =>
        line.seq <= seq
          ? []
          : (own.get(line.seq) ?? []).flatMap(commit =>
              commit.title === title && !OpenLinesRules.isDropped(drops, line.seq, commit.sha) ? [{ seq: line.seq, state: line.state, sha: commit.sha }] : [],
            ),
      )
    const compared = new Set(
      stopped.flatMap(line =>
        (own.get(line.seq) ?? []).flatMap(commit => {
          const others = [...landed.filter(on => on.title === commit.title), ...later(line.seq, commit.title)].map(other => other.sha)

          return others.length === 0 ? [] : [commit.sha, ...others]
        }),
      ),
    )
    // In portions, generated files left out by git: the first run over two days of lines printed over 64 MiB in one answer.
    const patches = yield* Effect.forEach(
      Array.chunksOf([...compared], 40),
      shas =>
        Effect.map(
          git(['show', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', '--format=commit %H', ...shas, '--', '.', ...generatedPaths]),
          OpenLinesRules.added,
        ),
      { concurrency: 2 },
    )
    const added = new Map(patches.flatMap(portion => [...portion]))
    const holds = (sha: string, others: ReadonlyArray<string>) =>
      others.length > 0 && OpenLinesRules.carries(added.get(sha) ?? [], new Set(others.flatMap(other => added.get(other) ?? [])))

    const found = stopped.flatMap((line): ReadonlyArray<KeptLine> => {
      const tip = tips.get(line.seq) ?? null
      const commits = (own.get(line.seq) ?? []).flatMap((commit): ReadonlyArray<OpenCommit> => {
        if (OpenLinesRules.isDropped(drops, line.seq, commit.sha) || patched.has(commit.sha)) return []
        const onMain = landed.filter(on => on.title === commit.title).map(on => on.sha)
        if (holds(commit.sha, onMain)) return []
        const carriers = later(line.seq, commit.title).filter(other => other.sha === commit.sha || holds(commit.sha, [other.sha]))
        if (carriers.some(other => stoppedStates.has(other.state))) return []

        return [{ sha: commit.sha, title: commit.title, carriedBy: carriers.at(-1)?.seq ?? null }]
      })
      const closed = tip === null ? drops.some(drop => drop.seq === line.seq && drop.commit === null) : commits.length === 0
      if (closed) return []

      return [
        {
          seq: line.seq,
          bookmark: line.branch,
          state: line.state === 'refused' ? 'refused' : line.state === 'cancelled' ? 'cancelled' : 'host-failed',
          stoppedAt: line.at,
          reason: line.reason,
          by: line.by,
          thread: OpenLinesRules.threadOf(line.by, lines),
          commits,
          tip,
        },
      ]
    })

    const still = new Set(found.map(line => line.seq))
    const basis = basisOf(stopped.filter(line => still.has(line.seq)))
    const file: OpenLinesFile = { main, through: Math.max(through, highest), basis, lines: found }
    yield* write(fs, path, file)
    // The file is written first: a run cut here deletes a ref the next one no longer needs, never one it does.
    const needed = new Set([...found, ...waiting].map(line => line.seq))
    yield* Effect.forEach(
      [...tips.keys()].filter(seq => !needed.has(seq)),
      seq => git(['update-ref', '-d', keptRef(seq)]),
      { discard: true },
    )

    return file
  })

  const write = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: Path.Path, file: OpenLinesFile) {
    const target = path.join(input.directory, OpenLinesRules.file)
    const text = yield* encodeFile(file).pipe(Effect.orDie)
    yield* fs.writeFileString(`${target}.tmp`, `${text}\n`)
    yield* fs.rename(`${target}.tmp`, target)
  })

  /** One run at a time, or two would write the same file. A lock older than ten minutes was left by a run that was killed. */
  const alone = Effect.fnUntraced(function* <A, E, R>(run: Effect.Effect<A, E, R>) {
    const fs = yield* FileSystem.FileSystem
    const lock = (yield* Path.Path).join(input.directory, 'open-lines.lock')
    const now = yield* Clock.currentTimeMillis
    const old = yield* fs.stat(lock).pipe(
      Effect.map(info => Option.match(info.mtime, { onNone: () => false, onSome: at => now - at.getTime() > comparisonSeconds * 1000 })),
      Effect.orElseSucceed(() => false),
    )
    if (old) yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
    const taken = yield* Effect.result(fs.makeDirectory(lock))
    if (taken._tag === 'Failure') return Option.none<A>()

    return Option.some(yield* Effect.ensuring(run, Effect.ignore(fs.remove(lock, { recursive: true }))))
  }, Effect.uninterruptible)

  return { refresh, alone }
}
